/* RavenCash — serveur (Node >=22, zéro dépendance, SQLite intégré via node:sqlite)
   Architecture modulaire : chaque fournisseur publicitaire = 1 ligne `providers`
   + un secret HMAC pour son postback. Ajouter un fournisseur = l'insérer en base
   (ou via l'admin) et activer son module — aucun rebuild du site. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const net = require('node:net');
const dns = require('node:dns');
const tls = require('node:tls');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const TRUST_PROXY = process.env.TRUST_PROXY === '1'; // à activer uniquement derrière un proxy de confiance (HTTPS)
const ON_CLOUDFLARE = process.env.RAVENCORE_CF === '1'; // déploiement Cloudflare Workers (wrangler.toml)
const PUBLIC_DIR = ON_CLOUDFLARE ? '' : path.join(__dirname, 'public'); // pas de __dirname dans un Worker
const DB_PATH = process.env.DATABASE_PATH || (ON_CLOUDFLARE ? '' : path.join(__dirname, 'data.db'));
let db = null; // Node : DatabaseSync(data.db) — Cloudflare : adaptateur Durable Object, même interface synchrone
/* Adaptateur base Cloudflare : ctx.storage.sql (SQLite synchronisé du Durable Object)
   expose prepare/get/all/run comme node:sqlite, donc tout le code métier est inchangé. */
function cfDbAdapter(sql) {
  const bind = (v) => (v === undefined ? null : v);
  function execMulti(str) {
    for (const part of String(str).split(';')) {
      const t = part.trim();
      if (!t) continue;
      if (/^(begin|commit|rollback|savepoint|release)\b/i.test(t)) continue; // l'acteur DO sérialise les requêtes
      if (/^pragma\b/i.test(t)) continue; // journal/foreign_keys gérés par Cloudflare
      sql.exec(t);
    }
  }
  return {
    exec: execMulti,
    prepare(q) {
      return {
        get(...params) { const rows = sql.exec(q, ...params.map(bind)).toArray(); return rows[0]; },
        all(...params) { return sql.exec(q, ...params.map(bind)).toArray(); },
        run(...params) {
          const c = sql.exec(q, ...params.map(bind));
          let lastInsertRowid = null;
          try { const r = sql.exec('SELECT last_insert_rowid() AS id').toArray(); if (r[0]) lastInsertRowid = r[0].id; } catch {}
          return { changes: c.rowsWritten, lastInsertRowid };
        }
      };
    }
  };
}

/* ---------------- Initialisation de la base (Node + Cloudflare) ---------------- */
function initDatabase() {
  if (!ON_CLOUDFLARE) db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
/* ---------------- Schéma ---------------- */
db.exec(`
CREATE TABLE IF NOT EXISTS users(
 id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL DEFAULT '',
 name TEXT NOT NULL, dob TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'user',
 status TEXT NOT NULL DEFAULT 'active', email_verified INTEGER NOT NULL DEFAULT 0,
 verify_token TEXT DEFAULT '', verify_sent_at INTEGER DEFAULT 0, verify_expires INTEGER DEFAULT 0, reset_token TEXT DEFAULT '', reset_expires INTEGER DEFAULT 0,
 signup_ip TEXT DEFAULT '', device_id TEXT DEFAULT '', flagged INTEGER NOT NULL DEFAULT 0,
 referral_code TEXT DEFAULT '', referred_by INTEGER NOT NULL DEFAULT 0,
 provider TEXT DEFAULT '', provider_id TEXT DEFAULT '',
 balance_cents INTEGER NOT NULL DEFAULT 0, pending_cents INTEGER NOT NULL DEFAULT 0,
 total_earned_cents INTEGER NOT NULL DEFAULT 0, bonus_total_cents INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL, last_login_at INTEGER DEFAULT 0,
 login_fail_count INTEGER NOT NULL DEFAULT 0, login_fail_first INTEGER NOT NULL DEFAULT 0, login_locked_until INTEGER NOT NULL DEFAULT 0,
 totp_secret TEXT DEFAULT '', totp_enabled INTEGER NOT NULL DEFAULT 0, backup_codes TEXT DEFAULT '',
 terms_version TEXT DEFAULT '', terms_accepted_at INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS providers(
 id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
 kind TEXT NOT NULL DEFAULT 'other', description TEXT DEFAULT '',
 enabled INTEGER NOT NULL DEFAULT 0,
 postback_secret TEXT NOT NULL DEFAULT '', payout_cents INTEGER NOT NULL DEFAULT 0, validation_mode TEXT NOT NULL DEFAULT 'postback', integration_type TEXT NOT NULL DEFAULT 'missions',
 wall_url TEXT DEFAULT '', api_url TEXT DEFAULT '', api_key TEXT DEFAULT '', postback_auth TEXT NOT NULL DEFAULT 'hmac', allowed_ips TEXT DEFAULT '',
 requires_cash_rewards INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS categories(
 id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
 icon TEXT DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS missions(
 id INTEGER PRIMARY KEY AUTOINCREMENT, provider_id INTEGER NOT NULL, category_id INTEGER NOT NULL,
 title TEXT NOT NULL, description TEXT DEFAULT '', reward_cents INTEGER NOT NULL, points INTEGER NOT NULL,
 conditions TEXT DEFAULT '', duration TEXT DEFAULT '', external_url TEXT DEFAULT '',
 enabled INTEGER NOT NULL DEFAULT 1, external_id TEXT DEFAULT '', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS conversions(
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, mission_id INTEGER NOT NULL,
 provider_id INTEGER NOT NULL, external_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
 reward_cents INTEGER NOT NULL, points INTEGER NOT NULL, revenue_cents INTEGER NOT NULL DEFAULT 0,
 note TEXT DEFAULT '', created_at INTEGER NOT NULL, validated_at INTEGER DEFAULT 0,
 UNIQUE(provider_id, external_id));
CREATE TABLE IF NOT EXISTS transactions(
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, kind TEXT NOT NULL,
 amount_cents INTEGER NOT NULL, balance_after INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'completed',
 description TEXT DEFAULT '', ref TEXT DEFAULT '', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS withdrawals(
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, amount_cents INTEGER NOT NULL,
 method TEXT NOT NULL, method_detail TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
 admin_note TEXT DEFAULT '', created_at INTEGER NOT NULL, processed_at INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS bonuses(
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, period_type TEXT NOT NULL,
 period_start INTEGER NOT NULL, rank INTEGER NOT NULL, amount_cents INTEGER NOT NULL,
 created_at INTEGER NOT NULL, UNIQUE(user_id, period_type, period_start));
CREATE TABLE IF NOT EXISTS notifications(
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, title TEXT NOT NULL, body TEXT DEFAULT '',
 is_read INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS palier_claims(
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER UNIQUE NOT NULL, points INTEGER NOT NULL,
 amount_cents INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS support_messages(
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, subject TEXT NOT NULL, message TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit_logs(
 id INTEGER PRIMARY KEY AUTOINCREMENT, admin_id INTEGER, action TEXT NOT NULL, detail TEXT DEFAULT '',
 created_at INTEGER NOT NULL, entry_hash TEXT DEFAULT '');`);

// Migration douce (bases existantes) : ajout de validation_mode si absent.
{
  const provCols = db.prepare("PRAGMA table_info(providers)").all().map(c => c.name);
  const addProv = [
    ['validation_mode', "TEXT NOT NULL DEFAULT 'postback'"],
    ['integration_type', "TEXT NOT NULL DEFAULT 'missions'"],
    ['wall_url', "TEXT DEFAULT ''"], ['api_url', "TEXT DEFAULT ''"], ['api_key', "TEXT DEFAULT ''"],
    ['postback_auth', "TEXT NOT NULL DEFAULT 'hmac'"], ['allowed_ips', "TEXT DEFAULT ''"]];
  for (const [col, def] of addProv) if (!provCols.includes(col)) db.exec(`ALTER TABLE providers ADD COLUMN ${col} ${def}`);
  const misCols = db.prepare("PRAGMA table_info(missions)").all().map(c => c.name);
  if (!misCols.includes('external_id')) db.exec("ALTER TABLE missions ADD COLUMN external_id TEXT DEFAULT ''");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_missions_ext ON missions(provider_id, external_id) WHERE external_id<>''");
  const userCols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
  if (!userCols.includes('referral_code')) db.exec("ALTER TABLE users ADD COLUMN referral_code TEXT DEFAULT ''");
  if (!userCols.includes('referred_by')) db.exec("ALTER TABLE users ADD COLUMN referred_by INTEGER NOT NULL DEFAULT 0");
  if (!userCols.includes('provider')) db.exec("ALTER TABLE users ADD COLUMN provider TEXT DEFAULT ''");
  if (!userCols.includes('provider_id')) db.exec("ALTER TABLE users ADD COLUMN provider_id TEXT DEFAULT ''");
  if (!userCols.includes('verify_sent_at')) db.exec("ALTER TABLE users ADD COLUMN verify_sent_at INTEGER DEFAULT 0");
  if (!userCols.includes('verify_expires')) db.exec("ALTER TABLE users ADD COLUMN verify_expires INTEGER DEFAULT 0");
  if (!userCols.includes('login_fail_count')) db.exec("ALTER TABLE users ADD COLUMN login_fail_count INTEGER NOT NULL DEFAULT 0");
  if (!userCols.includes('login_fail_first')) db.exec("ALTER TABLE users ADD COLUMN login_fail_first INTEGER NOT NULL DEFAULT 0");
  if (!userCols.includes('login_locked_until')) db.exec("ALTER TABLE users ADD COLUMN login_locked_until INTEGER NOT NULL DEFAULT 0");
  if (!userCols.includes('totp_secret')) db.exec("ALTER TABLE users ADD COLUMN totp_secret TEXT DEFAULT ''");
  if (!userCols.includes('totp_enabled')) db.exec("ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0");
  if (!userCols.includes('backup_codes')) db.exec("ALTER TABLE users ADD COLUMN backup_codes TEXT DEFAULT ''");
  if (!userCols.includes('terms_version')) db.exec("ALTER TABLE users ADD COLUMN terms_version TEXT DEFAULT ''");
  if (!userCols.includes('terms_accepted_at')) db.exec("ALTER TABLE users ADD COLUMN terms_accepted_at INTEGER DEFAULT 0");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_provider ON users(provider, provider_id) WHERE provider<>''");
  const auditCols = db.prepare("PRAGMA table_info(audit_logs)").all().map(c => c.name);
  if (!auditCols.includes('entry_hash')) db.exec("ALTER TABLE audit_logs ADD COLUMN entry_hash TEXT DEFAULT ''");
}
seed();
// Correction : l'ancien défaut du palier était 1 500 000 pts au lieu de 550 000.
// Les bases existantes encore sur cette valeur migrent une seule fois (marqueur),
if (!getSetting('palier_default_v2', '')) { if (String(getSetting('palier_points', '')) === '1500000') setSetting('palier_points', '550000'); setSetting('palier_default_v2', '1'); }
// Réglages de lancement prêts à l'emploi : montants du classement et du palier
// (modifiables en Administration). Les bases existantes encore à 0 migrent une fois.
if (!getSetting('launch_defaults_v1', '')) {
  const launchDefaults = { bonus_weekly_1: '200', bonus_weekly_2: '100', bonus_weekly_3: '50', bonus_monthly_1: '1000', bonus_monthly_2: '500', bonus_monthly_3: '250', palier_reward_cents: '500' };
  for (const [k, v] of Object.entries(launchDefaults)) if (String(getSetting(k, '0')) === '0') setSetting(k, v);
  setSetting('launch_defaults_v1', '1');
}
// Correction : les montants de podium/palier ajoutés au lancement étaient inventés.
// Les gains du classement sont ceux du barème collectif ; podium et palier repassent à 0
// (réglables par l'admin). Une seule fois, et seulement si ce sont encore ces valeurs-là.
if (!getSetting('podium_defaults_v2', '')) {
  const invented = { bonus_weekly_1: '200', bonus_weekly_2: '100', bonus_weekly_3: '50', bonus_monthly_1: '1000', bonus_monthly_2: '500', bonus_monthly_3: '250', palier_reward_cents: '500' };
  for (const [k, v] of Object.entries(invented)) if (String(getSetting(k, '')) === v) setSetting(k, '0');
  setSetting('podium_defaults_v2', '1');
}
// Vérification email obligatoire pour les missions (décision du propriétaire)
if (!getSetting('require_verified_v1', '')) { if (String(getSetting('require_verified', '1')) === '0') setSetting('require_verified', '1'); setSetting('require_verified_v1', '1'); }
// Codes de parrainage des comptes créés avant le système : génération unique si manquant.
for (const u of db.prepare("SELECT id FROM users WHERE referral_code='' OR referral_code IS NULL").all())
  db.prepare('UPDATE users SET referral_code=? WHERE id=?').run(freshRefCode(), u.id);
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_refcode ON users(referral_code) WHERE referral_code<>''");
}

/* ---------------- Helpers ---------------- */
const now = () => Date.now();
const uid = (n = 24) => crypto.randomBytes(n).toString('hex');
const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function genRefCode() {
  let code = '';
  for (let i = 0; i < 8; i++) code += REF_ALPHABET[crypto.randomInt(REF_ALPHABET.length)];
  return code;
}
function freshRefCode() {
  let code = genRefCode(), guard = 0;
  while (db.prepare('SELECT id FROM users WHERE referral_code=?').get(code) && guard++ < 50) code = genRefCode();
  return code;
}
/* scrypt versionné : v2 = N=32768 (recommandation 2024+), ancien format salt:hash (N=16384) encore vérifié
   et migré automatiquement au prochain login réussi (voir /api/auth/login). */
const hashPw = (pw) => { const s = uid(16); return 'v2$32768$8$1$' + s + '$' + crypto.scryptSync(pw, s, 64, { N: 32768, r: 8, p: 1, maxmem: 67108864 }).toString('hex'); };
const checkPw = (pw, stored) => {
  try {
    const str2 = String(stored || ''); const parts = str2.split('$');
    let salt, hashHex, opts;
    if (parts[0] === 'v2' && parts.length === 6) { opts = { N: +parts[1] || 32768, r: +parts[2] || 8, p: +parts[3] || 1, maxmem: 67108864 }; salt = parts[4]; hashHex = parts[5]; }
    else { const [ls, lh] = str2.split(':'); salt = ls; hashHex = lh; opts = { N: 16384, r: 8, p: 1, maxmem: 67108864 }; }
    const expect = Buffer.from(hashHex || '', 'hex');
    const got = crypto.scryptSync(String(pw), salt, 64, opts);
    return expect.length === got.length && crypto.timingSafeEqual(expect, got);
  } catch { return false; }
};
/* Comparaison temps constant via empreintes SHA-256 (aucune fuite de longueur). */
const safeEq = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
/* Politique de mots de passe (référentiel NIST 800-63B) : longueur d'abord (>=12),
   filtrage des mots de passe courants/compromis (normalisation anti-leet), anti-séquences
   et motifs répétitifs, interdiction du nom de marque et de la partie locale de l'email. */
