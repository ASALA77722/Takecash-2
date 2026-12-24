/* Takecash — serveur (Node >=22, zéro dépendance, SQLite intégré via node:sqlite)
   Architecture modulaire : chaque fournisseur publicitaire = 1 ligne `providers`
   + un secret HMAC pour son postback. Ajouter un fournisseur = l'insérer en base
   (ou via l'admin) et activer son module — aucun rebuild du site. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const net = require('node:net');
const tls = require('node:tls');

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DB_PATH = process.env.DATABASE_PATH || path.join(__dirname, 'data.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');

/* ---------------- Schéma ---------------- */
db.exec(`
CREATE TABLE IF NOT EXISTS users(
 id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL DEFAULT '',
 name TEXT NOT NULL, dob TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'user',
 status TEXT NOT NULL DEFAULT 'active', email_verified INTEGER NOT NULL DEFAULT 0,
 verify_token TEXT DEFAULT '', reset_token TEXT DEFAULT '', reset_expires INTEGER DEFAULT 0,
 signup_ip TEXT DEFAULT '', device_id TEXT DEFAULT '', flagged INTEGER NOT NULL DEFAULT 0,
 balance_cents INTEGER NOT NULL DEFAULT 0, pending_cents INTEGER NOT NULL DEFAULT 0,
 total_earned_cents INTEGER NOT NULL DEFAULT 0, bonus_total_cents INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL, last_login_at INTEGER DEFAULT 0);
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
 created_at INTEGER NOT NULL);`);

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
}

/* ---------------- Helpers ---------------- */
const now = () => Date.now();
const uid = (n = 24) => crypto.randomBytes(n).toString('hex');
const hashPw = (pw) => { const s = uid(16); return s + ':' + crypto.scryptSync(pw, s, 64).toString('hex'); };
const checkPw = (pw, stored) => { try { const [s, h] = stored.split(':'); return crypto.timingSafeEqual(Buffer.from(h, 'hex'), crypto.scryptSync(pw, s, 64)); } catch { return false; } };
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const eur = (c) => (c / 100).toFixed(2).replace('.', ',') + ' €';
const getSetting = (k, d) => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : d; };
const setSetting = (k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
const notify = (userId, title, body) => db.prepare('INSERT INTO notifications(user_id,title,body,created_at) VALUES(?,?,?,?)').run(userId, title, body, now());
const audit = (adminId, action, detail) => db.prepare('INSERT INTO audit_logs(admin_id,action,detail,created_at) VALUES(?,?,?,?)').run(adminId, action, detail, now());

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
    let r = await ask('EHLO takecash.local', 250);
    const caps = r.lines.join(' ');
    if (!secure && /STARTTLS/i.test(caps)) {
      await ask('STARTTLS', 220);
      rd.detach(); sock.pause();
      const tsock = tls.connect({ socket: sock, servername: host });
      await new Promise((res, rej) => { tsock.once('secureConnect', res); tsock.once('error', rej); });
      sock = tsock; rd = smtpReader(sock);
      r = await ask('EHLO takecash.local', 250);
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
    const r = await fetch(process.env.MAIL_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: process.env.MAIL_FROM || 'no-reply@takecash', to, subject, text }) });
    if (!r.ok) throw new Error('Relais email HTTP ' + r.status);
    return true;
  }
  if (!process.env.SMTP_HOST) return false; // non configuré : jamais d'email fictif
  return sendMailSMTP(to, subject, text);
}

function ledger(userId, kind, amount, desc, ref = '') {
  const u = db.prepare('SELECT balance_cents FROM users WHERE id=?').get(userId);
  const after = u.balance_cents + amount;
  db.prepare('UPDATE users SET balance_cents=? WHERE id=?').run(after, userId);
  db.prepare('INSERT INTO transactions(user_id,kind,amount_cents,balance_after,description,ref,created_at) VALUES(?,?,?,?,?,?,?)').run(userId, kind, amount, after, desc, ref, now());
  return after;
}
function ageOf(dob) { if (!dob) return 0; const d = new Date(dob), t = new Date(); let a = t.getFullYear() - d.getFullYear(); if (t < new Date(t.getFullYear(), d.getMonth(), d.getDate())) a--; return a; }

/* Récompense différée : la trésorerie doit couvrir la promesse avant tout crédit. */
function validateConversion(conv, revenueCents) {
  const treasury = parseInt(getSetting('treasury_cents', '0'), 10);
  if (treasury < conv.reward_cents) {
    db.prepare("UPDATE conversions SET status='pending', note='Trésorerie insuffisante : crédit différé (protection Takecash)' WHERE id=?").run(conv.id);
    notify(conv.user_id, 'Récompense en attente', 'Votre mission est validée mais son crédit est différé par protection de trésorerie.');
    return { ok: false, reason: 'treasury' };
  }
  setSetting('treasury_cents', treasury - conv.reward_cents + revenueCents);
  setSetting('revenue_total_cents', parseInt(getSetting('revenue_total_cents', '0'), 10) + revenueCents);
  db.prepare("UPDATE conversions SET status='validated', revenue_cents=?, validated_at=?, note='' WHERE id=?").run(revenueCents, now(), conv.id);
  db.prepare('UPDATE users SET pending_cents=MAX(pending_cents-?,0), total_earned_cents=total_earned_cents+? WHERE id=?')
    .run(conv.reward_cents, conv.reward_cents, conv.user_id);
  ledger(conv.user_id, 'mission', conv.reward_cents, 'Récompense mission validée', 'conv:' + conv.id);
  notify(conv.user_id, 'Récompense créditée', `Vous avez gagné ${eur(conv.reward_cents)} pour votre mission validée.`);
  return { ok: true };
}

/* ---------------- Initialisation (aucune donnée inventée) ----------------
   - Paramètres par défaut à 0 : aucun argent fictif, aucun bonus promis non financé.
   - Catégories de missions par défaut : structure du site, modifiable par l'admin.
   - Administrateur créé UNIQUEMENT si ADMIN_EMAIL + ADMIN_PASSWORD sont définis
     dans l'environnement et qu'aucun administrateur n'existe encore. */
