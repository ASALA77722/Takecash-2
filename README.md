# RavenCash 💶

Plateforme de récompenses en euros : les utilisateurs gagnent des euros en réalisant des missions
proposées par des partenaires publicitaires (vidéos, sondages, jeux & applications, visites de sites,
inscriptions/offres). Frontend français (sombre monochrome argenté, responsive), backend Node.js sans
dépendance, base SQLite intégrée.

**Aucune donnée fictive** : la base démarre vide (aucun utilisateur, fournisseur, mission ni argent
inventés). Tout ce qui s'affiche provient d'opérations réelles enregistrées dans la base.

## Démarrage (2 minutes)

Node ≥ 22 requis (pour `node:sqlite`).

```bash
npm start   # http://localhost:3000
```

1. Ouvrez le site et **créez le premier compte** : il devient automatiquement administrateur (vous êtes connecté immédiatement, aucun email requis).
2. Dans l'admin → **Fournisseurs** : ajoutez votre partenaire. Deux modes au choix :
   - **Manuel** (simple) : vous vérifiez vous-même les missions terminées puis vous validez dans « Conversions ». Idéal pour vos propres partenaires/offres.
   - **Postback automatique** : le réseau confirme chaque conversion par `POST /api/postback/:slug` signé HMAC-SHA256 (`external_id.user_id.status`).
3. **Missions** : créez vos missions (titre, récompense, conditions affichées).
4. **Paramètres** : indiquez votre trésorerie réelle (montant que vous gardez pour payer les gains) et le seuil de retrait.

C'est tout. Les utilisateurs s'inscrivent, font les missions, sont crédités après validation,
puis demandent un retrait ; vous payez (PayPal/virement) et marquez « payé » dans l'admin.

### Options (non obligatoires)

| Variable | Rôle |
|---|---|
| `PORT`, `DATABASE_PATH` | Port / emplacement de la base |
| `APP_URL` | URL publique HTTPS du site (liens email, cookies `Secure`) — **obligatoire en production** |
| `TRUST_PROXY=1` | Uniquement derrière un proxy HTTPS de confiance : IP réelle des visiteurs, HSTS |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Créer un admin au démarrage (sinon, le 1er compte inscrit le devient) |
| `APP_URL` | URL publique utilisée dans les liens email |
| `SMTP_HOST/PORT/USER/PASS`, `MAIL_FROM` ou `MAIL_WEBHOOK_URL` | Emails réels de vérification/réinitialisation. Sans messagerie : aucun email n'est simulé, l'admin vérifie les comptes et définit les mots de passe manuellement |
| `require_verified` (admin → Paramètres) | Exiger l'email vérifié avant les missions — désactivé par défaut |

## Publication en production — checklist

Avant d'ouvrir le site au public, vérifiez chaque point :

1. **HTTPS obligatoire** : placez le site derrière un reverse-proxy HTTPS (ou un hébergeur
   avec TLS), définissez `APP_URL=https://votredomaine.fr` et `TRUST_PROXY=1`.
2. **Base persistante** : `DATABASE_PATH` sur un volume/disque durable, avec sauvegardes
   régulières de `data.db` (une base sur stockage éphémère serait perdue à chaque redéploiement).
3. **Compte administrateur** : définissez `ADMIN_EMAIL` / `ADMIN_PASSWORD` (mot de passe long
   et unique) **avant** la première ouverture publique — sinon le premier compte inscrit
   devient administrateur. Changez tout mot de passe communiqué en clair dès la première connexion.
4. **Messagerie réelle** : configurez SMTP ou `MAIL_WEBHOOK_URL` (voir `.env.example`),
   puis Administration → Paramètres → « 📧 Envoyer un email de test » pour prouver
   l'envoi avant l'ouverture. Sans messagerie configurée, aucun email ne part et
   aucun raccourci ne vérifie un compte : seul le lien reçu par email (ou la
   vérification manuelle admin) valide une adresse ;
   sans messagerie, vérification email et réinitialisation de mot de passe sont impossibles
   pour les utilisateurs (l'admin garde des voies manuelles de secours). Un bot intégré
   renvoie automatiquement l'email de vérification aux comptes non vérifiés (toutes les
   20 minutes, au plus une fois par jour par compte), les utilisateurs peuvent le renvoyer
   depuis leur bandeau, et les adresses email jetables sont refusées à l'inscription.
   La vérification est **obligatoire par défaut** pour démarrer une mission
   (`require_verified`) : une mission validée avant vérification voit ses points
   débloqués automatiquement dès que l'email est vérifié (lien cliqué ou admin).
   Les liens de vérification expirent après 48 heures.