const normalizePw = (pw) => String(pw).toLowerCase().replace(/@/g, 'a').replace(/\$/g, 's').replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't').replace(/!/g, 'i');
const COMMON_PASSWORDS = new Set(['password','password1','password123','password1234','password2024','password2025','password2026','123456','1234567','12345678','123456789','1234567890','12345','123123','111111','11111111','000000','00000000','abc123','abcd1234','qwerty','qwerty123','qwertyuiop','azerty','azerty123','azertyuiop','soleil','soleil1234','bonjour','bonjour1234','amour','amour12345','doudou','chaton','princesse','princesse123','football','football123','secret','secret123','admin123','letmein','welcome','welcome123','monkey','dragon','master','sunshine','iloveyou','starwars','charlie','thomas','correcthorsebatterystaple'].map(normalizePw));
function passwordPolicyError(pw, email = '') {
  const strPw = String(pw || '');
  if (strPw.length < 12) return 'Mot de passe trop court : 12 caractères minimum.';
  const n = normalizePw(strPw);
  if (COMMON_PASSWORDS.has(n)) return 'Mot de passe trop courant (probablement déjà compromis) : choisis-en un autre.';
  if (n.includes('password') || n.includes('ravencash') || n.includes('takecash')) return 'Mot de passe trop courant : choisis-en un autre.';
  if (/(123456|654321|123123|abcdef|abc123|qwerty|azerty|111111|000000)/.test(strPw.toLowerCase())) return 'Mot de passe trop prévisible (suite de caractères) : choisis-en un autre.';
  if (/(.)\1{3,}/.test(strPw)) return 'Mot de passe trop répétitif : choisis-en un autre.';
  const local = normalizePw(String(email || '').split('@')[0] || '');
  if (local.length >= 4 && n.includes(local)) return 'Le mot de passe ne doit pas contenir ton adresse email.';
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(rx => rx.test(strPw)).length;
  if (classes < 2) return 'Mot de passe trop simple : mélange lettres, chiffres ou symboles.';
  return null;
}
/* Double authentification TOTP (RFC 6238) : codes à 6 chiffres toutes les 30 s,
   fenêtre de tolérance ±1 pas, comparaison en temps constant. Les administrateurs
   ayant activé la 2FA doivent fournir un code (ou un code de secours à usage unique)
   après le mot de passe, avant la création de la session. */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let out = '', bits = 0, val = 0;
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let val = 0, bits = 0; const out = [];
  for (const ch of clean) { val = (val << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function totpCode(secret, counter) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const bin = (((h[o] & 127) << 24) | ((h[o + 1] & 255) << 16) | ((h[o + 2] & 255) << 8) | (h[o + 3] & 255)) >>> 0;
  return String(bin % 1000000).padStart(6, '0');
}
function totpVerifyCode(secret, code) {
  const c = String(code || '').replace(/[\s-]/g, '');
  if (!/^\d{6}$/.test(c) || !secret) return false;
  const cur = Math.floor(now() / 30000);
  return [-1, 0, 1].some(dc => safeEq(totpCode(secret, cur + dc), c));
}
function genBackupCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c = ''; for (let i = 0; i < 12; i++) c += A[crypto.randomInt(A.length)];
  return c.slice(0, 4) + '-' + c.slice(4, 8) + '-' + c.slice(8);
}
function totpCheck(u, code) {
  const c = String(code || '').replace(/[\s-]/g, '');
  if (/^\d{6}$/.test(c)) return totpVerifyCode(u.totp_secret, c);
  let list = []; try { list = JSON.parse(u.backup_codes || '[]'); } catch {}
  const target = sha(c.toUpperCase());
  const i = list.findIndex(h => safeEq(h, target));
  if (i < 0) return false;
  list.splice(i, 1); // usage unique
  db.prepare('UPDATE users SET backup_codes=? WHERE id=?').run(JSON.stringify(list), u.id);
  return true;
}
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const DISPOSABLE_MAIL_DOMAINS = ['mailinator.com', 'guerrillamail.com', 'guerrillamailbox.com', 'temp-mail.org', 'temp-mail.io', '10minutemail.com', 'yopmail.com', 'throwaway.email', 'trashmail.com', 'fakeinbox.com', 'mintemail.com', 'maildrop.cc'];
const eur = (c) => (c / 100).toFixed(2).replace('.', ',') + ' €';
const getSetting = (k, d) => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : d; };
const setSetting = (k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
const notify = (userId, title, body) => db.prepare('INSERT INTO notifications(user_id,title,body,created_at) VALUES(?,?,?,?)').run(userId, title, body, now());
/* Journal chaîné : chaque entrée contient l'empreinte SHA-256 de la précédente,
   toute falsification casse la vérification (POST /api/admin/audit/verify). */
const audit = (adminId, action, detail) => {
  const ts = now();
  const prevRow = db.prepare('SELECT entry_hash FROM audit_logs ORDER BY id DESC LIMIT 1').get();
  const hash = sha(((prevRow && prevRow.entry_hash) || 'GENESIS') + '|' + adminId + '|' + action + '|' + detail + '|' + ts);
  db.prepare('INSERT INTO audit_logs(admin_id,action,detail,created_at,entry_hash) VALUES(?,?,?,?,?)').run(adminId, action, detail, ts, hash);
};

/* ---------------- Envoi d'email réel ----------------
   Deux modes réels, aucun secours fictif :
   1) MAIL_WEBHOOK_URL : POST JSON {from,to,subject,text} vers votre relais/proxy email.
   2) SMTP_HOST (+ SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM) : SMTP direct, TLS implicite (465) ou STARTTLS.
   Si rien n'est configuré, sendMail retourne false et l'utilisateur en est informé honnêtement. */
const APP_BASE = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
function smtpReader(sock) {
  let buf = ''; const lines = []; const waiters = [];
  function onData(d) {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { lines.push(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
    while (waiters.length && lines.length) waiters.shift()(lines.splice(0, lines.length));
  }
  sock.on('data', onData);
  return {
    sock,
    detach() { sock.off('data', onData); },
    nextReply() {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Délai SMTP dépassé')), 20000);
        const check = (chunk) => {
          const last = chunk[chunk.length - 1] || '';
          if (/^\d{3} /.test(last) || /^\d{3}$/.test(last)) { clearTimeout(timer); resolve({ code: +last.slice(0, 3), lines: chunk }); }
          else readMore();
        };
        const readMore = () => { if (lines.length) check(lines.splice(0, lines.length)); else waiters.push((c) => { clearTimeout(timer); check(c); }); };
        readMore();
      });
    }
  };
}
async function sendMailSMTP(to, subject, text) {
  const host = process.env.SMTP_HOST, port = +(process.env.SMTP_PORT || 587);
  const from = process.env.MAIL_FROM || process.env.SMTP_FROM || ('no-reply@' + host);
  const secure = port === 465;
  let sock = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
  let rd = smtpReader(sock);
  const ask = async (cmd, expect) => {
    if (cmd) sock.write(cmd + '\r\n');
    const r = await rd.nextReply();
    if (![].concat(expect).includes(r.code)) throw new Error('SMTP: réponse inattendue ' + r.code + ' après ' + (cmd || 'connexion').slice(0, 40));
    return r;
  };
  try {
    if (secure) await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
    else await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
    await ask(null, 220);
    let r = await ask('EHLO ravencash.local', 250);
    const caps = r.lines.join(' ');
    if (!secure && /STARTTLS/i.test(caps)) {
      await ask('STARTTLS', 220);
      rd.detach(); sock.pause();
      const tsock = tls.connect({ socket: sock, servername: host });
      await new Promise((res, rej) => { tsock.once('secureConnect', res); tsock.once('error', rej); });
      sock = tsock; rd = smtpReader(sock);
      r = await ask('EHLO ravencash.local', 250);
    }
    if (process.env.SMTP_USER) {
      await ask('AUTH LOGIN', 334);
      await ask(Buffer.from(process.env.SMTP_USER).toString('base64'), 334);
      await ask(Buffer.from(process.env.SMTP_PASS || '').toString('base64'), [235, 503]);
    }
    await ask('MAIL FROM:<' + from + '>', 250);
    await ask('RCPT TO:<' + to + '>', [250, 251]);
    await ask('DATA', 354);
    const body = ('From: ' + from + '\r\nTo: ' + to + '\r\nSubject: ' + subject + '\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n' + text)
      .replace(/^\./gm, '..');
    const rr = await ask(body + '\r\n.', 250);
    sock.write('QUIT\r\n');
    return rr.code === 250;
  } finally { try { sock.destroy(); } catch {} }
}
async function sendMail(to, subject, text) {
  if (process.env.MAIL_WEBHOOK_URL) {
    const r = await fetch(process.env.MAIL_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000), body: JSON.stringify({ from: process.env.MAIL_FROM || 'no-reply@ravencash', to, subject, text }) });
    if (!r.ok) throw new Error('Relais email HTTP ' + r.status);
    return true;
  }
  if (!process.env.SMTP_HOST) return false; // non configuré : jamais d'email fictif
  if (ON_CLOUDFLARE) { console.warn('[RavenCash] SMTP brut indisponible sur Cloudflare Workers : configure MAIL_WEBHOOK_URL (relais HTTP).'); return false; }
  return sendMailSMTP(to, subject, text);
}

function ledger(userId, kind, amount, desc, ref = '') {
  const u = db.prepare('SELECT balance_cents FROM users WHERE id=?').get(userId);
  const after = u.balance_cents + amount;
  db.prepare('UPDATE users SET balance_cents=? WHERE id=?').run(after, userId);
  db.prepare('INSERT INTO transactions(user_id,kind,amount_cents,balance_after,description,ref,created_at) VALUES(?,?,?,?,?,?,?)').run(userId, kind, amount, after, desc, ref, now());
  return after;
}
function ageOf(dob) {
  if (!dob || !/^\d{4}-\d{2}-\d{2}$/.test(String(dob))) return -1;
  const d = new Date(String(dob) + 'T00:00:00'), t = new Date();
  if (isNaN(d.getTime())) return -1;
  let a = t.getFullYear() - d.getFullYear();
  if (t < new Date(t.getFullYear(), d.getMonth(), d.getDate())) a--;
  return a;
}
const str = (v, max = 10000) => (v === null || v === undefined ? '' : String(v)).slice(0, max);
function clientIp(req) {
  let ip = '';
  if (TRUST_PROXY) ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (!ip) ip = req.socket.remoteAddress || '';
  return ip.replace(/^::ffff:/, '');
}
function isHttpsReq(req) {
  if (req && TRUST_PROXY && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') return true;
  return (typeof APP_BASE === 'string' && APP_BASE.startsWith('https://'));
}
function validHttpUrl(u) {
  if (!u) return true;
  try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:'; } catch { return false; }
}
function isPrivateIp(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.local') || h === '::1' || h === '::') return true;
  if (net.isIP(h) === 4) {
    const o = h.split('.').map(Number);
    return o[0] === 10 || o[0] === 127 || o[0] === 0 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31)
      || (o[0] === 192 && o[1] === 168) || (o[0] === 169 && o[1] === 254) || (o[0] === 100 && o[1] >= 64 && o[1] <= 127)
      || (o[0] === 198 && (o[1] === 18 || o[1] === 19)) || o[0] >= 224;
  }
  if (net.isIP(h) === 6) {
    if (/^(fe[89ab]|fc|fd)/.test(h)) return true;
    const m = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); if (m) return isPrivateIp(m[1]);
  }
  return false;
}
/* Synchro fournisseur : jamais d'URL privée/loopback (anti-SSRF vers l'infrastructure interne).
   Risque résiduel accepté et documenté : un nom public résolu en IP privée (DNS rebinding),
   les URL étant configurées par un administrateur de confiance. */
async function assertPublicSyncUrl(u) {
  let x; try { x = new URL(u); } catch { throw new Error('URL API invalide.'); }
  if (x.protocol !== 'http:' && x.protocol !== 'https:') throw new Error('URL API invalide (http/https requis).');
  if (isPrivateIp(x.hostname)) throw new Error('URL API refusée : adresse privée/loopback interdite.');
  if (!net.isIP(x.hostname)) {
    let addrs = [];
    try { addrs = await dns.promises.lookup(x.hostname, { all: true }); } catch { throw new Error('URL API refusée : résolution DNS impossible.'); }
    if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw new Error('URL API refusée : adresse privée/loopback interdite.');
  }
}

function mailConfigured() { return ON_CLOUDFLARE ? !!process.env.MAIL_WEBHOOK_URL : !!(process.env.SMTP_HOST || process.env.MAIL_WEBHOOK_URL); }
async function sendVerifyMail(u) {
  if (!u || u.email_verified) return false;
  const t = uid(24);
  db.prepare('UPDATE users SET verify_token=?, verify_sent_at=?, verify_expires=? WHERE id=?').run(sha(t), now(), now() + 48 * 3600e3, u.id);
  try { return await sendMail(u.email, 'Vérifiez votre email RavenCash',
    'Bonjour,\r\n\r\nConfirmez votre adresse email pour activer les récompenses RavenCash :\r\n' + APP_BASE + '/#/verify/' + t + '\r\n\r\nSi vous n’êtes pas à l’origine de cette inscription, ignorez cet email.'); }
  catch (e) { console.error('[RavenCash] Échec envoi email de vérification:', e.message); return false; }
}
/* Bot de vérification email : renvoie automatiquement le lien aux comptes non vérifiés
   (inscrits depuis plus d'1 h, dernier envoi il y a plus de 24 h, compte de moins de 7 jours).
   Ne fait rien tant que la messagerie du serveur n'est pas configurée. */
async function verifyBot() {
  try {
    if (!mailConfigured()) return;
    const t = now();
    const rows = db.prepare("SELECT * FROM users WHERE email_verified=0 AND status='active' AND created_at < ? AND created_at > ? AND (verify_sent_at IS NULL OR verify_sent_at=0 OR verify_sent_at < ?) LIMIT 50").all(t - 3600e3, t - 7 * 86400e3, t - 86400e3);
    for (const u of rows) await sendVerifyMail(u);
  } catch (e) { console.error('[RavenCash] Bot vérification email:', e.message); }
}

/* Parrainage : bonus filleul + bonus parrain, une seule fois par filleul, uniquement
   après sa première mission VALIDÉE (jamais à la simple inscription).
   Protégé par la trésorerie (différé si insuffisante, réessayé à la validation suivante)
   et anti-fraude : même appareil que le parrain = aucun bonus. */
function maybeReferralRewards(filleulId) {
  const filleul = db.prepare('SELECT * FROM users WHERE id=?').get(filleulId);
  if (!filleul || !filleul.referred_by) return;
  const parrain = db.prepare('SELECT * FROM users WHERE id=?').get(filleul.referred_by);
  if (!parrain || parrain.id === filleul.id || parrain.status !== 'active') return;
  if (filleul.device_id && parrain.device_id && filleul.device_id === parrain.device_id) return;
  const ref = 'ref:' + filleul.id;
  const pay = (uid2, amt, kind, desc) => {
    amt = Math.max(0, Math.round(+amt || 0));
    if (!amt) return;
    if (db.prepare('SELECT id FROM transactions WHERE user_id=? AND kind=? AND ref=?').get(uid2, kind, ref)) return;
    const treasury = Math.round(+getSetting('treasury_cents', 0) || 0);
    if (treasury < amt) return; // différé : réessayé à la prochaine mission validée du filleul
    setSetting('treasury_cents', treasury - amt);
    db.prepare('UPDATE users SET bonus_total_cents=bonus_total_cents+? WHERE id=?').run(amt, uid2);
    ledger(uid2, kind, amt, desc, ref);
    notify(uid2, 'Bonus parrainage', `+${eur(amt)} crédités sur votre portefeuille (parrainage).`);
  };
  pay(filleul.id, getSetting('referral_filleul_cents', 50), 'referral_filleul', 'Bonus de bienvenue parrainage (première mission validée)');
  pay(parrain.id, getSetting('referral_parrain_cents', 50), 'referral_parrain', 'Bonus parrainage — première mission validée de ' + filleul.name);
}

/* Validation d'une mission : l'utilisatrice ne reçoit AUCUN euro — seulement
   des POINTS, comptés pour le classement hebdo/mensuel, le palier et l'objectif
   collectif (calculés depuis les conversions validées). Le revenu du partenaire
   entre intégralement dans la trésorerie : c'est elle qui finance les prix du
   classement. L'euro n'arrive sur le portefeuille que via les bonus de
   classement, les prix collectifs, le palier et le parrainage. */