function seed() {
  const defaults = { withdraw_min_cents: 500, withdraw_methods: 'PayPal,Virement bancaire', treasury_cents: 0, revenue_total_cents: 0,
    bonus_weekly_1: 0, bonus_weekly_2: 0, bonus_weekly_3: 0, bonus_monthly_1: 0, bonus_monthly_2: 0, bonus_monthly_3: 0, require_verified: 0, palier_points: 1500000, palier_reward_cents: 0 };
  for (const [k, v] of Object.entries(defaults)) if (getSetting(k, null) === null) setSetting(k, v);
  if (db.prepare('SELECT COUNT(*) c FROM categories').get().c === 0) {
    const cats = [
      ['videos', 'Vidéos publicitaires', ''], ['sondages', 'Sondages rémunérés', ''],
      ['jeux', 'Jeux & applications', ''], ['visites', 'Visites de sites', ''], ['offres', 'Offres partenaires', '']];
    cats.forEach((c, i) => db.prepare('INSERT INTO categories(slug,name,icon,sort) VALUES(?,?,?,?)').run(c[0], c[1], c[2], i));
  }
  const hasAdmin = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin'").get().c > 0;
  if (!hasAdmin && process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    db.prepare('INSERT INTO users(email,password_hash,name,dob,role,email_verified,created_at) VALUES(?,?,?,?,?,1,?)')
      .run(process.env.ADMIN_EMAIL.toLowerCase(), hashPw(process.env.ADMIN_PASSWORD), process.env.ADMIN_NAME || 'Administrateur Takecash', process.env.ADMIN_DOB || '', 'admin', now());
    console.log('[Takecash] Administrateur créé depuis ADMIN_EMAIL / ADMIN_PASSWORD.');
  }
  // Sinon : le premier compte inscrit deviendra automatiquement administrateur (voir /register).
}
seed();

/* Synchronisation des offres d'un fournisseur API : JSON attendu = tableau (ou {offers:[...]})
   d'objets {id, title, description?, reward_cents|payout (en centimes ou €), duration?, conditions?, url?, category?}. */
async function syncProviderOffers(prov) {
  if (!prov.api_url) throw new Error('Aucune URL API configurée pour ce fournisseur.');
  const res = await fetch(prov.api_url, { headers: { Accept: 'application/json', ...(prov.api_key ? { Authorization: 'Bearer ' + prov.api_key } : {}) } });
  if (!res.ok) throw new Error('API du fournisseur : HTTP ' + res.status);
  const data = await res.json();
  const offers = Array.isArray(data) ? data : (data.offers || data.data || data.results || []);
  const catBySlug = (slug) => db.prepare('SELECT id FROM categories WHERE slug=?').get(slug || '');
  let count = 0;
  for (const o of offers) {
    const extId = String(o.id || o.external_id || o.offer_id || '');
    if (!extId || !o.title) continue;
    const reward = Math.round(o.reward_cents ?? o.payout_cents ?? ((o.payout_eur ?? o.reward_eur ?? o.payout ?? o.reward ?? 0) * 100));
    if (!reward) continue;
    const cat = catBySlug(o.category) || catBySlug(prov.kind) || catBySlug('offres') || db.prepare('SELECT id FROM categories ORDER BY sort LIMIT 1').get();
    if (!cat) continue;
    const existing = db.prepare('SELECT id FROM missions WHERE provider_id=? AND external_id=?').get(prov.id, extId);
    if (existing) db.prepare('UPDATE missions SET title=?, description=?, reward_cents=?, points=?, conditions=?, duration=?, external_url=?, category_id=?, enabled=1 WHERE id=?')
      .run(o.title, o.description || '', reward, reward, o.conditions || '', o.duration || '', o.url || o.external_url || '', cat.id, existing.id);
    else db.prepare('INSERT INTO missions(provider_id,category_id,title,description,reward_cents,points,conditions,duration,external_url,external_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(prov.id, cat.id, o.title, o.description || '', reward, reward, o.conditions || '', o.duration || '', o.url || o.external_url || '', extId, now());
    count++;
  }
  return count;
}

/* ---------------- HTTP helpers ---------------- */
const rate = new Map();
function rateLimited(key, max, windowMs) { const t = now(); const a = (rate.get(key) || []).filter(x => t - x < windowMs); a.push(t); rate.set(key, a); return a.length > max; }
function readBody(req) { return new Promise((res, rej) => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); }); req.on('end', () => { try { res(d ? JSON.parse(d) : {}); } catch { res({}); } }); req.on('error', rej); }); }
function sendJson(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function cookieUser(req) {
  const auth = (req.headers.authorization || '').match(/^Bearer ([a-f0-9]+)$/i);
  const m = auth || (req.headers.cookie || '').match(/tc_session=([a-f0-9]+)/); if (!m) return null;
  const s = db.prepare('SELECT user_id, expires FROM sessions WHERE token_hash=?').get(sha(m[1]));
  if (!s || s.expires < now()) return null;
  return db.prepare('SELECT * FROM users WHERE id=?').get(s.user_id) || null;
}
function makeSession(res, userId) {
  const tok = uid(32);
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires) VALUES(?,?,?)').run(sha(tok), userId, now() + 7 * 86400e3);
  res.setHeader('Set-Cookie', `tc_session=${tok}; HttpOnly; Path=/; Max-Age=${7 * 86400}; SameSite=Lax`);
  return tok;
}
const pubUser = (u) => u && ({ id: u.id, email: u.email, name: u.name, dob: u.dob, age: ageOf(u.dob), role: u.role, status: u.status, email_verified: !!u.email_verified,
  balance_cents: u.balance_cents, pending_cents: u.pending_cents, total_earned_cents: u.total_earned_cents, bonus_total_cents: u.bonus_total_cents, flagged: u.flagged });
const applyMacros = (url, uid, ext) => (url || '').replaceAll('{user_id}', String(uid)).replaceAll('{subid}', String(uid)).replaceAll('{external_id}', String(ext || '')).replaceAll('{click_id}', String(ext || ''));
const totalPoints = (uid) => db.prepare("SELECT COALESCE(SUM(points),0) p FROM conversions WHERE user_id=? AND status='validated'").get(uid).p;
function palierInfo(userId) {
  const threshold = +getSetting('palier_points', 1500000), reward = +getSetting('palier_reward_cents', 0);
  const points = userId ? totalPoints(userId) : 0;
  const claim = userId ? db.prepare('SELECT * FROM palier_claims WHERE user_id=?').get(userId) : null;
  return { palier_points: threshold, palier_reward_cents: reward, points, progress_pct: threshold > 0 ? Math.min(100, Math.floor(points / threshold * 100)) : 0,
    remaining: Math.max(0, threshold - points), claimed: !!claim, claimed_at: claim ? claim.created_at : null, can_claim: !!userId && points >= threshold && !claim && reward > 0 };
}
function periodStart(type) { const d = new Date(); if (type === 'monthly') return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime(); }
function leaderboard(type) {
  const start = periodStart(type);
  const rows = db.prepare(`SELECT u.id, u.name, SUM(c.points) pts, SUM(c.reward_cents) earned FROM conversions c JOIN users u ON u.id=c.user_id
    WHERE c.status='validated' AND c.validated_at>=? GROUP BY u.id ORDER BY pts DESC LIMIT 50`).all(start);
  return rows.map((r, i) => ({ rank: i + 1, user_id: r.id, name: r.name, points: r.pts, earned_cents: r.earned }));
}
function publicSettings() {
  return { withdraw_min_cents: +getSetting('withdraw_min_cents', 500), withdraw_methods: getSetting('withdraw_methods', 'PayPal,Virement bancaire').split(',').map(s => s.trim()).filter(Boolean),
    bonus_weekly: [1, 2, 3].map(i => +getSetting('bonus_weekly_' + i, 0)), bonus_monthly: [1, 2, 3].map(i => +getSetting('bonus_monthly_' + i, 0)), require_verified: getSetting('require_verified', '0') === '1', palier_points: +getSetting('palier_points', 1500000), palier_reward_cents: +getSetting('palier_reward_cents', 0) };
}

