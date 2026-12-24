# Takecash 💶

Plateforme de récompenses en euros : les utilisateurs gagnent des euros en réalisant des missions
proposées par des partenaires publicitaires (vidéos, sondages, jeux & applications, visites de sites,
inscriptions/offres). Frontend français (sombre, accents verts, responsive), backend Node.js sans
dépendance, base SQLite intégrée.

**Aucune donnée fictive** : la base démarre vide (aucun utilisateur, fournisseur, mission ni argent
inventés). Tout ce qui s'affiche provient d'opérations réelles enregistrées dans la base.

## Démarrage

Node ≥ 22 requis (pour `node:sqlite`).

```bash
npm start   # http://localhost:3000
```

### Variables d'environnement

| Variable | Rôle |
|---|---|
| `PORT` | Port du serveur (défaut 3000) |
| `DATABASE_PATH` | Chemin de la base SQLite (défaut `./data.db`) |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Crée le premier administrateur au démarrage **si aucun admin n'existe** (aucun compte par défaut). Changez ce mot de passe après la première connexion (Profil) |
| `ADMIN_NAME` / `ADMIN_DOB` | Nom et date de naissance optionnels de cet admin |
| `APP_URL` | URL publique du site, utilisée dans les liens des emails (ex. `https://takecash.fr`) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | Envoi réel des emails de vérification/réinitialisation (TLS implicite sur 465, STARTTLS sur 587) |
| `MAIL_WEBHOOK_URL` | Alternative au SMTP : POST JSON `{from,to,subject,text}` vers votre relais email |

Sans messagerie configurée, les emails ne sont **pas** simulés : l'utilisateur est informé que
l'envoi n'a pas pu être effectué et un administrateur peut vérifier manuellement un compte.

## Mise en service réelle

1. Définir `ADMIN_EMAIL`/`ADMIN_PASSWORD`, démarrer, se connecter en admin, **changer le mot de passe**.
2. Configurer la messagerie (`SMTP_*` ou `MAIL_WEBHOOK_URL`) et `APP_URL`.
3. Dans l'administration, ajouter un **fournisseur réel** (uniquement s'il autorise explicitement les
   récompenses en argent réel) : le système génère son secret de postback.
4. Configurer ce fournisseur de son côté pour appeler, après chaque conversion :
   `POST /api/postback/:slug` avec `{external_id, user_id, status, signature}` où
   `signature = HMAC-SHA256(secret, "external_id.user_id.status")`.
5. Créer les missions (récompense promise, conditions affichées), activer le fournisseur.
6. Enregistrer la trésorerie réelle déposée (Paramètres) — les crédits ne sont effectués que si la
   trésorerie couvre la récompense ; sinon le crédit est différé mais reste dû.
7. Fixer le seuil de retrait, les moyens acceptés et les bonus de classement (0 = aucun bonus promis).
8. Les retraits sont payés par l'exploitant (PayPal/virement), puis marqués « payé » dans l'admin.
   Aucun virement automatique n'est exécuté par le site.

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