function validateConversion(conv, revenueCents) {
  revenueCents = Math.max(0, Math.round(+revenueCents || 0));
  if (getSetting('require_verified', '0') === '1') {
    const uu = db.prepare('SELECT email_verified FROM users WHERE id=?').get(conv.user_id);
    if (uu && !uu.email_verified) {
      db.prepare("UPDATE conversions SET revenue_cents=?, note='EN_ATTENTE_VERIFICATION_EMAIL' WHERE id=?").run(revenueCents, conv.id);
      if (conv.note !== 'EN_ATTENTE_VERIFICATION_EMAIL')
        notify(conv.user_id, 'Mission en attente de vérification', 'Ta mission est validée par le partenaire, mais ton email n’est pas encore vérifié : tes points seront débloqués automatiquement dès la vérification de ton email.');
      return { ok: false, reason: 'email_not_verified' };
    }
  }
  setSetting('treasury_cents', parseInt(getSetting('treasury_cents', '0'), 10) + revenueCents);
  setSetting('revenue_total_cents', parseInt(getSetting('revenue_total_cents', '0'), 10) + revenueCents);
  db.prepare("UPDATE conversions SET status='validated', revenue_cents=?, validated_at=?, note='' WHERE id=?").run(revenueCents, now(), conv.id);
  notify(conv.user_id, 'Mission validée', `+${(conv.points || 0).toLocaleString('fr-FR')} pts pour ta mission validée ! Ils comptent pour le classement et l'objectif collectif — les meilleurs peuvent recevoir un don via le classement.`);
  maybeReferralRewards(conv.user_id);
  try {
    const goal = Math.max(0, Math.round(+getSetting('collective_goal_points', 550000) || 0));
    if (goal > 0) {
      const start = periodStart('monthly');
      const tot = db.prepare(`SELECT COALESCE(SUM(c.points),0) p FROM conversions c JOIN users u ON u.id=c.user_id WHERE c.status='validated' AND c.validated_at>=? AND u.status='active'`).get(start).p;
      if (tot >= goal && tot - (conv.points || 0) < goal) {
        for (const p of db.prepare(`SELECT DISTINCT c.user_id FROM conversions c JOIN users u ON u.id=c.user_id WHERE c.status='validated' AND c.validated_at>=? AND u.status='active'`).all(start))
          notify(p.user_id, 'Objectif collectif atteint !', 'La communauté a atteint l’objectif de points du classement collectif mensuel. Dès que le budget est intégralement financé, le classement est débloqué.');
      }
    }
  } catch {}
  return { ok: true };
}
/* Dès que l'email est vérifié, les missions validées mais bloquées comptent leurs points. */
function releaseHeldConversions(userId) {
  try {
    const rows = db.prepare("SELECT * FROM conversions WHERE user_id=? AND status='pending' AND note='EN_ATTENTE_VERIFICATION_EMAIL'").all(userId);
    for (const c of rows) validateConversion(c, c.revenue_cents || 0);
  } catch (e) { console.error('[RavenCash] Déblocage missions après vérification:', e.message); }
}

/* ---------------- Initialisation (aucune donnée inventée) ----------------
   - Paramètres par défaut à 0 : aucun argent fictif, aucun bonus promis non financé.
   - Catégories de missions par défaut : structure du site, modifiable par l'admin.
   - Administrateur créé UNIQUEMENT si ADMIN_EMAIL + ADMIN_PASSWORD sont définis
     dans l'environnement et qu'aucun administrateur n'existe encore. */
function seed() {
  const defaults = { withdraw_min_cents: 500, withdraw_methods: 'PayPal,Virement bancaire', treasury_cents: 0, revenue_total_cents: 0,
    bonus_weekly_1: 0, bonus_weekly_2: 0, bonus_weekly_3: 0, bonus_monthly_1: 0, bonus_monthly_2: 0, bonus_monthly_3: 0, require_verified: 1, palier_points: 550000, palier_reward_cents: 0,
    collective_goal_points: 550000, collective_budget_cents: 580000, collective_escrow_cents: 0,
    referral_filleul_cents: 50, referral_parrain_cents: 50 };
  for (const [k, v] of Object.entries(defaults)) if (getSetting(k, null) === null) setSetting(k, v);
  if (db.prepare('SELECT COUNT(*) c FROM categories').get().c === 0) {
    const cats = [
      ['videos', 'Vidéos publicitaires', ''], ['sondages', 'Sondages rémunérés', ''],
      ['jeux', 'Jeux & applications', ''], ['visites', 'Visites de sites', ''], ['offres', 'Offres partenaires', '']];
    cats.forEach((c, i) => db.prepare('INSERT INTO categories(slug,name,icon,sort) VALUES(?,?,?,?)').run(c[0], c[1], c[2], i));
  }
  const hasAdmin = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin'").get().c > 0;
  if (!hasAdmin && process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const seedPwErr = passwordPolicyError(process.env.ADMIN_PASSWORD, process.env.ADMIN_EMAIL);
    if (seedPwErr && process.env.NODE_ENV === 'production') {
      console.error('[RavenCash] Production : ADMIN_PASSWORD faible (' + seedPwErr + ') — administrateur initial NON créé. Choisis un mot de passe plus fort puis redémarre.');
    } else {
      if (seedPwErr) console.log('[RavenCash] Attention : ADMIN_PASSWORD faible (' + seedPwErr + ') — choisis un mot de passe plus fort.');
      db.prepare('INSERT INTO users(email,password_hash,name,dob,role,email_verified,created_at) VALUES(?,?,?,?,?,1,?)')
        .run(process.env.ADMIN_EMAIL.toLowerCase(), hashPw(process.env.ADMIN_PASSWORD), process.env.ADMIN_NAME || 'Administrateur RavenCash', process.env.ADMIN_DOB || '', 'admin', now());
      console.log('[RavenCash] Administrateur créé depuis ADMIN_EMAIL / ADMIN_PASSWORD.');
    }
  }
  // Sinon : le premier compte inscrit deviendra automatiquement administrateur (voir /register).
}
// (Réglages par défaut des bases existantes : voir initDatabase(), appelée au démarrage.)


/* Synchronisation des offres d'un fournisseur API : JSON attendu = tableau (ou {offers:[...]})
   d'objets {id, title, description?, reward_cents|payout (en centimes ou €), duration?, conditions?, url?, category?}. */
async function syncProviderOffers(prov) {
  if (!prov.api_url) throw new Error('Aucune URL API configurée pour ce fournisseur.');
  await assertPublicSyncUrl(prov.api_url);
  const res = await fetch(prov.api_url, { headers: { Accept: 'application/json', ...(prov.api_key ? { Authorization: 'Bearer ' + prov.api_key } : {}) }, signal: AbortSignal.timeout(20000), redirect: 'manual' });
  if (res.status >= 300 && res.status < 400) throw new Error('Redirection refusée (protection SSRF).');
  if (!res.ok) throw new Error('API du fournisseur : HTTP ' + res.status);
  const rawText = await res.text();
  if (rawText.length > 5e6) throw new Error('Réponse du fournisseur trop volumineuse (5 Mo max).');
  let data; try { data = JSON.parse(rawText); } catch { throw new Error('Réponse du fournisseur illisible (JSON invalide).'); }
  const list = Array.isArray(data) ? data : ((data && (data.offers || data.data || data.results)) || []);
  const offers = (Array.isArray(list) ? list : []).slice(0, 5000);
  const catBySlug = (slug) => db.prepare('SELECT id FROM categories WHERE slug=?').get(slug || '');
  let count = 0;
  for (const o of offers) {
    const extId = String(o.id || o.external_id || o.offer_id || '');
    if (!extId || !o.title) continue;
    const reward = Math.max(0, Math.round(o.reward_cents ?? o.payout_cents ?? ((o.payout_eur ?? o.reward_eur ?? o.payout ?? o.reward ?? 0) * 100)));
    if (!reward) continue;
    const offerUrl = str(o.url || o.external_url || '', 2000); if (!validHttpUrl(offerUrl)) continue;
    const cat = catBySlug(o.category) || catBySlug(prov.kind) || catBySlug('offres') || db.prepare('SELECT id FROM categories ORDER BY sort LIMIT 1').get();
    if (!cat) continue;
    const existing = db.prepare('SELECT id FROM missions WHERE provider_id=? AND external_id=?').get(prov.id, extId);
    if (existing) db.prepare('UPDATE missions SET title=?, description=?, reward_cents=?, points=?, conditions=?, duration=?, external_url=?, category_id=?, enabled=1 WHERE id=?')
      .run(str(o.title,160), str(o.description,2000), reward, reward, str(o.conditions,1000), str(o.duration,80), offerUrl, cat.id, existing.id);
    else db.prepare('INSERT INTO missions(provider_id,category_id,title,description,reward_cents,points,conditions,duration,external_url,external_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(prov.id, cat.id, str(o.title,160), str(o.description,2000), reward, reward, str(o.conditions,1000), str(o.duration,80), offerUrl, extId, now());
    count++;
  }
  return count;
}

/* ---------------- HTTP helpers ---------------- */
const rate = new Map();
function rateLimited(key, max, windowMs) {
  const t = now(); const a = (rate.get(key) || []).filter(x => t - x < windowMs); a.push(t); rate.set(key, a);
  if (rate.size > 5000) for (const [k, v] of rate) if (!v.length || t - v[v.length - 1] > windowMs) rate.delete(k);
  return a.length > max;
}
/* Verrouillage PAR COMPTE en base (résiste aux redémarrages du serveur) : protège aussi
   contre la force brute distribuée que la limite par IP seule ne voit pas. */
function loginIsLocked(u) { return !!(u && u.login_locked_until && u.login_locked_until > now()); }
function loginRecordFailure(u) {
  if (!u) return;
  const t = now(); let count = u.login_fail_count || 0, first = u.login_fail_first || 0, locked = 0;
  if (!first || t - first > 900e3) { count = 0; first = t; }
  count++;
  if (count >= 6) { locked = t + 900e3; count = 0; first = locked; }
  db.prepare('UPDATE users SET login_fail_count=?, login_fail_first=?, login_locked_until=? WHERE id=?').run(count, first, locked, u.id);
}
function loginResetFailures(u) { if (u && (u.login_fail_count || u.login_locked_until)) db.prepare('UPDATE users SET login_fail_count=0, login_fail_first=0, login_locked_until=0 WHERE id=?').run(u.id); }
function readBody(req) {
  return new Promise((res, rej) => {
    let d = '', tooBig = false;
    req.on('data', c => { if (tooBig) return; d += c; if (d.length > 1e6) { tooBig = true; d = ''; } });
    req.on('end', () => {
      if (tooBig) { const e = new Error('Corps de requête trop volumineux.'); e.code = 'PAYLOAD_TOO_LARGE'; return rej(e); }
      try { const v = d ? JSON.parse(d) : {}; const o = (v && typeof v === 'object' && !Array.isArray(v)) ? v : {}; delete o.__proto__; delete o.constructor; delete o.prototype; res(o); } catch {
        try { if (d && String(req.headers['content-type'] || '').includes('application/x-www-form-urlencoded')) { const o = {}; for (const [k, v] of new URLSearchParams(d)) { if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue; o[k] = v; } return res(o); } } catch {}
        res({});
      }
    });
    req.on('error', rej);
  });
}
/* En-têtes de sécurité appliqués à toutes les réponses (pages, API, fichiers).
   Pas de X-Frame-Options restrictif : le mur d'offres partenaire est intégré en iframe. */
function securityHeaders(req) {
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src https: http:; font-src 'self' data:; base-uri 'self'; form-action 'self'; object-src 'none'" + (process.env.APP_URL ? "; frame-ancestors 'self'" : ''),
  };
  if (isHttpsReq(req)) h['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  return h;
}
function sendJson(res, code, obj, req) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...securityHeaders(req) }); res.end(JSON.stringify(obj)); }
function reqToken(req) {
  // Bearer, en-tête de secours (navigateurs mobiles intégrés), ou cookie de session
  const auth = (req.headers.authorization || '').match(/^Bearer ([a-f0-9]+)$/i);
  if (auth) return auth[1];
  const h = (req.headers['x-session-token'] || '').match(/^([a-f0-9]+)$/i);
  if (h) return h[1];
  const c = (req.headers.cookie || '').match(/tc_session=([a-f0-9]+)/);
  return c ? c[1] : null;
}
function cookieUser(req) {
  const tok = reqToken(req); if (!tok) return null;
  const s = db.prepare('SELECT user_id, expires FROM sessions WHERE token_hash=?').get(sha(tok));
  if (!s) return null;
  if (s.expires < now()) { db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(tok)); return null; }
  return db.prepare('SELECT * FROM users WHERE id=?').get(s.user_id) || null;
}
function sessionCookie(req, tok, maxAge) {
  return `tc_session=${tok}; HttpOnly; Path=/; Max-Age=${maxAge}; SameSite=Lax${isHttpsReq(req) ? '; Secure' : ''}`;
}
function makeSession(res, userId, req, days = 30) {
  const tok = uid(32);
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires) VALUES(?,?,?)').run(sha(tok), userId, now() + days * 86400e3);
  res.setHeader('Set-Cookie', sessionCookie(req, tok, days * 86400));
  return tok;
}
function clearSessionCookie(res, req) { res.setHeader('Set-Cookie', sessionCookie(req, '', 0)); }
/* Empreinte factice pour égaliser le temps de réponse quand l'email n'existe pas. */
let _dummyHash = null;
const dummyHash = () => (_dummyHash ??= hashPw('ravencash-temps-constant')); // paresseux : aucun hasard au chargement du module (Workers)
const pubUser = (u) => u && ({ id: u.id, email: u.email, name: u.name, dob: u.dob, age: Math.max(0, ageOf(u.dob)), role: u.role, status: u.status, email_verified: !!u.email_verified,
  balance_cents: u.balance_cents, pending_cents: u.pending_cents, total_earned_cents: (u.total_earned_cents || 0) + (u.bonus_total_cents || 0), bonus_total_cents: u.bonus_total_cents, flagged: u.flagged,
  referral_code: u.referral_code || '', referred_by: u.referred_by || 0, provider: u.provider || '', totp_enabled: !!u.totp_enabled, terms_version: u.terms_version || '', terms_accepted_at: u.terms_accepted_at || 0 });