/* ---------------- API ---------------- */
async function api(req, res, url) {
  const P = url.pathname, M = req.method;
  const body = M === 'POST' ? await readBody(req) : {};
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const user = cookieUser(req);

  if (P === '/api/public' && M === 'GET') {
    return sendJson(res, 200, {
      categories: db.prepare('SELECT * FROM categories WHERE enabled=1 ORDER BY sort').all().map(c => ({ ...c, missions: db.prepare(`SELECT m.*, p.name provider_name, p.slug provider_slug FROM missions m JOIN providers p ON p.id=m.provider_id WHERE m.category_id=? AND m.enabled=1 AND p.enabled=1 ORDER BY m.reward_cents DESC`).all(c.id) })),
      providers: db.prepare('SELECT slug,name,kind,description,integration_type,wall_url FROM providers WHERE enabled=1').all(),
      settings: publicSettings(), leaderboard_weekly: leaderboard('weekly').slice(0, 10) });
  }
  if (P === '/api/leaderboard' && M === 'GET') {
    const type = url.searchParams.get('type') === 'monthly' ? 'monthly' : 'weekly';
    const rows = leaderboard(type);
    const mine = user ? (rows.find(r => r.user_id === user.id) || null) : null;
    return sendJson(res, 200, { type, rows, mine, palier: palierInfo(user ? user.id : null), settings: publicSettings(), period_start: periodStart(type) });
  }
  if (P === '/api/auth/register' && M === 'POST') {
    if (rateLimited('reg:' + ip, 5, 3600e3)) return sendJson(res, 429, { error: 'Trop de tentatives. Réessayez plus tard.' });
    const { email, password, name, dob, device_id, accept_terms } = body;
    if (!accept_terms) return sendJson(res, 400, { error: 'Vous devez accepter les conditions d\u2019utilisation.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || '')) return sendJson(res, 400, { error: 'Adresse email invalide.' });
    if (!password || password.length < 8) return sendJson(res, 400, { error: 'Mot de passe : 8 caractères minimum.' });
    if (!dob || ageOf(dob) < 18) return sendJson(res, 400, { error: 'Takecash est réservé aux personnes de 18 ans et plus (conditions des partenaires).' });
    if (db.prepare('SELECT id FROM users WHERE email=?').get(email.toLowerCase())) return sendJson(res, 409, { error: 'Un compte existe déjà avec cet email.' });
    const sameIp = db.prepare('SELECT COUNT(*) c FROM users WHERE signup_ip=?').get(ip).c;
    const sameDevice = device_id ? db.prepare('SELECT COUNT(*) c FROM users WHERE device_id=?').get(device_id).c : 0;
    const flagged = (sameIp >= 3 || sameDevice >= 2) ? 1 : 0;
    const token = uid(20);
    const isFirst = db.prepare('SELECT COUNT(*) c FROM users').get().c === 0;
    const role = isFirst ? 'admin' : 'user';
    const id = db.prepare('INSERT INTO users(email,password_hash,name,dob,role,verify_token,signup_ip,device_id,flagged,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(email.toLowerCase(), hashPw(password), (name || 'Utilisateur').slice(0, 60), dob, role, token, ip, device_id || '', flagged, now()).lastInsertRowid;
    const sessionToken = makeSession(res, id);
    notify(id, 'Bienvenue sur Takecash', 'Vérifiez votre email pour activer les récompenses.');
    let mailSent = false;
    try { mailSent = await sendMail(email.toLowerCase(), 'Vérifiez votre email Takecash',
      'Bonjour,\r\n\r\nConfirmez votre adresse email pour activer les récompenses Takecash :\r\n' + APP_BASE + '/#/verify/' + token + '\r\n\r\nSi vous n\u2019êtes pas à l\u2019origine de cette inscription, ignorez cet email.'); }
    catch (e) { console.error('[Takecash] Échec envoi email de vérification:', e.message); }
    return sendJson(res, 201, { ok: true, token: sessionToken, mail_sent: mailSent, flagged: !!flagged, is_first_admin: isFirst, user: pubUser(db.prepare('SELECT * FROM users WHERE id=?').get(id)),
      message: isFirst ? 'Compte administrateur créé Vous êtes connecté.' : mailSent ? 'Compte créé Un email de vérification vient de vous être envoyé.' : 'Compte créé Vous êtes connecté, bienvenue !' });
  }
  if (P === '/api/auth/verify' && M === 'POST') {
    const u = db.prepare('SELECT * FROM users WHERE verify_token=?').get(body.token || '');
    if (!u) return sendJson(res, 400, { error: 'Lien de vérification invalide ou déjà utilisé.' });
    db.prepare("UPDATE users SET email_verified=1, verify_token='' WHERE id=?").run(u.id);
    return sendJson(res, 200, { ok: true });
  }
  if (P === '/api/auth/forgot' && M === 'POST') {
    const u = db.prepare('SELECT * FROM users WHERE email=?').get((body.email || '').toLowerCase());
    if (!u) return sendJson(res, 200, { ok: true, message: 'Si un compte existe, un email de réinitialisation a été envoyé.' });
    const t = uid(20);
    db.prepare('UPDATE users SET reset_token=?, reset_expires=? WHERE id=?').run(t, now() + 3600e3, u.id);
    let mailSent = false;
    try { mailSent = await sendMail(u.email, 'Réinitialisation de votre mot de passe Takecash',
      'Bonjour,\r\n\r\nRéinitialisez votre mot de passe Takecash (lien valable 1 heure) :\r\n' + APP_BASE + '/#/reset/' + t + '\r\n\r\nSi vous n\u2019êtes pas à l\u2019origine de cette demande, ignorez cet email.'); }
    catch (e) { console.error('[Takecash] Échec envoi email de réinitialisation:', e.message); }
    return sendJson(res, 200, { ok: true, mail_sent: mailSent, message: mailSent ? 'Si un compte correspond à cet email, un lien de réinitialisation vient d’y être envoyé.' : 'L’envoi de l’email n’a pas pu être effectué (messagerie non configurée par l’exploitant) : contactez l’assistance.' });
  }
  if (P === '/api/auth/reset' && M === 'POST') {
    const u = db.prepare('SELECT * FROM users WHERE reset_token=? AND reset_expires>?').get(body.token || '', now());
    if (!u || !body.password || body.password.length < 8) return sendJson(res, 400, { error: 'Lien invalide/expiré ou mot de passe trop court.' });
    db.prepare("UPDATE users SET password_hash=?, reset_token='', reset_expires=0 WHERE id=?").run(hashPw(body.password), u.id);
    return sendJson(res, 200, { ok: true });
  }
  if (P === '/api/auth/login' && M === 'POST') {
    if (rateLimited('login:' + ip, 10, 900e3)) return sendJson(res, 429, { error: 'Trop de tentatives de connexion.' });
    const u = db.prepare('SELECT * FROM users WHERE email=?').get((body.email || '').toLowerCase());
    if (!u || !checkPw(body.password || '', u.password_hash)) return sendJson(res, 401, { error: 'Email ou mot de passe incorrect.' });
    if (u.status === 'banned') return sendJson(res, 403, { error: 'Compte suspendu. Contactez l\u2019assistance.' });
    const tok = makeSession(res, u.id);
    db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(now(), u.id);
    return sendJson(res, 200, { ok: true, user: pubUser(u), token: tok });
  }
  if (P === '/api/auth/logout' && M === 'POST') {
    const m = (req.headers.authorization || '').match(/^Bearer ([a-f0-9]+)$/i) || (req.headers.cookie || '').match(/tc_session=([a-f0-9]+)/);
    if (m) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(m[1]));
    res.setHeader('Set-Cookie', 'tc_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
    return sendJson(res, 200, { ok: true });
  }
  if (P === '/api/me' && M === 'GET') return sendJson(res, 200, { user: user ? { ...pubUser(user), points: totalPoints(user.id) } : null, settings: publicSettings(), palier: palierInfo(user ? user.id : null) });
  if (!user) return sendJson(res, 401, { error: 'Connexion requise.' });
  if (M === 'POST' && req.headers['x-takecash'] !== '1') return sendJson(res, 403, { error: 'Requête refusée (protection CSRF).' });
  if (user.status === 'banned') return sendJson(res, 403, { error: 'Compte suspendu.' });

  if (P === '/api/support' && M === 'POST') {
    const id = db.prepare('INSERT INTO support_messages(user_id,subject,message,created_at) VALUES(?,?,?,?)').run(user.id, (body.subject || 'Assistance').slice(0, 120), (body.message || '').slice(0, 2000), now()).lastInsertRowid;
    notify(user.id, 'Message envoyé à l\u2019assistance', 'Votre demande #' + id + ' a bien été transmise.');
    return sendJson(res, 201, { ok: true, id });
  }
  if (P === '/api/change-password' && M === 'POST') {
    if (!checkPw(body.current || '', user.password_hash)) return sendJson(res, 401, { error: 'Mot de passe actuel incorrect.' });
    if (!body.password || body.password.length < 8) return sendJson(res, 400, { error: 'Nouveau mot de passe : 8 caractères minimum.' });
    db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPw(body.password), user.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id); // révoque toutes les sessions, reconnexion requise
    res.setHeader('Set-Cookie', 'tc_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
    return sendJson(res, 200, { ok: true, message: 'Mot de passe mis à jour. Reconnectez-vous.' });
  }
  if (P === '/api/profile' && M === 'POST') {
    db.prepare('UPDATE users SET name=? WHERE id=?').run((body.name || user.name).slice(0, 60), user.id);
    return sendJson(res, 200, { ok: true, user: pubUser(db.prepare('SELECT * FROM users WHERE id=?').get(user.id)) });
  }
  if (P === '/api/notifications' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50').all(user.id) });
  if (P === '/api/notifications/read' && M === 'POST') { db.prepare('UPDATE notifications SET is_read=1 WHERE user_id=?').run(user.id); return sendJson(res, 200, { ok: true }); }

  if (P === '/api/missions/start' && M === 'POST') {
    if (getSetting('require_verified', '0') === '1' && !user.email_verified) return sendJson(res, 403, { error: 'Vérifiez votre email avant de démarrer une mission.' });
    const m = db.prepare(`SELECT m.*, p.enabled p_enabled, p.slug p_slug, p.validation_mode FROM missions m JOIN providers p ON p.id=m.provider_id WHERE m.id=? AND m.enabled=1`).get(body.mission_id);
    if (!m || !m.p_enabled) return sendJson(res, 404, { error: 'Mission indisponible.' });
    const ext = m.p_slug + '-' + uid(12);
    const id = db.prepare('INSERT INTO conversions(user_id,mission_id,provider_id,external_id,status,reward_cents,points,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(user.id, m.id, m.provider_id, ext, 'pending', m.reward_cents, m.points, now()).lastInsertRowid;
    db.prepare('UPDATE users SET pending_cents=pending_cents+? WHERE id=?').run(m.reward_cents, user.id);
    notify(user.id, 'Mission démarrée', `« ${m.title} » — ${eur(m.reward_cents)} promis si le partenaire valide.`);
    return sendJson(res, 201, { ok: true, conversion_id: id, external_id: ext, url: m.external_url ? applyMacros(m.external_url, user.id, ext) : null, message: m.validation_mode === 'manuel' ? 'Mission démarrée. Faites l\u2019action chez le partenaire, puis cliquez « J\u2019ai terminé » : un administrateur validera votre récompense.' : 'Mission démarrée chez le partenaire. Votre récompense sera créditée automatiquement dès réception de la validation du partenaire.' });
  }
  if (P.startsWith('/api/conversions/') && P.endsWith('/complete') && M === 'POST') {
    const id = +P.split('/')[3];
    const c = db.prepare('SELECT c.*, p.validation_mode FROM conversions c JOIN providers p ON p.id=c.provider_id WHERE c.id=? AND c.user_id=?').get(id, user.id);
    if (!c || c.status !== 'pending') return sendJson(res, 404, { error: 'Conversion introuvable ou déjà traitée.' });
    if (c.validation_mode !== 'manuel') return sendJson(res, 400, { error: 'Pour ce fournisseur, la validation se fait automatiquement par le partenaire.' });
    db.prepare("UPDATE conversions SET note=? WHERE id=?").run('Utilisateur : mission terminée, en vérification', id);
    notify(user.id, 'Mission marquée comme terminée', 'Un administrateur va vérifier et valider votre récompense.');
    return sendJson(res, 200, { ok: true, message: 'Merci ! Votre mission est en vérification par un administrateur.' });
  }

  if (P === '/api/palier/claim' && M === 'POST') {
    const info = palierInfo(user.id);
    if (info.claimed) return sendJson(res, 400, { error: 'Palier déjà réclamé.' });
    if (info.points < info.palier_points) return sendJson(res, 400, { error: `Pas encore : il vous reste ${info.remaining.toLocaleString('fr-FR')} points.` });
    if (!info.palier_reward_cents) return sendJson(res, 400, { error: 'Aucune récompense configurée pour ce palier.' });
    const treasury = +getSetting('treasury_cents', 0);
    if (treasury < info.palier_reward_cents) return sendJson(res, 200, { ok: true, deferred: true, message: 'Palier atteint ! La récompense sera versée dès que la trésorerie le permet — réessayez plus tard.' });
    setSetting('treasury_cents', treasury - info.palier_reward_cents);
    db.prepare('INSERT INTO palier_claims(user_id,points,amount_cents,created_at) VALUES(?,?,?,?)').run(user.id, info.points, info.palier_reward_cents, now());
    ledger(user.id, 'palier', info.palier_reward_cents, `Palier ${info.palier_points.toLocaleString('fr-FR')} points atteint`, 'palier');
    db.prepare('UPDATE users SET bonus_total_cents=bonus_total_cents+? WHERE id=?').run(info.palier_reward_cents, user.id);
    notify(user.id, 'Palier atteint', `Vous avez atteint ${info.palier_points.toLocaleString('fr-FR')} points : +${eur(info.palier_reward_cents)} crédités !`);
    return sendJson(res, 200, { ok: true, message: `Palier atteint : +${eur(info.palier_reward_cents)} crédités sur votre portefeuille.` });
  }
  if (P === '/api/wallet' && M === 'GET') {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    return sendJson(res, 200, { user: { ...pubUser(u), points: totalPoints(u.id) }, palier: palierInfo(u.id), settings: publicSettings(),
      transactions: db.prepare('SELECT * FROM transactions WHERE user_id=? ORDER BY id DESC LIMIT 100').all(user.id),
      withdrawals: db.prepare('SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 50').all(user.id),
      conversions: db.prepare(`SELECT c.*, m.title, p.validation_mode FROM conversions c JOIN missions m ON m.id=c.mission_id JOIN providers p ON p.id=c.provider_id WHERE c.user_id=? ORDER BY c.id DESC LIMIT 50`).all(user.id) });
  }
  if (P === '/api/withdrawals' && M === 'POST') {
    const amount = Math.round(+body.amount_cents || 0);
    const min = +getSetting('withdraw_min_cents', 500);
    const methods = getSetting('withdraw_methods', '').split(',').map(s => s.trim());
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    if (!methods.includes(body.method)) return sendJson(res, 400, { error: 'Moyen de retrait non autorisé.' });
    if (amount < min) return sendJson(res, 400, { error: `Seuil minimum : ${eur(min)}.` });
    if (amount > u.balance_cents) return sendJson(res, 400, { error: 'Solde disponible insuffisant.' });
    ledger(user.id, 'withdrawal_hold', -amount, `Demande de retrait (${body.method})`, 'withdrawal');
    const id = db.prepare('INSERT INTO withdrawals(user_id,amount_cents,method,method_detail,created_at) VALUES(?,?,?,?,?)')
      .run(user.id, amount, body.method, (body.method_detail || '').slice(0, 80), now()).lastInsertRowid;
    notify(user.id, 'Retrait demandé', `${eur(amount)} via ${body.method} — en cours de traitement par l\u2019admin.`);
    return sendJson(res, 201, { ok: true, id });
  }

  /* ---- Postback partenaire (webhook signé HMAC, idempotent) ---- */
  // (route traitée dans le handler principal car sans session utilisateur)

  /* ---- Administration ---- */
  if (P.startsWith('/api/admin/')) {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé aux administrateurs.' });
    if (P === '/api/admin/overview' && M === 'GET') {
      const q = (s) => db.prepare(s).get().v;
      const treasury = +getSetting('treasury_cents', 0), revenue = +getSetting('revenue_total_cents', 0);
      const rewards = q("SELECT COALESCE(SUM(amount_cents),0) v FROM transactions WHERE kind='mission'");
      const bonuses = q("SELECT COALESCE(SUM(amount_cents),0) v FROM transactions WHERE kind='bonus'");
      const paidOut = q("SELECT COALESCE(SUM(amount_cents),0) v FROM withdrawals WHERE status='paid'");
      const palierPaid = q("SELECT COALESCE(SUM(amount_cents),0) v FROM palier_claims");
      const owed = q('SELECT COALESCE(SUM(balance_cents),0) v FROM users');
      return sendJson(res, 200, { treasury_cents: treasury, revenue_cents: revenue, rewards_cents: rewards, bonuses_cents: bonuses, paid_out_cents: paidOut,
        margin_cents: revenue - rewards - bonuses - palierPaid, palier_cents: palierPaid, owed_cents: owed, users: q('SELECT COUNT(*) v FROM users'),
        pending_conversions: q("SELECT COUNT(*) v FROM conversions WHERE status='pending'"),
        pending_withdrawals: q("SELECT COUNT(*) v FROM withdrawals WHERE status='pending'"), providers_count: q('SELECT COUNT(*) v FROM providers'), missions_count: q('SELECT COUNT(*) v FROM missions'),
        flagged_users: q('SELECT COUNT(*) v FROM users WHERE flagged=1'),
        anomalies: db.prepare('SELECT id,email,name,signup_ip,device_id,flagged,created_at FROM users WHERE flagged=1 ORDER BY id DESC LIMIT 20').all() });
    }
    if (P === '/api/admin/users' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT id,email,name,dob,role,status,email_verified,flagged,balance_cents,pending_cents,total_earned_cents,created_at,signup_ip FROM users ORDER BY id DESC LIMIT 200').all() });
    if (P.startsWith('/api/admin/users/') && M === 'POST') {
      const id = +P.split('/')[4]; audit(user.id, 'user_update', 'user ' + id + ' ' + JSON.stringify(body));
      if (body.status) db.prepare('UPDATE users SET status=? WHERE id=?').run(body.status, id);
      if (body.role) db.prepare('UPDATE users SET role=? WHERE id=?').run(body.role, id);
      if (body.flagged !== undefined) db.prepare('UPDATE users SET flagged=? WHERE id=?').run(body.flagged ? 1 : 0, id);
      if (body.verify_email) { db.prepare("UPDATE users SET email_verified=1, verify_token='' WHERE id=?").run(id); notify(id, 'Email vérifié', 'Votre compte a été vérifié manuellement par un administrateur.'); }
      if (body.reset_password) {
        if (!body.reset_password || body.reset_password.length < 8) return sendJson(res, 400, { error: 'Mot de passe : 8 caractères minimum.' });
        db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPw(body.reset_password), id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
        notify(id, 'Mot de passe réinitialisé', 'Un administrateur a défini un nouveau mot de passe pour votre compte.');
      }
      return sendJson(res, 200, { ok: true });
    }
    if (P === '/api/admin/wallet-transfer' && M === 'POST') {
      const target = db.prepare('SELECT * FROM users WHERE id=?').get(+body.user_id);
      const amount = Math.round(+body.amount_cents || 0);
      const note = (body.note || 'Envoi de l\u2019administrateur').slice(0, 120);
      if (!target) return sendJson(res, 404, { error: 'Utilisateur introuvable.' });
      if (amount <= 0) return sendJson(res, 400, { error: 'Montant invalide.' });
      const treasury = +getSetting('treasury_cents', 0);
      if (body.direction === 'debit') {
        if (amount > target.balance_cents) return sendJson(res, 400, { error: 'Solde insuffisant chez cet utilisateur (' + eur(target.balance_cents) + ').' });
        ledger(target.id, 'admin_debit', -amount, 'Retrait par l\u2019administrateur : ' + note, 'admin');
        setSetting('treasury_cents', treasury + amount);
        notify(target.id, 'Montant débité', `${eur(amount)} débité de votre portefeuille : ${note}`);
        audit(user.id, 'wallet_debit', `${eur(amount)} -> user ${target.id} : ${note}`);
        return sendJson(res, 200, { ok: true, message: `${eur(amount)} débité du portefeuille de ${target.name}.`, balance_cents: db.prepare('SELECT balance_cents FROM users WHERE id=?').get(target.id).balance_cents });
      }
      if (treasury < amount) return sendJson(res, 400, { error: `Trésorerie insuffisante (${eur(treasury)}) : ajoutez d\u2019abord des fonds dans Paramètres.` });
      setSetting('treasury_cents', treasury - amount);
      db.prepare('UPDATE users SET total_earned_cents=total_earned_cents+? WHERE id=?').run(amount, target.id);
      ledger(target.id, 'admin_credit', amount, 'Envoi de l\u2019administrateur : ' + note, 'admin');
      notify(target.id, 'Argent reçu', `${eur(amount)} ont été ajoutés à votre portefeuille : ${note}`);
      audit(user.id, 'wallet_credit', `${eur(amount)} -> user ${target.id} : ${note}`);
      return sendJson(res, 200, { ok: true, message: `${eur(amount)} envoyés à ${target.name} ✔`, balance_cents: db.prepare('SELECT balance_cents FROM users WHERE id=?').get(target.id).balance_cents });
    }
    if (P === '/api/admin/wallet-transfers' && M === 'GET') {
      return sendJson(res, 200, { items: db.prepare("SELECT t.*, u.email FROM transactions t JOIN users u ON u.id=t.user_id WHERE t.kind IN ('admin_credit','admin_debit') ORDER BY t.id DESC LIMIT 50").all() });
    }
    if (P === '/api/admin/providers' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT * FROM providers ORDER BY id').all() });
    if (P === '/api/admin/providers' && M === 'POST' && body.slug) {
      if (!body.requires_cash_rewards) return sendJson(res, 400, { error: 'Fournisseur refusé : Takecash n\u2019intègre que des partenaires autorisant explicitement les récompenses en argent réel.' });
      const itype = ['missions', 'offerwall', 'api'].includes(body.integration_type) ? body.integration_type : 'missions';
      const vmode = body.validation_mode === 'manuel' ? 'manuel' : 'postback';
      const pauth = ['hmac', 'token', 'ip'].includes(body.postback_auth) ? body.postback_auth : 'hmac';
      const id = db.prepare('INSERT INTO providers(slug,name,kind,description,enabled,postback_secret,payout_cents,validation_mode,integration_type,wall_url,api_url,api_key,postback_auth,allowed_ips,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(body.slug, body.name || body.slug, body.kind || 'other', body.description || '', body.enabled ? 1 : 0, body.postback_secret || uid(16), +body.payout_cents || 0, vmode, itype, body.wall_url || '', body.api_url || '', body.api_key || '', pauth, body.allowed_ips || '', now()).lastInsertRowid;
      audit(user.id, 'provider_create', body.slug + ' (' + itype + '/' + vmode + '/' + pauth + ')');
      return sendJson(res, 201, { ok: true, id, note: 'Fournisseur créé. Postback : POST /api/postback/' + body.slug + ' (auth ' + pauth + ').' });
    }
    if (P.startsWith('/api/admin/providers/') && P.endsWith('/sync') && M === 'POST') {
      const id = +P.split('/')[4];
      const prov = db.prepare('SELECT * FROM providers WHERE id=?').get(id);
      if (!prov) return sendJson(res, 404, { error: 'Fournisseur introuvable.' });
      try { const n = await syncProviderOffers(prov); audit(user.id, 'provider_sync', prov.slug + ' x' + n); return sendJson(res, 200, { ok: true, count: n, message: n + ' offre(s) synchronisée(s) depuis ' + prov.name + '.' }); }
      catch (e) { return sendJson(res, 400, { error: 'Synchronisation échouée : ' + e.message }); }
    }
    if (P.startsWith('/api/admin/providers/') && M === 'POST') {
      const id = +P.split('/')[4];
      if (body.enabled !== undefined) db.prepare('UPDATE providers SET enabled=? WHERE id=?').run(body.enabled ? 1 : 0, id);
      if (body.payout_cents !== undefined) db.prepare('UPDATE providers SET payout_cents=? WHERE id=?').run(+body.payout_cents || 0, id);
      for (const col of ['wall_url', 'api_url', 'api_key', 'allowed_ips']) if (body[col] !== undefined) db.prepare(`UPDATE providers SET ${col}=? WHERE id=?`).run(body[col] || '', id);
      if (body.integration_type) db.prepare('UPDATE providers SET integration_type=? WHERE id=?').run(['missions', 'offerwall', 'api'].includes(body.integration_type) ? body.integration_type : 'missions', id);
      if (body.postback_auth) db.prepare('UPDATE providers SET postback_auth=? WHERE id=?').run(['hmac', 'token', 'ip'].includes(body.postback_auth) ? body.postback_auth : 'hmac', id);
      if (body.validation_mode) db.prepare('UPDATE providers SET validation_mode=? WHERE id=?').run(body.validation_mode === 'manuel' ? 'manuel' : 'postback', id);
      audit(user.id, 'provider_update', 'provider ' + id); return sendJson(res, 200, { ok: true });
    }
    if (P === '/api/admin/categories' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT * FROM categories ORDER BY sort').all() });
    if (P === '/api/admin/categories' && M === 'POST') {
      const id = db.prepare('INSERT INTO categories(slug,name,icon,enabled,sort) VALUES(?,?,?,?,?)').run(body.slug || uid(4), body.name, body.icon || '', body.enabled === false ? 0 : 1, +body.sort || 99).lastInsertRowid;
      audit(user.id, 'category_create', body.name); return sendJson(res, 201, { ok: true, id });
    }
    if (P.startsWith('/api/admin/categories/') && M === 'POST') { const id = +P.split('/')[4]; db.prepare('UPDATE categories SET enabled=? WHERE id=?').run(body.enabled ? 1 : 0, id); audit(user.id, 'category_toggle', '' + id); return sendJson(res, 200, { ok: true }); }
    if (P === '/api/admin/missions' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT m.*, p.name provider_name, c.name category_name FROM missions m JOIN providers p ON p.id=m.provider_id JOIN categories c ON c.id=m.category_id ORDER BY m.id DESC').all() });
    if (P === '/api/admin/missions' && M === 'POST') {
      const id = db.prepare('INSERT INTO missions(provider_id,category_id,title,description,reward_cents,points,conditions,duration,external_url,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(+body.provider_id, +body.category_id, body.title, body.description || '', +body.reward_cents || 0, +body.reward_cents || 0, body.conditions || '', body.duration || '', body.external_url || '', now()).lastInsertRowid;
      audit(user.id, 'mission_create', body.title); return sendJson(res, 201, { ok: true, id });
    }
    if (P.startsWith('/api/admin/missions/') && M === 'POST') { const id = +P.split('/')[4]; db.prepare('UPDATE missions SET enabled=? WHERE id=?').run(body.enabled ? 1 : 0, id); audit(user.id, 'mission_toggle', '' + id); return sendJson(res, 200, { ok: true }); }
    if (P === '/api/admin/conversions' && M === 'GET') return sendJson(res, 200, { items: db.prepare(`SELECT c.*, u.email, m.title, p.name provider_name FROM conversions c JOIN users u ON u.id=c.user_id JOIN missions m ON m.id=c.mission_id JOIN providers p ON p.id=c.provider_id ORDER BY c.id DESC LIMIT 200`).all() });
    if (P.startsWith('/api/admin/conversions/') && M === 'POST') {
      const id = +P.split('/')[4]; const c = db.prepare('SELECT * FROM conversions WHERE id=?').get(id);
      if (!c) return sendJson(res, 404, { error: 'Introuvable.' });
      if (body.action === 'reverse' && c.status === 'validated') {
        c.reward_cents && ledger(c.user_id, 'reversal', -c.reward_cents, 'Annulation de conversion (admin)', 'conv:' + id);
        db.prepare("UPDATE conversions SET status='reversed', note='Annulée par admin' WHERE id=?").run(id);
        setSetting('treasury_cents', +getSetting('treasury_cents', 0) + c.reward_cents);
        notify(c.user_id, 'Récompense annulée', 'Une conversion a été annulée par le partenaire/admin.');
        audit(user.id, 'conversion_reverse', 'conv ' + id); return sendJson(res, 200, { ok: true });
      }
      if (body.action === 'validate' && c.status === 'pending') {
        const prov = db.prepare('SELECT * FROM providers WHERE id=?').get(c.provider_id);
        const r = validateConversion(c, +body.revenue_cents || (prov ? prov.payout_cents : 0));
        audit(user.id, 'conversion_validate', 'conv ' + id); return sendJson(res, 200, r);
      }
      return sendJson(res, 400, { error: 'Action impossible dans cet état.' });
    }
    if (P === '/api/admin/withdrawals' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT w.*, u.email, u.name FROM withdrawals w JOIN users u ON u.id=w.user_id ORDER BY w.id DESC LIMIT 100').all() });
    if (P.startsWith('/api/admin/withdrawals/') && M === 'POST') {
      const id = +P.split('/')[4]; const w = db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id);
      if (!w || w.status !== 'pending') return sendJson(res, 400, { error: 'Demande déjà traitée.' });
      if (body.action === 'pay') { db.prepare("UPDATE withdrawals SET status='paid', processed_at=?, admin_note=? WHERE id=?").run(now(), body.note || 'Payé par l\u2019administrateur via son moyen de paiement', id); ledger(w.user_id, 'withdrawal_paid', 0, 'Retrait payé', 'w:' + id); notify(w.user_id, 'Retrait payé', `${eur(w.amount_cents)} traités.`); }
      else if (body.action === 'reject') { db.prepare("UPDATE withdrawals SET status='rejected', processed_at=?, admin_note=? WHERE id=?").run(now(), body.note || '', id); ledger(w.user_id, 'withdrawal_refund', w.amount_cents, 'Retrait refusé — remboursement du solde', 'w:' + id); notify(w.user_id, 'Retrait refusé', 'Le montant a été recrédité sur votre solde.'); }
      else if (body.action === 'approve') db.prepare("UPDATE withdrawals SET status='approved', admin_note=? WHERE id=?").run(body.note || '', id);
      else return sendJson(res, 400, { error: 'Action inconnue.' });
      audit(user.id, 'withdrawal_' + body.action, 'w ' + id); return sendJson(res, 200, { ok: true });
    }
    if (P === '/api/admin/settings' && M === 'GET') return sendJson(res, 200, { settings: publicSettings(), treasury_cents: +getSetting('treasury_cents', 0), mail_configured: !!(process.env.SMTP_HOST || process.env.MAIL_WEBHOOK_URL), raw: Object.fromEntries(db.prepare('SELECT key,value FROM settings').all().map(r => [r.key, r.value])) });
    if (P === '/api/admin/settings' && M === 'POST') {
      for (const [k, v] of Object.entries(body)) if (v !== undefined) setSetting(k, v);
      audit(user.id, 'settings_update', JSON.stringify(Object.keys(body))); return sendJson(res, 200, { ok: true });
    }
    if (P === '/api/admin/distribute-bonuses' && M === 'POST') {
      const type = body.period_type === 'monthly' ? 'monthly' : 'weekly';
      const start = periodStart(type); let paid = 0;
      for (const row of leaderboard(type).slice(0, 3)) {
        const amount = +getSetting(`bonus_${type}_${row.rank}`, 0);
        if (!amount) continue;
        try {
          db.prepare('INSERT INTO bonuses(user_id,period_type,period_start,rank,amount_cents,created_at) VALUES(?,?,?,?,?,?)').run(row.user_id, type, start, row.rank, amount, now());
        } catch { continue; } // idempotent : déjà distribué pour cette période
        if (+getSetting('treasury_cents', 0) < amount) { notify(row.user_id, 'Bonus différé', 'Bonus de classement en attente de trésorerie.'); continue; }
        setSetting('treasury_cents', +getSetting('treasury_cents', 0) - amount);
        db.prepare('UPDATE users SET bonus_total_cents=bonus_total_cents+? WHERE id=?').run(amount, row.user_id);
        ledger(row.user_id, 'bonus', amount, `Bonus classement ${type === 'weekly' ? 'hebdomadaire' : 'mensuel'} — rang ${row.rank}`, 'bonus');
        notify(row.user_id, 'Bonus de classement', `Rang ${row.rank} : +${eur(amount)} !`);
        paid++;
      }
      audit(user.id, 'bonuses_distributed', type + ' x' + paid);
      return sendJson(res, 200, { ok: true, paid, message: `${paid} bonus distribué(s) pour la période en cours (idempotent).` });
    }
    if (P === '/api/admin/support' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT s.*, u.email FROM support_messages s JOIN users u ON u.id=s.user_id ORDER BY s.id DESC LIMIT 100').all() });
    if (P === '/api/admin/audit' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100').all() });
    return sendJson(res, 404, { error: 'Route admin introuvable.' });
  }
  return sendJson(res, 404, { error: 'Introuvable.' });
}

/* Postback partenaire (hors session utilisateur).
   Authentification au choix du fournisseur : HMAC (défaut), token secret, ou IP autorisées.
   Champs acceptés : external_id|transaction_id, user_id, status (validated|completed|approved|success),
   reward_cents|amount|payout (montant en centimes ou €). Idempotent : un même identifiant externe
   ne peut jamais être crédité deux fois. Si la conversion n'existe pas encore (mur d'offres),
   elle est créée automatiquement pour l'utilisateur. */
async function postback(req, res, slug) {
  const body = await readBody(req);
  const prov = db.prepare('SELECT * FROM providers WHERE slug=? AND enabled=1').get(slug);
  if (!prov) return sendJson(res, 404, { error: 'Fournisseur inconnu/inactif.' });
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const extId = String(body.external_id || body.transaction_id || body.tx_id || '');
  const userId = body.user_id || body.uid || '';
  const rawStatus = String(body.status || '').toLowerCase();
  const mode = prov.postback_auth || 'hmac';
  let authOk = false;
  if (mode === 'token') authOk = String(body.token || req.headers['x-postback-token'] || '') === prov.postback_secret;
  else if (mode === 'ip') authOk = (prov.allowed_ips || '').split(',').map(x => x.trim()).filter(Boolean).includes(ip);
  else {
    const payload = `${extId}.${userId}.${body.status}`;
    const expect = crypto.createHmac('sha256', prov.postback_secret).update(payload).digest('hex');
    const got = String(body.signature || '');
    authOk = got.length === expect.length && crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(got));
  }
  if (!authOk) return sendJson(res, 401, { error: 'Authentification du postback refusée.' });
  const rewardFromBody = Math.round(body.reward_cents ?? body.amount_cents ?? body.payout_cents ?? ((body.reward_eur ?? body.payout ?? body.reward ?? 0) * 100));
  let conv = extId ? db.prepare('SELECT * FROM conversions WHERE provider_id=? AND external_id=?').get(prov.id, extId) : null;
  if (!conv) {
    if (!extId || !userId || !rewardFromBody) return sendJson(res, 404, { error: 'Conversion inconnue : identifiant, utilisateur et montant requis.' });
    const usr = db.prepare('SELECT id FROM users WHERE id=?').get(userId);
    if (!usr) return sendJson(res, 404, { error: 'Utilisateur inconnu.' });
    let mission = db.prepare("SELECT id FROM missions WHERE provider_id=? AND external_id='__postback__'").get(prov.id);
    if (!mission) {
      const cat = db.prepare("SELECT id FROM categories WHERE slug='offres'").get() || db.prepare('SELECT id FROM categories ORDER BY sort LIMIT 1').get();
      const mid = db.prepare("INSERT INTO missions(provider_id,category_id,title,description,reward_cents,points,external_id,enabled,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(prov.id, cat.id, 'Offre partenaire (' + prov.name + ')', 'Conversion créée automatiquement par postback (mur d\u2019offres).', rewardFromBody, rewardFromBody, '__postback__', 0, now()).lastInsertRowid;
      mission = { id: mid };
    }
    const cid = db.prepare('INSERT INTO conversions(user_id,mission_id,provider_id,external_id,status,reward_cents,points,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(usr.id, mission.id, prov.id, extId, 'pending', rewardFromBody, rewardFromBody, now()).lastInsertRowid;
    conv = db.prepare('SELECT * FROM conversions WHERE id=?').get(cid);
    db.prepare('UPDATE users SET pending_cents=pending_cents+? WHERE id=?').run(rewardFromBody, usr.id);
  }
  if (conv.status !== 'pending') return sendJson(res, 200, { ok: true, duplicate: true });
  if (['validated', 'completed', 'complete', 'approved', 'success', '1', 'true'].includes(rawStatus)) {
    const revenue = Math.round(body.revenue_cents ?? prov.payout_cents ?? 0);
    const r = validateConversion(conv, revenue);
    return sendJson(res, 200, { ok: true, ...r });
  }
  if (['rejected', 'denied', 'refused', '0', 'false', 'cancelled', 'canceled'].includes(rawStatus)) {
    db.prepare("UPDATE conversions SET status='rejected', note='Refusée par le partenaire' WHERE id=?").run(conv.id);
    db.prepare('UPDATE users SET pending_cents=MAX(pending_cents-?,0) WHERE id=?').run(conv.reward_cents, conv.user_id);
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 400, { error: 'Statut inconnu.' });
}

/* Synchro automatique des fournisseurs API toutes les 20 minutes. */
setInterval(() => {
  try {
    for (const p of db.prepare("SELECT * FROM providers WHERE integration_type='api' AND enabled=1 AND api_url<>''").all())
      syncProviderOffers(p).catch(e => console.error('[Takecash] Synchro ' + p.slug + ':', e.message));
  } catch {}
}, 20 * 60 * 1000);

/* ---------------- Serveur ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/health') return sendJson(res, 200, { ok: true, app: 'Takecash' });
    if (url.pathname.startsWith('/api/postback/')) return postback(req, res, url.pathname.split('/')[3]);
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '');
    const file = path.join(PUBLIC_DIR, rel);
    if (file.startsWith(PUBLIC_DIR) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(file));
    }
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' }); res.end(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')));
  } catch (e) { console.error(e); sendJson(res, 500, { error: 'Erreur interne.' }); }
});
server.listen(PORT, HOST, () => console.log(`[Takecash] http://${HOST}:${PORT} — le premier compte créé devient administrateur.`));
