# Takecash 💶

Plateforme de récompenses en euros : les utilisateurs gagnent des euros en réalisant des missions
proposées par des partenaires publicitaires (vidéos, sondages, jeux & applications, visites de sites,
inscriptions/offres). Frontend français (sombre, accents verts, responsive), backend Node.js sans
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
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Créer un admin au démarrage (sinon, le 1er compte inscrit le devient) |
| `APP_URL` | URL publique utilisée dans les liens email |
| `SMTP_HOST/PORT/USER/PASS`, `MAIL_FROM` ou `MAIL_WEBHOOK_URL` | Emails réels de vérification/réinitialisation. Sans messagerie : aucun email n'est simulé, l'admin vérifie les comptes et définit les mots de passe manuellement |
| `require_verified` (admin → Paramètres) | Exiger l'email vérifié avant les missions — désactivé par défaut |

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

## Fonctionnement des revenus

1. L'utilisateur réalise une mission → conversion `pending`, montant promis « en attente ».
2. Le partenaire valide via postback signé (vérification HMAC + identifiant externe unique →
   anti double-crédit ; jamais de crédit sur déclaration de l'utilisateur).
3. Contrôle de trésorerie, encaissement du revenu partenaire, crédit de la récompense (ledger immuable).
4. Les revenus encaissés peuvent financer les bonus de classement, toujours **en plus** des récompenses dues.

## Sécurité & conformité

- Mots de passe hachés (scrypt), sessions HttpOnly, CSRF par en-tête, rate-limiting.
- Âge 18+ vérifié à l'inscription ; vérification email et réinitialisation par liens réels envoyés par email.
- Anti multi-comptes (signalement IP/appareil répétés), rôles user/admin, journal d'audit admin.
- Changement de mot de passe connecté (révoque toutes les sessions).
- Pages légales : les coordonnées de l'éditeur et de l'hébergeur doivent être publiées dans
  « Mentions légales » avant exploitation commerciale.

## Pages

Accueil · Inscription · Connexion · Réinitialisation · Vérification email · Tableau de bord · Missions ·
Classement (hebdo/mensuel, podium, règles visibles, gratuit) · Portefeuille · Historique · Profil ·
Assistance · Administration · Mentions légales · Confidentialité · CGU.

## Base de données

`users`, `sessions`, `providers`, `categories`, `missions`, `conversions`, `transactions` (ledger),
`withdrawals`, `bonuses`, `notifications`, `support_messages`, `settings`, `audit_logs`.
Montants en centimes entiers. Les catégories par défaut (vidéos, sondages, jeux, visites, offres) sont
une structure éditable par l'admin — pas des données.
