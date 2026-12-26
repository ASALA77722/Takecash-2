'use strict';
const $ = (s, r=document) => r.querySelector(s);
const eur = c => ((c||0)/100).toFixed(2).replace('.',',') + ' €';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtPts = n => (n||0).toLocaleString('fr-FR');
const dateFR = t => t ? new Date(+t).toLocaleDateString('fr-FR', {day:'2-digit',month:'short',year:'numeric'}) : '—';
const SPLASH_START = Date.now();
function hideSplash(){
 const el = document.getElementById('splash'); if (!el || el.dataset.done) return; el.dataset.done = 1;
 const reduced = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
 const minMs = reduced ? 200 : 700; /* durée minimale d'affichage : pas d'écran qui clignote */
 setTimeout(() => { el.classList.add('done'); setTimeout(() => el.remove(), 550); }, Math.max(0, minMs - (Date.now() - SPLASH_START)));
}
setTimeout(hideSplash, 5000); /* filet de sécurité : l'écran ne doit jamais rester bloqué */
let ME = null, PUB = null, SETTINGS = {}, pageTimer = null;
/* Jeton de session : mémoire + localStorage + sessionStorage, jamais bloquant.
   Certains navigateurs mobiles intégrés refusent ou perdent localStorage :
   la connexion doit quand même fonctionner dans la page. */