const applyMacros = (url, uid, ext) => (url || '').replaceAll('{user_id}', String(uid)).replaceAll('{subid}', String(uid)).replaceAll('{external_id}', String(ext || '')).replaceAll('{click_id}', String(ext || ''));
const totalPoints = (uid) => db.prepare("SELECT COALESCE(SUM(points),0) p FROM conversions WHERE user_id=? AND status='validated'").get(uid).p;
function palierInfo(userId) {
  const threshold = +getSetting('palier_points', 550000), reward = +getSetting('palier_reward_cents', 0);
  const points = userId ? totalPoints(userId) : 0;
  const claim = userId ? db.prepare('SELECT * FROM palier_claims WHERE user_id=?').get(userId) : null;
  return { palier_points: threshold, points, progress_pct: threshold > 0 ? Math.min(100, Math.floor(points / threshold * 100)) : 0,
    remaining: Math.max(0, threshold - points), claimed: !!claim, claimed_at: claim ? claim.created_at : null, can_claim: !!userId && points >= threshold && !claim && reward > 0 };
}
function periodStart(type) { const d = new Date(); if (type === 'monthly') return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime(); }
function leaderboard(type) {
  const start = periodStart(type);
  const rows = db.prepare(`SELECT u.id, u.name, SUM(c.points) pts FROM conversions c JOIN users u ON u.id=c.user_id
    WHERE c.status='validated' AND c.validated_at>=? AND u.status='active' GROUP BY u.id ORDER BY pts DESC, u.id ASC LIMIT 50`).all(start);
  return rows.map((r, i) => ({ rank: i + 1, user_id: r.id, name: r.name, points: r.pts }));
}
function myLeaderboardRank(userId, type) {
  const start = periodStart(type);
  const me = db.prepare(`SELECT COALESCE(SUM(points),0) pts FROM conversions WHERE user_id=? AND status='validated' AND validated_at>=?`).get(userId, start);
  if (!me || !me.pts) return null;
  const better = db.prepare(`SELECT COUNT(*) c FROM (SELECT c.user_id FROM conversions c JOIN users u ON u.id=c.user_id WHERE c.status='validated' AND c.validated_at>=? AND u.status='active' GROUP BY c.user_id HAVING SUM(c.points) > ?)`).get(start, me.pts).c;
  return { rank: better + 1, points: me.pts, user_id: userId };
}
/* ---------------- Connexion sociale (OAuth2) : Google / Discord ---------------- */
const OAUTH_STATE = new Map();
function oauthConfigured(pr) {
  if (pr === 'google') return !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
  if (pr === 'discord') return !!(process.env.DISCORD_CLIENT_ID && process.env.DISCORD_CLIENT_SECRET);
  return false;
}
function oauthRedirectUri(req, pr) {
  // APP_URL (domaine officiel déclaré chez le prestataire) sinon dérivé de la requête,
  // en tenant compte du proxy HTTPS (x-forwarded-proto / x-forwarded-host de l'hébergeur).
  let base = process.env.APP_URL ? APP_BASE : '';
  if (!base) {
    let proto = isHttpsReq(req) ? 'https' : 'http';
    const xf = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (xf === 'https' || xf === 'http') proto = xf;
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
    base = `${proto}://${host}`;
  }
  return `${base}/api/auth/oauth/callback/${pr}`;
}
function oauthRedirect(res, req, location) { res.writeHead(302, { Location: location, ...securityHeaders(req) }); res.end(); }
function oauthError(res, req, code) { oauthRedirect(res, req, `/?oauth_error=${code}#/connexion`); }
async function oauthProfile(pr, code, redirectUri, params) {
  const form = new URLSearchParams();
  let tokenUrl;
  if (pr === 'google') { tokenUrl = 'https://oauth2.googleapis.com/token'; form.set('client_id', process.env.GOOGLE_CLIENT_ID); form.set('client_secret', process.env.GOOGLE_CLIENT_SECRET); }
  else if (pr === 'discord') { tokenUrl = 'https://discord.com/api/oauth2/token'; form.set('client_id', process.env.DISCORD_CLIENT_ID); form.set('client_secret', process.env.DISCORD_CLIENT_SECRET); }
  form.set('code', code); form.set('grant_type', 'authorization_code'); form.set('redirect_uri', redirectUri);
  const tr = await fetch(tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: form.toString(), signal: AbortSignal.timeout(15000) });
  const tj = await tr.json().catch(() => ({}));
  if (!tr.ok || !tj.access_token) throw new Error('token exchange failed');
  const infoUrl = pr === 'google' ? 'https://openidconnect.googleapis.com/v1/userinfo' : 'https://discord.com/api/users/@me';
  const ur = await fetch(infoUrl, { headers: { Authorization: 'Bearer ' + tj.access_token, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  const uj = await ur.json().catch(() => ({}));
  if (!ur.ok) throw new Error('userinfo failed');
  if (pr === 'google') return { sub: String(uj.sub), email: (uj.email || '').toLowerCase(), emailVerified: uj.email_verified === true, name: uj.name || '' };
  return { sub: String(uj.id), email: (uj.email || '').toLowerCase(), emailVerified: uj.verified === true, name: uj.global_name || uj.username || '' };
}
const LEGAL_VERSION = '24 décembre 2026'; /* version des textes légaux acceptés à l'inscription (preuve datée conservée en base) */
function legalStatus() {
  const required = [['legal_editor', 'éditeur'], ['legal_address', 'adresse'], ['legal_email', 'email légal'], ['legal_host', 'hébergeur']];
  const missing = [];
  for (const [key, label] of required) {
    const v = getSetting(key, '').trim();
    if (key === 'legal_email' ? !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) : !v) missing.push({ key, label });
  }
  return { complete: !missing.length, missing };
}
function termsCurrent(u) { return !!u && u.terms_version === LEGAL_VERSION && !!u.terms_accepted_at; }
function publicSettings() {
  return { withdraw_min_cents: +getSetting('withdraw_min_cents', 500), withdraw_methods: getSetting('withdraw_methods', 'PayPal,Virement bancaire').split(',').map(s => s.trim()).filter(Boolean),
    bonus_weekly: [1, 2, 3].map(i => +getSetting('bonus_weekly_' + i, 0)), bonus_monthly: [1, 2, 3].map(i => +getSetting('bonus_monthly_' + i, 0)), require_verified: getSetting('require_verified', '0') === '1', mail_configured: mailConfigured(), palier_points: +getSetting('palier_points', 550000),
    oauth: { google: oauthConfigured('google'), discord: oauthConfigured('discord') },
    legal_version: LEGAL_VERSION,
    legal_editor: getSetting('legal_editor', ''), legal_address: getSetting('legal_address', ''), legal_email: getSetting('legal_email', ''), legal_siret: getSetting('legal_siret', ''), legal_host: getSetting('legal_host', '') };
}

/* ---------------- Classement collectif mensuel ----------------
   Objectif : 550 000 points collectés par la communauté pendant le mois
   (somme des points des offres validées). Le classement (1 000 places
   récompensées, budget 5 800 €) ne se débloque que si l'objectif est atteint
   ET que le budget est intégralement séquestré depuis la trésorerie.
   Conversion de référence affichée : 55 points = 1 €. */
const COLLECTIVE_TIERS = [
  { from: 1, to: 1, amount_cents: 100000 },
  { from: 2, to: 10, amount_cents: 10000 },
  { from: 11, to: 50, amount_cents: 2000 },
  { from: 51, to: 100, amount_cents: 1000 },
  { from: 101, to: 500, amount_cents: 400 },
  { from: 501, to: 1000, amount_cents: 200 },
];
const collectiveBudgetTotal = () => COLLECTIVE_TIERS.reduce((t, x) => t + (x.to - x.from + 1) * x.amount_cents, 0);
function rewardForRank(rank) {
  for (const t of COLLECTIVE_TIERS) if (rank >= t.from && rank <= t.to) return t.amount_cents;
  return 0;
}
function collectiveInfo(userId) {
  const goal = Math.max(0, Math.round(+getSetting('collective_goal_points', 550000) || 0));
  const budget = Math.max(0, Math.round(+getSetting('collective_budget_cents', 580000) || 0));
  const escrow = Math.max(0, Math.round(+getSetting('collective_escrow_cents', 0) || 0));
  const start = periodStart('monthly');
  const agg = db.prepare(`SELECT COALESCE(SUM(c.points),0) pts, COUNT(DISTINCT c.user_id) participants FROM conversions c JOIN users u ON u.id=c.user_id
    WHERE c.status='validated' AND c.validated_at>=? AND u.status='active'`).get(start);
  const points = agg.pts || 0;
  const funded = budget > 0 && (escrow >= budget || getSetting('collective_funded_period', '') === String(start));
  const goalReached = goal > 0 && points >= goal;
  let rows = [];
  if (funded && goalReached) {
    const all = db.prepare(`SELECT u.id, u.name, SUM(c.points) pts FROM conversions c JOIN users u ON u.id=c.user_id
      WHERE c.status='validated' AND c.validated_at>=? AND u.status='active' GROUP BY u.id ORDER BY pts DESC, u.id ASC LIMIT 1000`).all(start);
    rows = all.map((r, i) => ({ rank: i + 1, user_id: r.id, name: r.name, points: r.pts, reward_cents: rewardForRank(i + 1) }));
  }
  let mine = null;
  if (userId) {
    const m = myLeaderboardRank(userId, 'monthly');
    if (m) mine = { ...m, reward_cents: rewardForRank(m.rank) };
  }
  return { period_start: start, goal_points: goal, points, pct: goal > 0 ? Math.min(100, Math.floor(points / goal * 100)) : 0,
    remaining: Math.max(0, goal - points), participants: agg.participants || 0, budget_cents: budget,
    funded, goal_reached: goalReached, unlocked: funded && goalReached, tiers: COLLECTIVE_TIERS, mine, rows };
}

/* Vue publique du collectif : jamais le montant du budget total (visible seulement en admin). */
function collectivePublic(userId) { const c = collectiveInfo(userId); const { budget_cents, ...rest } = c; return rest; }

/* ---------------- API ---------------- */
async function api(req, res, url) {
  const sj = (code, obj) => sendJson(res, code, obj, req);
  const P = url.pathname, M = req.method;
  const body = M === 'POST' ? await readBody(req) : {};
  const ip = clientIp(req);
  const user = cookieUser(req);
  /* CSRF : tout POST — y compris login/inscription — exige l'en-tête applicatif X-Takecash.
     Un site tiers ne peut pas l'ajouter sans déclencher un pré-vol CORS (absent ici). */
  if (M === 'POST' && !P.startsWith('/api/postback/') && req.headers['x-takecash'] !== '1')
    return sj(403, { error: 'Requête refusée (protection CSRF).' });

  if (P === '/api/public' && M === 'GET') {
    return sj(200, {
      categories: db.prepare('SELECT * FROM categories WHERE enabled=1 ORDER BY sort').all().map(c => ({ ...c, missions: db.prepare(`SELECT m.*, p.name provider_name, p.slug provider_slug FROM missions m JOIN providers p ON p.id=m.provider_id WHERE m.category_id=? AND m.enabled=1 AND p.enabled=1 ORDER BY m.reward_cents DESC`).all(c.id) })),
      providers: db.prepare('SELECT slug,name,kind,description,integration_type,wall_url FROM providers WHERE enabled=1').all(),
      settings: publicSettings(), collective: collectivePublic(user ? user.id : null), leaderboard_weekly: leaderboard('weekly').slice(0, 10) });
  }
  if (P === '/api/collective' && M === 'GET') {
    return sj(200, collectivePublic(user ? user.id : null));
  }
  if (P === '/api/leaderboard' && M === 'GET') {
    const type = url.searchParams.get('type') === 'monthly' ? 'monthly' : 'weekly';
    const rows = leaderboard(type);
    const mine = user ? (rows.find(r => r.user_id === user.id) || myLeaderboardRank(user.id, type)) : null;
    return sj(200, { type, rows, mine, palier: palierInfo(user ? user.id : null), settings: publicSettings(), period_start: periodStart(type) });
  }
  if (P === '/api/auth/register' && M === 'POST') {
    if (rateLimited('reg:' + ip, 5, 3600e3)) return sj(429, { error: 'Trop de tentatives. Réessayez plus tard.' });
    const email = str(body.email, 254).trim().toLowerCase(), password = str(body.password), name = str(body.name, 60).trim(), dob = str(body.dob, 20), device_id = str(body.device_id, 100);
    if (!body.accept_terms) return sj(400, { error: 'Vous devez accepter les conditions d\u2019utilisation.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sj(400, { error: 'Adresse email invalide.' });
    if (DISPOSABLE_MAIL_DOMAINS.includes((email.split('@')[1] || '').toLowerCase())) return sj(400, { error: 'Les adresses email jetables ne sont pas acceptées : utilise une vraie adresse email.' });
    { const pwErr = passwordPolicyError(password, email); if (pwErr) return sj(400, { error: pwErr }); }
    if (ageOf(dob) < 16) return sj(400, { error: 'RavenCash est réservé aux personnes de 16 ans et plus (conditions des partenaires).' });
    if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) return sj(409, { error: 'Un compte existe déjà avec cet email.' });
    const sameIp = db.prepare('SELECT COUNT(*) c FROM users WHERE signup_ip=?').get(ip).c;
    const sameDevice = device_id ? db.prepare('SELECT COUNT(*) c FROM users WHERE device_id=?').get(device_id).c : 0;
    const flagged = (sameIp >= 3 || sameDevice >= 2) ? 1 : 0;
    const token = uid(20);
    const isFirst = db.prepare('SELECT COUNT(*) c FROM users').get().c === 0;
    const role = isFirst ? 'admin' : 'user';
    const refCode = freshRefCode();
    const refInput = str(body.referral_code || body.ref || body.code, 32).trim().toUpperCase();
    const parrainRow = refInput ? db.prepare('SELECT id FROM users WHERE referral_code=?').get(refInput) : null;
    const id = db.prepare('INSERT INTO users(email,password_hash,name,dob,role,verify_token,verify_expires,signup_ip,device_id,flagged,referral_code,referred_by,created_at,terms_version,terms_accepted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(email, hashPw(password), name || 'Utilisateur', dob, role, sha(token), now() + 48 * 3600e3, ip, device_id, flagged, refCode, parrainRow ? parrainRow.id : 0, now(), LEGAL_VERSION, now()).lastInsertRowid;
    const sessionToken = makeSession(res, id, req);
    notify(id, 'Bienvenue sur RavenCash', 'Vérifiez votre email pour activer les récompenses.');
    let mailSent = false;
    try { mailSent = await sendMail(email, 'Vérifiez votre email RavenCash',
      'Bonjour,\r\n\r\nConfirmez votre adresse email pour activer les récompenses RavenCash :\r\n' + APP_BASE + '/#/verify/' + token + '\r\n\r\nSi vous n\u2019êtes pas à l\u2019origine de cette inscription, ignorez cet email.'); }
    catch (e) { console.error('[RavenCash] Échec envoi email de vérification:', e.message); }
    if (mailSent) db.prepare('UPDATE users SET verify_sent_at=? WHERE id=?').run(now(), id);
    return sj(201, { ok: true, token: sessionToken, mail_sent: mailSent, flagged: !!flagged, is_first_admin: isFirst, user: pubUser(db.prepare('SELECT * FROM users WHERE id=?').get(id)),
      message: isFirst ? 'Compte administrateur créé Vous êtes connecté.' : mailSent ? 'Compte créé Un email de vérification vient de vous être envoyé.' : 'Compte créé Vous êtes connecté, bienvenue !' });
  }
  if (P === '/api/auth/verify' && M === 'POST') {
    const u = db.prepare('SELECT * FROM users WHERE verify_token=?').get(sha(str(body.token, 200)));
    if (!u) return sj(400, { error: 'Lien de vérification invalide ou déjà utilisé.' });
    if (u.verify_expires && u.verify_expires < now()) {
      db.prepare("UPDATE users SET verify_token='', verify_expires=0 WHERE id=?").run(u.id);
      return sj(400, { error: 'Lien expiré : renvoie-toi un email de vérification depuis ton tableau de bord.' });
    }
    db.prepare("UPDATE users SET email_verified=1, verify_token='', verify_expires=0 WHERE id=?").run(u.id);
    releaseHeldConversions(u.id);
    return sj(200, { ok: true });
  }
  if (P === '/api/auth/forgot' && M === 'POST') {
    if (rateLimited('forgot:' + ip, 5, 3600e3)) return sj(429, { error: 'Trop de demandes. Réessayez plus tard.' });
    const u = db.prepare('SELECT * FROM users WHERE email=?').get(str(body.email, 254).trim().toLowerCase());
    if (u) {
      const t = uid(20);
      db.prepare('UPDATE users SET reset_token=?, reset_expires=? WHERE id=?').run(sha(t), now() + 3600e3, u.id);
      try { await sendMail(u.email, 'Réinitialisation de votre mot de passe RavenCash',
        'Bonjour,\r\n\r\nRéinitialisez votre mot de passe RavenCash (lien valable 1 heure) :\r\n' + APP_BASE + '/#/reset/' + t + '\r\n\r\nSi vous n\u2019êtes pas à l\u2019origine de cette demande, ignorez cet email.'); }
      catch (e) { console.error('[RavenCash] Échec envoi email de réinitialisation:', e.message); }
    }
    return sj(200, { ok: true, message: 'Si un compte correspond à cet email, un lien de réinitialisation vient d’y être envoyé (vérifiez aussi vos courriers indésirables).' });
  }
  if (P === '/api/auth/reset' && M === 'POST') {
    const u = db.prepare('SELECT * FROM users WHERE reset_token=? AND reset_expires>?').get(sha(str(body.token, 200)), now());
    if (!u) return sj(400, { error: 'Lien invalide ou expiré.' });
    { const pwErr = passwordPolicyError(str(body.password), u.email); if (pwErr) return sj(400, { error: pwErr }); }
    db.prepare("UPDATE users SET password_hash=?, reset_token='', reset_expires=0 WHERE id=?").run(hashPw(str(body.password)), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id); // toutes les anciennes sessions sont révoquées
    return sj(200, { ok: true });
  }
  if (P === '/api/auth/login' && M === 'POST') {
    if (rateLimited('login:' + ip, 10, 900e3)) return sj(429, { error: 'Trop de tentatives de connexion.' });
    const emailNorm = str(body.email, 254).trim().toLowerCase();
    const u = db.prepare('SELECT * FROM users WHERE email=?').get(emailNorm);
    if (loginIsLocked(u)) { checkPw(str(body.password), dummyHash()); return sj(429, { error: 'Trop de tentatives de connexion. Réessaie plus tard.' }); }
    if (!u) checkPw(str(body.password), dummyHash()); // temps de réponse comparable
    if (!u || !checkPw(str(body.password), u.password_hash)) { loginRecordFailure(u); return sj(401, { error: 'Email ou mot de passe incorrect.' }); }
    loginResetFailures(u);
    if (u.status === 'deleted') return sj(403, { error: 'Ce compte a été supprimé.' });
    if (u.status === 'banned') return sj(403, { error: 'Compte suspendu. Contactez l\u2019assistance.' });
    if (!String(u.password_hash).startsWith('v2$')) db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPw(str(body.password)), u.id); // migration scrypt v2
    if (u.role === 'admin' && u.totp_enabled && u.totp_secret) {
      const code = str(body.totp_code, 40).trim();
      if (!code) return sj(200, { mfa_required: true });
      if (!totpCheck(u, code)) { loginRecordFailure(u); return sj(401, { error: 'Code de vérification invalide.' }); }
    }
    const tok = makeSession(res, u.id, req, body.remember === false ? 1 : 30); // « Se souvenir de moi » : 30 jours, sinon 1 jour
    db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(now(), u.id);
    return sj(200, { ok: true, user: pubUser(u), token: tok });
  }
  if (P === '/api/auth/logout' && M === 'POST') {
    const tok = reqToken(req);
    if (tok) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(tok));
    clearSessionCookie(res, req);
    return sj(200, { ok: true });
  }
  if (P === '/api/me' && M === 'GET') return sj(200, { user: user ? { ...pubUser(user), points: totalPoints(user.id) } : null, settings: publicSettings(), palier: palierInfo(user ? user.id : null) });
  /* Connexion sociale : démarrage (redirection prestataire) puis callback */
  if (P.startsWith('/api/auth/oauth/') && M === 'GET' && !P.includes('/callback/')) {
    const pr = P.split('/').pop();
    if (!['google', 'discord'].includes(pr)) { oauthError(res, req, 'provider'); return; }
    if (!oauthConfigured(pr)) { oauthError(res, req, 'not_configured'); return; }
    if (OAUTH_STATE.size > 200) for (const [k, v] of OAUTH_STATE) if (v.exp < now()) OAUTH_STATE.delete(k);
    const state = uid(24);
    OAUTH_STATE.set(state, { provider: pr, exp: now() + 10 * 60e3 });
    const q = new URLSearchParams({ client_id: pr === 'google' ? process.env.GOOGLE_CLIENT_ID : process.env.DISCORD_CLIENT_ID, redirect_uri: oauthRedirectUri(req, pr), response_type: 'code', state });
    let url;
    if (pr === 'google') { q.set('scope', 'openid email profile'); q.set('prompt', 'select_account'); url = 'https://accounts.google.com/o/oauth2/v2/auth?' + q; }
    else if (pr === 'discord') { q.set('scope', 'identify email'); q.set('prompt', 'consent'); url = 'https://discord.com/oauth2/authorize?' + q; }
    oauthRedirect(res, req, url);
    return;
  }
  const oauthCb = P.match(/^\/api\/auth\/oauth\/callback\/(google|discord)$/);
  if (oauthCb && (M === 'GET' || M === 'POST')) {
    const pr = oauthCb[1];
    const params = M === 'POST' ? body : Object.fromEntries(url.searchParams);
    const st = params.state ? OAUTH_STATE.get(String(params.state)) : null;
    if (params.state) OAUTH_STATE.delete(String(params.state));
    if (!params.code || !st || st.provider !== pr || st.exp < now()) { oauthError(res, req, 'state'); return; }
    try {
      const prof = await oauthProfile(pr, String(params.code), oauthRedirectUri(req, pr), params);
      const email = (prof.email || '').toLowerCase();
      let user2 = db.prepare('SELECT * FROM users WHERE provider=? AND provider_id=?').get(pr, prof.sub);
      if (!user2 && email) {
        const byEmail = db.prepare('SELECT * FROM users WHERE email=?').get(email);
        if (byEmail && prof.emailVerified) { db.prepare('UPDATE users SET provider=?, provider_id=? WHERE id=?').run(pr, prof.sub, byEmail.id); user2 = byEmail; }
        else if (byEmail) { oauthError(res, req, 'account_exists'); return; }
      }
      if (!user2) {
        const finalEmail = email || `${pr}.${prof.sub}@oauth.ravencash`;
        if (db.prepare('SELECT id FROM users WHERE email=?').get(finalEmail)) { oauthError(res, req, 'account_exists'); return; }
        const isFirst = db.prepare('SELECT COUNT(*) c FROM users').get().c === 0;
        const id = db.prepare('INSERT INTO users(email,password_hash,name,dob,role,email_verified,signup_ip,device_id,flagged,referral_code,referred_by,provider,provider_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(finalEmail, hashPw(uid(24)), prof.name || 'Utilisateur', '', isFirst ? 'admin' : 'user', email ? 1 : 0, ip, '', 0, freshRefCode(), 0, pr, prof.sub, now()).lastInsertRowid;
        user2 = db.prepare('SELECT * FROM users WHERE id=?').get(id);
        notify(id, 'Bienvenue sur RavenCash', 'Compte créé avec la connexion ' + pr + ' — bon gain !');
      }
      if (user2.status === 'deleted' || user2.status === 'banned') { oauthError(res, req, 'banned'); return; }
      db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(now(), user2.id);
      const tok = makeSession(res, user2.id, req, 30);
      oauthRedirect(res, req, `/?tc_token=${tok}#/${user2.role === 'admin' ? 'admin' : 'dashboard'}`);
      return;
    } catch (e) {
      console.error('[RavenCash] OAuth ' + pr + ':', e.message);
      oauthError(res, req, 'provider');
      return;
    }
  }
  if (!user) return sj(401, { error: 'Connexion requise.' });
  if (M === 'POST' && req.headers['x-takecash'] !== '1') return sj(403, { error: 'Requête refusée (protection CSRF).' });
  if (user.status === 'banned' || user.status === 'deleted') return sj(403, { error: 'Compte suspendu.' });

  /* Réacceptation versionnée des conditions : un compte créé avant scrap (sans preuve),
     via OAuth, ou sur une ancienne version ne peut ni démarrer une mission, ni réclamer,
     ni demander un retrait, ni administrer tant qu'il n'a pas accepté la version en vigueur.
     L'endpoint d'acceptation complète aussi la date de naissance (16+) si elle manque (OAuth). */
  if (P === '/api/profile/accept-terms' && M === 'POST') {
    if (rateLimited('accept-terms:' + user.id, 10, 3600e3)) return sj(429, { error: 'Trop de demandes. Réessayez plus tard.' });
    if (body.accept_terms !== true) return sj(400, { error: 'Tu dois accepter les conditions d’utilisation et la politique de confidentialité.' });
    let dob = user.dob || '';
    if (!dob) {
      dob = str(body.dob, 20).trim();
      if (ageOf(dob) < 16) return sj(400, { error: 'Date de naissance requise : RavenCash est réservé aux 16 ans et plus.' });
    } else if (ageOf(dob) < 16) return sj(400, { error: 'RavenCash est réservé aux personnes de 16 ans et plus.' });
    db.prepare('UPDATE users SET terms_version=?, terms_accepted_at=?, dob=? WHERE id=?').run(LEGAL_VERSION, now(), dob, user.id);
    return sj(200, { ok: true, legal_version: LEGAL_VERSION, user: pubUser(db.prepare('SELECT * FROM users WHERE id=?').get(user.id)) });
  }
  { const gated = P.startsWith('/api/admin/') || P === '/api/missions/start' || P === '/api/palier/claim' || P === '/api/withdrawals' || (P.startsWith('/api/conversions/') && P.endsWith('/complete'));
    if (gated && !termsCurrent(user)) return sj(428, { error: 'Conditions d’utilisation à accepter : relis la version du ' + LEGAL_VERSION + ' puis accepte-les pour continuer.', code: 'terms_reaccept_required', legal_version: LEGAL_VERSION }); }

  if (P === '/api/support' && M === 'POST') {
    if (rateLimited('support:' + user.id, 10, 3600e3)) return sj(429, { error: 'Trop de messages. Réessayez plus tard.' });
    const subject = str(body.subject, 120).trim() || 'Assistance', message = str(body.message, 2000).trim();
    if (!message) return sj(400, { error: 'Votre message est vide.' });
    const id = db.prepare('INSERT INTO support_messages(user_id,subject,message,created_at) VALUES(?,?,?,?)').run(user.id, subject, message, now()).lastInsertRowid;
    notify(user.id, 'Message envoyé à l\u2019assistance', 'Votre demande #' + id + ' a bien été transmise.');
    return sj(201, { ok: true, id });
  }
  if (P === '/api/auth/resend-verify' && M === 'POST') {
    if (rateLimited('resend-verify:' + user.id, 3, 3600e3)) return sj(429, { error: 'Trop de demandes. Réessaie plus tard.' });
    if (user.email_verified) return sj(200, { ok: true, message: 'Ton email est déjà vérifié.' });
    if (!mailConfigured()) return sj(503, { error: 'Messagerie pas encore configurée par l’administration : la vérification par email arrivera bientôt.' });
    const sent = await sendVerifyMail(user);
    return sent ? sj(200, { ok: true, message: 'Email de vérification renvoyé — vérifie ta boîte (et les indésirables).' }) : sj(503, { error: 'Envoi impossible pour le moment, réessaie plus tard.' });
  }
  if (P === '/api/change-password' && M === 'POST') {
    if (rateLimited('change-password:' + user.id, 5, 3600e3)) return sj(429, { error: 'Trop de tentatives. Réessayez plus tard.' });
    if (!checkPw(str(body.current), user.password_hash)) return sj(401, { error: 'Mot de passe actuel incorrect.' });
    { const pwErr = passwordPolicyError(str(body.password), user.email); if (pwErr) return sj(400, { error: pwErr }); }
    db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPw(str(body.password)), user.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id); // révoque toutes les sessions, reconnexion requise
    clearSessionCookie(res, req);
    return sj(200, { ok: true, message: 'Mot de passe mis à jour. Reconnectez-vous.' });
  }
  if (P === '/api/profile/totp/setup' && M === 'POST') {
    if (rateLimited('totp-setup:' + user.id, 5, 3600e3)) return sj(429, { error: 'Trop de demandes. Réessayez plus tard.' });
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    if (u.totp_enabled) return sj(400, { error: 'Désactive d’abord la double authentification pour la reconfigurer.' });
    const secret = b32encode(crypto.randomBytes(20));
    db.prepare('UPDATE users SET totp_secret=? WHERE id=?').run(secret, user.id);
    return sj(200, { secret, otpauth: 'otpauth://totp/' + encodeURIComponent('RavenCash:' + user.email) + '?secret=' + secret + '&issuer=RavenCash&digits=6&period=30' });
  }
  if (P === '/api/profile/totp/enable' && M === 'POST') {
    if (rateLimited('totp-enable:' + user.id, 10, 3600e3)) return sj(429, { error: 'Trop de tentatives. Réessayez plus tard.' });
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    if (!u.totp_secret) return sj(400, { error: 'Configure d’abord l’authentification à deux facteurs.' });
    if (!totpVerifyCode(u.totp_secret, str(body.code, 12))) return sj(400, { error: 'Code incorrect : vérifie l’heure de ton téléphone et réessaie.' });
    const codes = [], hashes = [];
    for (let i = 0; i < 10; i++) { const c = genBackupCode(); codes.push(c); hashes.push(sha(c.replace(/[\s-]/g, '').toUpperCase())); }
    db.prepare('UPDATE users SET totp_enabled=1, backup_codes=? WHERE id=?').run(JSON.stringify(hashes), user.id);
    audit(user.id, 'totp_enable', '2FA activée pour le compte ' + user.id);
    return sj(200, { ok: true, backup_codes: codes });
  }
  if (P === '/api/profile/totp/disable' && M === 'POST') {
    if (rateLimited('totp-disable:' + user.id, 5, 3600e3)) return sj(429, { error: 'Trop de tentatives. Réessayez plus tard.' });
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    if (!checkPw(str(body.password), u.password_hash)) return sj(401, { error: 'Mot de passe incorrect.' });
    if (u.totp_enabled && !totpCheck(u, str(body.code, 40))) return sj(400, { error: 'Code de vérification invalide.' });
    db.prepare("UPDATE users SET totp_secret='', totp_enabled=0, backup_codes='' WHERE id=?").run(user.id);
    audit(user.id, 'totp_disable', '2FA désactivée pour le compte ' + user.id);
    return sj(200, { ok: true });
  }
  if (P === '/api/profile' && M === 'POST') {
    const nm = str(body.name, 60).trim();
    if (nm) db.prepare('UPDATE users SET name=? WHERE id=?').run(nm, user.id);
    return sj(200, { ok: true, user: pubUser(db.prepare('SELECT * FROM users WHERE id=?').get(user.id)) });
  }
  if (P === '/api/account/export' && M === 'GET') {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    return sj(200, { exported_at: new Date(now()).toISOString(), user: pubUser(u),
      transactions: db.prepare('SELECT * FROM transactions WHERE user_id=? ORDER BY id').all(user.id),
      conversions: db.prepare('SELECT * FROM conversions WHERE user_id=? ORDER BY id').all(user.id),
      withdrawals: db.prepare('SELECT * FROM withdrawals WHERE user_id=? ORDER BY id').all(user.id),
      notifications: db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id').all(user.id) });
  }
  if (P === '/api/account/delete' && M === 'POST') {
    if (rateLimited('account-delete:' + user.id, 5, 3600e3)) return sj(429, { error: 'Trop de tentatives. Réessayez plus tard.' });
    if (!checkPw(str(body.password), user.password_hash)) return sj(401, { error: 'Mot de passe actuel incorrect.' });
    if (db.prepare("SELECT COUNT(*) c FROM withdrawals WHERE user_id=? AND status IN ('pending','approved')").get(user.id).c > 0)
      return sj(400, { error: 'Une demande de retrait est en cours : attendez son traitement avant de supprimer votre compte.' });
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
    db.prepare('DELETE FROM notifications WHERE user_id=?').run(user.id);
    db.prepare('DELETE FROM support_messages WHERE user_id=?').run(user.id);
    db.prepare('DELETE FROM palier_claims WHERE user_id=?').run(user.id);
    db.prepare('DELETE FROM bonuses WHERE user_id=?').run(user.id);
    // Anonymisation irréversible : les lignes comptables (montants, sans donnée personnelle) sont conservées.
    db.prepare("UPDATE withdrawals SET method_detail='' WHERE user_id=?").run(user.id); // coordonnées de paiement effacées avec le compte
    db.prepare("UPDATE users SET email=?, name=?, dob='', password_hash=?, verify_token='', reset_token='', reset_expires=0, verify_sent_at=0, signup_ip='', device_id='', flagged=0, status='deleted', balance_cents=0, pending_cents=0, provider='', provider_id='', totp_secret='', totp_enabled=0, backup_codes='', login_fail_count=0, login_fail_first=0, login_locked_until=0, referral_code='', last_login_at=0 WHERE id=?")
      .run('deleted-' + user.id + '@deleted.local', 'Compte supprimé', hashPw(uid(24)), user.id);
    clearSessionCookie(res, req);
    return sj(200, { ok: true, message: 'Compte supprimé. Vos données personnelles ont été effacées.' });
  }
  if (P === '/api/referral' && M === 'GET') {
    const filleuls = db.prepare(`SELECT u.id, u.name, u.created_at, u.status,
      (SELECT COUNT(*) FROM conversions c WHERE c.user_id=u.id AND c.status='validated') validated_count,
      (SELECT COUNT(*) FROM transactions t WHERE t.user_id=u.id AND t.kind='referral_filleul' AND t.ref='ref:'||u.id) bonus_paid
      FROM users u WHERE u.referred_by=? ORDER BY u.id`).all(user.id);
    const total = db.prepare("SELECT COALESCE(SUM(amount_cents),0) v FROM transactions WHERE user_id=? AND kind='referral_parrain'").get(user.id).v;
    return sj(200, { code: user.referral_code || '', filleuls_count: filleuls.length, total_earned_cents: total,
      filleul_cents: Math.max(0, Math.round(+getSetting('referral_filleul_cents', 50) || 0)),
      parrain_cents: Math.max(0, Math.round(+getSetting('referral_parrain_cents', 50) || 0)),
      filleuls: filleuls.map(f => ({ id: f.id, name: f.name, created_at: f.created_at, status: f.status, validated_count: f.validated_count, bonus_paid: !!f.bonus_paid })) });
  }
  if (P === '/api/notifications' && M === 'GET') return sj(200, { items: db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50').all(user.id) });
  if (P === '/api/notifications/read' && M === 'POST') { db.prepare('UPDATE notifications SET is_read=1 WHERE user_id=?').run(user.id); return sj(200, { ok: true }); }

  if (P === '/api/missions/start' && M === 'POST') {
    if (getSetting('require_verified', '0') === '1' && !user.email_verified) return sj(403, { error: 'Vérifiez votre email avant de démarrer une mission.' });
    const m = db.prepare(`SELECT m.*, p.enabled p_enabled, p.slug p_slug, p.validation_mode FROM missions m JOIN providers p ON p.id=m.provider_id WHERE m.id=? AND m.enabled=1`).get(body.mission_id);
    if (!m || !m.p_enabled) return sj(404, { error: 'Mission indisponible.' });
    const existing = db.prepare("SELECT id FROM conversions WHERE user_id=? AND mission_id=? AND status='pending'").get(user.id, m.id);
    if (existing) return sj(409, { error: 'Cette mission est déjà en cours : terminez-la puis attendez la validation avant de la recommencer.', conversion_id: existing.id });
    const ext = m.p_slug + '-' + uid(12);
    const id = db.prepare('INSERT INTO conversions(user_id,mission_id,provider_id,external_id,status,reward_cents,points,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(user.id, m.id, m.provider_id, ext, 'pending', m.reward_cents, m.points, now()).lastInsertRowid;
    notify(user.id, 'Mission démarrée', `« ${m.title} » — +${(m.points || 0).toLocaleString('fr-FR')} pts si le partenaire valide.`);
    return sj(201, { ok: true, conversion_id: id, external_id: ext, url: m.external_url ? applyMacros(m.external_url, user.id, ext) : null, message: m.validation_mode === 'manuel' ? 'Mission démarrée. Faites l\u2019action chez le partenaire, puis cliquez « J\u2019ai terminé » : un administrateur validera votre récompense.' : 'Mission démarrée chez le partenaire. Votre récompense sera créditée automatiquement dès réception de la validation du partenaire.' });
  }
  if (P.startsWith('/api/conversions/') && P.endsWith('/complete') && M === 'POST') {
    const id = +P.split('/')[3];
    const c = db.prepare('SELECT c.*, p.validation_mode FROM conversions c JOIN providers p ON p.id=c.provider_id WHERE c.id=? AND c.user_id=?').get(id, user.id);
    if (!c || c.status !== 'pending') return sj(404, { error: 'Conversion introuvable ou déjà traitée.' });
    if (c.validation_mode !== 'manuel') return sj(400, { error: 'Pour ce fournisseur, la validation se fait automatiquement par le partenaire.' });
    db.prepare("UPDATE conversions SET note=? WHERE id=?").run('Utilisateur : mission terminée, en vérification', id);
    notify(user.id, 'Mission marquée comme terminée', 'Un administrateur va vérifier et valider votre récompense.');
    return sj(200, { ok: true, message: 'Merci ! Votre mission est en vérification par un administrateur.' });
  }

  if (P === '/api/palier/claim' && M === 'POST') {
    const info = palierInfo(user.id);
    if (info.claimed) return sj(400, { error: 'Palier déjà réclamé.' });
    if (info.points < info.palier_points) return sj(400, { error: `Pas encore : il vous reste ${info.remaining.toLocaleString('fr-FR')} points.` });
    const palierReward = Math.max(0, +getSetting('palier_reward_cents', 0) || 0);
    if (!palierReward) return sj(400, { error: 'Aucune récompense configurée pour ce palier.' });
    const treasury = +getSetting('treasury_cents', 0);
    if (treasury < palierReward) return sj(200, { ok: true, deferred: true, message: 'Palier atteint ! La récompense sera versée dès que la trésorerie le permet — réessayez plus tard.' });
    setSetting('treasury_cents', treasury - palierReward);
    db.prepare('INSERT INTO palier_claims(user_id,points,amount_cents,created_at) VALUES(?,?,?,?)').run(user.id, info.points, palierReward, now());
    ledger(user.id, 'palier', palierReward, `Palier ${info.palier_points.toLocaleString('fr-FR')} points atteint`, 'palier');
    db.prepare('UPDATE users SET bonus_total_cents=bonus_total_cents+? WHERE id=?').run(palierReward, user.id);
    notify(user.id, 'Palier atteint', `Vous avez atteint ${info.palier_points.toLocaleString('fr-FR')} points : +${eur(palierReward)} crédités !`);
    return sj(200, { ok: true, message: `Palier atteint : +${eur(palierReward)} crédités sur votre portefeuille.` });
  }
  if (P === '/api/wallet' && M === 'GET') {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    return sj(200, { user: { ...pubUser(u), points: totalPoints(u.id) }, palier: palierInfo(u.id), settings: publicSettings(),
      transactions: db.prepare('SELECT * FROM transactions WHERE user_id=? ORDER BY id DESC LIMIT 100').all(user.id),
      withdrawals: db.prepare('SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 50').all(user.id),
      conversions: db.prepare(`SELECT c.*, m.title, p.validation_mode FROM conversions c JOIN missions m ON m.id=c.mission_id JOIN providers p ON p.id=c.provider_id WHERE c.user_id=? ORDER BY c.id DESC LIMIT 50`).all(user.id) });
  }
  if (P === '/api/withdrawals' && M === 'POST') {
    if (rateLimited('withdraw:' + user.id, 10, 3600e3)) return sj(429, { error: 'Trop de demandes de retrait. Réessayez plus tard.' });
    const amount = Math.round(+body.amount_cents || 0);
    const min = +getSetting('withdraw_min_cents', 500);
    const methods = getSetting('withdraw_methods', '').split(',').map(s => s.trim());
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    if (!methods.includes(body.method)) return sj(400, { error: 'Moyen de retrait non autorisé.' });
    if (amount <= 0) return sj(400, { error: 'Montant invalide.' });
    if (amount < min) return sj(400, { error: `Seuil minimum : ${eur(min)}.` });
    if (amount > u.balance_cents) return sj(400, { error: 'Solde disponible insuffisant.' });
    ledger(user.id, 'withdrawal_hold', -amount, `Demande de retrait (${body.method})`, 'withdrawal');
    const id = db.prepare('INSERT INTO withdrawals(user_id,amount_cents,method,method_detail,created_at) VALUES(?,?,?,?,?)')
      .run(user.id, amount, body.method, (body.method_detail || '').slice(0, 80), now()).lastInsertRowid;
    notify(user.id, 'Retrait demandé', `${eur(amount)} via ${body.method} — en cours de traitement par l\u2019admin.`);
    return sj(201, { ok: true, id });
  }

  /* ---- Postback partenaire (webhook signé HMAC, idempotent) ---- */
  // (route traitée dans le handler principal car sans session utilisateur)

  /* ---- Administration ---- */
  if (P.startsWith('/api/admin/')) {
    if (user.role !== 'admin') return sj(403, { error: 'Accès réservé aux administrateurs.' });
    { const allow = (process.env.ADMIN_IP_ALLOWLIST || '').split(',').map(x => x.trim()).filter(Boolean);
      if (allow.length && !allow.includes(ip)) return sj(403, { error: 'Accès administrateur refusé depuis cette adresse IP.' }); }
    if (P === '/api/admin/overview' && M === 'GET') {
      const q = (s) => db.prepare(s).get().v;
      const treasury = +getSetting('treasury_cents', 0), revenue = +getSetting('revenue_total_cents', 0);
      const rewards = q("SELECT COALESCE(SUM(amount_cents),0) v FROM transactions WHERE kind='mission'");
      const bonuses = q("SELECT COALESCE(SUM(amount_cents),0) v FROM transactions WHERE kind='bonus'");
      const paidOut = q("SELECT COALESCE(SUM(amount_cents),0) v FROM withdrawals WHERE status='paid'");
      const palierPaid = q("SELECT COALESCE(SUM(amount_cents),0) v FROM palier_claims");
      const owed = q('SELECT COALESCE(SUM(balance_cents),0) v FROM users');
      return sj(200, { treasury_cents: treasury, revenue_cents: revenue, rewards_cents: rewards, bonuses_cents: bonuses, paid_out_cents: paidOut,
        margin_cents: revenue - rewards - bonuses - palierPaid, palier_cents: palierPaid, owed_cents: owed, users: q('SELECT COUNT(*) v FROM users'),
        pending_conversions: q("SELECT COUNT(*) v FROM conversions WHERE status='pending'"),
        pending_withdrawals: q("SELECT COUNT(*) v FROM withdrawals WHERE status='pending'"), providers_count: q('SELECT COUNT(*) v FROM providers'), missions_count: q('SELECT COUNT(*) v FROM missions'),
        flagged_users: q('SELECT COUNT(*) v FROM users WHERE flagged=1'),
        anomalies: db.prepare('SELECT id,email,name,signup_ip,device_id,flagged,created_at FROM users WHERE flagged=1 ORDER BY id DESC LIMIT 20').all(),
        protection: { legal: legalStatus(), mail_configured: mailConfigured(), app_url_configured: !!process.env.APP_URL, admin_2fa_enabled: !!user.totp_enabled, admin_ip_allowlist_enabled: !!process.env.ADMIN_IP_ALLOWLIST } });
    }
    if (P === '/api/admin/users' && M === 'GET') return sj(200, { items: db.prepare('SELECT id,email,name,dob,role,status,email_verified,flagged,balance_cents,pending_cents,total_earned_cents,created_at,signup_ip,referral_code,referred_by,totp_enabled FROM users ORDER BY id DESC LIMIT 200').all() });
    if (P.startsWith('/api/admin/users/') && M === 'POST') {
      const id = +P.split('/')[4];
      const target = db.prepare('SELECT * FROM users WHERE id=?').get(id);
      if (!target) return sj(404, { error: 'Utilisateur introuvable.' });
      if (target.status === 'deleted') return sj(400, { error: 'Ce compte a été supprimé.' });
      if (body.status !== undefined && !['active', 'banned'].includes(body.status)) return sj(400, { error: 'Statut invalide.' });
      if (body.role !== undefined && !['user', 'admin'].includes(body.role)) return sj(400, { error: 'Rôle invalide.' });
      const losesAdmin = target.role === 'admin' && ((body.role && body.role !== 'admin') || body.status === 'banned');
      const adminCount = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin' AND status='active'").get().c;
      if (losesAdmin && (target.id === user.id || adminCount <= 1))
        return sj(400, { error: 'Protection anti-verrouillage : promouvez d’abord un autre administrateur avant de retirer le dernier admin (ou de vous suspendre vous-même).' });
      if (body.reset_password !== undefined) { const pwErr = passwordPolicyError(str(body.reset_password), target.email); if (pwErr) return sj(400, { error: pwErr }); }
      if (body.status) db.prepare('UPDATE users SET status=? WHERE id=?').run(body.status, id);
      if (body.role) db.prepare('UPDATE users SET role=? WHERE id=?').run(body.role, id);
      if (body.flagged !== undefined) db.prepare('UPDATE users SET flagged=? WHERE id=?').run(body.flagged ? 1 : 0, id);
      if (body.verify_email) { db.prepare("UPDATE users SET email_verified=1, verify_token='', verify_expires=0 WHERE id=?").run(id); notify(id, 'Email vérifié', 'Votre compte a été vérifié manuellement par un administrateur.'); releaseHeldConversions(id); }
      if (body.reset_2fa) { db.prepare("UPDATE users SET totp_secret='', totp_enabled=0, backup_codes='' WHERE id=?").run(id); notify(id, 'Double authentification réinitialisée', 'Un administrateur a réinitialisé votre double authentification.'); }
      if (body.reset_password) {
        db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPw(str(body.reset_password)), id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
        notify(id, 'Mot de passe réinitialisé', 'Un administrateur a défini un nouveau mot de passe pour votre compte.');
      }
      audit(user.id, 'user_update', 'user ' + id + ' champs: ' + Object.keys(body).join(','));
      return sj(200, { ok: true });
    }
    if (P === '/api/admin/wallet-transfer' && M === 'POST') {
      const target = db.prepare('SELECT * FROM users WHERE id=?').get(+body.user_id);
      const amount = Math.round(+body.amount_cents || 0);
      const note = str(body.note, 120).trim() || 'Envoi de l\u2019administrateur';
      if (!target) return sj(404, { error: 'Utilisateur introuvable.' });
      if (amount <= 0) return sj(400, { error: 'Montant invalide.' });
      const treasury = +getSetting('treasury_cents', 0);
      if (body.direction === 'debit') {
        if (amount > target.balance_cents) return sj(400, { error: 'Solde insuffisant chez cet utilisateur (' + eur(target.balance_cents) + ').' });
        ledger(target.id, 'admin_debit', -amount, 'Retrait par l\u2019administrateur : ' + note, 'admin');
        setSetting('treasury_cents', treasury + amount);
        notify(target.id, 'Montant débité', `${eur(amount)} débité de votre portefeuille : ${note}`);
        audit(user.id, 'wallet_debit', `${eur(amount)} -> user ${target.id} : ${note}`);
        return sj(200, { ok: true, message: `${eur(amount)} débité du portefeuille de ${target.name}.`, balance_cents: db.prepare('SELECT balance_cents FROM users WHERE id=?').get(target.id).balance_cents });
      }
      if (treasury < amount) return sj(400, { error: `Trésorerie insuffisante (${eur(treasury)}) : ajoutez d\u2019abord des fonds dans Paramètres.` });
      setSetting('treasury_cents', treasury - amount);
      db.prepare('UPDATE users SET total_earned_cents=total_earned_cents+? WHERE id=?').run(amount, target.id);
      ledger(target.id, 'admin_credit', amount, 'Envoi de l\u2019administrateur : ' + note, 'admin');
      notify(target.id, 'Argent reçu', `${eur(amount)} ont été ajoutés à votre portefeuille : ${note}`);
      audit(user.id, 'wallet_credit', `${eur(amount)} -> user ${target.id} : ${note}`);
      return sj(200, { ok: true, message: `${eur(amount)} envoyés à ${target.name} ✔`, balance_cents: db.prepare('SELECT balance_cents FROM users WHERE id=?').get(target.id).balance_cents });
    }
    if (P === '/api/admin/wallet-transfers' && M === 'GET') {
      return sj(200, { items: db.prepare("SELECT t.*, u.email FROM transactions t JOIN users u ON u.id=t.user_id WHERE t.kind IN ('admin_credit','admin_debit') ORDER BY t.id DESC LIMIT 50").all() });
    }
    if (P === '/api/admin/providers' && M === 'GET') return sj(200, { items: db.prepare('SELECT * FROM providers ORDER BY id').all() });
    if (P === '/api/admin/providers' && M === 'POST') {
      if (!body.requires_cash_rewards) return sj(400, { error: 'Fournisseur refusé : RavenCash n\u2019intègre que des partenaires autorisant explicitement les récompenses en argent réel.' });
      const slug = str(body.slug, 64).trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(slug)) return sj(400, { error: 'Slug invalide : lettres minuscules, chiffres, - et _ uniquement (2 à 63 caractères).' });
      if (db.prepare('SELECT id FROM providers WHERE slug=?').get(slug)) return sj(409, { error: 'Un fournisseur avec ce slug existe déjà.' });
      const name = str(body.name, 120).trim() || slug;
      const itype = ['missions', 'offerwall', 'api'].includes(body.integration_type) ? body.integration_type : 'missions';
      const vmode = body.validation_mode === 'manuel' ? 'manuel' : 'postback';
      const pauth = ['hmac', 'token', 'ip'].includes(body.postback_auth) ? body.postback_auth : 'hmac';
      const wallUrl = str(body.wall_url, 2000).trim(), apiUrl = str(body.api_url, 2000).trim(), ips = str(body.allowed_ips, 1000).trim();
      if (!validHttpUrl(wallUrl) || !validHttpUrl(apiUrl)) return sj(400, { error: 'URL invalide : préfixe http:// ou https:// requis.' });
      if (itype === 'offerwall' && !wallUrl) return sj(400, { error: 'URL du mur d’offres requise pour ce type de fournisseur.' });
      if (itype === 'api' && !apiUrl) return sj(400, { error: 'URL de l’API requise pour ce type de fournisseur.' });
      if (ips && !ips.split(',').map(x => x.trim()).filter(Boolean).every(x => net.isIP(x))) return sj(400, { error: 'Liste d’IP autorisées invalide (adresses IP séparées par des virgules).' });
      const id = db.prepare('INSERT INTO providers(slug,name,kind,description,enabled,postback_secret,payout_cents,validation_mode,integration_type,wall_url,api_url,api_key,postback_auth,allowed_ips,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(slug, name, str(body.kind, 40) || 'other', str(body.description, 2000), body.enabled ? 1 : 0, str(body.postback_secret, 200) || uid(16), Math.max(0, Math.round(+body.payout_cents || 0)), vmode, itype, wallUrl, apiUrl, str(body.api_key, 1000), pauth, ips, now()).lastInsertRowid;
      audit(user.id, 'provider_create', slug + ' (' + itype + '/' + vmode + '/' + pauth + ')');
      return sj(201, { ok: true, id, note: 'Fournisseur créé. Postback : POST /api/postback/' + slug + ' (auth ' + pauth + ').' });
    }
    if (P.startsWith('/api/admin/providers/') && P.endsWith('/sync') && M === 'POST') {
      const id = +P.split('/')[4];
      const prov = db.prepare('SELECT * FROM providers WHERE id=?').get(id);
      if (!prov) return sj(404, { error: 'Fournisseur introuvable.' });
      try { const n = await syncProviderOffers(prov); audit(user.id, 'provider_sync', prov.slug + ' x' + n); return sj(200, { ok: true, count: n, message: n + ' offre(s) synchronisée(s) depuis ' + prov.name + '.' }); }
      catch (e) { return sj(400, { error: 'Synchronisation échouée : ' + e.message }); }
    }
    if (P.startsWith('/api/admin/providers/') && M === 'POST') {
      const id = +P.split('/')[4];
      if (!db.prepare('SELECT id FROM providers WHERE id=?').get(id)) return sj(404, { error: 'Fournisseur introuvable.' });
      for (const col of ['wall_url', 'api_url']) if (body[col] !== undefined && !validHttpUrl(str(body[col], 2000).trim())) return sj(400, { error: 'URL invalide : préfixe http:// ou https:// requis.' });
      if (body.allowed_ips !== undefined) { const ips = str(body.allowed_ips, 1000).trim(); if (ips && !ips.split(',').map(x => x.trim()).filter(Boolean).every(x => net.isIP(x))) return sj(400, { error: 'Liste d’IP autorisées invalide.' }); }
      if (body.enabled !== undefined) db.prepare('UPDATE providers SET enabled=? WHERE id=?').run(body.enabled ? 1 : 0, id);
      if (body.payout_cents !== undefined) db.prepare('UPDATE providers SET payout_cents=? WHERE id=?').run(Math.max(0, Math.round(+body.payout_cents || 0)), id);
      for (const col of ['wall_url', 'api_url', 'api_key', 'allowed_ips']) if (body[col] !== undefined) db.prepare(`UPDATE providers SET ${col}=? WHERE id=?`).run(str(body[col], 2000), id);
      if (body.integration_type) db.prepare('UPDATE providers SET integration_type=? WHERE id=?').run(['missions', 'offerwall', 'api'].includes(body.integration_type) ? body.integration_type : 'missions', id);
      if (body.postback_auth) db.prepare('UPDATE providers SET postback_auth=? WHERE id=?').run(['hmac', 'token', 'ip'].includes(body.postback_auth) ? body.postback_auth : 'hmac', id);
      if (body.validation_mode) db.prepare('UPDATE providers SET validation_mode=? WHERE id=?').run(body.validation_mode === 'manuel' ? 'manuel' : 'postback', id);
      audit(user.id, 'provider_update', 'provider ' + id); return sj(200, { ok: true });
    }
    if (P === '/api/admin/categories' && M === 'GET') return sj(200, { items: db.prepare('SELECT * FROM categories ORDER BY sort').all() });
    if (P === '/api/admin/categories' && M === 'POST') {
      const cname = str(body.name, 80).trim(), cslug = str(body.slug, 64).trim().toLowerCase();
      if (!cname) return sj(400, { error: 'Nom de catégorie requis.' });
      if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(cslug)) return sj(400, { error: 'Slug invalide : lettres minuscules, chiffres, - et _ uniquement.' });
      if (db.prepare('SELECT id FROM categories WHERE slug=?').get(cslug)) return sj(409, { error: 'Une catégorie avec ce slug existe déjà.' });
      const id = db.prepare('INSERT INTO categories(slug,name,icon,enabled,sort) VALUES(?,?,?,?,?)').run(cslug, cname, str(body.icon, 100), body.enabled === false ? 0 : 1, Math.min(9999, Math.max(0, Math.round(+body.sort) || 99))).lastInsertRowid;
      audit(user.id, 'category_create', cname); return sj(201, { ok: true, id });
    }
    if (P.startsWith('/api/admin/categories/') && M === 'POST') { const id = +P.split('/')[4]; if (!db.prepare('SELECT id FROM categories WHERE id=?').get(id)) return sj(404, { error: 'Catégorie introuvable.' }); db.prepare('UPDATE categories SET enabled=? WHERE id=?').run(body.enabled ? 1 : 0, id); audit(user.id, 'category_toggle', '' + id); return sj(200, { ok: true }); }
    if (P === '/api/admin/missions' && M === 'GET') return sj(200, { items: db.prepare('SELECT m.*, p.name provider_name, c.name category_name FROM missions m JOIN providers p ON p.id=m.provider_id JOIN categories c ON c.id=m.category_id ORDER BY m.id DESC').all() });
    if (P === '/api/admin/missions' && M === 'POST') {
      const title = str(body.title, 160).trim(), reward = Math.round(+body.reward_cents || 0);
      if (!title) return sj(400, { error: 'Titre de mission requis.' });
      if (reward <= 0) return sj(400, { error: 'Récompense invalide : montant strictement positif requis.' });
      if (!db.prepare('SELECT id FROM providers WHERE id=?').get(+body.provider_id)) return sj(400, { error: 'Fournisseur introuvable.' });
      if (!db.prepare('SELECT id FROM categories WHERE id=?').get(+body.category_id)) return sj(400, { error: 'Catégorie introuvable.' });
      if (!validHttpUrl(str(body.external_url, 2000).trim())) return sj(400, { error: 'Lien partenaire invalide : préfixe http:// ou https:// requis.' });
      const id = db.prepare('INSERT INTO missions(provider_id,category_id,title,description,reward_cents,points,conditions,duration,external_url,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(+body.provider_id, +body.category_id, title, str(body.description, 2000), reward, reward, str(body.conditions, 1000), str(body.duration, 80), str(body.external_url, 2000).trim(), now()).lastInsertRowid;
      audit(user.id, 'mission_create', title); return sj(201, { ok: true, id });
    }
    if (P.startsWith('/api/admin/missions/') && M === 'POST') { const id = +P.split('/')[4]; if (!db.prepare('SELECT id FROM missions WHERE id=?').get(id)) return sj(404, { error: 'Mission introuvable.' }); db.prepare('UPDATE missions SET enabled=? WHERE id=?').run(body.enabled ? 1 : 0, id); audit(user.id, 'mission_toggle', '' + id); return sj(200, { ok: true }); }
    if (P === '/api/admin/conversions' && M === 'GET') return sj(200, { items: db.prepare(`SELECT c.*, u.email, m.title, p.name provider_name FROM conversions c JOIN users u ON u.id=c.user_id JOIN missions m ON m.id=c.mission_id JOIN providers p ON p.id=c.provider_id ORDER BY c.id DESC LIMIT 200`).all() });
    if (P.startsWith('/api/admin/conversions/') && M === 'POST') {
      const id = +P.split('/')[4]; const c = db.prepare('SELECT * FROM conversions WHERE id=?').get(id);
      if (!c) return sj(404, { error: 'Introuvable.' });
      if (body.action === 'reverse' && c.status === 'validated') {
        db.prepare("UPDATE conversions SET status='reversed', note='Annulée par admin' WHERE id=?").run(id);
        notify(c.user_id, 'Mission annulée', 'Une mission validée a été annulée par l’administration : ses points sont retirés du classement.');
        audit(user.id, 'conversion_reverse', 'conv ' + id); return sj(200, { ok: true });
      }
      if (body.action === 'validate' && c.status === 'pending') {
        const prov = db.prepare('SELECT * FROM providers WHERE id=?').get(c.provider_id);
        const r = validateConversion(c, +body.revenue_cents || (prov ? prov.payout_cents : 0));
        audit(user.id, 'conversion_validate', 'conv ' + id); return sj(200, r);
      }
      return sj(400, { error: 'Action impossible dans cet état.' });
    }
    if (P === '/api/admin/withdrawals' && M === 'GET') return sj(200, { items: db.prepare('SELECT w.*, u.email, u.name FROM withdrawals w JOIN users u ON u.id=w.user_id ORDER BY w.id DESC LIMIT 100').all() });
    if (P.startsWith('/api/admin/withdrawals/') && M === 'POST') {
      const id = +P.split('/')[4]; const w = db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id);
      if (!w || !['pending', 'approved'].includes(w.status)) return sj(400, { error: 'Demande déjà traitée.' });
      if (body.action === 'pay') { db.prepare("UPDATE withdrawals SET status='paid', processed_at=?, admin_note=? WHERE id=?").run(now(), body.note || 'Payé par l\u2019administrateur via son moyen de paiement', id); ledger(w.user_id, 'withdrawal_paid', 0, 'Retrait payé', 'w:' + id); notify(w.user_id, 'Retrait payé', `${eur(w.amount_cents)} traités.`); }
      else if (body.action === 'reject') { db.prepare("UPDATE withdrawals SET status='rejected', processed_at=?, admin_note=? WHERE id=?").run(now(), body.note || '', id); ledger(w.user_id, 'withdrawal_refund', w.amount_cents, 'Retrait refusé — remboursement du solde', 'w:' + id); notify(w.user_id, 'Retrait refusé', 'Le montant a été recrédité sur votre solde.'); }
      else if (body.action === 'approve') db.prepare("UPDATE withdrawals SET status='approved', admin_note=? WHERE id=?").run(body.note || '', id);
      else return sj(400, { error: 'Action inconnue.' });
      audit(user.id, 'withdrawal_' + body.action, 'w ' + id); return sj(200, { ok: true });
    }
    if (P === '/api/admin/settings' && M === 'GET') return sj(200, { settings: publicSettings(), treasury_cents: +getSetting('treasury_cents', 0), mail_configured: mailConfigured(), legal_status: legalStatus(), raw: Object.fromEntries(db.prepare('SELECT key,value FROM settings').all().map(r => [r.key, r.value])) });
    if (P === '/api/admin/test-mail' && M === 'POST') {
      if (!mailConfigured()) return sj(503, { error: 'Messagerie pas encore configurée : règle SMTP_HOST (ou MAIL_WEBHOOK_URL) dans les variables du serveur, puis réessaie.' });
      const to = str(body.email, 254).trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return sj(400, { error: 'Adresse email invalide.' });
      if (rateLimited('test-mail:' + user.id, 5, 3600e3)) return sj(429, { error: 'Trop d’essais. Réessaie plus tard.' });
      try {
        const okMail = await sendMail(to, 'RavenCash — email de test', 'Bonjour,\r\n\r\nCeci est un email de test envoyé depuis l’administration RavenCash. Si tu le reçois, la messagerie est bien branchée : les emails de vérification partiront de la même façon.\r\n');
        if (!okMail) return sj(502, { error: 'Envoi refusé par le serveur de messagerie — vérifie tes réglages SMTP.' });
        audit(user.id, 'test_mail', to);
        return sj(200, { ok: true, message: 'Email de test envoyé à ' + to + ' — vérifie ta boîte (et les indésirables).' });
      } catch (e) { return sj(502, { error: 'Échec de l’envoi : ' + String(e.message || 'erreur messagerie').slice(0, 160) }); }
    }
    if (P === '/api/admin/settings' && M === 'POST') {
      const NUMKEYS = ['treasury_cents', 'withdraw_min_cents', 'palier_points', 'palier_reward_cents', 'bonus_weekly_1', 'bonus_weekly_2', 'bonus_weekly_3', 'bonus_monthly_1', 'bonus_monthly_2', 'bonus_monthly_3', 'collective_goal_points', 'collective_budget_cents', 'referral_filleul_cents', 'referral_parrain_cents'];
      const treasuryBefore = body.treasury_cents !== undefined ? +getSetting('treasury_cents', 0) : null;
      for (const k of NUMKEYS) if (body[k] !== undefined) {
        const v = Math.round(+body[k]);
        if (!isFinite(v) || v < 0) return sj(400, { error: 'Valeur invalide pour « ' + k + ' » (entier positif requis).' });
        setSetting(k, v);
      }
      if (body.withdraw_methods !== undefined) {
        const m = str(body.withdraw_methods, 500).trim();
        if (!m) return sj(400, { error: 'Indiquez au moins un moyen de retrait.' });
        setSetting('withdraw_methods', m);
      }
      if (body.require_verified !== undefined) setSetting('require_verified', (body.require_verified === '1' || body.require_verified === 1 || body.require_verified === true) ? '1' : '0');
      const TEXKEYS = { legal_editor: 200, legal_address: 500, legal_email: 254, legal_siret: 30, legal_host: 500 };
      for (const [k, max] of Object.entries(TEXKEYS)) if (body[k] !== undefined) {
        let v = str(body[k], max).trim();
        if (k === 'legal_email' && v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return sj(400, { error: 'Email légal invalide.' });
        if (k === 'legal_siret' && v) {
          const digits = v.replace(/\D/g, '');
          if (!/^\d{9}$/.test(digits) && !/^\d{14}$/.test(digits)) return sj(400, { error: 'SIRET/SIREN invalide : 9 ou 14 chiffres attendus.' });
          v = digits;
        }
        setSetting(k, v);
      }
      audit(user.id, 'settings_update', Object.keys(body).filter(k => [...NUMKEYS, 'withdraw_methods', 'require_verified', ...Object.keys(TEXKEYS)].includes(k)).join(',') + (treasuryBefore !== null ? ' | trésorerie ' + treasuryBefore + '->' + getSetting('treasury_cents', '0') + ' cts' : ''));
      return sj(200, { ok: true });
    }
    if (P === '/api/admin/collective/fund' && M === 'POST') {
      const budget = Math.max(0, Math.round(+getSetting('collective_budget_cents', 580000) || 0));
      const escrow = Math.max(0, Math.round(+getSetting('collective_escrow_cents', 0) || 0));
      if (budget <= 0) return sj(400, { error: 'Budget collectif invalide (paramètres).' });
      const needed = budget - escrow;
      if (needed <= 0) { setSetting('collective_funded_period', String(periodStart('monthly'))); return sj(200, { ok: true, escrow_cents: escrow, budget_cents: budget, message: 'Budget du classement collectif déjà intégralement financé : ' + eur(escrow) + ' séquestrés.' }); }
      const treasury = Math.round(+getSetting('treasury_cents', 0) || 0);
      if (treasury < needed) return sj(400, { error: `Trésorerie insuffisante pour financer le classement : il manque ${eur(needed - treasury)} (besoin : ${eur(needed)}, trésorerie libre : ${eur(Math.max(0, treasury))}). Alimentez la trésorerie dans Paramètres, puis réessayez.` });
      setSetting('treasury_cents', treasury - needed);
      setSetting('collective_escrow_cents', escrow + needed);
      setSetting('collective_funded_period', String(periodStart('monthly')));
      audit(user.id, 'collective_fund', eur(needed) + ' séquestrés (budget ' + eur(budget) + ')');
      return sj(200, { ok: true, escrow_cents: escrow + needed, budget_cents: budget, message: `${eur(needed)} prélevés sur la trésorerie et séquestrés : le budget du classement collectif est intégralement financé (${eur(budget)}).` });
    }
    if (P === '/api/admin/collective/distribute' && M === 'POST') {
      const info = collectiveInfo(null);
      if (!info.funded) return sj(400, { error: 'Budget non intégralement financé : financez d’abord le classement (bouton « Financer le budget »), puis distribuez.' });
      if (!info.goal_reached) return sj(400, { error: `Objectif collectif pas encore atteint : ${info.points.toLocaleString('fr-FR')} / ${info.goal_points.toLocaleString('fr-FR')} points. Le classement se débloque à ${info.goal_points.toLocaleString('fr-FR')} points.` });
      let escrow = Math.max(0, Math.round(+getSetting('collective_escrow_cents', 0) || 0));
      let paid = 0, skipped = 0, deferred = 0;
      for (const row of info.rows) {
        if (!row.reward_cents) continue;
        const exists = db.prepare("SELECT id FROM bonuses WHERE user_id=? AND period_type='collective' AND period_start=?").get(row.user_id, info.period_start);
        if (exists) { skipped++; continue; }
        if (escrow < row.reward_cents) { deferred++; continue; }
        try {
          db.prepare("INSERT INTO bonuses(user_id,period_type,period_start,rank,amount_cents,created_at) VALUES(?,?,?,?,?,?)")
            .run(row.user_id, 'collective', info.period_start, row.rank, row.reward_cents, now());
        } catch { skipped++; continue; }
        escrow -= row.reward_cents;
        setSetting('collective_escrow_cents', escrow);
        db.prepare('UPDATE users SET bonus_total_cents=bonus_total_cents+? WHERE id=?').run(row.reward_cents, row.user_id);
        ledger(row.user_id, 'collective_bonus', row.reward_cents, `Prix classement collectif mensuel — rang ${row.rank}`, 'collective');
        notify(row.user_id, 'Prix du classement collectif', `Rang ${row.rank} au classement collectif mensuel : +${eur(row.reward_cents)} !`);
        paid++;
      }
      audit(user.id, 'collective_distribute', 'période ' + info.period_start + ' payés:' + paid + ' déjà:' + skipped + ' différés:' + deferred);
      return sj(200, { ok: true, paid, skipped, deferred, message: `${paid} prix distribué(s) depuis le budget séquestré (${eur(info.budget_cents)}).` + (deferred ? ` ${deferred} différé(s) : budget séquestré insuffisant.` : '') });
    }
    if (P === '/api/admin/distribute-bonuses' && M === 'POST') {
      const type = body.period_type === 'monthly' ? 'monthly' : 'weekly';
      const start = periodStart(type); let paid = 0, deferred = 0;
      for (const row of leaderboard(type).slice(0, 3)) {
        const amount = Math.max(0, Math.round(+getSetting(`bonus_${type}_${row.rank}`, 0) || 0));
        if (!amount) continue;
        if (+getSetting('treasury_cents', 0) < amount) { notify(row.user_id, 'Bonus différé', 'Bonus de classement en attente de trésorerie.'); deferred++; continue; }
        try {
          db.prepare('INSERT INTO bonuses(user_id,period_type,period_start,rank,amount_cents,created_at) VALUES(?,?,?,?,?,?)').run(row.user_id, type, start, row.rank, amount, now());
        } catch { continue; } // idempotent : déjà distribué pour cette période
        setSetting('treasury_cents', +getSetting('treasury_cents', 0) - amount);
        db.prepare('UPDATE users SET bonus_total_cents=bonus_total_cents+? WHERE id=?').run(amount, row.user_id);
        ledger(row.user_id, 'bonus', amount, `Bonus classement ${type === 'weekly' ? 'hebdomadaire' : 'mensuel'} — rang ${row.rank}`, 'bonus');
        notify(row.user_id, 'Bonus de classement', `Rang ${row.rank} : +${eur(amount)} !`);
        paid++;
      }
      audit(user.id, 'bonuses_distributed', type + ' x' + paid + ' différés:' + deferred);
      return sj(200, { ok: true, paid, deferred, message: `${paid} bonus distribué(s) pour la période en cours (idempotent).` + (deferred ? ` ${deferred} différé(s) faute de trésorerie : relancez la distribution après avoir alimenté la trésorerie.` : '') });
    }
    if (P === '/api/admin/support' && M === 'GET') return sj(200, { items: db.prepare('SELECT s.*, u.email FROM support_messages s JOIN users u ON u.id=s.user_id ORDER BY s.id DESC LIMIT 100').all() });
    if (P === '/api/admin/audit' && M === 'GET') return sj(200, { items: db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100').all() });
    if (P === '/api/admin/audit/verify' && M === 'POST') {
      let prev = 'GENESIS', checked = 0;
      for (const r of db.prepare('SELECT * FROM audit_logs ORDER BY id ASC').all()) {
        if (!r.entry_hash) continue; // lignes antérieures à la chaîne
        if (sha(prev + '|' + r.admin_id + '|' + r.action + '|' + r.detail + '|' + r.created_at) !== r.entry_hash)
          return sj(200, { ok: false, broken_at: r.id, checked });
        prev = r.entry_hash; checked++;
      }
      return sj(200, { ok: true, checked });
    }
    return sj(404, { error: 'Route admin introuvable.' });
  }
  return sj(404, { error: 'Introuvable.' });
}

/* Postback partenaire (hors session utilisateur).
   Authentification au choix du fournisseur : HMAC (défaut), token secret, ou IP autorisées.
   Champs acceptés : external_id|transaction_id, user_id, status (validated|completed|approved|success),
   reward_cents|amount|payout (montant en centimes ou €). Idempotent : un même identifiant externe
   ne peut jamais être crédité deux fois. Si la conversion n'existe pas encore (mur d'offres),
   elle est créée automatiquement pour l'utilisateur. */
async function postback(req, res, slug) {
  const sj = (code, obj) => sendJson(res, code, obj, req);
  const body = await readBody(req);
  const prov = db.prepare('SELECT * FROM providers WHERE slug=? AND enabled=1').get(slug);
  if (!prov) return sj(404, { error: 'Fournisseur inconnu/inactif.' });
  const ip = clientIp(req);
  const extId = String(body.external_id || body.transaction_id || body.tx_id || '');
  const userId = body.user_id || body.uid || '';
  const rawStatus = String(body.status || '').toLowerCase();
  const mode = prov.postback_auth || 'hmac';
  let authOk = false;
  if (!prov.postback_secret && mode !== 'ip') return sj(401, { error: 'Fournisseur mal configuré : secret postback manquant. Réauthentification refusée.' });
  if (mode === 'token') authOk = !!prov.postback_secret && safeEq(body.token || req.headers['x-postback-token'] || '', prov.postback_secret);
  else if (mode === 'ip') authOk = (prov.allowed_ips || '').split(',').map(x => x.trim()).filter(Boolean).includes(ip);
  else {
    const payload = `${extId}.${userId}.${body.status}`;
    const expect = crypto.createHmac('sha256', prov.postback_secret).update(payload).digest('hex');
    const got = String(body.signature || '');
    authOk = safeEq(got, expect);
  }
  if (!authOk) {
    if (rateLimited('pb-fail:' + prov.id + ':' + ip, 20, 900e3)) return sj(429, { error: 'Trop de tentatives d’authentification.' });
    return sj(401, { error: 'Authentification du postback refusée.' });
  }
  const rewardFromBody = Math.max(0, Math.round(body.reward_cents ?? body.amount_cents ?? body.payout_cents ?? ((body.reward_eur ?? body.payout ?? body.reward ?? 0) * 100)));
  let conv = extId ? db.prepare('SELECT * FROM conversions WHERE provider_id=? AND external_id=?').get(prov.id, extId) : null;
  if (!conv) {
    if (!extId || !userId || !rewardFromBody) return sj(404, { error: 'Conversion inconnue : identifiant, utilisateur et montant requis.' });
    const usr = db.prepare('SELECT id FROM users WHERE id=?').get(userId);
    if (!usr) return sj(404, { error: 'Utilisateur inconnu.' });
    let mission = db.prepare("SELECT id FROM missions WHERE provider_id=? AND external_id='__postback__'").get(prov.id);
    if (!mission) {
      const cat = db.prepare("SELECT id FROM categories WHERE slug='offres'").get() || db.prepare('SELECT id FROM categories ORDER BY sort LIMIT 1').get();
      if (!cat) return sj(404, { error: 'Aucune catégorie disponible pour enregistrer la conversion.' });
      const mid = db.prepare("INSERT INTO missions(provider_id,category_id,title,description,reward_cents,points,external_id,enabled,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(prov.id, cat.id, 'Offre partenaire (' + prov.name + ')', 'Conversion créée automatiquement par postback (mur d\u2019offres).', rewardFromBody, rewardFromBody, '__postback__', 0, now()).lastInsertRowid;
      mission = { id: mid };
    }
    const cid = db.prepare('INSERT INTO conversions(user_id,mission_id,provider_id,external_id,status,reward_cents,points,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(usr.id, mission.id, prov.id, extId, 'pending', rewardFromBody, rewardFromBody, now()).lastInsertRowid;
    conv = db.prepare('SELECT * FROM conversions WHERE id=?').get(cid);
  }
  if (conv.status !== 'pending') return sj(200, { ok: true, duplicate: true });
  if (['validated', 'completed', 'complete', 'approved', 'success', '1', 'true'].includes(rawStatus)) {
    const revenue = Math.max(0, Math.round(body.revenue_cents ?? prov.payout_cents ?? 0));
    const r = validateConversion(conv, revenue);
    return sj(200, { ok: true, ...r });
  }
  if (['rejected', 'denied', 'refused', '0', 'false', 'cancelled', 'canceled'].includes(rawStatus)) {
    db.prepare("UPDATE conversions SET status='rejected', note='Refusée par le partenaire' WHERE id=?").run(conv.id);
    return sj(200, { ok: true });
  }
  return sj(400, { error: 'Statut inconnu.' });
}

async function runPeriodicTasks() {
  try { await verifyBot(); } catch (e) { console.error('[RavenCash] verifyBot:', e.message); }
  try {
    for (const p of db.prepare("SELECT * FROM providers WHERE integration_type='api' AND enabled=1 AND api_url<>''").all())
      syncProviderOffers(p).catch(e => console.error('[RavenCash] Synchro ' + p.slug + ':', e.message));
  } catch {}
}
/* Synchro automatique des fournisseurs API toutes les 20 minutes.
   Node : timers locaux. Cloudflare : alarme du Durable Object + cron horaire. */
if (!ON_CLOUDFLARE) {
  setTimeout(() => { runPeriodicTasks().catch(() => {}); }, 5000);
  setInterval(() => { runPeriodicTasks().catch(() => {}); }, 20 * 60 * 1000);
}

/* ---------------- Serveur ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
async function handleRequest(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return sendJson(res, 400, { error: 'Requête invalide.' }, req); }
  try {
    if (url.pathname === '/health') return sendJson(res, 200, { ok: true, app: 'RavenCash' }, req);
    if (url.pathname.startsWith('/api/postback/')) return postback(req, res, decodeURIComponent(url.pathname.split('/')[3] || ''));
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname === '/.well-known/security.txt' && (req.method === 'GET' || req.method === 'HEAD')) {
      const contact = getSetting('legal_email', '').trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contact)) return sendJson(res, 404, { error: 'Introuvable.' }, req);
      const secBody = ['Contact: mailto:' + contact, 'Expires: ' + new Date(now() + 365 * 86400e3).toISOString(), 'Preferred-Languages: fr', 'Canonical: ' + APP_BASE + '/.well-known/security.txt', 'Policy: ' + APP_BASE + '/#/confidentialite', ''].join('\n');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...securityHeaders(req) });
      return res.end(req.method === 'HEAD' ? undefined : secBody);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Méthode non autorisée.' }, req);
    if (ON_CLOUDFLARE) return sendJson(res, 404, { error: 'Introuvable.' }, req); // fichiers statiques : assets Cloudflare
    let rel = 'index.html';
    if (url.pathname !== '/') {
      try { rel = decodeURIComponent(url.pathname.replace(/^\//, '')); } catch { return sendJson(res, 400, { error: 'Requête invalide.' }, req); }
    }
    const file = path.resolve(PUBLIC_DIR, rel);
    let realFile = null;
    try { if (fs.existsSync(file) && fs.statSync(file).isFile()) realFile = fs.realpathSync(file); } catch {}
    let realPublic = PUBLIC_DIR;
    try { realPublic = fs.realpathSync(PUBLIC_DIR); } catch {}
    if (realFile && realFile.startsWith(realPublic + path.sep) && !path.basename(realFile).startsWith('.')) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store', ...securityHeaders(req) });
      return res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(file));
    }
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store', ...securityHeaders(req) });
    return res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')));
  } catch (e) {
    if (e && e.code === 'PAYLOAD_TOO_LARGE') return sendJson(res, 413, { error: 'Requête trop volumineuse.' }, req);
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'Erreur interne.' }, req);
  }
}
const server = ON_CLOUDFLARE ? null : http.createServer(handleRequest);
if (server) {
  server.headersTimeout = 20000; /* en-têtes lents coupés vite (anti slow-loris) */
  server.requestTimeout = 60000;
  server.keepAliveTimeout = 5000;
  server.on('error', (e) => { console.error('[RavenCash] Erreur serveur:', e.message); process.exitCode = 1; });
}
if (!ON_CLOUDFLARE) {
  db = new DatabaseSync(DB_PATH);
  initDatabase();
}
if (!ON_CLOUDFLARE && process.env.NODE_ENV === 'production') {
  const warns = [];
  if (!process.env.APP_URL) warns.push('APP_URL manquant (liens email/légaux et cookies Secure à vérifier)');
  const ls = legalStatus();
  if (!ls.complete) warns.push('Mentions légales incomplètes : ' + ls.missing.map(x => x.label).join(', '));
  if (!mailConfigured()) warns.push('Messagerie non configurée : vérification email et réinitialisation indisponibles');
  const admins = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin' AND status='active'").get().c;
  const admins2fa = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin' AND status='active' AND totp_enabled=1").get().c;
  if (admins && !admins2fa) warns.push('Aucun administrateur avec la 2FA activée : active la 2FA dans Profil');
  if (!admins && !process.env.ADMIN_EMAIL) warns.push('Aucun administrateur : le premier compte inscrit deviendra administrateur');
  for (const w of warns) console.warn('[RavenCash] Production : ' + w + '.');
}
if (server) server.listen(PORT, HOST, () => console.log(`[RavenCash] http://${HOST}:${PORT} — le premier compte créé devient administrateur.`));
/* Arrêt propre (déploiement/redémarrage sans corruption de la base) */
let shuttingDown = false;
for (const sig of ON_CLOUDFLARE ? [] : ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    if (shuttingDown) return; shuttingDown = true;
    console.log('[RavenCash] Arrêt en cours (' + sig + ')…');
    server.close(() => { try { db.close(); } catch {} process.exit(0); });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

/* ---------------- Cloudflare Workers : Durable Object unique ----------------
   Tout le code ci-dessus tourne dans UN Durable Object (« ravencash-main ») :
   sa base SQLite synchronisée remplace le fichier data.db, l'acteur unique
   sérialise les écritures (comme le fichier local), et les requêtes Fetch sont
   traduites en req/res façon Node pour réutiliser handleRequest tel quel.
   Les fichiers de public/ sont servis par les assets Cloudflare (wrangler.toml). */
async function handleCfFetch(request, owner) {
  const u = new URL(request.url);
  if (u.pathname === '/__cron') {
    await runPeriodicTasks();
    try { await owner.ctx.storage.setAlarm(Date.now() + 20 * 60 * 1000); } catch {}
    return new Response('ok', { status: 200 });
  }
  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  if (!headers['x-forwarded-for'] && headers['cf-connecting-ip']) headers['x-forwarded-for'] = headers['cf-connecting-ip'];
  if (!headers['x-forwarded-proto']) headers['x-forwarded-proto'] = 'https';
  const meth = (request.method || 'GET').toUpperCase();
  let bodyBuf = Buffer.alloc(0);
  if (meth !== 'GET' && meth !== 'HEAD') { try { bodyBuf = Buffer.from(await request.arrayBuffer()); } catch {} }
  const req = {
    method: meth, url: u.pathname + u.search, headers, socket: { remoteAddress: '' },
    on(ev, cb) {
      if (ev === 'data') { if (bodyBuf.length) cb(bodyBuf); }
      else if (ev === 'end') { queueMicrotask(cb); }
      else if (ev === 'error') { this._errCb = cb; }
      return this;
    }
  };
  const hdrs = {};
  const res = {
    statusCode: 200, headersSent: false, _chunks: [],
    setHeader(k, v) { hdrs[String(k).toLowerCase()] = v; },
    getHeader(k) { return hdrs[String(k).toLowerCase()]; },
    writeHead(code, h) {
      this.statusCode = code;
      if (h) for (const [k, v] of Object.entries(h)) this.setHeader(k, v);
      this.headersSent = true; return this;
    },
    end(data) {
      if (data !== undefined && data !== null) this._chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
      this.headersSent = true;
    }
  };
  await handleRequest(req, res);
  const out = new Headers();
  for (const [k, v] of Object.entries(hdrs)) {
    if (Array.isArray(v)) v.forEach(x => out.append(k, String(x))); else out.append(k, String(v));
  }
  return new Response(res._chunks.length ? Buffer.concat(res._chunks) : null, { status: res.statusCode, headers: out });
}
let CfDurableObject = class {};
if (ON_CLOUDFLARE) { try { CfDurableObject = require('cloudflare:workers').DurableObject || CfDurableObject; } catch {} }
class RavenCashApp extends CfDurableObject {
  constructor(ctx) {
    super(ctx);
    this.ctx = ctx;
    ctx.blockConcurrencyWhile(async () => {
      if (!db) { db = cfDbAdapter(ctx.storage.sql); initDatabase(); }
      try { await ctx.storage.setAlarm(Date.now() + 20 * 60 * 1000); } catch {}
    });
  }
  async fetch(request) { return handleCfFetch(request, this); }
  async alarm() {
    try { await runPeriodicTasks(); } catch (e) { console.error('[RavenCash] Tâche planifiée:', e && e.message); }
    try { await this.ctx.storage.setAlarm(Date.now() + 20 * 60 * 1000); } catch {}
  }
}
if (ON_CLOUDFLARE) module.exports = { RavenCashApp };
