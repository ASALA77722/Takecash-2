/* Takecash — serveur (Node >=22, zéro dépendance, SQLite intégré via node:sqlite)
   Architecture modulaire : chaque fournisseur publicitaire = 1 ligne `providers`
   + un secret HMAC pour son postback. Ajouter un fournisseur = l'insérer en base
   (ou via l'admin) et activer son module — aucun rebuild du site. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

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
 mode TEXT NOT NULL DEFAULT 'demo', enabled INTEGER NOT NULL DEFAULT 1,
 postback_secret TEXT NOT NULL DEFAULT '', payout_cents INTEGER NOT NULL DEFAULT 0,
 requires_cash_rewards INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS categories(
 id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
 icon TEXT DEFAULT '🎯', enabled INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS missions(
 id INTEGER PRIMARY KEY AUTOINCREMENT, provider_id INTEGER NOT NULL, category_id INTEGER NOT NULL,
 title TEXT NOT NULL, description TEXT DEFAULT '', reward_cents INTEGER NOT NULL, points INTEGER NOT NULL,
 conditions TEXT DEFAULT '', duration TEXT DEFAULT '', external_url TEXT DEFAULT '',
 enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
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
CREATE TABLE IF NOT EXISTS support_messages(
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, subject TEXT NOT NULL, message TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit_logs(
 id INTEGER PRIMARY KEY AUTOINCREMENT, admin_id INTEGER, action TEXT NOT NULL, detail TEXT DEFAULT '',
 created_at INTEGER NOT NULL);`);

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
  notify(conv.user_id, 'Récompense créditée 🎉', `Vous avez gagné ${eur(conv.reward_cents)} pour votre mission validée.`);
  return { ok: true };
}

/* ---------------- Seed (données de démonstration, clairement identifiées) ---------------- */
function seed() {
  if (db.prepare('SELECT COUNT(*) c FROM users').get().c > 0) return;
  const settings = { withdraw_min_cents: 500, withdraw_methods: 'PayPal,Virement bancaire', treasury_cents: 250000, revenue_total_cents: 0,
    bonus_weekly_1: 1000, bonus_weekly_2: 500, bonus_weekly_3: 250, bonus_monthly_1: 5000, bonus_monthly_2: 2500, bonus_monthly_3: 1000 };
  for (const [k, v] of Object.entries(settings)) setSetting(k, v);

  const cats = [
    ['videos', 'Vidéos publicitaires', '🎬'], ['sondages', 'Sondages rémunérés', '📋'],
    ['jeux', 'Jeux & applications', '🎮'], ['visites', 'Visites de sites', '🌐'], ['offres', 'Offres partenaires', '🤝']];
  const catId = {};
  cats.forEach((c, i) => { catId[c[0]] = db.prepare('INSERT INTO categories(slug,name,icon,sort) VALUES(?,?,?,?)').run(c[0], c[1], c[2], i).lastInsertRowid; });

  // Fournisseurs DÉMO uniquement : aucun partenaire réel n'est intégré sans accord explicite "cash rewards".
  const provs = [
    ['demo-videos', 'Démo Vidéos Ads', 'videos', 'Fournisseur de démonstration — vidéos récompensées.', 12],
    ['demo-sondages', 'Démo Sondages+', 'sondages', 'Fournisseur de démonstration — sondages rémunérés.', 90],
    ['demo-jeux', 'Démo Jeux & Applis', 'jeux', 'Fournisseur de démonstration — jeux et applications.', 45],
    ['demo-offres', 'Démo Offres Partenaires', 'offres', 'Fournisseur de démonstration — inscriptions partenaires.', 200]];
  const provId = {};
  for (const [slug, name, kind, desc, payout] of provs) {
    provId[slug] = db.prepare("INSERT INTO providers(slug,name,kind,description,mode,enabled,postback_secret,payout_cents,created_at) VALUES(?,?,?,?, 'demo',1,?,?,?)")
      .run(slug, name, kind, desc, 'demo-secret-' + slug, payout, now()).lastInsertRowid;
  }
  const missions = [
    ['demo-videos', 'videos', 'Regarder une vidéo publicitaire (30 s)', 'Visionnez la vidéo jusqu\u2019au bout pour valider la récompense.', 8, 'Vidéo complète requise, 1 visionnage par session.', '30 s'],
    ['demo-videos', 'videos', 'Mini-quiz vidéo sponsorisé', 'Regardez puis répondez au quiz de fin.', 15, '3 bonnes réponses minimum.', '1 min'],
    ['demo-sondages', 'sondages', 'Sondage habitudes de consommation', '10 questions sur vos habitudes d\u2019achat.', 65, 'Profil 18+, réponses cohérentes.', '4 min'],
    ['demo-sondages', 'sondages', 'Sondage services de streaming', 'Donnez votre avis sur les plateformes de streaming.', 90, 'Complétion complète requise.', '6 min'],
    ['demo-sondages', 'sondages', 'Micro-sondage express', '3 questions rapides.', 25, 'Réponses sincères uniquement.', '1 min'],
    ['demo-jeux', 'jeux', 'Atteindre le niveau 5 d\u2019un jeu mobile démo', 'Installez l\u2019application démo et atteignez le niveau 5.', 120, 'Niveau 5 atteint avant validation.', '15 min'],
    ['demo-jeux', 'jeux', 'Terminer le tutoriel d\u2019un jeu démo', 'Suivez le tutoriel complet du jeu.', 45, 'Tutoriel terminé en une session.', '3 min'],
    ['demo-offres', 'offres', 'Inscription gratuite à un service partenaire démo', 'Créez un compte gratuit chez le partenaire démo.', 180, 'Email valide requis, aucune carte bancaire.', '2 min'],
    ['demo-offres', 'offres', 'Demander un devis gratuit (démo)', 'Remplissez le formulaire de devis du partenaire démo.', 250, 'Sans engagement, données réelles interdites en démo.', '3 min'],
    ['demo-videos', 'visites', 'Visiter le site d\u2019un annonceur démo', 'Parcourez la page partenaire pendant 20 secondes.', 12, 'Restez au moins 20 secondes sur la page.', '20 s']];
  // la mission "visites" appartient à la catégorie visites mais au fournisseur vidéos démo : ajusté ci-dessous
  for (const [p, c, t, d, r, cond, dur] of missions) {
    db.prepare('INSERT INTO missions(provider_id,category_id,title,description,reward_cents,points,conditions,duration,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(provId[p], catId[c], t, d, r, r, cond, dur, now());
  }

  // Admin + compte démo utilisateur
  db.prepare("INSERT INTO users(email,password_hash,name,dob,role,email_verified,created_at) VALUES('admin@takecash.fr',?,?,?,?,?,?)")
    .run(hashPw('Admin123!'), 'Administrateur Takecash', '1990-01-01', 'admin', 1, now());
  const demo = db.prepare("INSERT INTO users(email,password_hash,name,dob,email_verified,created_at,signup_ip) VALUES(?,?,?,?,1,?,'127.0.0.1')")
    .run('demo@takecash.fr', hashPw('Demo123!'), 'Alex Martin', '1996-05-12', now()).lastInsertRowid;
  const demoMissions = db.prepare('SELECT * FROM missions ORDER BY id').all();
  let demoCum = 0;
  demoMissions.forEach((m, i) => {
    demoCum += m.reward_cents;
    const cid = db.prepare('INSERT INTO conversions(user_id,mission_id,provider_id,external_id,status,reward_cents,points,revenue_cents,created_at,validated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(demo, m.id, m.provider_id, 'seeddemo-' + m.id + '-' + demo, 'validated', m.reward_cents, m.points, 30 + i * 20, now() - (86400e3 * (i + 1)), now() - (86400e3 * (i + 1))).lastInsertRowid;
    db.prepare('UPDATE users SET balance_cents=balance_cents+?, total_earned_cents=total_earned_cents+? WHERE id=?').run(m.reward_cents, m.reward_cents, demo);
    db.prepare('INSERT INTO transactions(user_id,kind,amount_cents,balance_after,description,ref,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(demo, 'mission', m.reward_cents, demoCum, 'Récompense mission validée (démo)', 'conv:' + cid, now() - (86400e3 * (i + 1)));
    setSetting('revenue_total_cents', parseInt(getSetting('revenue_total_cents', '0'), 10) + 30 + i * 20);
  });

  // Utilisateurs démo du classement (points via conversions validées récentes)
  const names = ['Sophie L.', 'Karim B.', 'Léa D.', 'Thomas R.', 'Emma P.', 'Hugo M.', 'Chloé V.', 'Nolan F.'];
  const allMissions = db.prepare('SELECT * FROM missions').all();
  names.forEach((n, ui) => {
    const u = db.prepare("INSERT INTO users(email,password_hash,name,dob,email_verified,created_at,signup_ip) VALUES(?,?,'x','1995-01-01',1,?,'127.0.0.1')")
      .run('demo' + ui + '@takecash.demo', hashPw(uid(12)), now()).lastInsertRowid;
    db.prepare('UPDATE users SET name=? WHERE id=?').run(n, u);
    const nb = 14 - ui * 1.3;
    for (let i = 0; i < nb; i++) {
      const m = allMissions[(ui * 3 + i) % allMissions.length];
      const when = now() - (i * 3600e3 * 7 + ui * 3600e3);
      db.prepare('INSERT INTO conversions(user_id,mission_id,provider_id,external_id,status,reward_cents,points,revenue_cents,created_at,validated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(u, m.id, m.provider_id, 'seedlb-' + u + '-' + i, 'validated', m.reward_cents, m.points, 40, when, when);
      db.prepare('UPDATE users SET balance_cents=balance_cents+?, total_earned_cents=total_earned_cents+? WHERE id=?').run(m.reward_cents, m.reward_cents, u);
    }
  });
  console.log('[Takecash] Base initialisée avec données de démonstration.');
}
seed();

/* ---------------- HTTP helpers ---------------- */
const rate = new Map();
function rateLimited(key, max, windowMs) { const t = now(); const a = (rate.get(key) || []).filter(x => t - x < windowMs); a.push(t); rate.set(key, a); return a.length > max; }
function readBody(req) { return new Promise((res, rej) => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); }); req.on('end', () => { try { res(d ? JSON.parse(d) : {}); } catch { res({}); } }); req.on('error', rej); }); }
function sendJson(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function cookieUser(req) {
  const m = (req.headers.cookie || '').match(/tc_session=([a-f0-9]+)/); if (!m) return null;
  const s = db.prepare('SELECT user_id, expires FROM sessions WHERE token_hash=?').get(sha(m[1]));
  if (!s || s.expires < now()) return null;
  return db.prepare('SELECT * FROM users WHERE id=?').get(s.user_id) || null;
}
const pubUser = (u) => u && ({ id: u.id, email: u.email, name: u.name, dob: u.dob, age: ageOf(u.dob), role: u.role, status: u.status, email_verified: !!u.email_verified,
  balance_cents: u.balance_cents, pending_cents: u.pending_cents, total_earned_cents: u.total_earned_cents, bonus_total_cents: u.bonus_total_cents, flagged: u.flagged });
function periodStart(type) { const d = new Date(); if (type === 'monthly') return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime(); }
function leaderboard(type) {
  const start = periodStart(type);
  const rows = db.prepare(`SELECT u.id, u.name, SUM(c.points) pts, SUM(c.reward_cents) earned FROM conversions c JOIN users u ON u.id=c.user_id
    WHERE c.status='validated' AND c.validated_at>=? GROUP BY u.id ORDER BY pts DESC LIMIT 50`).all(start);
  return rows.map((r, i) => ({ rank: i + 1, user_id: r.id, name: r.name, points: r.pts, earned_cents: r.earned }));
}
function publicSettings() {
  return { withdraw_min_cents: +getSetting('withdraw_min_cents', 500), withdraw_methods: getSetting('withdraw_methods', 'PayPal,Virement bancaire').split(',').map(s => s.trim()).filter(Boolean),
    bonus_weekly: [1, 2, 3].map(i => +getSetting('bonus_weekly_' + i, 0)), bonus_monthly: [1, 2, 3].map(i => +getSetting('bonus_monthly_' + i, 0)) };
}

/* ---------------- API ---------------- */
async function api(req, res, url) {
  const P = url.pathname, M = req.method;
  const body = M === 'POST' ? await readBody(req) : {};
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const user = cookieUser(req);

  if (P === '/api/public' && M === 'GET') {
    return sendJson(res, 200, {
      categories: db.prepare('SELECT * FROM categories WHERE enabled=1 ORDER BY sort').all().map(c => ({ ...c, missions: db.prepare(`SELECT m.*, p.name provider_name, p.mode provider_mode, p.slug provider_slug FROM missions m JOIN providers p ON p.id=m.provider_id WHERE m.category_id=? AND m.enabled=1 AND p.enabled=1 ORDER BY m.reward_cents DESC`).all(c.id) })),
      providers: db.prepare('SELECT slug,name,kind,description,mode FROM providers WHERE enabled=1').all(),
      settings: publicSettings(), leaderboard_weekly: leaderboard('weekly').slice(0, 10) });
  }
  if (P === '/api/leaderboard' && M === 'GET') {
    const type = url.searchParams.get('type') === 'monthly' ? 'monthly' : 'weekly';
    const rows = leaderboard(type);
    const mine = user ? (rows.find(r => r.user_id === user.id) || null) : null;
    return sendJson(res, 200, { type, rows, mine, settings: publicSettings(), period_start: periodStart(type) });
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
    const id = db.prepare('INSERT INTO users(email,password_hash,name,dob,verify_token,signup_ip,device_id,flagged,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(email.toLowerCase(), hashPw(password), (name || 'Utilisateur').slice(0, 60), dob, token, ip, device_id || '', flagged, now()).lastInsertRowid;
    notify(id, 'Bienvenue sur Takecash 🎉', 'Vérifiez votre email pour activer les récompenses.');
    return sendJson(res, 201, { ok: true, message: 'Compte créé. Vérifiez votre email pour activer votre compte.', demo_verify_token: token, flagged: !!flagged });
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
    return sendJson(res, 200, { ok: true, demo_reset_token: t, message: 'Email de réinitialisation envoyé (mode démo : jeton affiché à l\u2019écran).' });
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
    const tok = uid(32);
    db.prepare('INSERT INTO sessions(token_hash,user_id,expires) VALUES(?,?,?)').run(sha(tok), u.id, now() + 7 * 86400e3);
    db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(now(), u.id);
    res.setHeader('Set-Cookie', `tc_session=${tok}; HttpOnly; Path=/; Max-Age=${7 * 86400}; SameSite=Lax`);
    return sendJson(res, 200, { ok: true, user: pubUser(u) });
  }
  if (P === '/api/auth/logout' && M === 'POST') {
    const m = (req.headers.cookie || '').match(/tc_session=([a-f0-9]+)/);
    if (m) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(m[1]));
    res.setHeader('Set-Cookie', 'tc_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
    return sendJson(res, 200, { ok: true });
  }
  if (P === '/api/me' && M === 'GET') return sendJson(res, 200, { user: user ? pubUser(user) : null, settings: publicSettings() });
  if (!user) return sendJson(res, 401, { error: 'Connexion requise.' });
  if (M === 'POST' && req.headers['x-takecash'] !== '1') return sendJson(res, 403, { error: 'Requête refusée (protection CSRF).' });
  if (user.status === 'banned') return sendJson(res, 403, { error: 'Compte suspendu.' });

  if (P === '/api/support' && M === 'POST') {
    const id = db.prepare('INSERT INTO support_messages(user_id,subject,message,created_at) VALUES(?,?,?,?)').run(user.id, (body.subject || 'Assistance').slice(0, 120), (body.message || '').slice(0, 2000), now()).lastInsertRowid;
    notify(user.id, 'Message envoyé à l\u2019assistance', 'Votre demande #' + id + ' a bien été transmise.');
    return sendJson(res, 201, { ok: true, id });
  }
  if (P === '/api/profile' && M === 'POST') {
    db.prepare('UPDATE users SET name=? WHERE id=?').run((body.name || user.name).slice(0, 60), user.id);
    return sendJson(res, 200, { ok: true, user: pubUser(db.prepare('SELECT * FROM users WHERE id=?').get(user.id)) });
  }
  if (P === '/api/notifications' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50').all(user.id) });
  if (P === '/api/notifications/read' && M === 'POST') { db.prepare('UPDATE notifications SET is_read=1 WHERE user_id=?').run(user.id); return sendJson(res, 200, { ok: true }); }

  if (P === '/api/missions/start' && M === 'POST') {
    if (!user.email_verified) return sendJson(res, 403, { error: 'Vérifiez votre email avant de démarrer une mission.' });
    const m = db.prepare(`SELECT m.*, p.enabled p_enabled, p.mode p_mode, p.slug p_slug FROM missions m JOIN providers p ON p.id=m.provider_id WHERE m.id=? AND m.enabled=1`).get(body.mission_id);
    if (!m || !m.p_enabled) return sendJson(res, 404, { error: 'Mission indisponible.' });
    const ext = m.p_slug + '-' + uid(12);
    const id = db.prepare('INSERT INTO conversions(user_id,mission_id,provider_id,external_id,status,reward_cents,points,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(user.id, m.id, m.provider_id, ext, 'pending', m.reward_cents, m.points, now()).lastInsertRowid;
    const prov = db.prepare('SELECT * FROM providers WHERE id=?').get(m.provider_id);
    db.prepare('UPDATE users SET pending_cents=pending_cents+? WHERE id=?').run(m.reward_cents, user.id);
    notify(user.id, 'Mission démarrée', `« ${m.title} » — ${eur(m.reward_cents)} promis si le partenaire valide.`);
    return sendJson(res, 201, { ok: true, conversion_id: id, external_id: ext, mode: prov.mode, message: prov.mode === 'demo' ? 'Mission démo démarrée : simulez la validation partenaire pour tester le flux complet.' : 'Mission démarrée chez le partenaire.' });
  }
  if (P.startsWith('/api/conversions/') && P.endsWith('/simulate') && M === 'POST') {
    const id = +P.split('/')[3];
    const c = db.prepare('SELECT * FROM conversions WHERE id=? AND user_id=?').get(id, user.id);
    if (!c || c.status !== 'pending') return sendJson(res, 404, { error: 'Conversion introuvable ou déjà traitée.' });
    const prov = db.prepare('SELECT * FROM providers WHERE id=?').get(c.provider_id);
    if (!prov || prov.mode !== 'demo') return sendJson(res, 400, { error: 'Validation uniquement via postback signé du fournisseur réel.' });
    /* Équivalent serveur du postback : même fonction que le webhook signé. */
    const r = validateConversion(c, prov.payout_cents);
    return sendJson(res, 200, r.ok ? { ok: true, message: 'Partenaire (démo) a validé — récompense créditée.' } : { ok: true, deferred: true, message: 'Validée mais crédit différé : trésorerie insuffisante.' });
  }
  if (P === '/api/postback' && M === 'POST') { /* géré avant auth ci-dessous (non atteint ici) */ }

  if (P === '/api/wallet' && M === 'GET') {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    return sendJson(res, 200, { user: pubUser(u), settings: publicSettings(),
      transactions: db.prepare('SELECT * FROM transactions WHERE user_id=? ORDER BY id DESC LIMIT 100').all(user.id),
      withdrawals: db.prepare('SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 50').all(user.id),
      conversions: db.prepare(`SELECT c.*, m.title FROM conversions c JOIN missions m ON m.id=c.mission_id WHERE c.user_id=? ORDER BY c.id DESC LIMIT 50`).all(user.id) });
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
      const owed = q('SELECT COALESCE(SUM(balance_cents),0) v FROM users');
      return sendJson(res, 200, { treasury_cents: treasury, revenue_cents: revenue, rewards_cents: rewards, bonuses_cents: bonuses, paid_out_cents: paidOut,
        margin_cents: revenue - rewards - bonuses, owed_cents: owed, users: q('SELECT COUNT(*) v FROM users'),
        pending_conversions: q("SELECT COUNT(*) v FROM conversions WHERE status='pending'"),
        pending_withdrawals: q("SELECT COUNT(*) v FROM withdrawals WHERE status='pending'"),
        flagged_users: q('SELECT COUNT(*) v FROM users WHERE flagged=1'),
        anomalies: db.prepare('SELECT id,email,name,signup_ip,device_id,flagged,created_at FROM users WHERE flagged=1 ORDER BY id DESC LIMIT 20').all() });
    }
    if (P === '/api/admin/users' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT id,email,name,dob,role,status,email_verified,flagged,balance_cents,pending_cents,total_earned_cents,created_at,signup_ip FROM users ORDER BY id DESC LIMIT 200').all() });
    if (P.startsWith('/api/admin/users/') && M === 'POST') {
      const id = +P.split('/')[4]; audit(user.id, 'user_update', 'user ' + id + ' ' + JSON.stringify(body));
      if (body.status) db.prepare('UPDATE users SET status=? WHERE id=?').run(body.status, id);
      if (body.role) db.prepare('UPDATE users SET role=? WHERE id=?').run(body.role, id);
      if (body.flagged !== undefined) db.prepare('UPDATE users SET flagged=? WHERE id=?').run(body.flagged ? 1 : 0, id);
      return sendJson(res, 200, { ok: true });
    }
    if (P === '/api/admin/providers' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT * FROM providers ORDER BY id').all() });
    if (P === '/api/admin/providers' && M === 'POST' && body.slug) {
      if (!body.requires_cash_rewards) return sendJson(res, 400, { error: 'Fournisseur refusé : Takecash n\u2019intègre que des partenaires autorisant explicitement les récompenses en argent réel.' });
      const id = db.prepare('INSERT INTO providers(slug,name,kind,description,mode,enabled,postback_secret,payout_cents,created_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(body.slug, body.name || body.slug, body.kind || 'other', body.description || '', body.mode === 'live' ? 'live' : 'demo', body.enabled ? 1 : 0, body.postback_secret || uid(16), +body.payout_cents || 0, now()).lastInsertRowid;
      audit(user.id, 'provider_create', body.slug);
      return sendJson(res, 201, { ok: true, id, note: 'Module fournisseur créé (désactivé par défaut si demandé). Postback : POST /api/postback/:slug avec signature HMAC.' });
    }
    if (P.startsWith('/api/admin/providers/') && M === 'POST') {
      const id = +P.split('/')[4];
      if (body.enabled !== undefined) db.prepare('UPDATE providers SET enabled=? WHERE id=?').run(body.enabled ? 1 : 0, id);
      if (body.mode) db.prepare('UPDATE providers SET mode=? WHERE id=?').run(body.mode === 'live' ? 'live' : 'demo', id);
      if (body.payout_cents !== undefined) db.prepare('UPDATE providers SET payout_cents=? WHERE id=?').run(+body.payout_cents || 0, id);
      audit(user.id, 'provider_update', 'provider ' + id); return sendJson(res, 200, { ok: true });
    }
    if (P === '/api/admin/categories' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT * FROM categories ORDER BY sort').all() });
    if (P === '/api/admin/categories' && M === 'POST') {
      const id = db.prepare('INSERT INTO categories(slug,name,icon,enabled,sort) VALUES(?,?,?,?,?)').run(body.slug || uid(4), body.name, body.icon || '🎯', body.enabled === false ? 0 : 1, +body.sort || 99).lastInsertRowid;
      audit(user.id, 'category_create', body.name); return sendJson(res, 201, { ok: true, id });
    }
    if (P.startsWith('/api/admin/categories/') && M === 'POST') { const id = +P.split('/')[4]; db.prepare('UPDATE categories SET enabled=? WHERE id=?').run(body.enabled ? 1 : 0, id); audit(user.id, 'category_toggle', '' + id); return sendJson(res, 200, { ok: true }); }
    if (P === '/api/admin/missions' && M === 'GET') return sendJson(res, 200, { items: db.prepare('SELECT m.*, p.name provider_name, c.name category_name FROM missions m JOIN providers p ON p.id=m.provider_id JOIN categories c ON c.id=m.category_id ORDER BY m.id DESC').all() });
    if (P === '/api/admin/missions' && M === 'POST') {
      const id = db.prepare('INSERT INTO missions(provider_id,category_id,title,description,reward_cents,points,conditions,duration,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(+body.provider_id, +body.category_id, body.title, body.description || '', +body.reward_cents || 0, +body.reward_cents || 0, body.conditions || '', body.duration || '', now()).lastInsertRowid;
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
      if (body.action === 'pay') { db.prepare("UPDATE withdrawals SET status='paid', processed_at=?, admin_note=? WHERE id=?").run(now(), body.note || 'Payé manuellement (démo : aucun virement réel)', id); ledger(w.user_id, 'withdrawal_paid', 0, 'Retrait payé', 'w:' + id); notify(w.user_id, 'Retrait payé 💸', `${eur(w.amount_cents)} traités.`); }
      else if (body.action === 'reject') { db.prepare("UPDATE withdrawals SET status='rejected', processed_at=?, admin_note=? WHERE id=?").run(now(), body.note || '', id); ledger(w.user_id, 'withdrawal_refund', w.amount_cents, 'Retrait refusé — remboursement du solde', 'w:' + id); notify(w.user_id, 'Retrait refusé', 'Le montant a été recrédité sur votre solde.'); }
      else if (body.action === 'approve') db.prepare("UPDATE withdrawals SET status='approved', admin_note=? WHERE id=?").run(body.note || '', id);
      else return sendJson(res, 400, { error: 'Action inconnue.' });
      audit(user.id, 'withdrawal_' + body.action, 'w ' + id); return sendJson(res, 200, { ok: true });
    }
    if (P === '/api/admin/settings' && M === 'GET') return sendJson(res, 200, { settings: publicSettings(), treasury_cents: +getSetting('treasury_cents', 0), raw: Object.fromEntries(db.prepare('SELECT key,value FROM settings').all().map(r => [r.key, r.value])) });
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
        notify(row.user_id, 'Bonus de classement 🏆', `Rang ${row.rank} : +${eur(amount)} !`);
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

/* Postback signé (hors session) : POST /api/postback/:slug {external_id,user_id,status,signature} */
async function postback(req, res, slug) {
  const body = await readBody(req);
  const prov = db.prepare('SELECT * FROM providers WHERE slug=? AND enabled=1').get(slug);
  if (!prov) return sendJson(res, 404, { error: 'Fournisseur inconnu/inactif.' });
  const payload = `${body.external_id}.${body.user_id}.${body.status}`;
  const expect = crypto.createHmac('sha256', prov.postback_secret).update(payload).digest('hex');
  if (!body.signature || !crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(String(body.signature).padEnd(expect.length)))) return sendJson(res, 401, { error: 'Signature invalide.' });
  const conv = db.prepare('SELECT * FROM conversions WHERE provider_id=? AND external_id=?').get(prov.id, body.external_id);
  if (!conv) return sendJson(res, 404, { error: 'Conversion inconnue.' });
  if (conv.status !== 'pending') return sendJson(res, 200, { ok: true, duplicate: true }); // anti double-crédit
  if (body.status === 'validated') { const r = validateConversion(conv, prov.payout_cents); return sendJson(res, 200, { ok: true, ...r }); }
  if (body.status === 'rejected') { db.prepare("UPDATE conversions SET status='rejected', note='Refusée par le partenaire' WHERE id=?").run(conv.id); db.prepare('UPDATE users SET pending_cents=MAX(pending_cents-?,0) WHERE id=?').run(conv.reward_cents, conv.user_id); return sendJson(res, 200, { ok: true }); }
  return sendJson(res, 400, { error: 'Statut inconnu.' });
}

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
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      return res.end(fs.readFileSync(file));
    }
    res.writeHead(200, { 'Content-Type': MIME['.html'] }); res.end(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')));
  } catch (e) { console.error(e); sendJson(res, 500, { error: 'Erreur interne.' }); }
});
server.listen(PORT, HOST, () => console.log(`[Takecash] http://${HOST}:${PORT} — admin: admin@takecash.fr / Admin123! · démo: demo@takecash.fr / Demo123!`));