let TOKEN = null;
function loadToken(){ try { return localStorage.getItem('tc_token') || sessionStorage.getItem('tc_token'); } catch { try { return sessionStorage.getItem('tc_token'); } catch { return null; } } }
function saveToken(t){ TOKEN = t || null; try { if (t) localStorage.setItem('tc_token', t); else localStorage.removeItem('tc_token'); } catch {} try { if (t) sessionStorage.setItem('tc_token', t); else sessionStorage.removeItem('tc_token'); } catch {} }
function clearToken(){ saveToken(null); }
TOKEN = loadToken();
async function api(path, opts={}) {
 const tok = TOKEN || loadToken();
 const r = await fetch(path, { credentials: 'include', headers: {'Content-Type':'application/json', ...(tok?{Authorization:'Bearer '+tok, 'X-Session-Token':tok}:{}), ...(opts.method==='POST'?{'X-Takecash':'1'}:{})}, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
 const d = await r.json().catch(()=>({}));
 if (!r.ok) {
   const e = new Error(d.error || 'Erreur réseau');
   // Session refusée sur une page protégée : on nettoie et on repart à la connexion, sans encadré bloquant
   if (r.status === 401 && !['/api/me','/api/auth/login','/api/auth/register'].includes(path)) { clearToken(); ME = null; renderNav(); if (!location.hash.includes('connexion')) location.hash = '#/connexion'; e.silent = true; }
   throw e;
 }
 return d;
}
function toast(msg){ const t=$('#toast'); t.textContent=msg; t.classList.add('show'); setTimeout(()=>t.classList.remove('show'), 3600); }
async function refreshMe(){ try { const d = await api('/api/me'); ME = d.user; SETTINGS = d.settings || {}; renderNav(); } catch { ME=null; renderNav(); } }
function renderNav(){
 $('#nav-auth').innerHTML = ME
 ? `<a class="balance-pill" href="#/dashboard">💰 ${eur(ME.balance_cents)}</a>${ME.role==='admin'?'<a href="#/admin">🛠️ Admin</a>':''}<a href="#/profil">👤 ${esc(ME.name)}</a>`
 : `<a href="#/connexion">👋 Connexion</a><a class="btn sm" href="#/inscription">🚀 Inscription gratuite</a>`;
}
async function getPublic(){ if (!PUB) PUB = await api('/api/public'); return PUB; }
function needAuth(){ if (!ME) { location.hash = '#/connexion'; return true; } return false; }
function verifyBanner(){
 if (!ME || ME.email_verified) return '';
 if (!SETTINGS.mail_configured) {
   const hint = ME.role === 'admin'
     ? ' Tu es admin : Administration → Utilisateurs → ton compte → « Vérifier l’email (manuel) ».'
     : ' En attendant, l’administration peut vérifier ton compte manuellement.';
   return `<div class="alert warn">📧 <strong>Email non vérifié</strong> — la messagerie n’est pas encore branchée sur le serveur : aucun email de vérification ne peut partir pour l’instant.${hint}</div>`;
 }
 return `<div class="alert warn">📧 <strong>Email non vérifié</strong>${SETTINGS.require_verified ? ' — clique le lien reçu par email pour débloquer les missions.' : ' — clique le lien reçu par email, ou renvoie-toi l’email :'}<button class="btn sm" data-resend-verify style="margin-left:8px">Renvoyer l’email</button></div>`;
}

/* ---------- Pages publiques ---------- */
function palierBar(info){
 if (!info || !info.palier_points) return '';
 const pct = info.progress_pct ?? 0;
 const line = info.claimed
 ? `Palier atteint le ${dateFR(info.claimed_at)} — merci !`
 : info.can_claim
 ? `Palier atteint ! Vous pouvez réclamer votre récompense.`
 : `<strong>${fmtPts(info.points)}</strong> / ${fmtPts(info.palier_points)} points — plus que <strong>${fmtPts(info.remaining)}</strong> avant le palier`;
 return `<div class="card palier-card" style="margin-top:16px">
 <div class="rowflex" style="justify-content:space-between"><h3 style="margin:0">🎯 Palier : ${fmtPts(info.palier_points)} pts</h3><span class="badge gold">${pct} %</span></div>
 <div class="progress" style="margin:12px 0;height:14px"><i style="width:${pct}%"></i></div>
 <div class="rowflex" style="justify-content:space-between"><span>${line}</span>
 ${info.can_claim?'<button class="btn gold" id="btn-palier">🎁 Réclamer</button>':''}</div></div>`;
}
function animateMoney(el, cents){
  if (!el) return;
  const dur = 750, t0 = performance.now();
  const step = (t) => { const p = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - p, 3);
    el.textContent = eur(Math.round(cents * e)); if (p < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
function bindPalier(redraw){
 const b = $('#btn-palier'); if (!b) return;
 b.onclick = async()=>{ b.disabled=true; b.textContent='En cours…';
 try{ const r = await api('/api/palier/claim',{method:'POST',body:{}}); toast(r.message); await refreshMe(); if (redraw) redraw(); }
 catch(e){ toast(e.message); b.disabled=false; } };
}
const collStatusText = c => !c ? '' : c.unlocked ? 'Classement débloqué — les 1 000 premiers sont récompensés !' : (c.goal_reached ? 'Objectif atteint ! Déblocage dès que le budget est intégralement financé.' : (c.funded ? 'Budget intégralement financé — plus que ' + fmtPts(c.remaining) + ' points pour débloquer le classement !' : 'Le classement se débloquera à ' + fmtPts(c.goal_points) + ' points, une fois le budget intégralement financé.'));
function collMilestones(c){
  if (!c) return;
  const marks = [25, 50, 75, 90, 100].filter(m => c.pct >= m);
  if (!marks.length) return;
  const top = marks[marks.length - 1];
  const shownKey = 'tc_coll_shown_' + c.period_start + '_' + top;
  const wasShown = sessionStorage.getItem(shownKey);
  for (const m of marks) sessionStorage.setItem('tc_coll_ms_' + c.period_start + '_' + m, '1');
  if (wasShown) return;
  sessionStorage.setItem(shownKey, '1');
  if (top === 100) toast('Objectif collectif atteint ! ' + (c.unlocked ? 'Le classement est débloqué.' : 'Reste le financement complet du budget pour débloquer le classement.'));
  else toast('Classement collectif : la communauté a franchi les ' + top + ' % de l’objectif (' + fmtPts(c.points) + ' points).');
}
function paintCollective(c){
  if (!c) return;
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  set('coll-points', fmtPts(c.points));
  set('coll-pct', c.pct + ' %');
  set('coll-remaining', fmtPts(c.remaining));
  set('coll-participants', fmtPts(c.participants));
  const bar = document.getElementById('coll-bar'); if (bar) bar.style.width = c.pct + '%';
  set('coll-status', collStatusText(c));
  collMilestones(c);
}
async function vHome(){
 const pub = await getPublic();
 const missions = pub.categories.flatMap(c => c.missions).slice(0, 6);
 $('#app').innerHTML = `
 <section class="hero">
 <h1>Fais des missions, gagne des <span class="green">points</span></h1>
 <p>📺 Sondages, jeux, vidéos : mission validée = ⭐ des points. 🏆 Le classement paie les meilleurs en euros !</p>
 <div class="rowflex" style="justify-content:center">
 <a class="btn btn-missions" href="#/missions">🎯 Faire des missions</a>
 ${ME ? `<a class="btn" href="#/dashboard">👋 Mon tableau de bord</a>` : `<a class="btn" href="#/inscription">🚀 Inscription gratuite</a><a class="btn ghost" href="#/connexion">👋 Connexion</a>`}
 </div>
 <div class="hero-emojis" aria-hidden="true"><span>📺</span><span>🎮</span><span>🎁</span><span>💸</span><span>🏆</span></div>
 <p class="small muted" style="margin-top:10px">🆓 Gratuit · 🔞 16 ans et plus</p>
 </section>
 <div class="grid g3" style="max-width:760px;margin:10px auto 0">
 <div class="card center"><div class="big-emoji">📝</div><h3>1 · Inscris-toi</h3></div>
 <div class="card center"><div class="big-emoji">🎯</div><h3>2 · Fais une mission</h3></div>
 <div class="card center"><div class="big-emoji">💸</div><h3>3 · Retire tes gains</h3><p class="muted small" style="margin:0">dès ${eur(pub.settings.withdraw_min_cents)}</p></div>
 </div>
 ${missions.length ? `<h2 class="center">🎁 Missions du moment</h2><div class="grid g3">${missions.map(m=>`<div class="card mission-card"><div><span class="badge">Partenaire · ${esc(m.provider_name)}</span></div><h3>${esc(m.title)}</h3><div class="rowflex" style="justify-content:space-between;margin-top:auto"><span class="reward">⭐ ${fmtPts(m.points)} pts</span><a class="btn sm" href="#/missions">👀 Voir</a></div></div>`).join('')}</div>` : ''}`;
}
const CAT_ICONS = { videos:'📺', sondages:'📋', jeux:'🎮', visites:'🌐', offres:'🎁' };
const catIcon = c => CAT_ICONS[c.slug] || '🎯';
async function vMissions(){
 const pub = await getPublic();
 let pending = [];
 if (ME) { try { pending = (await api('/api/wallet')).conversions.filter(c=>c.status==='pending'); } catch{} }
 const pendingHtml = pending.length ? `<div class="alert"><strong>⏳ ${pending.length} mission(s) en attente :</strong><ul>${pending.map(c=>`<li>« ${esc(c.title)} » — ⭐ ${fmtPts(c.points)} pts ${c.validation_mode==='manuel'?`<button class="btn sm ghost" data-done="${c.id}">✅ J'ai terminé</button>`:''}</li>`).join('')}</ul></div>` : '';
 $('#app').innerHTML = `<h1>🎯 Missions</h1><p class="muted">✅ Mission validée par le partenaire = ⭐ des points pour le classement.</p>
 ${ME?verifyBanner():`<div class="alert">👋 <a href="#/connexion">Connecte-toi</a> pour démarrer une mission.</div>`}
  ${pendingHtml}
  ${(pub.providers||[]).filter(p=>p.integration_type==='offerwall').map(p=>`<section><h2>🎁 ${esc(p.name)}</h2>${ME?`<div class="card" style="padding:8px"><iframe title="Offres ${esc(p.name)}" src="${esc((p.wall_url||'').replaceAll('{user_id}',ME.id).replaceAll('{subid}',ME.id))}" style="width:100%;height:640px;border:0;border-radius:10px" loading="lazy" sandbox="allow-scripts allow-same-origin allow-popups allow-forms"></iframe></div>`:`<div class="card muted">👋 Connecte-toi pour voir les offres.</div>`}</section>`).join('')}
 ${pub.categories.map(c=>`<section><h2 class="cat-title">${catIcon(c)} ${esc(c.name)}</h2>
 <div class="grid g3">${c.missions.map(m=>`<article class="card mission-card">
 <div><span class="badge">Partenaire · ${esc(m.provider_name)}</span></div>
 <h3>${esc(m.title)}</h3><p class="muted" style="margin:0">${esc(m.description)}</p>
 <p class="small muted">⏱️ ${esc(m.duration||'—')}<br> 📜 ${esc(m.conditions||'Conditions du partenaire')}</p>
 <div class="rowflex" style="justify-content:space-between;margin-top:auto"><span class="reward">⭐ ${fmtPts(m.points)} pts</span>
 <button class="btn sm" data-start="${m.id}">🚀 Démarrer</button></div></article>`).join('') || '<p class="muted">⏳ Rien pour le moment dans cette catégorie…</p>'}</div></section>`).join('')}`;
 document.querySelectorAll('[data-done]').forEach(b=>b.onclick=async()=>{ b.disabled=true; b.textContent='Envoi…';
 try{ const r=await api(`/api/conversions/${b.dataset.done}/complete`,{method:'POST',body:{}}); toast(r.message); vMissions(); }
 catch(e){ toast(e.message); b.disabled=false; } });
 document.querySelectorAll('[data-start]').forEach(b=>b.onclick=async()=>{
 if (!ME){ location.hash='#/connexion'; return; }
 b.disabled=true; b.textContent='Démarrage…';
 try{ const r = await api('/api/missions/start',{method:'POST',body:{mission_id:+b.dataset.start}});
 toast(r.message); if (r.url && /^https?:\/\//i.test(r.url)) window.open(r.url, '_blank', 'noopener'); vMissions();
 }catch(e){ toast(e.message); b.disabled=false; b.textContent='🚀 Démarrer'; }
 });
}
async function vLeaderboard(){
 let type = (sessionStorage.getItem('tc_lb') || 'weekly');
 const draw = async()=>{
 const d = await api('/api/leaderboard?type='+type);
 const s = d.settings;
 const bonuses = (type==='weekly'?s.bonus_weekly:s.bonus_monthly);
 const medalEmoji = rk => ({1:'🥇',2:'🥈',3:'🥉'}[rk] || '');
 const start = new Date(d.period_start);
 const endShown = new Date(type==='weekly' ? start.getTime()+6*864e5 : new Date(start.getFullYear(), start.getMonth()+1, 0).getTime());
 const periodLabel = type==='weekly' ? `Semaine du ${dateFR(start)} au ${dateFR(endShown)}` : start.toLocaleDateString('fr-FR', {month:'long', year:'numeric'});
 const hasBonus = bonuses.some(b => b > 0);
 const top3 = d.rows.slice(0,3);
 const podium = top3.length===3 ? [top3[1],top3[0],top3[2]] : top3;
 const above = d.mine ? d.rows.find(r => r.rank === d.mine.rank - 1) : null;
 const mineLine = !ME ? `<p class="center muted">👋 Connecte-toi pour voir ta position.</p>`
   : !d.mine ? `<div class="alert center">🎯 Valide une mission pour apparaître au classement.</div>`
   : d.mine.rank===1 ? `<div class="alert center">👑 <strong>Tu es en tête</strong> — ⭐ ${fmtPts(d.mine.points)} pts</div>`
   : `<div class="alert center">📍 Ta position : <strong>#${d.mine.rank}</strong> — ⭐ ${fmtPts(d.mine.points)} pts${above ? ` · plus que <strong>${fmtPts(above.points - d.mine.points)} pts</strong> pour dépasser #${above.rank} (${esc(above.name)})` : ''}</div>`;
 $('#app').innerHTML = `<h1>🏆 Classement ${type==='weekly'?'hebdomadaire':'mensuel'}</h1>
 <p class="muted center">${periodLabel} · se termine le ${endShown.toLocaleDateString('fr-FR', {weekday:'long', day:'numeric', month:'long'})} à 23 h 59</p>
 <div class="tabs"><button class="tab ${type==='weekly'?'active':''}" data-t="weekly">📅 Cette semaine</button><button class="tab ${type==='monthly'?'active':''}" data-t="monthly">🗓️ Ce mois-ci</button></div>
 ${palierBar(d.palier)}
 <p class="muted small center" style="margin-top:12px">${hasBonus ? `Podium : 1er <strong>${eur(bonuses[0])}</strong> · 2e <strong>${eur(bonuses[1])}</strong> · 3e <strong>${eur(bonuses[2])}</strong> — en plus de tes gains de missions.` : 'Aucun bonus de podium configuré pour cette période : seuls tes gains de missions comptent.'}</p>
 <div class="alert">👥 <strong>Défi collectif :</strong> débloquelez ensemble les 1 000 prix du <a href="#/collectif"><strong>classement collectif</strong></a> →</div>
 ${podium.length?`<div class="podium">${podium.map(p=>`<div class="pod ${p.rank===1?'first':''}"><div class="place">${medalEmoji(p.rank)||p.rank}</div><strong>${esc(p.name)}</strong><br><span class="pts">${fmtPts(p.points)} pts</span>${bonuses[p.rank-1]>0?`<br><span class="muted small">Bonus : ${eur(bonuses[p.rank-1])}</span>`:''}</div>`).join('')}</div>`:''}
 <div class="card"><table><tr><th>#</th><th>Joueur</th><th>Points</th></tr>
 ${d.rows.slice(0,20).map(r=>`<tr ${ME&&r.user_id===ME.id?'style="background:#14251a"':''}><td>${medalEmoji(r.rank)} ${r.rank}</td><td>${esc(r.name)}${ME&&r.user_id===ME.id?' (vous)':''}</td><td><strong>${fmtPts(r.points)}</strong></td></tr>`).join('') || '<tr><td colspan="3" class="muted">⏳ Aucune mission validée pour le moment…</td></tr>'}
 </table></div>
 ${mineLine}`;
 document.querySelectorAll('[data-t]').forEach(b=>b.onclick=()=>{ type=b.dataset.t; sessionStorage.setItem('tc_lb',type); draw(); });
 bindPalier(()=>draw());
 };
 draw();
}
async function vCollective(){
 const draw = async()=>{
 const c = await api('/api/collective');
 const tierLabel = t => t.from === t.to ? (t.from === 1 ? '1er' : t.from + 'e') : t.from + 'e à ' + t.to + 'e';
 $('#app').innerHTML = `<h1>👥 Classement collectif</h1>
 <p class="muted">🎯 Ensemble, on vise <strong>${fmtPts(c.goal_points)} points</strong> ce mois-ci pour débloquer les <strong>1 000 prix</strong> ! 🆓 Gratuit.</p>
 <div class="card" style="text-align:center">
 <div class="rowflex" style="justify-content:space-between"><span class="muted">🎯 Progression collective</span><span class="badge gold" id="coll-pct">${c.pct} %</span></div>
 <p style="margin:12px 0 4px"><strong id="coll-points" style="font-size:26px">${fmtPts(c.points)}</strong> / ${fmtPts(c.goal_points)} points</p>
 <div class="progress" style="height:16px;margin:10px 0"><i id="coll-bar" style="width:${c.pct}%"></i></div>
 <p class="muted" style="margin:0">Plus que <strong id="coll-remaining">${fmtPts(c.remaining)}</strong> points · <span id="coll-participants">${fmtPts(c.participants)}</span> participant(s) ce mois-ci</p>
 <p class="small" id="coll-status" style="margin:8px 0 0">${collStatusText(c)}</p>
 ${c.mine ? `<p style="margin:10px 0 0">📍 Toi : <strong>#${c.mine.rank}</strong> — ⭐ ${fmtPts(c.mine.points)} pts${c.unlocked ? ` · 🎁 <strong>${eur(c.mine.reward_cents)}</strong>` : ` · 🎁 potentiel : ${eur(c.mine.reward_cents)}`}</p>` : `<p class="muted small" style="margin:10px 0 0">🎯 Valide une mission pour apparaître ici !</p>`}
 </div>
 <h2>🎁 Les 1 000 prix</h2>
 <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">
 ${c.tiers.map(t=>`<div class="card center"><div class="big-emoji">${t.from===1?'👑':'🎁'}</div><div class="muted small">${tierLabel(t)}</div><div style="font-size:24px;font-weight:800">${eur(t.amount_cents)}</div><div class="muted small">${t.from===t.to?'1 gagnant':(t.to-t.from+1)+' gagnants'}</div></div>`).join('')}
 </div>
 <p class="small muted">${c.funded ? '✅ <strong style="color:#fff">Budget intégralement financé.</strong>' : '🔒 Budget pas encore complet — prix indicatifs pour le moment.'}</p>
 ${c.unlocked ? `<h2>🔓 Classement débloqué — top 1 000</h2><div class="card" style="overflow-x:auto;max-height:560px;overflow-y:auto"><table><tr><th>#</th><th>Joueur</th><th>Points</th><th>Prix</th></tr>
 ${c.rows.map(r=>`<tr ${ME&&r.user_id===ME.id?'style="background:#14251a"':''}><td>${r.rank}</td><td>${esc(r.name)}${ME&&r.user_id===ME.id?' (vous)':''}</td><td><strong>${fmtPts(r.points)}</strong></td><td><strong>${eur(r.reward_cents)}</strong></td></tr>`).join('') || '<tr><td colspan="4" class="muted">Aucune participation pour le moment.</td></tr>'}</table></div>`
 : `<div class="alert" style="margin-top:20px">🔒 <strong>Classement verrouillé</strong> — il s'ouvrira ici à ${fmtPts(c.goal_points)} pts${c.funded ? '' : ' + budget financé'}. Continue tes missions pour grimper ! 🚀</div>`}
 <p class="center" style="margin-top:18px"><a class="btn" href="#/missions">🚀 Gagner des points</a></p>`;
 paintCollective(c);
 return c;
 };
 const firstColl = await draw().catch(()=>null);
 let wasUnlocked = !!(firstColl && firstColl.unlocked);
 pageTimer = setInterval(async()=>{
   try {
     const d = await api('/api/collective');
     if (d.unlocked && !wasUnlocked) { wasUnlocked = true; draw(); return; }
     paintCollective(d);
   } catch {}
 }, 15000);
}
function legalPages(){
 const pages = {
 mentions:['Mentions légales',`<p><strong>Éditeur :</strong> RavenCash, exploitée par l'administrateur du site. Les coordonnées de l'éditeur et de l'hébergeur doivent être publiées ici avant toute exploitation commerciale.</p><p>RavenCash ne présente que des missions de partenaires réellement intégrés par l'administrateur. Aucune récompense n'est créditée sans validation vérifiée du partenaire, et aucun paiement n'est promis sans couverture de trésorerie.</p>`],
 confidentialite:['Politique de confidentialité',`<p>RavenCash collecte uniquement les données nécessaires au fonctionnement du service : email, pseudonyme, date de naissance (vérification de l'âge 16+), historique des missions et des transactions.</p><p>Les mots de passe sont stockés hachés (scrypt). Les données ne sont jamais vendues. Conformément au RGPD, vous disposez d'un droit d'accès, de rectification et de suppression : export de vos données et suppression du compte sont disponibles en libre-service depuis votre profil, et l'assistance peut aussi traiter vos demandes.</p>`],
 cgu:[`Conditions d'utilisation`, `<p><strong>1. Accès :</strong> RavenCash est réservé aux personnes âgées de 16 ans et plus. Un seul compte par personne est autorisé ; les comptes multiples frauduleux peuvent être suspendus.</p><p><strong>2. Missions :</strong> l'utilisateur réalise une mission proposée par un partenaire. La récompense n'est due qu'après validation vérifiée auprès du fournisseur. Aucune récompense n'est créditée sur la seule déclaration de l'utilisateur, et les doubles crédits sont impossibles (identifiant externe unique).</p><p><strong>3. Revenus et trésorerie :</strong> les partenaires versent leurs revenus publicitaires à RavenCash, qui paie les utilisateurs. Un crédit peut être différé si la trésorerie est temporairement insuffisante — il reste dû.</p><p><strong>4. Classement :</strong> gratuit, sans mise ni paiement. Les bonus du podium sont supplémentaires et n'affectent pas les récompenses de missions.</p><p><strong>5. Retraits :</strong> seuil minimum et moyens de paiement affichés dans le portefeuille. RavenCash se réserve le droit de vérifier l'identité et de refuser les demandes frauduleuses (montant recrédité en cas de refus).</p><p><strong>6. Paiements :</strong> les retraits sont exécutés par l'exploitant (PayPal ou virement) après vérification de la demande, puis marqués comme payés dans l'historique de l'utilisateur.</p>`],
 };
 return pages;
}
async function vLegal(key){
 const p = legalPages()[key];
 if (key === 'mentions'){
   let st = {}; try { st = (await getPublic()).settings || {}; } catch {}
   const line = (label, val) => `<p><strong>${label} :</strong> ${val && String(val).trim() ? esc(val) : '<span class="muted">(coordonnées à publier par l\u2019exploitant dans Administration → Paramètres avant ouverture commerciale)</span>'}</p>`;
   $('#app').innerHTML = `<h1>${p[0]}</h1><div class="card" style="line-height:1.65">${line('Éditeur', st.legal_editor)}${line('Adresse', st.legal_address)}${line('Contact', st.legal_email)}${line('Hébergeur', st.legal_host)}<p>RavenCash ne présente que des missions de partenaires réellement intégrés par l'administrateur. Aucune récompense n'est créditée sans validation vérifiée du partenaire, et aucun paiement n'est promis sans couverture de trésorerie.</p></div>`;
   return;
 }
 let extra = '';
 if (key === 'confidentialite'){ try { const st = (await getPublic()).settings || {}; if (st.legal_email) extra = `<p>Contact pour vos droits : <strong>${esc(st.legal_email)}</strong>.</p>`; } catch {} }
 $('#app').innerHTML = `<h1>${p[0]}</h1><div class="card" style="line-height:1.65">${p[1]}${extra}</div>`;
}

/* ---------- Auth ---------- */
function oauthButtons(){
 return `<div class="oauth-row"><p class="muted small center">ou continuer avec</p>
 <a class="btn-oauth google" href="/api/auth/oauth/google">Continuer avec Google</a>
 <a class="btn-oauth discord" href="/api/auth/oauth/discord">Continuer avec Discord</a>
</div>`;
}
function vRegister(){
 let refInit = '';
 try { const m = location.hash.match(/[?&]ref=([^&]*)/); if (m) refInit = decodeURIComponent(m[1]).toUpperCase().slice(0, 32); } catch {}
 $('#app').innerHTML = `<div class="formwrap card"><h1 style="font-size:28px">🚀 Créer un compte</h1><p class="muted">🆓 Gratuit · 🔞 16 ans et plus</p>
 <form id="f-reg"><label>Nom ou pseudo<input name="name" required maxlength="60" placeholder="Ex. Alex Martin"></label>
 <label>Email<input name="email" type="email" required autocomplete="email" placeholder="vous@exemple.fr"></label>
 <label>Mot de passe (12 caractères min., unique)<input name="password" type="password" required minlength="12" autocomplete="new-password"></label>
 <label>Date de naissance<input name="dob" type="date" required></label>
 <label>Code de parrainage (optionnel)<input name="referral_code" value="${esc(refInit)}" maxlength="32" placeholder="Ex. AB12CD34 — laisse vide si personne ne t'a invité" style="text-transform:uppercase"></label>
 <label style="font-weight:400"><input type="checkbox" name="accept" required style="width:auto"> J'accepte les <a href="#/cgu" target="_blank">conditions d'utilisation</a> et la <a href="#/confidentialite" target="_blank">politique de confidentialité</a></label>
 <button class="btn" style="width:100%">S'inscrire</button></form>
 <div id="reg-result"></div>${oauthButtons()}<p class="muted small center">Déjà inscrit ? <a href="#/connexion">Se connecter</a></p></div>`;
 $('#f-reg').onsubmit = async e=>{
 e.preventDefault(); const f = new FormData(e.target);
 let device = localStorage.getItem('tc_device'); if (!device){ device = Math.random().toString(36).slice(2)+Date.now(); localStorage.setItem('tc_device',device); }
 try{ const r = await api('/api/auth/register',{method:'POST',body:{name:f.get('name'),email:f.get('email'),password:f.get('password'),dob:f.get('dob'),accept_terms:f.get('accept')==='on',device_id:device, referral_code:f.get('referral_code')}});
 if(r.token) saveToken(r.token); await refreshMe(); toast(r.message); location.hash = r.user && r.user.role==='admin' ? '#/admin' : '#/dashboard'; return;
 }catch(err){ $('#reg-result').innerHTML = `<div class="alert err">${esc(err.message)}</div>`; }
 };
}
function vLogin(){
 $('#app').innerHTML = `<div class="formwrap card"><h1 style="font-size:28px">👋 Connexion</h1>
 <form id="f-login"><label>Email<input name="email" type="email" required autocomplete="email"></label><label>Mot de passe<input name="password" type="password" required autocomplete="current-password"></label>
 <label id="mfaRow" class="hidden">🔐 Code de vérification<input name="totp_code" inputmode="numeric" autocomplete="one-time-code" placeholder="Application ou code de secours"></label>
 <label style="font-weight:400"><input type="checkbox" name="remember" checked style="width:auto"> Se souvenir de moi (30 jours)</label>
 <button class="btn" style="width:100%">Se connecter</button></form><div id="login-result"></div>${oauthButtons()}
 <p class="small"><a href="#/reset">🔑 Mot de passe oublié ?</a></p>
 <p class="muted small center">Pas encore de compte ? <a href="#/inscription">S'inscrire</a></p></div>`;
 $('#f-login').onsubmit = async e=>{ e.preventDefault(); const f=new FormData(e.target);
    try{ const r = await api('/api/auth/login',{method:'POST',body:{email:f.get('email'),password:f.get('password'),remember:f.get('remember')==='on',totp_code:f.get('totp_code')||''}}); if (r.mfa_required){ $('#mfaRow').classList.remove('hidden'); const inp=document.querySelector('[name=totp_code]'); if(inp) inp.focus(); $('#login-result').innerHTML='<div class="alert">🔐 Sécurité admin : entre ton code de vérification pour terminer.</div>'; return; } ME = r.user; if(r.token) saveToken(r.token); await refreshMe(); if (!ME) ME = r.user; renderNav(); toast('Bienvenue'); location.hash = ME && ME.role==='admin' ? '#/admin' : '#/dashboard'; }
 catch(err){ $('#login-result').innerHTML = `<div class="alert err">${esc(err.message)}</div>`; } };
}
function vReset(initialToken){
 $('#app').innerHTML = `<div class="formwrap card"><h1 style="font-size:26px">🔑 Mot de passe oublié</h1>
 <p class="muted">📧 Ton email → lien valable 1 h.</p>
 <form id="f-forgot"><label>Email du compte<input name="email" type="email" required></label><button class="btn ghost" style="width:100%">Recevoir le lien par email</button></form>
 <div id="reset-result"></div>
 <hr style="border-color:var(--line);margin:22px 0">
 <h3 style="font-size:18px">🔑 Tu as un code ?</h3>
 <form id="f-reset"><label>Code reçu par email<input name="token" required value="${esc(initialToken||'')}"></label>
 <label>Nouveau mot de passe (12 caractères min.)<input name="password" type="password" required minlength="12" autocomplete="new-password"></label>
 <button class="btn" style="width:100%">Réinitialiser le mot de passe</button></form></div>`;
 $('#f-forgot').onsubmit = async e=>{ e.preventDefault(); const f=new FormData(e.target);
 try{ const r = await api('/api/auth/forgot',{method:'POST',body:{email:f.get('email')}});
 $('#reset-result').innerHTML = `<div class="alert">${esc(r.message)}</div>`;
 }catch(err){ $('#reset-result').innerHTML = `<div class="alert err">${esc(err.message)}</div>`; } };
 $('#f-reset').onsubmit = async e=>{ e.preventDefault(); const f=new FormData(e.target);
 try{ await api('/api/auth/reset',{method:'POST',body:{token:f.get('token'),password:f.get('password')}}); toast('Mot de passe mis à jour '); location.hash='#/connexion'; }
 catch(err){ $('#reset-result').innerHTML = `<div class="alert err">${esc(err.message)}</div>`; } };
}
async function vVerify(token){
 $('#app').innerHTML = `<div class="formwrap card center"><h1 style="font-size:26px">Vérification de l'email…</h1><p class="muted">Validation du lien reçu par email.</p></div>`;
 try{ await api('/api/auth/verify',{method:'POST',body:{token}});
 $('#app').innerHTML = `<div class="formwrap card center"><h1 style="font-size:26px"> Email vérifié</h1><p class="muted">Votre compte est activé : vous pouvez maintenant réaliser des missions et recevoir vos récompenses.</p><a class="btn" href="#/connexion">Se connecter</a></div>`;
 await refreshMe();
 }catch(e){ $('#app').innerHTML = `<div class="formwrap card center"><h1 style="font-size:26px">Lien invalide ou déjà utilisé</h1><p class="muted">${esc(e.message)}</p><a class="btn ghost" href="#/connexion">Se connecter</a></div>`; }
}

/* ---------- Espace utilisateur ---------- */
async function vDashboard(){
 if (needAuth()) return;
 const [w, lb, notifs] = await Promise.all([api('/api/wallet'), api('/api/leaderboard?type=weekly'), api('/api/notifications')]);
 const mine = lb.mine, min = w.settings.withdraw_min_cents, canWithdraw = w.user.balance_cents >= min;
 const recent = w.transactions.slice(0,5);
 $('#app').innerHTML = `<h1>👋 Salut ${esc(ME.name.split(' ')[0])} !</h1>${verifyBanner()}
 <div class="grid g4">
 <div class="card stat"><span>Solde</span><b class="green" id="dash-balance">${eur(w.user.balance_cents)}</b></div>
 <div class="card stat"><span>Points</span><b>⭐ ${fmtPts(w.palier? w.palier.points:0)}</b></div>
 <div class="card stat"><span>Gains totaux</span><b>${eur(w.user.total_earned_cents)}</b></div>
 <div class="card stat"><span>Classement</span><b>${mine?'#'+mine.rank:'—'}</b><span class="muted">${mine?'⭐ '+mine.points+' pts':'🚀 Lance ta 1re mission !'}</span></div>
 </div>
 ${palierBar(w.palier)}
 <div class="card" style="margin-top:16px"><div class="rowflex" style="justify-content:space-between"><div><strong>${canWithdraw?'✅ Retrait débloqué !':'🎯 Retrait à '+eur(min)}</strong><div class="muted small">${eur(w.user.balance_cents)} / ${eur(min)} — ${w.settings.withdraw_methods.join(' · ')}</div></div>
 <a class="btn ${canWithdraw?'':'ghost'}" href="#/portefeuille">${canWithdraw?'💸 Retirer':'Portefeuille'}</a></div>
 <div class="progress" style="margin-top:12px"><i style="width:${Math.min(100, w.user.balance_cents/min*100)}%"></i></div></div>
 <div class="grid g2" style="margin-top:16px">
 <div class="card"><div class="big-emoji">🎁</div><h3>Missions</h3><p class="muted">jusqu'à ${fmtPts(Math.max(0,...(await getPublic()).categories.flatMap(c=>c.missions).map(m=>m.points)))} pts / mission</p><a class="btn btn-missions" href="#/missions">🎯 Faire des missions</a></div>
 <div class="card"><h3>💰 Derniers gains</h3>${recent.length?recent.map(t=>`<div class="notif"><div><strong>${t.amount_cents>=0?'+':''}${eur(t.amount_cents)}</strong> <span class="muted">${esc(t.description)}</span><br><span class="small muted">${dateFR(t.created_at)}</span></div></div>`).join(''):'<p class="muted">🚀 Lance ta première mission !</p>'}</div>
 </div>
 <div class="card" style="margin-top:16px"><h3>🔔 Notifications</h3>
 ${notifs.items.length?notifs.items.slice(0,6).map(n=>`<div class="notif"><div><strong>${esc(n.title)}</strong><br><span class="muted">${esc(n.body)}</span> <span class="small muted">· ${dateFR(n.created_at)}</span></div></div>`).join(''):'<p class="muted">Aucune notification.</p>'}
 ${notifs.items.some(n=>!n.is_read)?'<button class="btn sm ghost" id="btn-readnotif">✅ Tout marquer lu</button>':''}</div>`;
 bindPalier(()=>vDashboard());
 animateMoney($('#dash-balance'), w.user.balance_cents);
 const rb=$('#btn-readnotif'); if (rb) rb.onclick=async()=>{ await api('/api/notifications/read',{method:'POST',body:{}}); vDashboard(); };
}
async function vWallet(isHistory){
 if (needAuth()) return;
 const w = await api('/api/wallet'); const min = w.settings.withdraw_min_cents;
 const statusBadge = s => ({pending:'<span class="badge pending">En attente</span>',approved:'<span class="badge pending">Approuvé</span>',paid:'<span class="badge paid">Payé</span>',rejected:'<span class="badge rejected">Refusé</span>',validated:'<span class="badge paid">Validée</span>',reversed:'<span class="badge reversed">Annulée</span>',rejected:'<span class="badge rejected">Refusée</span>'}[s]||esc(s));
 const kindLabel = k => ({mission:'Mission',bonus:'Bonus classement',collective_bonus:'Prix classement collectif',palier:'Palier',admin_credit:'Envoi admin',admin_debit:'Retrait admin',referral_filleul:'Parrainage — bienvenue',referral_parrain:'Parrainage',withdrawal_hold:'Retrait (en attente)',withdrawal_refund:'Retrait refusé',withdrawal_paid:'Retrait payé',reversal:'Annulation'}[k]||k);
 $('#app').innerHTML = `<h1>${isHistory?'🧾 Historique':'💰 Portefeuille'}</h1>${verifyBanner()}
 <div class="grid g4">
 <div class="card stat"><span>Disponible</span><b class="green" id="wallet-balance">${eur(w.user.balance_cents)}</b></div>
 <div class="card stat"><span>Points</span><b>⭐ ${fmtPts(w.palier? w.palier.points:0)}</b></div>
 <div class="card stat"><span>Gains totaux</span><b>${eur(w.user.total_earned_cents)}</b></div>
 <div class="card stat"><span>Bonus</span><b>${eur(w.user.bonus_total_cents)}</b></div>
 </div>
 ${!isHistory?`<div class="grid g2" style="margin-top:16px">
 <form class="card" id="f-withdraw"><h3>💸 Retrait</h3>
 <p class="muted small">🎯 Min. ${eur(min)} · ${esc(w.settings.withdraw_methods.join(' · '))}</p>
 <label>Montant (€)<input name="amount" type="number" step="0.01" min="${min/100}" value="${(Math.max(min,w.user.balance_cents)/100).toFixed(2)}" required></label>
 <label>Moyen de retrait<select name="method">${w.settings.withdraw_methods.map(m=>`<option>${esc(m)}</option>`).join('')}</select></label>
 <label>Détail (email PayPal ou IBAN)<input name="detail" placeholder="vous@exemple.fr"></label>
 <button class="btn" ${w.user.balance_cents<min?'disabled':''}>${w.user.balance_cents<min?`🔒 Min. ${eur(min)}`:'💸 Retirer'}</button>
 <div id="w-result"></div></form>
 <div class="card"><h3>🧾 Mes retraits</h3>
 ${w.withdrawals.length?w.withdrawals.map(x=>`<div class="notif"><div><strong>${eur(x.amount_cents)}</strong> via ${esc(x.method)} ${statusBadge(x.status)}<br><span class="small muted">${dateFR(x.created_at)}${x.admin_note?' · '+esc(x.admin_note):''}</span></div></div>`).join(''):'<p class="muted">Aucune demande pour le moment.</p>'}
 </div></div>`:''}
 <h2>🧾 Transactions</h2>
 <div class="card" style="overflow-x:auto"><table><tr><th>Date</th><th>Type</th><th>Description</th><th>Montant</th><th>Solde après</th></tr>
 ${w.transactions.map(t=>`<tr><td>${dateFR(t.created_at)}</td><td><span class="badge ${(t.kind==='bonus'||t.kind==='collective_bonus'||t.kind.startsWith('referral'))?'gold':''}">${esc(kindLabel(t.kind))}</span></td><td>${esc(t.description)}</td><td style="color:${t.amount_cents>=0?'var(--green)':'var(--red)'}"><strong>${t.amount_cents>=0?'+':''}${eur(t.amount_cents)}</strong></td><td>${eur(t.balance_after)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">Aucune transaction.</td></tr>'}</table></div>
 <h2>✅ Tes missions</h2>
 <div class="card" style="overflow-x:auto"><table><tr><th>🎯 Mission</th><th>⭐ Points</th><th>Statut</th><th>📅 Date</th></tr>
 ${w.conversions.map(c=>`<tr><td>${esc(c.title)}</td><td>${c.status==='validated'?fmtPts(c.points)+' pts':'—'}</td><td>${statusBadge(c.status)}${c.note?`<br><span class="small muted">${esc(c.note)}</span>`:''}</td><td>${dateFR(c.created_at)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Aucune conversion.</td></tr>'}</table></div>
 ${isHistory?'':`<p style="margin-top:14px"><a href="#/historique">Voir l'historique complet →</a></p>`}`;
 animateMoney($('#wallet-balance'), w.user.balance_cents);
 const f = $('#f-withdraw'); if (f) f.onsubmit = async e=>{ e.preventDefault(); const fd=new FormData(e.target);
 try{ await api('/api/withdrawals',{method:'POST',body:{amount_cents:Math.round(+fd.get('amount')*100),method:fd.get('method'),method_detail:fd.get('detail')}}); toast('Demande envoyée '); await refreshMe(); vWallet(false); }
 catch(err){ $('#w-result').innerHTML=`<div class="alert err">${esc(err.message)}</div>`; } };
}
function renderTotpCard(){
 const el = $('#totp-card'); if(!el || !ME) return;
 if (ME.totp_enabled){
  el.innerHTML = `<h3>🔐 Double authentification</h3><p>✅ <b>Activée</b> — un code est demandé à chaque connexion administrateur.</p>
  <form id="f-totp-off"><label>Mot de passe<input name="password" type="password" required autocomplete="current-password"></label>
  <label>Code actuel<input name="code" inputmode="numeric" autocomplete="one-time-code" required placeholder="6 chiffres ou code de secours"></label>
  <button class="btn danger">Désactiver la 2FA</button></form><div id="totp-result"></div>`;
  $('#f-totp-off').onsubmit = async e=>{ e.preventDefault(); const f=new FormData(e.target);
   try{ await api('/api/profile/totp/disable',{method:'POST',body:{password:f.get('password'),code:f.get('code')}}); await refreshMe(); toast('2FA désactivée'); renderTotpCard(); }
   catch(err){ $('#totp-result').innerHTML = `<div class="alert err">${esc(err.message)}</div>`; } };
 } else {
  el.innerHTML = `<h3>🔐 Double authentification</h3><p class="muted">Protège l’administration avec un code depuis ton application (Google Authenticator, Authy…).</p>
  <button class="btn" id="btn-totp-setup" type="button">Activer la 2FA</button><div id="totp-zone"></div>`;
  $('#btn-totp-setup').onclick = async ()=>{
   try{ const r = await api('/api/profile/totp/setup',{method:'POST',body:{}});
    $('#totp-zone').innerHTML = `<p style="margin-top:12px">1️⃣ Ajoute cette clé dans ton application :</p>
    <label>Clé secrète<input value="${esc(r.secret)}" readonly onclick="this.select()"></label>
    <p class="muted small">Lien complet : <span style="word-break:break-all">${esc(r.otpauth)}</span></p>
    <form id="f-totp-on"><label>2️⃣ Code affiché par l’application<input name="code" inputmode="numeric" required autocomplete="one-time-code" placeholder="123456"></label>
    <button class="btn">Confirmer et activer</button></form><div id="totp-result"></div>`;
    $('#f-totp-on').onsubmit = async e=>{ e.preventDefault(); const f=new FormData(e.target);
     try{ const rr = await api('/api/profile/totp/enable',{method:'POST',body:{code:f.get('code')}}); await refreshMe();
      el.innerHTML = `<h3>🔐 Double authentification</h3><p>✅ <b>Activée !</b> Tes codes de secours (usage unique) — copie-les maintenant, ils ne seront plus affichés :</p><pre style="white-space:pre-wrap;font-size:15px">${esc((rr.backup_codes||[]).join('\n'))}</pre><button class="btn" onclick="renderTotpCard()">Terminé</button>`;
     }catch(err){ const z=$('#totp-result'); if(z) z.innerHTML = `<div class="alert err">${esc(err.message)}</div>`; } };
   }catch(err){ toast(err.message); }
  };
 }
}
function vProfile(){
 if (needAuth()) return;
 $('#app').innerHTML = `<h1>👤 Mon profil</h1>${verifyBanner()}
 <div class="grid g2"><form class="card" id="f-profile"><h3>👤 Infos</h3>
 <label>Nom / pseudo<input name="name" value="${esc(ME.name)}" maxlength="60"></label>
 <label>Email<input value="${esc(ME.email)}" disabled></label>
 <label>Âge<input value="${ME.dob? ME.age+' ans (vérifié à l’inscription)' : '—'}" disabled></label>
 <label>Email vérifié<input value="${ME.email_verified?'Oui':'Non'}" disabled></label>
 <button class="btn">Enregistrer</button></form>
 <form class="card" id="f-password"><h3>🔒 Mot de passe</h3>
 <label>Mot de passe actuel<input name="current" type="password" required autocomplete="current-password"></label>
 <label>Nouveau mot de passe (12 caractères min.)<input name="password" type="password" required minlength="12" autocomplete="new-password"></label>
 <button class="btn">Mettre à jour</button><div id="pw-result"></div></form>
 <div class="card"><h3>🎁 Parrainage</h3><div id="ref-body"><p class="muted">Chargement…</p></div></div>
 <div class="card"><h3>⚙️ Session</h3><p class="muted">👤 ${esc(ME.role)}</p>
 <button class="btn danger" id="btn-logout">🚪 Se déconnecter</button>
 <p style="margin-top:16px"><button class="btn ghost sm" id="btn-export" type="button">⬇️ Mes données</button></p>
 <form id="f-delete" style="margin-top:18px"><h4>🗑️ Supprimer mon compte</h4>
 <p class="muted small">Données effacées pour toujours (RGPD). Ton solde restant sera perdu.</p>
 <label>Mot de passe actuel<input name="password" type="password" required autocomplete="current-password"></label>
 <button class="btn danger sm">🗑️ Supprimer</button><div id="del-result"></div></form></div>
 ${(ME.role==='admin') ? '<div class="card" id="totp-card"></div>' : ''}</div>`;
 if (ME.role==='admin') renderTotpCard();
 $('#f-profile').onsubmit = async e=>{ e.preventDefault(); const f=new FormData(e.target);
 try{ await api('/api/profile',{method:'POST',body:{name:f.get('name')}}); await refreshMe(); toast('Profil mis à jour '); }catch(err){toast(err.message)} };
 $('#f-password').onsubmit = async e=>{ e.preventDefault(); const fd=new FormData(e.target);
 try{ const r=await api('/api/change-password',{method:'POST',body:{current:fd.get('current'),password:fd.get('password')}}); clearToken(); ME=null; renderNav(); toast(r.message); location.hash='#/connexion'; }
 catch(err){ $('#pw-result').innerHTML=`<div class="alert err">${esc(err.message)}</div>`; } };
 $('#btn-logout').onclick = async()=>{ try{ await api('/api/auth/logout',{method:'POST',body:{}}); }catch{} clearToken(); ME=null; renderNav(); location.hash='#/'; };
 api('/api/referral').then(d=>{
   const box = $('#ref-body'); if (!box) return;
   const link = location.origin + '#/inscription?ref=' + d.code;
   box.innerHTML = `<p class="muted small">🎁 1ʳᵉ mission validée du filleul → bonus pour vous deux !<br>👤 Filleul +${eur(d.filleul_cents)} · 🤝 Toi +${eur(d.parrain_cents)}</p>
   <label>Votre code<input readonly value="${esc(d.code)}"></label>
   <label>Votre lien d'invitation<input id="ref-link" readonly value="${esc(link)}"></label>
   <button class="btn sm" type="button" id="btn-copy-ref">📋 Copier le lien</button>
   <p style="margin-top:12px">👥 <strong>${d.filleuls_count} filleul(s)</strong> · 💶 ${eur(d.total_earned_cents)} gagnés</p>
   ${d.filleuls.length ? d.filleuls.map(f=>`<div class="notif"><div><strong>${esc(f.name)}</strong> <span class="small muted">inscrit le ${dateFR(f.created_at)} · ${f.validated_count} mission(s) validée(s)${f.bonus_paid ? ' · bonus versé' : ' · bonus après première mission validée'}</span></div></div>`).join('') : '<p class="muted small">Aucun filleul pour le moment — partagez votre lien !</p>'}`;
   const cb = $('#btn-copy-ref');
   if (cb) cb.onclick = async()=>{ const inp = $('#ref-link'); try { await navigator.clipboard.writeText(inp.value); } catch { inp.select(); document.execCommand('copy'); } toast('Lien de parrainage copié'); };
 }).catch(()=>{ const box = $('#ref-body'); if (box) box.innerHTML = '<p class="muted small">Parrainage indisponible pour le moment.</p>'; });
 $('#btn-export').onclick = async()=>{ try{ const d = await api('/api/account/export');
   const blob = new Blob([JSON.stringify(d, null, 2)], {type:'application/json'});
   const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'ravencash-mes-donnees.json'; a.click(); URL.revokeObjectURL(a.href);
   toast('Vos données ont été téléchargées'); }catch(e){ toast(e.message); } };
 $('#f-delete').onsubmit = async e=>{ e.preventDefault();
   if (!confirm('Supprimer définitivement votre compte et vos données personnelles ?')) return;
   const fd = new FormData(e.target);
   try{ const r = await api('/api/account/delete',{method:'POST',body:{password:fd.get('password')}});
     clearToken(); ME=null; renderNav(); toast(r.message); location.hash='#/'; }
   catch(err){ $('#del-result').innerHTML = `<div class="alert err">${esc(err.message)}</div>`; } };
}
async function vSupport(){
 $('#app').innerHTML = `<h1>💬 Assistance</h1>
 <div class="grid g2"><div class="card"><h3>❓ Questions fréquentes</h3>
 ${[['Mission « en attente » ?','Le partenaire valide en quelques minutes ou heures — ton statut se met à jour tout seul ✅'],['Quand retirer ?','Dès que ton solde atteint le seuil dans ton portefeuille 💰'],['Mission annulée','Le partenaire a refusé (doublon, fraude…) : le montant est retiré, visible dans ton historique 🧾']].map(f=>`<details class="faq"><summary>${f[0]}</summary><p class="muted">${f[1]}</p></details>`).join('')}</div>
 <form class="card" id="f-support"><h3>✉️ Écris-nous</h3>
 ${ME?`<label>Sujet<input name="subject" required maxlength="120" placeholder="Objet de votre demande"></label><label>Message<textarea name="message" rows="6" required maxlength="2000" placeholder="Décrivez votre problème…"></textarea></label><button class="btn">✉️ Envoyer</button><div id="s-result"></div>`
 :`<p class="muted">👋 Connecte-toi pour nous écrire.</p><a class="btn" href="#/connexion">👋 Connexion</a>`}</form></div>`;
 const f=$('#f-support'); if (f) f.onsubmit=async e=>{ e.preventDefault(); const fd=new FormData(e.target);
 try{ const r=await api('/api/support',{method:'POST',body:{subject:fd.get('subject'),message:fd.get('message')}}); $('#s-result').innerHTML=`<div class="alert">✅ Message envoyé ! Réponse sous 48 h ouvrées.</div>`; e.target.reset(); }catch(err){toast(err.message)} };
}

/* ---------- Administration ---------- */
async function vAdmin(){
 if (!ME || ME.role!=='admin'){ $('#app').innerHTML = `<div class="formwrap card"><h1 style="font-size:24px">Accès réservé</h1><p class="muted">Connectez-vous avec un compte disposant du rôle administrateur.</p><a class="btn" href="#/connexion">Connexion admin</a></div>`; return; }
 let tab = sessionStorage.getItem('tc_admin_tab') || 'overview';
 const draw = async()=>{
 let bodyHtml = '<p class="muted">Chargement…</p>';
 try{
 if (tab==='overview'){
 const d = await api('/api/admin/overview');
 const steps = [];
 if (!d.providers_count) steps.push(`<div class="card stat"><span>Étape 1</span><h3>Ajoutez un fournisseur</h3><p class="muted">Votre propre partenaire (validation manuelle par vous) ou un réseau avec postback automatique.</p><button class="btn sm" data-goto="providers">Ajouter</button></div>`);
 if (!d.missions_count && d.providers_count) steps.push(`<div class="card stat"><span>Étape 2</span><h3>Créez une mission</h3><p class="muted">Titre, récompense en €, conditions affichées à l'utilisateur.</p><button class="btn sm" data-goto="missions">Créer</button></div>`);
 if (!d.treasury_cents) steps.push(`<div class="card stat"><span>Étape 3</span><h3>Ajoutez votre trésorerie</h3><p class="muted">Montant réel que vous gardez pour payer les gains (Paramètres). Aucun gain ne sera promis au-delà.</p><button class="btn sm" data-goto="settings">Configurer</button></div>`);
 bodyHtml = (steps.length?`<div class="grid g3" style="margin-bottom:16px">${steps.join('')}</div>`:'') + `<div class="grid g4">
 <div class="card stat"><span>Trésorerie RavenCash</span><b class="green">${eur(d.treasury_cents)}</b></div>
 <div class="card stat"><span>Revenus partenaires encaissés</span><b>${eur(d.revenue_cents)}</b></div>
 <div class="card stat"><span>Récompenses versées</span><b>${eur(d.rewards_cents)}</b></div>
 <div class="card stat"><span>Marge réelle</span><b style="color:${d.margin_cents>=0?'var(--green)':'var(--red)'}">${eur(d.margin_cents)}</b></div>
 <div class="card stat"><span>Bonus distribués</span><b>${eur(d.bonuses_cents)}</b></div>
 <div class="card stat"><span>Palier versé</span><b>${eur(d.palier_cents||0)}</b></div>
 <div class="card stat"><span>Retraits payés</span><b>${eur(d.paid_out_cents)}</b></div>
 <div class="card stat"><span>Sommes dues aux utilisateurs</span><b>${eur(d.owed_cents)}</b></div>
 <div class="card stat"><span>Utilisateurs · Conversions en attente · Retraits en attente</span><b>${d.users} · ${d.pending_conversions} · ${d.pending_withdrawals}</b></div></div>
 <div class="card" style="margin-top:16px"><h3>Anomalies / fraude potentielle (${d.anomalies.length})</h3>
 ${d.anomalies.length?`<table><tr><th>Email</th><th>IP d'inscription</th><th>Appareil</th><th>Inscrit le</th></tr>${d.anomalies.map(a=>`<tr><td>${esc(a.email)}</td><td>${esc(a.signup_ip)}</td><td class="small">${esc((a.device_id||'').slice(0,12))}…</td><td>${dateFR(a.created_at)}</td></tr>`).join('')}</table>`:'<p class="muted">Aucune anomalie détectée (comptes multiples par IP/appareil).</p>'}</div>`;
 } else if (tab==='users'){
 const d = await api('/api/admin/users');
 bodyHtml = `<div class="card" style="overflow-x:auto"><table><tr><th>Email</th><th>Nom</th><th>Rôle</th><th>Statut</th><th>Solde</th><th>IP</th><th>Actions</th></tr>
 ${d.items.map(u=>`<tr><td>${esc(u.email)}${u.flagged?' ':''}</td><td>${esc(u.name)}<br><span class="small muted">${u.dob} · vérifié: ${u.email_verified?'oui':'non'}${u.referred_by?` · parrain #${u.referred_by}`:''}</span></td><td>${esc(u.role)}</td><td>${esc(u.status)}</td><td>${eur(u.balance_cents)}</td><td class="small">${esc(u.signup_ip)}</td>
 <td><div class="rowflex"><button class="btn sm ghost" data-u="${u.id}" data-a="toggle">${u.status==='active'?'Suspendre':'Réactiver'}</button><button class="btn sm ghost" data-u="${u.id}" data-a="flag">${u.flagged?'Retirer le drapeau':'Signaler'}</button>${u.email_verified?'':`<button class="btn sm ghost" data-u="${u.id}" data-a="verify">Vérifier l'email (manuel)</button>`}<button class="btn sm ghost" data-u="${u.id}" data-a="resetpw">Nouveau mot de passe</button><button class="btn sm ghost" data-u="${u.id}" data-a="reset2fa">Réinit. 2FA</button></div></td></tr>`).join('')}</table></div>`;
 } else if (tab==='wallet'){
        const [u,t] = await Promise.all([api('/api/admin/users'), api('/api/admin/wallet-transfers')]);
        bodyHtml = `<div class="grid g2"><form class="card" id="f-transfer"><h3>Envoyer de l'argent à un utilisateur</h3>
        <p class="muted small">Le montant est prélevé de la trésorerie RavenCash (Paramètres) et crédité sur le portefeuille de la personne. Elle pourra le retirer dès le seuil minimum atteint, depuis son espace Portefeuille.</p>
        <label>Utilisateur<select name="user_id">${u.items.map(x=>`<option value="${x.id}">${esc(x.name)} (${esc(x.email)}) — solde ${eur(x.balance_cents)}</option>`).join('')}</select></label>
        <label>Montant (€)<input name="amount" type="number" step="0.01" min="0.01" required></label>
        <label>Motif (visible par l'utilisateur)<input name="note" maxlength="120" placeholder="Ex. Bonus bienvenue, remboursement…"></label>
        <div class="rowflex"><button class="btn sm" name="dir" value="credit">Créditer le portefeuille</button><button class="btn sm danger" name="dir" value="debit">Débiter (retirer)</button></div>
        <div id="t-result"></div></form>
        <div class="card"><h3>Derniers envois de l'admin</h3>
        ${t.items.map(x=>`<div class="notif"><div><strong>${x.amount_cents>=0?'+':'−'}${eur(Math.abs(x.amount_cents))}</strong> ${esc(x.email)}<br><span class="small muted">${esc(x.description)} · ${dateFR(x.created_at)}</span></div></div>`).join('') || '<p class="muted">Aucun envoi pour le moment.</p>'}
        <p style="margin-top:12px"><button class="btn sm ghost" data-goto="withdrawals">Voir les demandes de retrait</button></p></div></div>`;
      } else if (tab==='providers'){
        const [p,c] = await Promise.all([api('/api/admin/providers'), api('/api/admin/categories')]);
        const typeLabel = x => x.integration_type==='offerwall' ? 'Mur d\u2019offres' : x.integration_type==='api' ? 'API synchronisée' : x.validation_mode==='manuel' ? 'Missions (validation manuelle)' : 'Missions (postback)';
        bodyHtml = `<div class="grid g2"><div class="card"><h3>Fournisseurs publicitaires</h3><p class="muted small">RavenCash accueille tous les types de partenaires (uniquement s\u2019ils autorisent explicitement les récompenses en argent réel) :<br>
        \u2022 <strong>Missions + postback automatique</strong> : le réseau confirme chaque conversion (HMAC, token secret ou IP autorisées).<br>
        \u2022 <strong>Missions + manuel</strong> : vous vérifiez puis validez dans « Conversions ».<br>
        \u2022 <strong>Mur d\u2019offres</strong> : leur page d\u2019offres s\u2019affiche intégrée dans Missions (URL avec <code>{user_id}</code>), les gains reviennent par postback.<br>
        \u2022 <strong>API</strong> : leurs offres sont synchronisées automatiquement dans vos missions (format JSON : tableau ou <code>{offers:[...]}</code> avec id, title, reward_cents).</p>
        ${p.items.map(x=>`<div class="notif"><div style="flex:1"><strong>${esc(x.name)}</strong> <span class="badge ${x.enabled?'paid':'rejected'}">${x.enabled?'Actif':'Désactivé'}</span> <span class="badge gold">${typeLabel(x)}</span><br><span class="small muted">${esc(x.slug)} · revenu/conversion : ${eur(x.payout_cents)} · auth postback : ${esc(x.postback_auth||'hmac')}<br>Postback : <code>POST /api/postback/${esc(x.slug)}</code> · secret : <code>${esc(x.postback_secret)}</code></span></div>
        <div class="rowflex">${x.integration_type==='api'?`<button class="btn sm ghost" data-sync="${x.id}">Synchroniser</button>`:''}<button class="btn sm ghost" data-p="${x.id}" data-a="toggle">${x.enabled?'Désactiver':'Activer'}</button></div></div>`).join('')}
        <form id="f-provider" style="margin-top:16px"><h4>Ajouter un fournisseur</h4>
        <label>Slug (unique)<input name="slug" required placeholder="ex-mon-reseau"></label><label>Nom<input name="name" required></label>
        <label>Type d\u2019intégration<select name="integration_type" id="prov-type">
          <option value="manuel">Missions — validation manuelle par moi</option>
          <option value="missions">Missions — postback automatique du partenaire</option>
          <option value="offerwall">Mur d\u2019offres intégré (iframe)</option>
          <option value="api">Offres synchronisées par API</option></select></label>
        <div id="row-wall" style="display:none"><label>URL du mur d\u2019offres (avec {user_id})<input name="wall_url" placeholder="https://reseau.example/wall?uid={user_id}"></label></div>
        <div id="row-api" style="display:none"><label>URL de l\u2019API des offres<input name="api_url" placeholder="https://reseau.example/api/offers"></label><label>Clé API (optionnel)<input name="api_key" placeholder="Bearer…"></label></div>
        <label>Revenu par conversion validée (€)<input name="payout" type="number" step="0.01" min="0" value="0.50"></label>
        <label>Authentification du postback<select name="postback_auth" id="prov-auth"><option value="hmac">Signature HMAC-SHA256 (recommandé)</option><option value="token">Token secret</option><option value="ip">IP autorisées uniquement</option></select></label>
        <div id="row-ips" style="display:none"><label>IP autorisées (séparées par des virgules)<input name="allowed_ips" placeholder="203.0.113.10, 198.51.100.4"></label></div>
        <label style="font-weight:400"><input type="checkbox" name="cash" checked style="width:auto"> Le fournisseur autorise explicitement les récompenses en argent réel</label>
        <button class="btn sm">Ajouter le fournisseur</button><div id="p-result"></div></form></div>
        <div class="card"><h3>Colonnes / catégories de missions</h3>
        ${c.items.map(x=>`<div class="notif"><div style="flex:1"><strong>${esc(x.name)}</strong> <span class="badge ${x.enabled?'paid':'rejected'}">${x.enabled?'Visible':'Masquée'}</span></div><button class="btn sm ghost" data-c="${x.id}">${x.enabled?'Masquer':'Afficher'}</button></div>`).join('')}
        <form id="f-cat" style="margin-top:14px"><label>Nouvelle catégorie — nom<input name="name" required></label><label>Slug<input name="slug" required placeholder="nouvelle-cat"></label><button class="btn sm">Ajouter la colonne</button></form></div></div>`;
} else if (tab==='missions'){
 const d = await api('/api/admin/missions'); const [p,c] = await Promise.all([api('/api/admin/providers'), api('/api/admin/categories')]);
 bodyHtml = `<div class="card"><h3>Missions</h3><div style="overflow-x:auto"><table><tr><th>Mission</th><th>Fournisseur</th><th>Catégorie</th><th>Récompense</th><th>État</th><th></th></tr>
 ${d.items.map(m=>`<tr><td>${esc(m.title)}</td><td>${esc(m.provider_name)}</td><td>${esc(m.category_name)}</td><td>${eur(m.reward_cents)}</td><td>${m.enabled?'<span class="badge paid">Active</span>':'<span class="badge rejected">Inactive</span>'}</td><td><button class="btn sm ghost" data-m="${m.id}">${m.enabled?'Désactiver':'Activer'}</button></td></tr>`).join('')}</table></div>
 <form id="f-mission" style="margin-top:16px"><h4>Nouvelle mission</h4>
 <label>Titre<input name="title" required></label><label>Fournisseur<select name="provider_id">${p.items.map(x=>`<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></label>
 <label>Catégorie<select name="category_id">${c.items.map(x=>`<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></label>
 <label>Valeur de la mission (€ partenaire) — donne autant de points à l'utilisateur<input name="reward" type="number" step="0.01" min="0.01" required></label>
 <label>Conditions affichées à l'utilisateur<input name="conditions"></label><label>Lien partenaire (macros acceptées : {user_id} {click_id})<input name="external_url" placeholder="https://partenaire.example/?uid={user_id}&click={click_id}"></label><button class="btn sm">Créer la mission</button></form></div>`;
 } else if (tab==='conversions'){
 const d = await api('/api/admin/conversions');
 bodyHtml = `<div class="card" style="overflow-x:auto"><h3>Conversions (validées, en attente, annulées)</h3><table><tr><th>#</th><th>Utilisateur</th><th>Mission</th><th>Fournisseur</th><th>Récompense</th><th>Revenu RavenCash</th><th>Statut</th><th>Actions</th></tr>
 ${d.items.map(x=>`<tr><td>${x.id}</td><td class="small">${esc(x.email)}</td><td>${esc(x.title)}</td><td>${esc(x.provider_name)}</td><td>${eur(x.reward_cents)}</td><td>${eur(x.revenue_cents)}</td><td>${esc(x.status)}${x.note?`<br><span class="small muted">${esc(x.note)}</span>`:''}</td>
 <td>${x.status==='pending'?`<button class="btn sm" data-cv="${x.id}" data-a="validate">Valider</button> `:''}${x.status==='validated'?`<button class="btn sm danger" data-cv="${x.id}" data-a="reverse">Annuler (reverser)</button>`:''}</td></tr>`).join('')}</table></div>`;
 } else if (tab==='withdrawals'){
 const d = await api('/api/admin/withdrawals');
 bodyHtml = `<div class="card" style="overflow-x:auto"><h3>Demandes de retrait & paiements</h3><table><tr><th>#</th><th>Utilisateur</th><th>Montant</th><th>Moyen / détail</th><th>Statut</th><th>Actions</th></tr>
 ${d.items.map(x=>`<tr><td>${x.id}</td><td class="small">${esc(x.email)}</td><td><strong>${eur(x.amount_cents)}</strong></td><td>${esc(x.method)}<br><span class="small muted">${esc(x.method_detail||'—')}</span></td><td>${esc(x.status)}</td>
 <td>${x.status==='pending'||x.status==='approved'?`<div class="rowflex"><button class="btn sm" data-w="${x.id}" data-a="pay">Marquer payé</button><button class="btn sm danger" data-w="${x.id}" data-a="reject">Refuser (recréditer)</button></div>`:''}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">Aucune demande.</td></tr>'}</table>
 <p class="small muted">« Marquer payé » confirme que vous avez effectué le paiement sur votre propre moyen (PayPal/virement) pour cet utilisateur. Aucun virement automatique n'est exécuté par le site.</p></div>`;
 } else if (tab==='settings'){
 const d = await api('/api/admin/settings'); const r = d.raw;
 bodyHtml = `<div class="grid g2"><form class="card" id="f-settings"><h3>Paramètres financiers</h3>
 <label>Trésorerie disponible (€)<input name="treasury_cents" type="number" step="0.01" min="0" value="${((+r.treasury_cents||0)/100).toFixed(2)}"></label>
 <label>Seuil minimum de retrait (centimes)<input name="withdraw_min_cents" type="number" value="${r.withdraw_min_cents||500}"></label>
 <label>Moyens de retrait (séparés par des virgules)<input name="withdraw_methods" value="${esc(r.withdraw_methods||'')}"></label>
 <h4>🎯 Palier de points</h4>
 <label>Points nécessaires pour débloquer la récompense<input name="palier_points" type="number" min="0" value="${r.palier_points||550000}"></label>
 <label>Récompense du palier (€)<input name="palier_reward_eur" type="number" step="0.01" min="0" value="${((+r.palier_reward_cents||0)/100).toFixed(2)}"></label>
 <h4>🏆 Bonus hebdomadaires (€)</h4>
 <label>1er<input name="bonus_weekly_1" type="number" step="0.01" min="0" value="${((+r.bonus_weekly_1||0)/100).toFixed(2)}"></label><label>2e<input name="bonus_weekly_2" type="number" step="0.01" min="0" value="${((+r.bonus_weekly_2||0)/100).toFixed(2)}"></label><label>3e<input name="bonus_weekly_3" type="number" step="0.01" min="0" value="${((+r.bonus_weekly_3||0)/100).toFixed(2)}"></label>
 <h4>🗓️ Bonus mensuels (€)</h4>
 <label>1er<input name="bonus_monthly_1" type="number" step="0.01" min="0" value="${((+r.bonus_monthly_1||0)/100).toFixed(2)}"></label><label>2e<input name="bonus_monthly_2" type="number" step="0.01" min="0" value="${((+r.bonus_monthly_2||0)/100).toFixed(2)}"></label><label>3e<input name="bonus_monthly_3" type="number" step="0.01" min="0" value="${((+r.bonus_monthly_3||0)/100).toFixed(2)}"></label>
 <h4>🎁 Parrainage</h4>
 <p class="small muted">Bonus versé une seule fois par filleul, uniquement quand sa <strong>première mission est validée</strong> (jamais à la simple inscription). Anti-fraude : aucun bonus si le filleul utilise le même appareil que le parrain ; versement différé si la trésorerie est insuffisante. Chaque utilisateur a son code/lien dans son profil.</p>
 <label>Bonus du filleul (€)<input name="referral_filleul_eur" type="number" step="0.01" min="0" value="${((+r.referral_filleul_cents||0)/100).toFixed(2)}"></label>
 <label>Bonus du parrain (€)<input name="referral_parrain_eur" type="number" step="0.01" min="0" value="${((+r.referral_parrain_cents||0)/100).toFixed(2)}"></label>
 <h4>👥 Classement collectif</h4>
 <p class="small muted">La communauté débloque les 1 000 prix lorsque l'objectif de points du mois est atteint <strong>et</strong> que le budget est intégralement séquestré depuis la trésorerie libre (ci-dessus). Budget séquestré actuellement : <strong>${eur(+r.collective_escrow_cents||0)}</strong>. « Financer » prélève exactement le complément nécessaire, jamais plus que la trésorerie disponible.</p>
 <label>Objectif collectif (points)<input name="collective_goal_points" type="number" min="0" value="${r.collective_goal_points||550000}"></label>
 <label>Budget total des 1 000 prix (€)<input name="collective_budget_eur" type="number" step="0.01" min="0" value="${((+r.collective_budget_cents||580000)/100).toFixed(2)}"></label>
 <div class="rowflex"><button class="btn sm" type="button" id="btn-coll-fund">Financer le budget (séquestrer)</button><button class="btn sm gold" type="button" id="btn-coll-dist">Distribuer les prix du collectif</button></div>
 <div id="coll-result"></div>
 <h4>⚖️ Mentions légales (obligatoires)</h4>
 <label>Éditeur (nom ou raison sociale)<input name="legal_editor" maxlength="200" value="${esc(r.legal_editor||'')}" placeholder="Ex. RavenCash — exploitant (votre nom/raison sociale)"></label>
 <label>Adresse de l'éditeur<input name="legal_address" maxlength="500" value="${esc(r.legal_address||'')}" placeholder="Adresse complète"></label>
 <label>Email de contact public<input name="legal_email" type="email" maxlength="254" value="${esc(r.legal_email||'')}" placeholder="contact@votredomaine.fr"></label>
 <label>Hébergeur (nom + adresse)<input name="legal_host" maxlength="500" value="${esc(r.legal_host||'')}" placeholder="Ex. Hébergeur SAS, adresse…"></label>
 <label style="font-weight:400"><input type="checkbox" name="require_verified" style="width:auto" ${(r.require_verified===true||r.require_verified==='1')?'checked':''}> Exiger un email vérifié avant les missions (nécessite la messagerie)</label>
 <p class="small muted">Messagerie : ${d.mail_configured?' configurée (les emails de vérification/réinitialisation sont envoyés)':'️ non configurée — emails non envoyés, vérification et réinitialisation manuelles possibles par l\u2019admin'}</p>
 <div class="rowflex"><input id="test-mail-email" type="email" placeholder="Ton email pour le test" value="${esc(ME.email||'')}"><button class="btn sm" type="button" id="btn-test-mail">📧 Envoyer un email de test</button></div><div id="test-mail-result"></div>
 <button class="btn">Enregistrer</button><div id="set-result"></div></form>
 <div class="card"><h3>Distribuer les bonus</h3><p class="muted">Versement idempotent : un bonus par utilisateur et par période, prélevé sur la trésorerie. Les missions donnent des points ; c’est le classement qui paie.</p>
 <div class="rowflex"><button class="btn gold" id="btn-bonus-weekly">Bonus hebdomadaires</button><button class="btn gold" id="btn-bonus-monthly">Bonus mensuels</button></div><div id="bonus-result"></div>
 <h3 style="margin-top:22px">Messages d'assistance</h3><div id="admin-support"><p class="muted">Chargement…</p></div></div></div>`;
 } else if (tab==='audit'){
 const d = await api('/api/admin/audit');
 bodyHtml = `<div class="card"><h3>Journal des actions administratives</h3><p><button class="btn sm ghost" id="btn-audit-verify" type="button">🔗 Vérifier l’intégrité de la chaîne</button> <span id="audit-verify-result" class="small muted"></span></p>${d.items.map(a=>`<div class="notif"><div><strong>${esc(a.action)}</strong> <span class="muted">${esc(a.detail)}</span><br><span class="small muted">${dateFR(a.created_at)} · admin #${a.admin_id}</span></div></div>`).join('')||'<p class="muted">Aucune action.</p>'}</div>`;
 }
 }catch(e){ bodyHtml = `<div class="alert err">${esc(e.message)}</div>`; }
 $('#admin-body').innerHTML = bodyHtml;
 { const bv = $('#btn-audit-verify'); if (bv) bv.onclick = async ()=>{ try{ const r = await api('/api/admin/audit/verify',{method:'POST',body:{}}); $('#audit-verify-result').textContent = r.ok ? ('✅ Chaîne intègre (' + r.checked + ' entrées vérifiées)') : ('⚠️ Chaîne rompue à l’entrée #' + r.broken_at); }catch(e){ const z=$('#audit-verify-result'); if(z) z.textContent = e.message; } }; }

 bindAdminActions(draw, (t)=>{ tab=t; sessionStorage.setItem('tc_admin_tab',t); document.querySelectorAll('[data-tab]').forEach(x=>x.classList.toggle('active',x.dataset.tab===t)); draw(); });
 };
 $('#app').innerHTML = `<h1>🛠️ Administration</h1>
 <div class="admin-grid"><div class="admin-menu">
 ${[['overview','Aperçu'],['users','Utilisateurs'],['wallet','Portefeuilles'],['providers','Fournisseurs'],['missions','Missions'],['conversions','Conversions'],['withdrawals','Retraits'],['settings','Paramètres'],['audit','Journal']].map(t=>`<button data-tab="${t[0]}" class="${tab===t[0]?'active':''}">${t[1]}</button>`).join('')}
 </div><div id="admin-body"><p class="muted">Chargement…</p></div></div>`;
 document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{ tab=b.dataset.tab; sessionStorage.setItem('tc_admin_tab',tab); document.querySelectorAll('[data-tab]').forEach(x=>x.classList.toggle('active',x===b)); draw(); });
 draw();
}
function bindAdminActions(redraw, gotoTab){ document.querySelectorAll('[data-goto]').forEach(b=>b.onclick=()=>{ if (gotoTab) gotoTab(b.dataset.goto); });
 document.querySelectorAll('[data-u]').forEach(b=>b.onclick=async()=>{ const id=b.dataset.u;
 if (b.dataset.a==='reset2fa'){ if(!confirm('Réinitialiser la double authentification de cet utilisateur ? Il pourra la reconfigurer dans son profil.')) return;
 try{ await api('/api/admin/users/'+id,{method:'POST',body:{reset_2fa:true}}); toast('2FA réinitialisée'); }catch(e){toast(e.message)} return; }
 if (b.dataset.a==='resetpw'){ const pw = prompt('Nouveau mot de passe pour cet utilisateur (12 caractères minimum) :'); if (!pw) return;
 try{ await api('/api/admin/users/'+id,{method:'POST',body:{reset_password:pw}}); toast('Mot de passe défini Communiquez-le à l\u2019utilisateur.'); }catch(e){toast(e.message)} return; }
 const body = b.dataset.a==='toggle' ? {status: b.textContent.includes('Suspendre')?'banned':'active'} : b.dataset.a==='verify' ? {verify_email:true} : {flagged: b.textContent.includes('Signaler')};
 await api('/api/admin/users/'+id,{method:'POST',body}); toast('Utilisateur mis à jour'); redraw(); });
 document.querySelectorAll('[data-p]').forEach(b=>b.onclick=async()=>{ await api('/api/admin/providers/'+b.dataset.p,{method:'POST',body:{enabled:b.textContent.includes('Désactiver')?false:true}}); redraw(); });
 document.querySelectorAll('[data-c]').forEach(b=>b.onclick=async()=>{ await api('/api/admin/categories/'+b.dataset.c,{method:'POST',body:{enabled:b.textContent.includes('Masquer')?false:true}}); PUB=null; redraw(); });
 document.querySelectorAll('[data-m]').forEach(b=>b.onclick=async()=>{ await api('/api/admin/missions/'+b.dataset.m,{method:'POST',body:{enabled:b.textContent.includes('Désactiver')?false:true}}); PUB=null; redraw(); });
 document.querySelectorAll('[data-cv]').forEach(b=>b.onclick=async()=>{ try{ await api('/api/admin/conversions/'+b.dataset.cv,{method:'POST',body:{action:b.dataset.a}}); toast('Conversion mise à jour'); redraw(); }catch(e){toast(e.message)} });
 document.querySelectorAll('[data-w]').forEach(b=>b.onclick=async()=>{ try{ await api('/api/admin/withdrawals/'+b.dataset.w,{method:'POST',body:{action:b.dataset.a}}); toast('Retrait mis à jour'); redraw(); }catch(e){toast(e.message)} });
 const fp=$('#f-provider'); if (fp) fp.onsubmit=async e=>{ e.preventDefault(); const f=new FormData(e.target); const t=f.get('integration_type');
    try{ await api('/api/admin/providers',{method:'POST',body:{slug:f.get('slug'),name:f.get('name'),payout_cents:Math.round(+f.get('payout')*100),requires_cash_rewards:f.get('cash')==='on',enabled:t==='manuel',validation_mode:t==='manuel'?'manuel':'postback',integration_type:t==='manuel'?'missions':t,wall_url:f.get('wall_url'),api_url:f.get('api_url'),api_key:f.get('api_key'),postback_auth:f.get('postback_auth'),allowed_ips:f.get('allowed_ips')}}); PUB=null; toast('Fournisseur ajouté'); redraw(); }
    catch(err){ $('#p-result').innerHTML=`<div class="alert err">${esc(err.message)}</div>`; } };
  const pt=$('#prov-type'); const updProvRows=()=>{ if(!pt) return; const v=pt.value;
    const w=$('#row-wall'), a=$('#row-api'), ips=$('#row-ips'), au=$('#prov-auth');
    if(w) w.style.display = v==='offerwall' ? '' : 'none';
    if(a) a.style.display = v==='api' ? '' : 'none';
    if(ips && au) ips.style.display = au.value==='ip' ? '' : 'none'; };
  if (pt) { pt.onchange=updProvRows; const au=$('#prov-auth'); if(au) au.onchange=updProvRows; updProvRows(); }
  document.querySelectorAll('[data-sync]').forEach(b=>b.onclick=async()=>{ b.disabled=true; b.textContent='Synchro…';
    try{ const r=await api('/api/admin/providers/'+b.dataset.sync+'/sync',{method:'POST',body:{}}); PUB=null; toast(r.message); redraw(); }
    catch(err){ toast(err.message); b.disabled=false; b.textContent='Synchroniser'; } });
 const ft=$('#f-transfer'); if (ft) ft.onsubmit=async e=>{ e.preventDefault(); const fd=new FormData(e.target); const dir=(e.submitter && e.submitter.value) || 'credit';
    try{ const r=await api('/api/admin/wallet-transfer',{method:'POST',body:{user_id:+fd.get('user_id'),amount_cents:Math.round(+fd.get('amount')*100),direction:dir,note:fd.get('note')}}); toast(r.message); redraw(); }
    catch(err){ $('#t-result').innerHTML=`<div class="alert err">${esc(err.message)}</div>`; } };
  const fc=$('#f-cat'); if (fc) fc.onsubmit=async e=>{ e.preventDefault(); const f=new FormData(e.target);
 try{ await api('/api/admin/categories',{method:'POST',body:{name:f.get('name'),slug:f.get('slug')}}); PUB=null; redraw(); }catch(err){toast(err.message)} };
 const fm=$('#f-mission'); if (fm) fm.onsubmit=async e=>{ e.preventDefault(); const f=new FormData(e.target);
 try{ await api('/api/admin/missions',{method:'POST',body:{title:f.get('title'),provider_id:+f.get('provider_id'),category_id:+f.get('category_id'),reward_cents:Math.round(+f.get('reward')*100),conditions:f.get('conditions'),external_url:f.get('external_url')}}); PUB=null; redraw(); }catch(err){toast(err.message)} };
 const fs=$('#f-settings'); if (fs) fs.onsubmit=async e=>{ e.preventDefault(); const f=new FormData(e.target); const body={};
 body.treasury_cents=Math.round((+f.get('treasury_cents')||0)*100);
 body.withdraw_min_cents=Math.round(+f.get('withdraw_min_cents')||0);
 body.palier_points=Math.round(+f.get('palier_points')||0);
 ['bonus_weekly_1','bonus_weekly_2','bonus_weekly_3','bonus_monthly_1','bonus_monthly_2','bonus_monthly_3'].forEach(k=>body[k]=Math.round((+f.get(k)||0)*100));
 body.withdraw_methods=f.get('withdraw_methods'); body.require_verified=f.get('require_verified')==='on'?'1':'0'; body.palier_reward_cents=Math.round((+f.get('palier_reward_eur')||0)*100);
 body.legal_editor=f.get('legal_editor'); body.legal_address=f.get('legal_address'); body.legal_email=f.get('legal_email'); body.legal_host=f.get('legal_host');
 body.referral_filleul_cents=Math.round((+f.get('referral_filleul_eur')||0)*100);
 body.referral_parrain_cents=Math.round((+f.get('referral_parrain_eur')||0)*100);
 body.collective_goal_points=Math.round(+f.get('collective_goal_points')||0);
 body.collective_budget_cents=Math.round((+f.get('collective_budget_eur')||0)*100);
 try{ await api('/api/admin/settings',{method:'POST',body}); $('#set-result').innerHTML='<div class="alert">Paramètres enregistrés </div>'; }catch(err){toast(err.message)} };
 const tm=$('#btn-test-mail'); if (tm) tm.onclick=async()=>{ tm.disabled=true; try{ const r=await api('/api/admin/test-mail',{method:'POST',body:{email:(($('#test-mail-email')||{}).value||'').trim()}}); const el=$('#test-mail-result'); if(el) el.innerHTML=`<div class="alert">${esc(r.message)}</div>`; }catch(e){ const el=$('#test-mail-result'); if(el) el.innerHTML=`<div class="alert err">${esc(e.message)}</div>`; else toast(e.message); } tm.disabled=false; };
 const bw=$('#btn-bonus-weekly'), bm=$('#btn-bonus-monthly');
 const dist=async(type)=>{ try{ const r=await api('/api/admin/distribute-bonuses',{method:'POST',body:{period_type:type}}); $('#bonus-result').innerHTML=`<div class="alert">${esc(r.message)}</div>`; }catch(e){toast(e.message)} };
 if (bw) bw.onclick=()=>dist('weekly'); if (bm) bm.onclick=()=>dist('monthly');
 const collAct = async (path2) => { try{ const r=await api(path2,{method:'POST',body:{}}); const el=$('#coll-result'); if(el) el.innerHTML=`<div class="alert">${esc(r.message)}</div>`; setTimeout(()=>redraw(), 400); }catch(e){ const el=$('#coll-result'); if(el) el.innerHTML=`<div class="alert err">${esc(e.message)}</div>`; else toast(e.message); } };
 const cfb=$('#btn-coll-fund'), cdb=$('#btn-coll-dist');
 if (cfb) cfb.onclick=()=>collAct('/api/admin/collective/fund');
 if (cdb) cdb.onclick=()=>collAct('/api/admin/collective/distribute');
 const sup=$('#admin-support'); if (sup) api('/api/admin/support').then(d=>{ sup.innerHTML = d.items.length ? d.items.map(s=>`<div class="notif"><div><strong>${esc(s.subject)}</strong> <span class="small muted">${esc(s.email)} · ${dateFR(s.created_at)}</span><br><span class="muted">${esc(s.message)}</span></div></div>`).join('') : '<p class="muted">Aucun message.</p>'; }).catch(()=>{});
}

/* ---------- Routeur ---------- */
async function route(){
 if (pageTimer) { clearInterval(pageTimer); pageTimer = null; }
 const h = (location.hash || '#/').replace(/^#\//,'').split('?')[0];
 window.scrollTo(0,0);
 await refreshMe();
 try{
 if (h.startsWith('verify/')){ await vVerify(decodeURIComponent(h.slice(7))); return; }
 if (h.startsWith('reset/')){ vReset(decodeURIComponent(h.slice(6))); return; }
 switch(h){
 case '': case 'accueil': await vHome(); break;
 case 'inscription': vRegister(); break;
 case 'connexion': vLogin(); break;
 case 'reset': vReset(); break;
 case 'dashboard': await vDashboard(); break;
 case 'missions': await vMissions(); break;
 case 'classement': await vLeaderboard(); break;
 case 'collectif': await vCollective(); break;
 case 'portefeuille': await vWallet(false); break;
 case 'historique': await vWallet(true); break;
 case 'profil': vProfile(); break;
 case 'assistance': await vSupport(); break;
 case 'admin': await vAdmin(); break;
 case 'mentions': await vLegal('mentions'); break;
 case 'confidentialite': await vLegal('confidentialite'); break;
 case 'cgu': await vLegal('cgu'); break;
 default: await vHome();
 }
 }catch(e){ if (!e.silent) $('#app').innerHTML = `<div class="alert err">${esc(e.message)} <a href="#/connexion">Se connecter</a></div>`; }
}
const burgerBtn = $('#burger');
burgerBtn.onclick = ()=>{ const open = $('#mainnav').classList.toggle('open'); burgerBtn.setAttribute('aria-expanded', open ? 'true' : 'false'); };
document.addEventListener('click', async e=>{
 const b = e.target.closest('[data-resend-verify]'); if (!b) return;
 b.disabled = true; const old = b.textContent; b.textContent = 'Envoi…';
 try { const r = await api('/api/auth/resend-verify', {method:'POST', body:{}}); toast(r.message); }
 catch (err) { toast(err.message); }
 b.disabled = false; b.textContent = old;
});
document.addEventListener('click', e=>{ if (e.target.closest('#mainnav a')){ $('#mainnav').classList.remove('open'); burgerBtn.setAttribute('aria-expanded','false'); } });
/* Six têtes de corbeau : à chaque changement de page, trois corbeaux sortent
   du bord gauche et trois du bord droit, regardent vite autour (comme pour
   vérifier), puis repartent. Bec massif et dominant, regard menaçant.
   Le corbeau du logo, lui, ne bouge jamais. */
const RAVEN_HEAD_PATH = "M2 110 L18 72 L26 58 C24 44 30 32 44 24 L62 14 L80 15 L92 24 L100 34 L152 58 L98 62 L106 72 L88 72 L98 84 L76 82 L82 94 L58 90 C40 98 20 104 2 110 Z";
const RAVEN_HEAD_SVG = `<svg viewBox="0 0 160 110" aria-hidden="true"><path d="${RAVEN_HEAD_PATH}" fill="#aeb8c6" opacity=".55" transform="translate(-2.5,-2.5)"/><path d="${RAVEN_HEAD_PATH}" fill="#05070a"/><path d="M100 34 L152 58" stroke="#8b95a5" stroke-width="1.6" opacity=".8" fill="none"/><path d="M98 57 C118 59 136 58 149 58" stroke="#3d4652" stroke-width="1.8" fill="none"/><ellipse cx="106" cy="42" rx="4" ry="2" transform="rotate(28 106 42)" fill="#39424e"/><path d="M60 24 L88 31" stroke="#d3dae4" stroke-width="4" stroke-linecap="round" opacity=".95"/><polygon points="69,34 85,37 82,44 68,42" fill="#eef2f7"/><circle cx="77" cy="39" r="2.2" fill="#05070a"/><path d="M44 30 C54 38 60 48 63 60 M34 44 C44 52 50 62 52 74 M74 66 C70 76 62 84 52 89" stroke="#252d36" stroke-width="2" fill="none" stroke-linecap="round"/></svg>`;
function reducedMotion(){ return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
function peekRavens(){
  if (reducedMotion()) return;
  document.querySelectorAll('.raven-peek').forEach(x => x.remove());
  const framesL = [
    { transform: 'translateX(-118%) translateY(8px) rotate(-6deg)',  offset: 0 },
    { transform: 'translateX(-30%) translateY(0) rotate(0deg)',      offset: 0.26 },
    { transform: 'translateX(-25%) translateY(-6px) rotate(-9deg)',  offset: 0.41 },
    { transform: 'translateX(-22%) translateY(6px) rotate(9deg)',    offset: 0.57 },
    { transform: 'translateX(-29%) translateY(-2px) rotate(-3deg)',  offset: 0.71 },
    { transform: 'translateX(-118%) translateY(6px) rotate(5deg)',   offset: 1 },
  ];
  const framesR = [
    { transform: 'translateX(118%) translateY(8px) rotate(6deg)',   offset: 0 },
    { transform: 'translateX(30%) translateY(0) rotate(0deg)',       offset: 0.26 },
    { transform: 'translateX(25%) translateY(-6px) rotate(9deg)',    offset: 0.41 },
    { transform: 'translateX(22%) translateY(6px) rotate(-9deg)',    offset: 0.57 },
    { transform: 'translateX(29%) translateY(-2px) rotate(3deg)',    offset: 0.71 },
    { transform: 'translateX(118%) translateY(6px) rotate(-5deg)',   offset: 1 },
  ];
  // trois hauteurs de chaque côté ; les paires sortent en cascade rapide (0 / 100 / 200 ms)
  const specs = [
    ['left',  'pos1', 0],   ['right', 'pos1', 0],
    ['left',  'pos2', 100], ['right', 'pos2', 100],
    ['left',  'pos3', 200], ['right', 'pos3', 200],
  ];
  for (const [side, pos, delay] of specs) {
    const el = document.createElement('div');
    el.className = 'raven-peek ' + side + ' ' + pos;
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = RAVEN_HEAD_SVG;
    document.body.appendChild(el);
    try {
      el.animate(side === 'left' ? framesL : framesR,
        { duration: 840, delay, easing: 'cubic-bezier(.34,1.25,.5,1)', fill: 'both' });
    } catch {}
  }
  setTimeout(() => document.querySelectorAll('.raven-peek').forEach(x => x.remove()), 1200);
}

/* Transition de page depuis le bouton : un cercle lumineux part du point de clic,
   grandit jusqu'à couvrir l'écran, la page change dessous, puis le cercle se
   rétracte vers le point de clic en révélant la nouvelle page. */
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="#/"]');
  if (!a || a.target === '_blank' || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const target = a.getAttribute('href');
  const current = (location.hash || '#/').replace(/^#/, '');
  if (target.replace(/^#/, '') === current) return; // même page : navigation normale
  if (document.querySelector('.page-wipe')) { e.preventDefault(); return; } // transition déjà en cours
  e.preventDefault();
  const r = a.getBoundingClientRect();
  const x = e.clientX || (r.left + r.width / 2), y = e.clientY || (r.top + r.height / 2);
  const wipe = document.createElement('div');
  wipe.className = 'page-wipe';
  const d = Math.hypot(window.innerWidth, window.innerHeight) * 2.3;
  wipe.style.width = wipe.style.height = d + 'px';
  wipe.style.left = x + 'px'; wipe.style.top = y + 'px';
  document.body.appendChild(wipe);
  void wipe.offsetWidth; // force le rendu avant l'animation
  wipe.classList.add('cover');
  peekRavens();
  setTimeout(() => {
    location.hash = target; // change la page sous le cercle plein écran (le hashchange déclenche route())
    setTimeout(() => {
      wipe.classList.add('out');
      setTimeout(() => wipe.remove(), 520);
    }, 90);
  }, 500);
});
window.addEventListener('hashchange', route);
(async()=>{
 try {
   const q = new URLSearchParams(location.search);
   const tok = q.get('tc_token'), oerr = q.get('oauth_error');
   if (tok) saveToken(tok);
   if (tok || oerr) {
     history.replaceState({}, '', location.pathname + location.hash);
     if (oerr) setTimeout(()=>toast(({not_configured:'Cette connexion sociale n’est pas encore activée par l’administrateur.', state:'Lien de connexion expiré, réessaie.', banned:'Compte suspendu.', account_exists:'Un compte existe déjà avec cet email : connecte-toi avec ton mot de passe.', provider:'Le prestataire n’a pas répondu, réessaie.'})[oerr] || 'Connexion sociale impossible pour le moment.'), 300);
   }
 } catch {}
 await refreshMe();
 try { await route(); } finally { hideSplash(); }
})();
