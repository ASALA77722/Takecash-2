# Takecash 💶

Plateforme de récompenses en euros : les utilisateurs gagnent des euros en réalisant des missions
proposées par des partenaires publicitaires (vidéos, sondages, jeux & applications, visites de sites,
inscriptions/offres). Site complet et fonctionnel : frontend français (sombre, accents verts, responsive),
backend Node.js sans dépendance, base SQLite intégrée.

## Démarrage

```bash
npm start          # http://localhost:3000  (Node >= 22 requis, pour node:sqlite)
```

La base `data.db` est créée et peuplée automatiquement au premier lancement avec des données
**de démonstration clairement identifiées** (fournisseurs « DÉMO »).

### Comptes de démonstration

| Rôle | Email | Mot de passe |
|---|---|---|
| Administrateur | `admin@takecash.fr` | `Admin123!` |
| Utilisateur démo | `demo@takecash.fr` | `Demo123!` |

## Fonctionnement des revenus (tel que spécifié)

1. L'utilisateur réalise une mission → conversion `pending` créée, montant promis mis « en attente ».
2. Le partenaire valide via **postback signé HMAC-SHA256** (`POST /api/postback/:slug`,
   signature sur `external_id.user_id.status`, secret par fournisseur). **Jamais** de crédit sur
   simple déclaration de l'utilisateur.
3. Takecash vérifie : signature, fournisseur actif, identifiant externe **unique** (anti double-crédit),
   et **trésorerie suffisante** — sinon le crédit est différé mais reste dû.
4. Le revenu partenaire est encaissé en trésorerie, la récompense est créditée (ledger immuable).
5. Les revenus encaissés financent aussi les **bonus de classement** (hebdo/mensuel, podium,
   distribués par l'admin, idempotents par période). Les récompenses de missions validées sont
   toujours dues intégralement, bonus ou non.

## Architecture modulaire partenaires

Chaque fournisseur est un module indépendant (ligne `providers` + secret HMAC), activable/désactivable
depuis l'administration sans reconstruire le site. L'admin ne peut ajouter un fournisseur que s'il
autorise explicitement les récompenses en argent réel. Pour les fournisseurs **DÉMO**, un bouton
« Simuler la validation » rejoue exactement la même fonction serveur que le postback réel.

## Sécurité & conformité

- Mots de passe hachés (scrypt), sessions en cookie HttpOnly, protection CSRF par en-tête,
  limitation de débit sur l'inscription/connexion.
- Vérification d'âge **18+** à l'inscription (conditions des partenaires).
- Vérification email et réinitialisation de mot de passe (jetons, simulés en démo).
- Anti multi-comptes : signalement automatique des inscriptions répétées (même IP/appareil),
  panneau « anomalies » dans l'admin.
- Ledger de transactions append-only, journal d'audit admin, rôles user/admin distincts.
- **Aucun paiement réel** n'est effectué : les retraits validés par l'admin sont marqués « payés »
  manuellement. À activer uniquement après intégration de partenaires réels autorisés.

## Pages

Accueil · Inscription · Connexion · Réinitialisation · Tableau de bord · Missions (5 catégories) ·
Classement (hebdo/mensuel, podium, règles visibles, gratuit) · Portefeuille · Historique · Profil ·
Assistance · Administration (finances, utilisateurs, fournisseurs, colonnes, missions, conversions,
retraits, paramètres/bonus, journal) · Mentions légales · Confidentialité · CGU.

## Base de données

`users`, `sessions`, `providers`, `categories`, `missions`, `conversions`, `transactions` (ledger),
`withdrawals`, `bonuses`, `notifications`, `support_messages`, `settings`, `audit_logs`.
Montants stockés en centimes entiers.
