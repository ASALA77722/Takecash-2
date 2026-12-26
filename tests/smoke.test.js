'use strict';
/* Tests de publication RavenCash : serveur réel sur base temporaire, aucun cookie
   (jeton Bearer uniquement, comme sur mobile dans une iframe). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

async function startServer(port, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ravencash-test-'));
  const dbPath = path.join(dir, 'test.db');
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: dbPath, APP_URL: `http://127.0.0.1:${port}` };
  for (const k of ['ADMIN_EMAIL', 'ADMIN_PASSWORD', 'ADMIN_NAME', 'ADMIN_DOB', 'SMTP_HOST', 'MAIL_WEBHOOK_URL', 'TRUST_PROXY']) delete env[k];
  Object.assign(env, extraEnv);
  const proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  proc.stdout.on('data', d => { logs += d; });
  proc.stderr.on('data', d => { logs += d; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  for (;;) {
    try { const r = await fetch(base + '/health'); if (r.ok) break; } catch {}
    if (Date.now() > deadline) { proc.kill(); throw new Error('Serveur non démarré. Logs:\n' + logs); }
    await new Promise(r => setTimeout(r, 200));
  }
  return { proc, base, dbPath, logs: () => logs };
}

async function req(base, p, { method = 'GET', body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (method === 'POST') headers['X-Takecash'] = '1';
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json, headers: r.headers, text };
}

test('parcours complet de publication', async () => {
  // Relais email factice local pour capturer les vrais liens envoyés (vérification / réinitialisation)
  const mails = [];
  const mailServer = http.createServer((rq, rs) => {
    let d = ''; rq.on('data', c => { d += c; }); rq.on('end', () => {
      try { mails.push(JSON.parse(d)); } catch {}
      rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end('{}');
    });
  });
  await new Promise(r => mailServer.listen(3198, '127.0.0.1', r));
  const waitMail = async (frag, to) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const m = mails.find(x => (!to || x.to === to) && (x.text || '').includes(frag));
      if (m) return m;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('Email non reçu: ' + frag);
  };

  const { proc, base } = await startServer(3196, { MAIL_WEBHOOK_URL: 'http://127.0.0.1:3198/mail' });
  try {
    // 1) Premier compte = administrateur, session par jeton sans cookie
    let r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Admin Test', email: 'admin@test.fr', password: 'RecetteForte42!', dob: '1990-01-01', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.user.role, 'admin');
    const adminTok = r.body.token; assert.ok(adminTok);
    const adminId = r.body.user.id;
    r = await req(base, '/api/me', { token: adminTok });
    assert.equal(r.body.user.email, 'admin@test.fr');
    assert.ok(!JSON.stringify(r.body.palier).includes('palier_reward_cents'), 'le montant du palier ne doit jamais fuiter côté utilisateur');
    r = await req(base, '/api/public');
    assert.ok(!JSON.stringify(r.body.settings).includes('palier_reward_cents'));

    // Inscription refusée : date invalide / futur (contournement API)
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'X', email: 'bad-date@test.fr', password: 'RecetteForte42!', dob: 'garbage', accept_terms: true } });
    assert.equal(r.status, 400);
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'X', email: 'future@test.fr', password: 'RecetteForte42!', dob: '2099-01-01', accept_terms: true } });
    assert.equal(r.status, 400);
    // Utilisatrice Alice
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Alice', email: 'alice@test.fr', password: 'RecetteForte42!', dob: '1995-05-05', accept_terms: true } });
    assert.equal(r.status, 201);
    let aliceTok = r.body.token; const aliceId = r.body.user.id;
    r = await req(base, '/api/admin/overview', { token: aliceTok });
    assert.equal(r.status, 403, 'un non-admin ne doit pas accéder à l’administration');

    // 2) Fournisseur manuel : slug validé, doublon = 409 (pas 500)
    r = await req(base, '/api/admin/providers', { method: 'POST', token: adminTok, body: { slug: 'Bad Slug!', name: 'B', requires_cash_rewards: true } });
    assert.equal(r.status, 400);
    r = await req(base, '/api/admin/providers', { method: 'POST', token: adminTok, body: { slug: 'manuel-test', name: 'Partenaire manuel', requires_cash_rewards: true, enabled: true, validation_mode: 'manuel', payout_cents: 100 } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const provId = r.body.id;
    r = await req(base, '/api/admin/providers', { method: 'POST', token: adminTok, body: { slug: 'manuel-test', name: 'Doublon', requires_cash_rewards: true } });
    assert.equal(r.status, 409);
    // Anti-SSRF : une synchro vers une adresse privée/loopback est refusée avant tout appel réseau
    r = await req(base, '/api/admin/providers', { method: 'POST', token: adminTok, body: { slug: 'ssrf-test', name: 'Fournisseur SSRF', requires_cash_rewards: true, enabled: true, integration_type: 'api', api_url: 'http://127.0.0.1:9/offres' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    r = await req(base, `/api/admin/providers/${r.body.id}/sync`, { method: 'POST', token: adminTok, body: {} });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, /privée|loopback/, 'SSRF refusée explicitement');
    // Anti-SSRF par nom : 'localhost' (résolu en loopback) et hôte irresolvable refusés aussi
    r = await req(base, '/api/admin/providers', { method: 'POST', token: adminTok, body: { slug: 'ssrf-dns', name: 'Fournisseur DNS', requires_cash_rewards: true, enabled: true, integration_type: 'api', api_url: 'http://localhost:9/offres' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    r = await req(base, `/api/admin/providers/${r.body.id}/sync`, { method: 'POST', token: adminTok, body: {} });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, /privée|loopback/, 'nom résolu en adresse privée refusé');
    r = await req(base, '/api/admin/providers', { method: 'POST', token: adminTok, body: { slug: 'ssrf-nx', name: 'Fournisseur NX', requires_cash_rewards: true, enabled: true, integration_type: 'api', api_url: 'http://hote-inconnu-inexistant.invalid/offres' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    r = await req(base, `/api/admin/providers/${r.body.id}/sync`, { method: 'POST', token: adminTok, body: {} });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, /refusée/, 'hôte irresolvable refusé');

    // Catégorie en doublon = 409 ; mission à 0 € = 400 ; mission valide
    r = await req(base, '/api/admin/categories', { method: 'POST', token: adminTok, body: { slug: 'videos', name: 'Doublon' } });
    assert.equal(r.status, 409);
    const pub = (await req(base, '/api/public')).body;
    assert.equal(typeof pub.settings.mail_configured, 'boolean', 'le frontend sait si le renvoi d’email est possible');
    const catVideos = pub.categories.find(c => c.slug === 'videos').id;
    r = await req(base, '/api/admin/missions', { method: 'POST', token: adminTok, body: { title: 'Gratuite', provider_id: provId, category_id: catVideos, reward_cents: 0 } });
    assert.equal(r.status, 400);
    r = await req(base, '/api/admin/missions', { method: 'POST', token: adminTok, body: { title: 'Mission test', provider_id: provId, category_id: catVideos, reward_cents: 250 } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const missionId = r.body.id;

    // 3) Email non vérifié : mission refusée. Vérification via le lien reçu par email, puis démarrage OK
    r = await req(base, '/api/missions/start', { method: 'POST', token: aliceTok, body: { mission_id: missionId } });
    assert.equal(r.status, 403, 'mission refusée tant que l’email n’est pas vérifié');
    const amail = await waitMail('/#/verify/', 'alice@test.fr');
    const atok = (amail.text.match(/#\/verify\/([a-f0-9]+)/) || [])[1];
    assert.ok(atok, 'lien de vérification reçu par email');
    r = await req(base, '/api/auth/verify', { method: 'POST', body: { token: atok } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    // Démarrage par jeton seul, anti-doublon pending, complétion manuelle, validation admin
    r = await req(base, '/api/missions/start', { method: 'POST', token: aliceTok, body: { mission_id: missionId } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const convId = r.body.conversion_id;
    r = await req(base, '/api/missions/start', { method: 'POST', token: aliceTok, body: { mission_id: missionId } });
    assert.equal(r.status, 409, 'double démarrage de la même mission refusé');
    r = await req(base, `/api/conversions/${convId}/complete`, { method: 'POST', token: aliceTok, body: {} });
    assert.equal(r.status, 200);
    r = await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { treasury_cents: 1000 } });
    assert.equal(r.status, 200);
    r = await req(base, `/api/admin/conversions/${convId}`, { method: 'POST', token: adminTok, body: { action: 'validate', revenue_cents: 400 } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await req(base, '/api/wallet', { token: aliceTok });
    assert.equal(r.body.user.balance_cents, 0, 'la mission validée ne paie aucun euro');
    assert.equal(r.body.user.pending_cents, 0);
    r = await req(base, '/api/me', { token: aliceTok });
    assert.equal(r.body.user.points, 250, '250 pts comptés au classement');

    // 4) C'est le classement qui paie : bonus hebdomadaire du 1er rang (300 c) depuis la trésorerie
    await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { bonus_weekly_1: 300 } });
    r = await req(base, '/api/admin/distribute-bonuses', { method: 'POST', token: adminTok, body: { period_type: 'weekly' } });
    assert.equal(r.body.paid, 1, JSON.stringify(r.body));
    r = await req(base, '/api/wallet', { token: aliceTok });
    assert.equal(r.body.user.balance_cents, 300, 'payée par le classement, pas par la mission');

    // 5) Retraits : montant nul refusé, puis retrait réel payé par l'admin
    await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { withdraw_min_cents: 200 } });
    r = await req(base, '/api/withdrawals', { method: 'POST', token: aliceTok, body: { amount_cents: 0, method: 'PayPal', method_detail: 'alice@test.fr' } });
    assert.equal(r.status, 400);
    r = await req(base, '/api/withdrawals', { method: 'POST', token: aliceTok, body: { amount_cents: 200, method: 'PayPal', method_detail: 'alice@test.fr' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const wid = r.body.id;
    r = await req(base, `/api/admin/withdrawals/${wid}`, { method: 'POST', token: adminTok, body: { action: 'pay' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));

    // 5) Paramètres : clé inconnue ignorée (liste blanche)
    r = await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { evil_key: 'x', treasury_cents: 150 } });
    assert.equal(r.status, 200);
    r = await req(base, '/api/admin/settings', { token: adminTok });
    assert.equal(r.body.raw.evil_key, undefined);
    assert.equal(r.body.raw.treasury_cents, '150');
    // Email de test admin : réservé à l'admin, réellement envoyé via la messagerie configurée
    r = await req(base, '/api/admin/test-mail', { method: 'POST', token: aliceTok, body: { email: 'alice@test.fr' } });
    assert.equal(r.status, 403, 'email de test refusé pour un non-admin');
    r = await req(base, '/api/admin/test-mail', { method: 'POST', token: adminTok, body: { email: 'alice@test.fr' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const tmail = await waitMail('email de test', 'alice@test.fr');
    assert.ok(tmail.subject.includes('RavenCash'), 'email de test bien parti via la messagerie');

    // 6) Bonus mensuel différé faute de trésorerie puis versé au second essai (non perdu)
    await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { bonus_monthly_1: 300 } });
    r = await req(base, '/api/admin/distribute-bonuses', { method: 'POST', token: adminTok, body: { period_type: 'monthly' } });
    assert.equal(r.body.paid, 0); assert.equal(r.body.deferred, 1);
    await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { treasury_cents: 1000 } });
    r = await req(base, '/api/admin/distribute-bonuses', { method: 'POST', token: adminTok, body: { period_type: 'monthly' } });
    assert.equal(r.body.paid, 1, JSON.stringify(r.body));
    r = await req(base, '/api/wallet', { token: aliceTok });
    assert.equal(r.body.user.balance_cents, 400, '100 restants (300 - 200 retirés) + 300 de bonus mensuel');

    // 7) Anti-verrouillage : le dernier admin ne peut pas se rétrograder
    r = await req(base, `/api/admin/users/${adminId}`, { method: 'POST', token: adminTok, body: { role: 'user' } });
    assert.equal(r.status, 400);

    // 8) Le mot de passe défini par l'admin n'apparaît jamais dans le journal d'audit
    r = await req(base, `/api/admin/users/${aliceId}`, { method: 'POST', token: adminTok, body: { reset_password: 'NouveauMotDePasse42' } });
    assert.equal(r.status, 200);
    r = await req(base, '/api/admin/audit', { token: adminTok });
    assert.ok(!JSON.stringify(r.body.items).includes('NouveauMotDePasse42'));
    r = await req(base, '/api/auth/login', { method: 'POST', body: { email: 'alice@test.fr', password: 'NouveauMotDePasse42' } });
    assert.equal(r.status, 200);
    aliceTok = r.body.token; // nouvelle session (l'admin a révoqué les anciennes)

    // 9) Postback token : mauvais token refusé, bon token enregistre les points une fois, rejeu ignoré
    r = await req(base, '/api/admin/providers', { method: 'POST', token: adminTok, body: { slug: 'jeton-test', name: 'Réseau jeton', requires_cash_rewards: true, enabled: true, postback_auth: 'token', postback_secret: 'secret-test', payout_cents: 50 } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const pb = (body) => fetch(base + '/api/postback/jeton-test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let pr = await pb({ external_id: 'tx1', user_id: aliceId, status: 'validated', reward_cents: 120, token: 'mauvais' });
    assert.equal(pr.status, 401);
    pr = await pb({ external_id: 'tx1', user_id: aliceId, status: 'validated', reward_cents: 120, token: 'secret-test' });
    assert.equal(pr.status, 200);
    pr = await pb({ external_id: 'tx1', user_id: aliceId, status: 'validated', reward_cents: 120, token: 'secret-test' });
    const pb2 = await pr.json();
    assert.equal(pb2.duplicate, true);
    r = await req(base, '/api/wallet', { token: aliceTok });
    assert.equal(r.body.user.balance_cents, 400, 'postback = points seulement, solde inchangé');

    // 10) Emails réels via relais : vérification puis réinitialisation qui révoque les sessions
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Bob', email: 'bob@test.fr', password: 'RecetteForte42!', dob: '1988-03-03', accept_terms: true } });
    assert.equal(r.status, 201);
    const bobTok = r.body.token;
    const vmail = await waitMail('/#/verify/', 'bob@test.fr');
    const vtok = (vmail.text.match(/#\/verify\/([a-f0-9]+)/) || [])[1];
    assert.ok(vtok);
    r = await req(base, '/api/auth/verify', { method: 'POST', body: { token: vtok } });
    assert.equal(r.status, 200);
    r = await req(base, '/api/me', { token: bobTok });
    assert.equal(r.body.user.email_verified, true);
    r = await req(base, '/api/auth/verify', { method: 'POST', body: { token: vtok } });
    assert.equal(r.status, 400, 'lien de vérification à usage unique');

    r = await req(base, '/api/auth/forgot', { method: 'POST', body: { email: 'bob@test.fr' } });
    assert.equal(r.status, 200);
    assert.ok(!('mail_sent' in r.body), 'réponse générique : pas d’énumération de comptes');
    const rmail = await waitMail('/#/reset/', 'bob@test.fr');
    const rtok = (rmail.text.match(/#\/reset\/([a-f0-9]+)/) || [])[1];
    assert.ok(rtok);
    r = await req(base, '/api/auth/reset', { method: 'POST', body: { token: rtok, password: 'BobNouveauMotDePasse1' } });
    assert.equal(r.status, 200);
    r = await req(base, '/api/me', { token: bobTok });
    assert.equal(r.body.user, null, 'l’ancienne session de Bob doit être révoquée après réinitialisation');
    r = await req(base, '/api/auth/login', { method: 'POST', body: { email: 'bob@test.fr', password: 'BobNouveauMotDePasse1' } });
    assert.equal(r.status, 200);
    const bobTok2 = r.body.token;

    // 11) RGPD : export puis suppression (mot de passe requis)
    r = await req(base, '/api/account/export', { token: bobTok2 });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.email, 'bob@test.fr');
    r = await req(base, '/api/account/delete', { method: 'POST', token: bobTok2, body: { password: 'mauvais-mot-de-passe' } });
    assert.equal(r.status, 401);
    r = await req(base, '/api/account/delete', { method: 'POST', token: bobTok2, body: { password: 'BobNouveauMotDePasse1' } });
    assert.equal(r.status, 200);
    r = await req(base, '/api/me', { token: bobTok2 });
    assert.equal(r.body.user, null);

    // 12) Coordonnées légales : validées et publiées via /api/public
    r = await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { legal_email: 'pas-un-email' } });
    assert.equal(r.status, 400);
    r = await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { legal_editor: 'RavenCash Test', legal_email: 'contact@test.fr' } });
    assert.equal(r.status, 200);
    r = await req(base, '/api/public');
    assert.equal(r.body.settings.legal_editor, 'RavenCash Test');
    assert.equal(r.body.settings.legal_email, 'contact@test.fr');
  } finally {
    proc.kill();
    mailServer.close();
  }
});

test('headers de sécurité et fichiers statiques', async () => {
  const { proc, base } = await startServer(3197);
  try {
    let r = await fetch(base + '/');
    const html = await r.text();
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    const csp = r.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("script-src 'self'"), csp);
    assert.ok(csp.includes('frame-src'), 'le mur d’offres partenaire doit rester intégrable');
    assert.ok(html.includes('RavenCash'));
    assert.ok(html.includes('id="splash"'), 'écran de chargement professionnel présent');
    r = await fetch(base + '/%2e%2e/server.js');
    const t = await r.text();
    assert.ok(!t.includes('DatabaseSync'), 'aucune traversée vers le code serveur');
    r = await fetch(base + '/app.js');
    assert.equal(r.status, 200);
    const appJs = await r.text();
    assert.ok(appJs.includes('tc_token'));
    assert.ok(appJs.includes('hideSplash'), 'sortie de l’écran de chargement branchée sur le démarrage');
    assert.ok(appJs.includes('https?:'), 'lien partenaire ouvert uniquement en http/https');
    r = await fetch(base + '/', { method: 'HEAD' });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '');
    // Jeton aussi accepté via l'en-tête de secours X-Session-Token (navigateurs mobiles intégrés)
    const noCsrf = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Sans En-tête', email: 'sans-tete@test.fr', password: 'RecetteForte42!', dob: '1995-01-01', accept_terms: true }) });
    assert.equal(noCsrf.status, 403, 'POST sans en-tête CSRF refusé, y compris l’inscription');
    const regRes = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Takecash': '1' }, body: JSON.stringify({ name: 'Mobile Test', email: 'mobile@test.fr', password: 'RecetteForte42!', dob: '1995-01-01', accept_terms: true }) });
    assert.equal(regRes.status, 201);
    const reg = await regRes.json();
    const meRes = await fetch(base + '/api/me', { headers: { 'X-Session-Token': reg.token } });
    assert.equal(meRes.status, 200);
    assert.equal((await meRes.json()).user.email, 'mobile@test.fr');
    // Sans messagerie branchée : aucun raccourci — on ne peut pas se vérifier sans recevoir l'email
    const pubNoMail = (await req(base, '/api/public')).body;
    assert.equal(pubNoMail.settings.mail_configured, false);
    const vs = await req(base, '/api/auth/verify-self', { method: 'POST', token: reg.token, body: {} });
    assert.equal(vs.status, 404, 'route de vérification sans email supprimée');
    const meNotVerified = await fetch(base + '/api/me', { headers: { 'X-Session-Token': reg.token } });
    assert.equal((await meNotVerified.json()).user.email_verified, false, 'toujours non vérifié sans email reçu');
    const wRes = await fetch(base + '/api/wallet', { headers: { 'X-Session-Token': reg.token } });
    assert.equal(wRes.status, 200, 'portefeuille via X-Session-Token');
    // Compte verrouillé après 6 mots de passe faux — même le bon mot de passe est refusé pendant le verrou
    for (let i = 0; i < 6; i++) {
      const bad = await req(base, '/api/auth/login', { method: 'POST', body: { email: 'mobile@test.fr', password: 'mauvais-mot-de-passe' } });
      assert.equal(bad.status, 401);
    }
    const lockedR = await req(base, '/api/auth/login', { method: 'POST', body: { email: 'mobile@test.fr', password: 'RecetteForte42!' } });
    assert.equal(lockedR.status, 429, 'compte verrouillé après 6 échecs');
    r = await fetch(base + '/api/inconnu');
    assert.equal(r.status, 401); // non connecté et route inconnue : refus explicite
  } finally { proc.kill(); }
});

test('classement collectif mensuel : objectif, séquestre, déblocage, distribution', async () => {
  const { proc, base } = await startServer(3200);
  try {
    let r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Admin Coll', email: 'admin-coll@test.fr', password: 'RecetteForte42!', dob: '1990-01-01', accept_terms: true } });
    assert.equal(r.status, 201);
    const adminTok = r.body.token;
    // Âge minimum 16 ans : moins de 16 refusé, 17 accepté
    const yr = new Date().getFullYear();
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Trop Jeune', email: 'trop-jeune@test.fr', password: 'RecetteForte42!', dob: `${yr - 15}-06-15`, accept_terms: true } });
    assert.equal(r.status, 400, 'moins de 16 ans refusé');
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Dix-Sept', email: 'dix-sept@test.fr', password: 'RecetteForte42!', dob: `${yr - 17}-06-15`, accept_terms: true } });
    assert.equal(r.status, 201, '17 ans accepté (seuil 16+) : ' + JSON.stringify(r.body));

    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Alice Coll', email: 'alice-coll@test.fr', password: 'RecetteForte42!', dob: '1995-01-01', accept_terms: true } });
    assert.equal(r.status, 201);
    const aliceTok = r.body.token;

    // Objectif collectif réduit pour le test (250 points) + trésorerie réelle de test
    r = await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { treasury_cents: 600000, collective_goal_points: 250, require_verified: '0' } });
    assert.equal(r.status, 200);
    r = await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { collective_goal_points: -5 } });
    assert.equal(r.status, 400, 'objectif négatif refusé');

    // Mission manuelle validée -> 250 points collectifs
    r = await req(base, '/api/admin/providers', { method: 'POST', token: adminTok, body: { slug: 'manuel-coll', name: 'Partenaire collectif', requires_cash_rewards: true, enabled: true, validation_mode: 'manuel', payout_cents: 100 } });
    assert.equal(r.status, 201);
    const provId = r.body.id;
    const pub = (await req(base, '/api/public')).body;
    const catId = pub.categories.find(c => c.slug === 'videos').id;
    r = await req(base, '/api/admin/missions', { method: 'POST', token: adminTok, body: { title: 'Mission collective', provider_id: provId, category_id: catId, reward_cents: 250 } });
    assert.equal(r.status, 201);
    const missionId = r.body.id;
    r = await req(base, '/api/missions/start', { method: 'POST', token: aliceTok, body: { mission_id: missionId } });
    assert.equal(r.status, 201);
    const convId = r.body.conversion_id;
    await req(base, `/api/conversions/${convId}/complete`, { method: 'POST', token: aliceTok, body: {} });
    r = await req(base, `/api/admin/conversions/${convId}`, { method: 'POST', token: adminTok, body: { action: 'validate', revenue_cents: 400 } });
    assert.equal(r.status, 200);

    // Objectif atteint mais budget NON financé : verrouillé, aucune ligne de classement
    r = await req(base, '/api/collective');
    assert.equal(r.body.points, 250);
    assert.equal(r.body.participants, 1);
    assert.equal(r.body.goal_reached, true);
    assert.equal(r.body.funded, false);
    assert.equal(r.body.unlocked, false);
    assert.equal(r.body.rows.length, 0);
    assert.equal(r.body.budget_cents, undefined, 'budget total jamais exposé aux utilisateurs');
    assert.equal(r.body.tiers.reduce((t, x) => t + (x.to - x.from + 1) * x.amount_cents, 0), 580000, 'barème = 5 800 €');

    // Notification de franchissement pour la participante
    r = await req(base, '/api/notifications', { token: aliceTok });
    assert.ok(r.body.items.some(n => n.title.includes('Objectif collectif atteint')));

    // Distribution impossible avant financement
    r = await req(base, '/api/admin/collective/distribute', { method: 'POST', token: adminTok, body: {} });
    assert.equal(r.status, 400);

    // Financement : séquestre intégral depuis la trésorerie, puis déblocage
    r = await req(base, '/api/admin/collective/fund', { method: 'POST', token: adminTok, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.escrow_cents, 580000);
    r = await req(base, '/api/collective', { token: aliceTok });
    assert.equal(r.body.unlocked, true);
    assert.equal(r.body.rows.length, 1);
    assert.equal(r.body.rows[0].reward_cents, 100000, '1er = 1 000 €');
    assert.equal(r.body.mine.rank, 1);
    assert.equal(r.body.mine.reward_cents, 100000);

    // Reference du financement : un second financement sans trésorerie suffisante échoue proprement
    // (après distribution il manquera 100 000 centimes de séquestre, trésorerie libre < besoin)
    r = await req(base, '/api/admin/collective/distribute', { method: 'POST', token: adminTok, body: {} });
    assert.equal(r.body.paid, 1, JSON.stringify(r.body));
    r = await req(base, '/api/wallet', { token: aliceTok });
    assert.equal(r.body.user.balance_cents, 100000, 'prix collectif seul : la mission ne paie pas en euros');
    r = await req(base, '/api/admin/collective/distribute', { method: 'POST', token: adminTok, body: {} });
    assert.equal(r.body.paid, 0);
    assert.equal(r.body.skipped, 1, 'idempotent : pas de double paiement');
    r = await req(base, '/api/admin/collective/fund', { method: 'POST', token: adminTok, body: {} });
    assert.equal(r.status, 400, 'trésorerie insuffisante pour re-séquestrer');

    // Accueil : même état collectif dans /api/public
    r = await req(base, '/api/public');
    assert.equal(r.body.collective.unlocked, true);
    assert.equal(r.body.collective.points, 250);
  } finally { proc.kill(); }
});

test('parrainage : bonus à la première mission validée, sans doublon', async () => {
  const { proc, base } = await startServer(3201);
  try {
    let r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Admin Ref', email: 'admin-ref@test.fr', password: 'RecetteForte42!', dob: '1990-01-01', accept_terms: true } });
    assert.equal(r.status, 201);
    const adminTok = r.body.token;
    await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { treasury_cents: 100000, require_verified: '0' } });

    // Parrain
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Parrain', email: 'parrain@test.fr', password: 'RecetteForte42!', dob: '1992-01-01', accept_terms: true, device_id: 'dev-parrain' } });
    assert.equal(r.status, 201);
    const parrainTok = r.body.token, parrainId = r.body.user.id, code = r.body.user.referral_code;
    assert.match(code, /^[A-Z0-9]{8}$/);

    // Filleul inscrit via le code du parrain (en minuscules : normalisé)
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Filleule', email: 'filleule@test.fr', password: 'RecetteForte42!', dob: '1996-01-01', accept_terms: true, device_id: 'dev-filleule', referral_code: code.toLowerCase() } });
    assert.equal(r.status, 201);
    assert.equal(r.body.user.referred_by, parrainId);
    assert.match(r.body.user.referral_code, /^[A-Z0-9]{8}$/);
    const filleuleTok = r.body.token;

    // Code invalide : inscription normale mais aucun parrain
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Sans Parrain', email: 'sansparrain@test.fr', password: 'RecetteForte42!', dob: '1999-01-01', accept_terms: true, referral_code: 'ZZZZZZZZ' } });
    assert.equal(r.status, 201);
    assert.equal(r.body.user.referred_by, 0);

    // Vue parrain avant toute mission : filleul listée, aucun gain
    r = await req(base, '/api/referral', { token: parrainTok });
    assert.equal(r.body.code, code);
    assert.equal(r.body.filleuls_count, 1);
    assert.equal(r.body.total_earned_cents, 0);
    assert.equal(r.body.filleuls[0].bonus_paid, false);

    // Première mission validée du filleul -> filleul +50c, parrain +50c
    r = await req(base, '/api/admin/providers', { method: 'POST', token: adminTok, body: { slug: 'manuel-ref', name: 'Partenaire ref', requires_cash_rewards: true, enabled: true, validation_mode: 'manuel', payout_cents: 100 } });
    const provId = r.body.id;
    const pub = (await req(base, '/api/public')).body;
    const catId = pub.categories.find(c => c.slug === 'videos').id;
    r = await req(base, '/api/admin/missions', { method: 'POST', token: adminTok, body: { title: 'Mission filleule', provider_id: provId, category_id: catId, reward_cents: 250 } });
    const missionId = r.body.id;
    const validateOnce = async () => {
      let s = await req(base, '/api/missions/start', { method: 'POST', token: filleuleTok, body: { mission_id: missionId } });
      assert.equal(s.status, 201, JSON.stringify(s.body));
      await req(base, `/api/conversions/${s.body.conversion_id}/complete`, { method: 'POST', token: filleuleTok, body: {} });
      s = await req(base, `/api/admin/conversions/${s.body.conversion_id}`, { method: 'POST', token: adminTok, body: { action: 'validate', revenue_cents: 400 } });
      assert.equal(s.status, 200);
    };
    await validateOnce();
    r = await req(base, '/api/wallet', { token: filleuleTok });
    assert.equal(r.body.user.balance_cents, 50, 'bonus filleul seul (la mission donne des points)');
    r = await req(base, '/api/wallet', { token: parrainTok });
    assert.equal(r.body.user.balance_cents, 50, 'bonus parrain crédité une fois');

    // Deuxième mission du filleul : aucun nouveau bonus parrainage
    await validateOnce();
    r = await req(base, '/api/wallet', { token: filleuleTok });
    assert.equal(r.body.user.balance_cents, 50, '2e mission : aucun euro de plus, aucun nouveau bonus');
    r = await req(base, '/api/referral', { token: parrainTok });
    assert.equal(r.body.total_earned_cents, 50);
    assert.equal(r.body.filleuls[0].bonus_paid, true);
    assert.equal(r.body.filleuls[0].validated_count, 2);
    r = await req(base, '/api/notifications', { token: parrainTok });
    assert.ok(r.body.items.some(n => n.title.toLowerCase().includes('parrainage')));
  } finally { proc.kill(); }
});

test('connexion sociale (OAuth) : redirection prestataires et callback', async () => {
  const { proc, base } = await startServer(3194, { GOOGLE_CLIENT_ID: 'google-client-test', GOOGLE_CLIENT_SECRET: 'secret-test', DISCORD_CLIENT_ID: 'discord-id-test', DISCORD_CLIENT_SECRET: 'secret-test' });
  try {
    // Apple retiré du site : prestataire inconnu -> retour propre avec erreur
    let r = await fetch(base + '/api/auth/oauth/apple', { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.ok((r.headers.get('location') || '').includes('oauth_error=provider'), r.headers.get('location'));
    // Google configuré -> redirection vers l'autorisation Google avec state + callback attendu
    r = await fetch(base + '/api/auth/oauth/google', { redirect: 'manual' });
    assert.equal(r.status, 302);
    let loc = r.headers.get('location') || '';
    assert.ok(loc.startsWith('https://accounts.google.com/'), loc);
    assert.ok(loc.includes('client_id=google-client-test'), loc);
    assert.ok(loc.includes('state='), loc);
    assert.ok(decodeURIComponent(loc).includes('/api/auth/oauth/callback/google'), loc);
    // Discord configuré -> redirection Discord
    r = await fetch(base + '/api/auth/oauth/discord', { redirect: 'manual' });
    assert.equal(r.status, 302);
    loc = r.headers.get('location') || '';
    assert.ok(loc.startsWith('https://discord.com/oauth2/authorize'), loc);
    assert.ok(loc.includes('client_id=discord-id-test'), loc);
    // Callback avec code/state bidon -> refus propre, aucune session
    r = await fetch(base + '/api/auth/oauth/callback/google?code=fake&state=invalid', { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.ok((r.headers.get('location') || '').includes('oauth_error=state'), r.headers.get('location'));
    // Se souvenir de moi : session 30 jours par défaut, 1 jour décoché
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Remb', email: 'remb@test.fr', password: 'RecetteForte42!', dob: '1995-01-01', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.ok((r.headers.get('set-cookie') || '').includes('Max-Age=2592000'), 'inscription : session 30 jours');
    let q = await req(base, '/api/auth/login', { method: 'POST', body: { email: 'remb@test.fr', password: 'RecetteForte42!', remember: false } });
    assert.equal(q.status, 200);
    assert.ok((q.headers.get('set-cookie') || '').includes('Max-Age=86400'), 'connexion sans souvenir : 1 jour');
    q = await req(base, '/api/auth/login', { method: 'POST', body: { email: 'remb@test.fr', password: 'RecetteForte42!', remember: true } });
    assert.equal(q.status, 200);
    assert.ok((q.headers.get('set-cookie') || '').includes('Max-Age=2592000'), 'connexion avec souvenir : 30 jours');
  } finally { proc.kill(); }
});

test('mission validée (postback) : revenu propriétaire, paiement + points utilisatrice, classements et objectif collectif', async () => {
  const { proc, base } = await startServer(3193);
  try {
    let r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Admin Pts', email: 'admin-pts@test.fr', password: 'RecetteForte42!', dob: '1990-01-01', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const adminTok = r.body.token;
    // Fournisseur automatique : il paie 100 c par mission, la mission récompense 80 c (= 80 pts)
    r = await req(base, '/api/admin/providers', { method: 'POST', token: adminTok, body: { slug: 'partenaire-pts', name: 'Partenaire Points', requires_cash_rewards: true, enabled: true, validation_mode: 'postback', integration_type: 'missions', postback_auth: 'token', postback_secret: 'secret-pts-test', payout_cents: 100 } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const provId = r.body.id;
    const pub = (await req(base, '/api/public')).body;
    assert.equal(pub.settings.palier_points, 550000, 'palier par défaut : 550 000 pts');
    assert.ok(!('budget_cents' in pub.collective), 'le montant du budget collectif ne doit jamais partir aux utilisateurs');
    const catId = pub.categories.find(c => c.slug === 'videos').id;
    r = await req(base, '/api/admin/missions', { method: 'POST', token: adminTok, body: { title: 'Mission points', description: 'Chaîne complète', reward_cents: 80, conditions: 'Validation postback', provider_id: provId, category_id: catId } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const missionId = r.body.id;
    // Trésorerie à 0 au départ : aucun euro promis à l'utilisatrice, seuls des points
    const st0 = await req(base, '/api/admin/settings', { method: 'GET', token: adminTok });
    assert.equal(st0.body.treasury_cents, 0);
    // Le bot vérifie les emails dès l'inscription : adresses jetables refusées
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Jetable', email: 'jetable@mailinator.com', password: 'RecetteForte42!', dob: '1995-05-05', accept_terms: true } });
    assert.equal(r.status, 400, 'email jetable refusé');
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Joueuse Pts', email: 'joueuse@test.fr', password: 'RecetteForte42!', dob: '1995-05-05', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const userTok = r.body.token, userId = r.body.user.id;
    r = await req(base, '/api/missions/start', { method: 'POST', token: userTok, body: { mission_id: missionId } });
    assert.equal(r.status, 403, 'mission refusée sans email vérifié');
    r = await req(base, `/api/admin/users/${userId}`, { method: 'POST', token: adminTok, body: { verify_email: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await req(base, '/api/missions/start', { method: 'POST', token: userTok, body: { mission_id: missionId } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const ext = r.body.external_id; assert.ok(ext);
    // Avant validation : aucun point, classement vide
    let lb = await req(base, '/api/leaderboard?type=weekly', { token: userTok });
    assert.equal(lb.body.rows.length, 0);
    let me = await req(base, '/api/me', { token: userTok });
    assert.equal(me.body.user.points, 0);
    // Le partenaire valide (postback signé par token)
    const pbBody = JSON.stringify({ external_id: ext, user_id: userId, status: 'validated', token: 'secret-pts-test' });
    let pb = await fetch(base + '/api/postback/partenaire-pts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: pbBody });
    assert.equal(pb.status, 200, await pb.text());
    // Rejeu du postback : aucun double crédit, aucuns points en double
    pb = await fetch(base + '/api/postback/partenaire-pts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: pbBody });
    assert.equal((await pb.json()).duplicate, true);
    // Utilisatrice : +80 c sur le portefeuille et 80 points
    me = await req(base, '/api/me', { token: userTok });
    assert.equal(me.body.user.points, 80, JSON.stringify(me.body.user));
    assert.equal(me.body.user.balance_cents, 0, 'la mission ne paie aucun euro');
    assert.equal(me.body.user.total_earned_cents, 0);
    // Renvoi de vérification sur un compte déjà vérifié (par l'admin ci-dessus) : réponse propre, rien à renvoyer
    const rv = await req(base, '/api/auth/resend-verify', { method: 'POST', token: userTok, body: {} });
    assert.equal(rv.status, 200, JSON.stringify(rv.body));
    // Classements hebdomadaire et mensuel : 1re avec 80 pts
    lb = await req(base, '/api/leaderboard?type=weekly', { token: userTok });
    assert.equal(lb.body.rows[0].points, 80);
    assert.equal(lb.body.mine.rank, 1);
    lb = await req(base, '/api/leaderboard?type=monthly', { token: userTok });
    assert.equal(lb.body.mine.points, 80);
    // Objectif collectif : +80 pts, 1 participante
    const coll = await req(base, '/api/collective', { token: userTok });
    assert.equal(coll.body.points, 80);
    assert.equal(coll.body.participants, 1);
    assert.ok(!('budget_cents' in coll.body), 'aucun montant de budget total dans /api/collective');
    // C'est le classement qui paie : bonus hebdomadaire de la 1re (50 c) depuis la trésorerie
    await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { bonus_weekly_1: 50 } });
    const dist = await req(base, '/api/admin/distribute-bonuses', { method: 'POST', token: adminTok, body: { period_type: 'weekly' } });
    assert.equal(dist.body.paid, 1, JSON.stringify(dist.body));
    me = await req(base, '/api/me', { token: userTok });
    assert.equal(me.body.user.balance_cents, 50, 'payée par le classement, pas par la mission');
    assert.equal(me.body.user.total_earned_cents, 50);
    // Propriétaire : revenu partenaire 100 c conservé en trésorerie, moins le prix du classement (50 c)
    const st = await req(base, '/api/admin/settings', { method: 'GET', token: adminTok });
    assert.equal(st.body.treasury_cents, 50, JSON.stringify(st.body.treasury_cents));
    assert.equal(st.body.raw.revenue_total_cents, '100');
    assert.equal(st.body.raw.treasury_cents, '50');
    assert.equal(st.body.raw.collective_budget_cents, '580000', 'le budget reste visible par l’admin uniquement');
    // Mission postback d'une utilisatrice non vérifiée : bloquée, puis débloquée à la vérification
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Bloquee', email: 'bloquee@test.fr', password: 'RecetteForte42!', dob: '1996-01-01', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const blockedTok = r.body.token, blockedId = r.body.user.id;
    pb = await fetch(base + '/api/postback/partenaire-pts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ external_id: 'tx-bloquee', user_id: blockedId, status: 'validated', reward_cents: 50, token: 'secret-pts-test' }) });
    assert.equal(pb.status, 200);
    let bm = await req(base, '/api/me', { token: blockedTok });
    assert.equal(bm.body.user.points, 0, 'points bloqués avant vérification email');
    r = await req(base, `/api/admin/users/${blockedId}`, { method: 'POST', token: adminTok, body: { verify_email: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    bm = await req(base, '/api/me', { token: blockedTok });
    assert.equal(bm.body.user.points, 50, 'points débloqués après vérification');
  } finally { proc.kill(); }
});

test('R2 : politique de mots de passe stricte (longueur, listes noires, motifs)', async () => {
  const { proc, base } = await startServer(3202);
  try {
    const faibles = [
      ['court@test.fr', 'court12', 'trop court'],
      ['seq@test.fr', 'MotDePasse123456', 'suite prévisible'],
      ['rep@test.fr', 'aaaaaaaaaaaaB1', 'répétitif'],
      ['courant@test.fr', 'password1234', 'mot de passe courant'],
    ];
    for (const [email, password] of faibles) {
      const r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'F', email, password, dob: '1995-01-01', accept_terms: true } });
      assert.equal(r.status, 400, email + ' : ' + JSON.stringify(r.body));
    }
    const ok = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Puissant', email: 'puissant@test.fr', password: 'RecetteForte42!', dob: '1995-01-01', accept_terms: true } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
  } finally { proc.kill(); }
});

test('R2 : verrouillage de compte persistant en base après redémarrage', async () => {
  const a = await startServer(3203);
  let procB = null;
  try {
    let r = await req(a.base, '/api/auth/register', { method: 'POST', body: { name: 'Marque', email: 'marca@test.fr', password: 'RavenCash2026!!', dob: '1995-01-01', accept_terms: true } });
    assert.equal(r.status, 400, 'mot de passe avec le nom de marque refusé : ' + JSON.stringify(r.body));
    r = await req(a.base, '/api/auth/register', { method: 'POST', body: { name: 'Cible', email: 'cible@test.fr', password: 'RecetteForte42!', dob: '1995-01-01', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    for (let i = 0; i < 6; i++) {
      r = await req(a.base, '/api/auth/login', { method: 'POST', body: { email: 'cible@test.fr', password: 'mauvais-mot-de-passe' } });
      assert.equal(r.status, 401, 'échec ' + i + ' : ' + JSON.stringify(r.body));
    }
    r = await req(a.base, '/api/auth/login', { method: 'POST', body: { email: 'cible@test.fr', password: 'RecetteForte42!' } });
    assert.equal(r.status, 429, 'verrouillé avant redémarrage : ' + JSON.stringify(r.body));
    a.proc.kill();
    await new Promise(res => setTimeout(res, 500));
    const b = await startServer(3204, { DATABASE_PATH: a.dbPath });
    procB = b.proc;
    r = await req(b.base, '/api/auth/login', { method: 'POST', body: { email: 'cible@test.fr', password: 'RecetteForte42!' } });
    assert.equal(r.status, 429, 'toujours verrouillé après redémarrage (base) : ' + JSON.stringify(r.body));
  } finally { a.proc.kill(); if (procB) procB.kill(); }
});

test('R2 : 2FA TOTP admin, chaîne d’audit, security.txt, CSP production', async () => {
  const crypto = require('node:crypto');
  const { proc, base } = await startServer(3205);
  try {
    const pub = await req(base, '/api/public');
    assert.match(pub.headers.get('content-security-policy') || '', /frame-ancestors 'self'/, 'frame-ancestors présent en production (APP_URL défini)');
    let r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Admin R2', email: 'adminr2@test.fr', password: 'RecetteForte42!', dob: '1990-01-01', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const adminTok = r.body.token;
    r = await req(base, '/api/profile/totp/setup', { method: 'POST', token: adminTok, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const secret = r.body.secret;
    assert.match(secret, /^[A-Z2-7]{32}$/, 'secret base32 de 20 octets');
    const B32A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const b32dec = (str2) => { let val = 0, bits = 0; const out = []; for (const ch of str2) { val = (val << 5) | B32A.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); };
    const codeAt = (counter) => {
      const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
      const h = crypto.createHmac('sha1', b32dec(secret)).update(msg).digest();
      const o = h[h.length - 1] & 15;
      const bin = (((h[o] & 127) << 24) | ((h[o + 1] & 255) << 16) | ((h[o + 2] & 255) << 8) | (h[o + 3] & 255)) >>> 0;
      return String(bin % 1000000).padStart(6, '0');
    };
    const nowCode = () => codeAt(Math.floor(Date.now() / 30000));
    r = await req(base, '/api/profile/totp/enable', { method: 'POST', token: adminTok, body: { code: '000000' } });
    assert.equal(r.status, 400, 'mauvais code refusé à l’activation : ' + JSON.stringify(r.body));
    r = await req(base, '/api/profile/totp/enable', { method: 'POST', token: adminTok, body: { code: nowCode() } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.backup_codes.length, 10, '10 codes de secours générés');
    const backup = r.body.backup_codes[0];
    r = await req(base, '/api/auth/login', { method: 'POST', body: { email: 'adminr2@test.fr', password: 'RecetteForte42!' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.mfa_required, true, 'session refusée sans le code 2FA');
    assert.equal(r.body.token, undefined);
    r = await req(base, '/api/auth/login', { method: 'POST', body: { email: 'adminr2@test.fr', password: 'RecetteForte42!', totp_code: '000000' } });
    assert.equal(r.status, 401, 'mauvais code 2FA refusé');
    r = await req(base, '/api/auth/login', { method: 'POST', body: { email: 'adminr2@test.fr', password: 'RecetteForte42!', totp_code: backup } });
    assert.equal(r.status, 200, 'code de secours accepté : ' + JSON.stringify(r.body));
    assert.ok(r.body.token);
    r = await req(base, '/api/auth/login', { method: 'POST', body: { email: 'adminr2@test.fr', password: 'RecetteForte42!', totp_code: backup } });
    assert.equal(r.status, 401, 'code de secours à usage unique');
    r = await req(base, '/api/auth/login', { method: 'POST', body: { email: 'adminr2@test.fr', password: 'RecetteForte42!', totp_code: nowCode() } });
    assert.equal(r.status, 200, 'code TOTP accepté : ' + JSON.stringify(r.body));
    const tok2 = r.body.token;
    r = await req(base, '/api/admin/audit/verify', { method: 'POST', token: tok2, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true, 'chaîne d’audit intègre : ' + JSON.stringify(r.body));
    assert.ok(r.body.checked >= 1);
    r = await req(base, '/api/admin/settings', { method: 'POST', token: tok2, body: { legal_email: 'securite@test.fr' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const sec = await fetch(base + '/.well-known/security.txt');
    assert.equal(sec.status, 200);
    const secText = await sec.text();
    assert.match(secText, /Contact: mailto:securite@test\.fr/);
    assert.match(secText, /Expires:/);
    r = await req(base, '/api/profile/totp/disable', { method: 'POST', token: tok2, body: { password: 'RecetteForte42!', code: nowCode() } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await req(base, '/api/me', { token: tok2 });
    assert.equal(r.body.user.totp_enabled, false, '2FA désactivée');
  } finally { proc.kill(); }
});

test('pack juridique : CGU « donations », version publique, preuve d’acceptation datée', async () => {
  const { proc, base } = await startServer(3206);
  try {
    const pub = await req(base, '/api/public');
    assert.equal(pub.body.settings.legal_version, '24 décembre 2026', 'version légale exposée publiquement');
    const appJs = await (await fetch(base + '/app.js')).text();
    assert.match(appJs, /donations volontaires/i, 'les gains sont définis comme des donations dans les CGU');
    assert.match(appJs, /bénévol/i, 'activité définie comme bénévole et gratuite dans les CGU');
    assert.match(appJs, /renonce expressément à réclamer/i, 'renonciation à toute rémunération des bénévoles');
    assert.match(appJs, /Aucun droit acquis|aucun droit sur une somme/i, 'clause aucun droit acquis avant versement');
    assert.match(appJs, /openLegal\(/, 'lecture des textes en modale à l’inscription');
    let r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Sans Accord', email: 'sans-accord@test.fr', password: 'RecetteForte42!', dob: '1995-01-01', accept_terms: false } });
    assert.equal(r.status, 400, 'inscription sans acceptation refusée : ' + JSON.stringify(r.body));
    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Juridique', email: 'juridique@test.fr', password: 'RecetteForte42!', dob: '1995-01-01', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const tok = r.body.token;
    const ex = await req(base, '/api/account/export', { token: tok });
    assert.equal(ex.status, 200);
    assert.equal(ex.body.user.terms_version, '24 décembre 2026');
    assert.ok(ex.body.user.terms_accepted_at > 1000000000000, 'date d’acceptation conservée : ' + ex.body.user.terms_accepted_at);
  } finally { proc.kill(); }
});

test('R3 : réacceptation bloquante, statut protection, SIRET, limitations sensibles, effacement paiement', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const { proc, base, dbPath } = await startServer(3207);
  try {
    const appJs = await (await fetch(base + '/app.js')).text();
    assert.match(appJs, /termsOverlay/, 'porte de réacceptation présente dans le frontend');
    assert.ok(appJs.includes('/api/profile/accept-terms'), 'endpoint d’acceptation appelé par le frontend');
    assert.doesNotMatch(appJs, /Le classement paie les meilleurs en euros/, 'plus de promesse de paiement dans le hero');

    let r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Admin R3', email: 'adminr3@test.fr', password: 'RecetteForte42!', dob: '1990-01-01', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const adminTok = r.body.token;

    let st = await req(base, '/api/admin/settings', { token: adminTok });
    assert.equal(st.status, 200, JSON.stringify(st.body));
    assert.equal(st.body.legal_status.complete, false, 'mentions incomplètes au départ');
    assert.ok(st.body.legal_status.missing.some(x => x.key === 'legal_editor'), 'éditeur manquant signalé');

    r = await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { legal_siret: '123' } });
    assert.equal(r.status, 400, 'SIRET invalide refusé : ' + JSON.stringify(r.body));

    r = await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { legal_editor: 'RavenCash Test', legal_address: '1 rue de Test, 75001 Paris', legal_email: 'contact@test.fr', legal_siret: '123 456 789 000 12', legal_host: 'Hébergeur Test, adresse de test', treasury_cents: 100000 } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    st = await req(base, '/api/admin/settings', { token: adminTok });
    assert.equal(st.body.legal_status.complete, true, 'mentions complètes après remplissage');
    const pub = await req(base, '/api/public');
    assert.equal(pub.body.settings.legal_siret, '12345678900012', 'SIRET normalisé exposé publiquement');
    const ov = await req(base, '/api/admin/overview', { token: adminTok });
    assert.equal(ov.body.protection.legal.complete, true);
    assert.equal(ov.body.protection.admin_2fa_enabled, false, '2FA admin non activée signalée');

    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Victime R3', email: 'victime@test.fr', password: 'RecetteForte42!', dob: '1995-01-01', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const tok = r.body.token, uidv = r.body.user.id;

    r = await req(base, '/api/admin/wallet-transfer', { method: 'POST', token: adminTok, body: { user_id: uidv, amount_cents: 1000, note: 'Test R3' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await req(base, '/api/withdrawals', { method: 'POST', token: tok, body: { amount_cents: 500, method: 'PayPal', method_detail: 'secret-paiement@example.fr' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const wid = r.body.id;
    r = await req(base, `/api/admin/withdrawals/${wid}`, { method: 'POST', token: adminTok, body: { action: 'reject' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));

    // Ancienne version / compte OAuth : on simule une preuve d’acceptation absente en base.
    const db1 = new DatabaseSync(dbPath);
    db1.prepare("UPDATE users SET terms_version='', terms_accepted_at=0 WHERE id=?").run(uidv);
    db1.close();

    r = await req(base, '/api/missions/start', { method: 'POST', token: tok, body: { mission_id: 999999 } });
    assert.equal(r.status, 428, 'mission bloquée sans acceptation à jour : ' + JSON.stringify(r.body));
    assert.equal(r.body.code, 'terms_reaccept_required');
    r = await req(base, '/api/withdrawals', { method: 'POST', token: tok, body: { amount_cents: 500, method: 'PayPal' } });
    assert.equal(r.status, 428, 'retrait bloqué sans acceptation à jour');

    r = await req(base, '/api/profile/accept-terms', { method: 'POST', token: tok, body: { accept_terms: false } });
    assert.equal(r.status, 400, 'acceptation explicite requise');
    r = await req(base, '/api/profile/accept-terms', { method: 'POST', token: tok, body: { accept_terms: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.user.terms_version, '24 décembre 2026');
    assert.ok(r.body.user.terms_accepted_at > 0);

    r = await req(base, '/api/missions/start', { method: 'POST', token: tok, body: { mission_id: 999999 } });
    r = await req(base, `/api/admin/users/${uidv}`, { method: 'POST', token: adminTok, body: { verify_email: true } });
    assert.equal(r.status, 200, 'vérification manuelle pour la suite du test : ' + JSON.stringify(r.body));
    r = await req(base, '/api/missions/start', { method: 'POST', token: tok, body: { mission_id: 999999 } });
    assert.equal(r.status, 404, 'après acceptation, la porte ne bloque plus (mission introuvable seulement)');

    for (let i = 0; i < 5; i++) {
      r = await req(base, '/api/change-password', { method: 'POST', token: tok, body: { current: 'mauvais-mot-de-passe', password: 'NouveauMotDePasse42' } });
      assert.equal(r.status, 401, 'mauvais mot de passe actuel #' + i);
    }
    r = await req(base, '/api/change-password', { method: 'POST', token: tok, body: { current: 'mauvais-mot-de-passe', password: 'NouveauMotDePasse42' } });
    assert.equal(r.status, 429, 'changement de mot de passe limité après 5 échecs');

    r = await req(base, '/api/account/delete', { method: 'POST', token: tok, body: { password: 'RecetteForte42!' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    const wrow = db2.prepare('SELECT method_detail FROM withdrawals WHERE user_id=?').get(uidv);
    const urow = db2.prepare('SELECT totp_secret, provider_id FROM users WHERE id=?').get(uidv);
    db2.close();
    assert.equal(wrow.method_detail, '', 'coordonnées de paiement effacées à la suppression');
    assert.equal(urow.totp_secret, '', 'secret 2FA effacé à la suppression');
    assert.equal(urow.provider_id, '', 'identifiant OAuth effacé à la suppression');
  } finally { proc.kill(); }
});

test('R4 : classements actifs seulement, suppression bloquée par retrait approuvé, seed production, 401 frontend', async () => {
  const { proc, base } = await startServer(3208);
  try {
    const appJs = await (await fetch(base + '/app.js')).text();
    assert.ok(appJs.includes("'/api/change-password'") && appJs.includes("'/api/account/delete'"), 'les 401 « mauvais mot de passe » ne déconnectent plus le navigateur');

    let r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Admin R4', email: 'adminr4@test.fr', password: 'RecetteForte42!', dob: '1990-01-01', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const adminTok = r.body.token;
    const catId = (await req(base, '/api/public')).body.categories[0].id;
    r = await req(base, '/api/admin/providers', { method: 'POST', token: adminTok, body: { slug: 'r4-prov', name: 'R4', requires_cash_rewards: true, enabled: true, integration_type: 'missions', validation_mode: 'manuel' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const provId = r.body.id;
    r = await req(base, '/api/admin/missions', { method: 'POST', token: adminTok, body: { title: 'Mission R4', provider_id: provId, category_id: catId, reward_cents: 100, conditions: '', external_url: 'https://partenaire.example/mission' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const missionId = r.body.id;

    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Joueuse R4', email: 'joueuse-r4@test.fr', password: 'RecetteForte42!', dob: '1995-01-01', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const tokA = r.body.token, uidA = r.body.user.id;
    r = await req(base, '/api/admin/users/' + uidA, { method: 'POST', token: adminTok, body: { verify_email: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await req(base, '/api/missions/start', { method: 'POST', token: tokA, body: { mission_id: missionId } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const convId = r.body.conversion_id;
    r = await req(base, '/api/admin/conversions/' + convId, { method: 'POST', token: adminTok, body: { action: 'validate', revenue_cents: 100 } });
    assert.equal(r.status, 200, JSON.stringify(r.body));

    let lb = await req(base, '/api/leaderboard?type=weekly');
    assert.equal(lb.status, 200);
    const rowA = lb.body.rows.find(x => x.user_id === uidA);
    assert.ok(rowA && rowA.points > 0, 'la joueuse active est au classement');
    assert.ok(!('earned_cents' in rowA), 'les montants gagnés ne sont plus exposés dans le classement public');

    r = await req(base, '/api/admin/users/' + uidA, { method: 'POST', token: adminTok, body: { status: 'banned' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    lb = await req(base, '/api/leaderboard?type=weekly');
    assert.ok(!lb.body.rows.some(x => x.user_id === uidA), 'compte suspendu retiré du classement');
    const coll = await req(base, '/api/collective');
    assert.equal(coll.body.participants, 0, 'compte suspendu exclu des participants du collectif');

    r = await req(base, '/api/auth/register', { method: 'POST', body: { name: 'Retrait R4', email: 'retrait-r4@test.fr', password: 'RecetteForte42!', dob: '1995-01-01', accept_terms: true } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const tokB = r.body.token, uidB = r.body.user.id;
    r = await req(base, '/api/admin/settings', { method: 'POST', token: adminTok, body: { treasury_cents: 100000 } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await req(base, '/api/admin/wallet-transfer', { method: 'POST', token: adminTok, body: { user_id: uidB, amount_cents: 1000, note: 'Test R4' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await req(base, '/api/withdrawals', { method: 'POST', token: tokB, body: { amount_cents: 500, method: 'PayPal', method_detail: 'r4@example.fr' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const wid = r.body.id;
    r = await req(base, '/api/admin/withdrawals/' + wid, { method: 'POST', token: adminTok, body: { action: 'approve' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await req(base, '/api/account/delete', { method: 'POST', token: tokB, body: { password: 'RecetteForte42!' } });
    assert.equal(r.status, 400, 'suppression bloquée tant qu’un retrait approuvé est en attente : ' + JSON.stringify(r.body));
    r = await req(base, '/api/admin/withdrawals/' + wid, { method: 'POST', token: adminTok, body: { action: 'reject' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await req(base, '/api/account/delete', { method: 'POST', token: tokB, body: { password: 'RecetteForte42!' } });
    assert.equal(r.status, 200, 'suppression possible après refus du retrait : ' + JSON.stringify(r.body));
  } finally { proc.kill(); }

  const s2 = await startServer(3209, { NODE_ENV: 'production', ADMIN_EMAIL: 'seed@test.fr', ADMIN_PASSWORD: 'court', ADMIN_NAME: 'Seed Faible' });
  try {
    assert.ok(s2.logs().includes('NON créé'), 'seed avec mot de passe faible refusé en production. Logs: ' + s2.logs());
    const rr = await req(s2.base, '/api/auth/register', { method: 'POST', body: { name: 'Premier', email: 'premier@test.fr', password: 'RecetteForte42!', dob: '1995-01-01', accept_terms: true } });
    assert.equal(rr.status, 201, JSON.stringify(rr.body));
    assert.equal(rr.body.is_first_admin, true, 'aucun admin seedé : le premier inscrit reste le filet de secours');
  } finally { s2.proc.kill(); }
});

test('Cloudflare : configuration Workers + Durable Object présente et cohérente', async () => {
  const toml = fs.readFileSync(path.join(__dirname, '..', 'wrangler.toml'), 'utf8');
  const worker = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'worker.mjs'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(toml.includes('main = "cloudflare/worker.mjs"'), 'wrangler.toml pointe sur le point d\'entrée worker');
  assert.ok(toml.includes('class_name = "RavenCashApp"') && toml.includes('new_sqlite_classes = ["RavenCashApp"]'), 'Durable Object SQLite déclaré (bindings + migration)');
  assert.ok(toml.includes('run_worker_first') && toml.includes('directory = "./public"'), 'assets statiques + worker-first sur /api');
  assert.ok(toml.includes('RAVENCORE_CF = "1"'), 'mode Cloudflare activé dans les variables');
  assert.ok(worker.includes('RavenCashApp') && worker.includes('ravencash-main'), 'le worker route vers l\'unique Durable Object');
  assert.ok(server.includes('cfDbAdapter') && server.includes('ctx.storage.sql'), 'adaptateur SQLite DO branché sur storage.sql');
  assert.ok(server.includes('handleCfFetch') && server.includes('module.exports = { RavenCashApp }'), 'shim Fetch et export de la classe DO');
  // Garde-fous Node : le chemin classique doit rester intact
  assert.ok(server.includes('new DatabaseSync(DB_PATH)'), 'chemin Node/SQLite fichier conservé');
  assert.ok(server.includes('http.createServer(handleRequest)'), 'serveur HTTP Node conservé');
});