5. **Mentions légales** : renseignez Éditeur, Adresse, Email et Hébergeur dans
   Administration → Paramètres → « Mentions légales » (obligatoire en France avant
   toute exploitation commerciale) et relisez la politique de confidentialité.
6. **Fournisseurs & trésorerie** : n'activez que des partenaires dont le contrat autorise
   explicitement les récompenses en argent réel ; alimentez une trésorerie réelle dans
   Paramètres (aucun crédit n'est versé au-delà des fonds déclarés) ; ne promettez aucun
   paiement tant que vos contrats partenaires et moyens de retrait ne sont pas validés.
7. **Tests** : lancez `npm test` (parcours complet sur base temporaire) avant chaque déploiement.

Cloudflare Workers (déploiement Git, base Durable Object SQLite, assets statiques) : voir **HEBERGEMENT.md → section Cloudflare** ; test local du runtime `npm run dev:cf`, déploiement manuel `npm run deploy:cf`.

Déploiement Docker : `docker build -t ravencash .` puis
`docker run -p 3000:3000 -v ravencash-data:/app/data -e APP_URL=https://votredomaine.fr -e TRUST_PROXY=1 ravencash`.
Production complète (application + HTTPS automatique + volume persistant) :
`docker compose up -d --build` — **guide pas à pas : voir `HEBERGEMENT.md`**
(choix de l'hébergeur, domaine, variables `.env`, sauvegardes, mises à jour).

## Intégrer n'importe quel fournisseur

Dans l'administration, chaque fournisseur a un type d'intégration (tous exigent l'autorisation
« récompenses en argent réel ») :

| Type | Comment ça marche |
|---|---|
| **Missions — postback automatique** | Le réseau appelle `POST /api/postback/:slug` après chaque conversion. Authentification au choix : signature HMAC-SHA256 (recommandé), token secret, ou IP autorisées. Champs acceptés : `external_id`/`transaction_id`, `user_id`, `status`, montant en centimes ou €. Anti double-crédit par identifiant unique. |
| **Missions — validation manuelle** | Pour vos propres partenaires : l'utilisateur clique « J'ai terminé », vous vérifiez puis validez dans « Conversions ». |
| **Mur d'offres intégré** | Leur page d'offres (iframe) s'affiche dans « Missions » avec l'identifiant de l'utilisateur (`{user_id}` dans l'URL). Leurs postbacks créent et créditent les conversions automatiquement. |
| **API synchronisée** | Leurs offres JSON (tableau ou `{offers:[...]}` : `id`, `title`, montant, durée, catégorie, lien) sont importées dans vos missions, à la demande (bouton Synchroniser) et toutes les 20 minutes, sans doublons. |

Liens de tracking : les missions acceptent les macros `{user_id}`, `{subid}`, `{click_id}` /
`{external_id}` dans leur URL partenaire — elles sont remplacées par les vraies valeurs au démarrage.

## Parrainage

Chaque utilisateur reçoit un **code personnel** (8 caractères) et un lien d'invitation
(`#/inscription?ref=CODE`), visibles dans son profil avec ses filleuls et ses gains de parrainage.
Le filleul indique le code à l'inscription (le lien le pré-remplit).

Les bonus parrainage par défaut (réglables dans Administration → Paramètres) :

- **filleul : +0,50 €** et **parrain : +0,50 €** (50 centimes chacun) ;
- versés **une seule fois par filleul, uniquement après sa première mission validée**
  par un partenaire ou manuellement par l'admin — jamais à la simple inscription ;
- prélevés sur la **trésorerie** : si elle est insuffisante, le versement est différé et
  réessayé à la validation suivante du filleul ;
- anti-fraude : aucun bonus si filleul et parrain partagent le même identifiant d'appareil,
  identifiant de transaction unique (`ref:<filleul>`) empêchant tout double versement.

## Classement collectif mensuel

Objectif communautaire par défaut : **550 000 points** collectés pendant le mois
(somme des points des offres validées, tous les utilisateurs). La barre de progression
collective s'affiche sur l'accueil et sur la page « Collectif » (compteur actualisé
toutes les 15 secondes, jalons de 25/50/75/90/100 % notifiés).

Le classement ne se débloque que si **deux conditions** sont réunies :

1. l'objectif de points est atteint ;
2. le **budget des prix (5 800 € par défaut) est intégralement séquestré** depuis la
   trésorerie libre (Administration → Paramètres → « Financer le budget »), avant toute
   promesse. Le financement est refusé si la trésorerie ne couvre pas le complément.

Prix (budget total 5 800 €) : 1er = 1 000 € · 2e–10e = 100 € · 11e–50e = 20 € ·
51e–100e = 10 € · 101e–500e = 4 € · 501e–1000e = 2 €. L'administrateur distribue ensuite
les prix depuis le budget séquestré (Paramètres → « Distribuer les prix », idempotent,
chaque prix tracé au journal/répertoire du bénéficiaire).

Conversion de référence affichée aux utilisateurs : 55 points = 1 €
(550 000 points = 10 000 €). C'est une référence de calcul, **pas** une garantie de revenus.

## Fonctionnement des revenus

1. L'utilisateur réalise une mission → conversion `pending`, montant promis « en attente ».
2. Le partenaire valide via postback signé (vérification HMAC + identifiant externe unique →
   anti double-crédit ; jamais de crédit sur déclaration de l'utilisateur).
3. Contrôle de trésorerie, encaissement du revenu partenaire, crédit de la récompense (ledger immuable).
4. Les revenus encaissés peuvent financer les bonus de classement, toujours **en plus** des récompenses dues.

## Sécurité & conformité

- Mots de passe hachés **scrypt v2 (N=32768)**, anciens hachages migrés au login, sessions stockées hachées (HttpOnly, SameSite=Lax, Secure en HTTPS) + jeton Bearer pour mobile/iframe. **Politique stricte (NIST 800-63B)** : 12 caractères minimum, refus des mots de passe courants/compromis (normalisation anti-leet), des suites prévisibles, des motifs répétitifs, du nom de marque et de la partie locale de l’email.
- **CSRF par en-tête exigé sur tous les POST** (sauf postbacks serveur-à-serveur), **verrouillage du compte après 6 échecs de connexion** (15 min) **en base** (persistant après redémarrage) en plus du rate-limit par IP, réponses de login à temps constant. **Double authentification TOTP** pour les administrateurs (codes à 6 chiffres + 10 codes de secours à usage unique, réinitialisable par un admin), liste blanche d’IP admin optionnelle (`ADMIN_IP_ALLOWLIST`).
- En-têtes de sécurité (CSP `script-src 'self'`, nosniff, Referrer-Policy, Permissions-Policy, HSTS en HTTPS), timeouts anti slow-loris, jetons de vérification/réinitialisation hachés, datés et à usage unique, révocation des sessions après réinitialisation/changement.
- **Cadre juridique complet** : mentions légales, conditions d'utilisation et politique de confidentialité **versionnées** et lisibles **en fenêtre modale dès l'inscription** ; les gains y sont définis comme des **donations volontaires et discrétionnaires** (aucune obligation de verser, aucun droit acquis avant versement effectif, modification libre des barèmes) ; la version acceptée et sa date sont **conservées pour chaque compte** (preuve consultable dans l'export RGPD).
- Postbacks authentifiés en **comparaison temps constant** (HMAC ou jeton) avec limitation des échecs d’authentification, synchro fournisseur anti-SSRF (IP privées/loopback — y compris **résolues par DNS** — hôtes irresolvables et redirections refusés), **journal d’audit chaîné par empreintes SHA-256** (vérifiable via « Vérifier l’intégrité de la chaîne » dans l’admin, dont mouvements de trésorerie avant/après), `/.well-known/security.txt` (RFC 9116) basé sur l’email légal, `frame-ancestors 'self'` en production (`APP_URL` défini).
- Âge 16+ vérifié à l'inscription ; vérification email et réinitialisation par liens réels envoyés par email.
- Anti multi-comptes (signalement IP/appareil répétés), rôles user/admin, journal d'audit admin.
- Changement de mot de passe connecté (révoque toutes les sessions).
- **Protection R3** : réacceptation bloquante si les conditions ont changé (anciens comptes et comptes OAuth inclus, date de naissance 16+ complétée si manquante), statut « protection » dans l'administration (mentions légales complètes ou liste des champs manquants, APP_URL, messagerie, 2FA admin), limitations dédiées sur les actions sensibles (changement de mot de passe, 2FA, retraits, suppression de compte), effacement des coordonnées de paiement et des identifiants techniques à la suppression du compte, classements limités aux comptes actifs (les comptes suspendus/supprimés en disparaissent), alertes de démarrage en production, sauvegarde SQLite cohérente et vérifiée via `npm run backup`.
- Pages légales alimentées depuis Administration → Paramètres (éditeur, adresse, contact, SIRET/SIREN optionnel, hébergeur).
- RGPD en libre-service : export des données et suppression du compte depuis le profil.

## Pages

Accueil · Inscription · Connexion · Réinitialisation · Vérification email · Tableau de bord · Missions ·
Classement (hebdo/mensuel, podium, règles visibles, gratuit) · Portefeuille · Historique · Profil ·
Assistance · Administration · Mentions légales · Confidentialité · CGU.

## Base de données

`users`, `sessions`, `providers`, `categories`, `missions`, `conversions`, `transactions` (ledger),
`withdrawals`, `bonuses`, `notifications`, `support_messages`, `settings`, `audit_logs`.
Montants en centimes entiers. Les catégories par défaut (vidéos, sondages, jeux, visites, offres) sont
une structure éditable par l'admin — pas des données.

## Connexion sociale & « se souvenir de moi »

Les pages de connexion et d'inscription affichent **Continuer avec Google / Discord**.
Chaque bouton est actif dès que les identifiants du prestataire sont renseignés
dans l'environnement du serveur (`GOOGLE_CLIENT_ID/SECRET`,
`DISCORD_CLIENT_ID/SECRET` — voir `.env.example`). URL de retour à déclarer chez
le prestataire : `https://VOTRE-DOMAINE/api/auth/oauth/callback/google`
(ou `/discord`).

Comportement : redirection chez le prestataire, vérification du code, connexion
au compte existant si l'email correspond, sinon création automatique du compte.
Sans identifiants configurés, le bouton répond proprement
« pas encore activée par l'administrateur ».

**Se souvenir de moi** (coché par défaut sur la page de connexion) : session de
30 jours, le site reste connecté entre les visites. Décoché : session de 1 jour.

## Chaîne d'une mission validée (points d'abord, le classement paie)

Le modèle est simple et il faut le garder en tête :
1. Une mission validée (postback automatique du partenaire, ou validation
   manuelle par l'admin) **ne paie aucun euro à l'utilisatrice** : elle reçoit
   des **points** (égaux à la valeur de la mission en centimes), comptés pour le
   classement hebdomadaire/mensuel, le palier personnel et l'objectif collectif
   du mois — calculés en direct depuis les conversions validées (une conversion
   annulée par l'admin retire aussi ses points) ;
2. le **revenu du partenaire** (`payout_cents` du fournisseur, ou `revenue_cents`
   du postback) entre intégralement dans la **trésorerie** RavenCash ;
3. **l'euro arrive sur le portefeuille uniquement via les prix** : bonus de
   podium hebdomadaire/mensuel (Administration → Paramètres → `bonus_weekly_*` /
   `bonus_monthly_*`, distribués par l'admin), prix du classement collectif
   (budget séquestré), récompense du palier si configurée, et bonus de
   parrainage. C'est la trésorerie — alimentée par les revenus partenaires —
   qui finance ces prix ; sans trésorerie suffisante, une distribution est
   différée (jamais perdue) et se relance après alimentation.

Par défaut, les bonus de podium hebdomadaire/mensuel et la récompense du
palier sont à 0 : le seul paiement du classement est le barème collectif
(1er : 1 000 € ; 2e–10e : 100 € ; 11e–50e : 20 € ; 51e–100e : 10 € ;
101e–500e : 4 € ; 501e–1000e : 2 €). Vous pouvez ajouter des montants de
podium dans Administration → Paramètres. Gardez les `payout_cents` des
fournisseurs à des montants cohérents : les prix distribués ne doivent pas
dépasser durablement les revenus partenaires.
