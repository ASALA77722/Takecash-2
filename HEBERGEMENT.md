# 🖥️ Héberger RavenCash — guide de mise en production

## 🎯 Où héberger ? (réponse courte)

**Un VPS (petit serveur Linux) + Docker.** C'est le seul choix fiable pour RavenCash, parce que le site a besoin de :

- une **base de données persistante** (SQLite) : les comptes, soldes et points doivent survivre aux redémarrages ;
- un **serveur toujours allumé** (renvois automatiques, synchronisation des missions) ;
- des **envois d'emails SMTP sortants** (port 465/587) pour la vérification des comptes.

| Hébergeur | Type | Prix indicatif* | Avis |
|---|---|---|---|
| **Oracle Cloud « Always Free »** | VPS gratuit | **0 €** | ✅ **Le vrai gratuit durable** : VM gratuite (Ampere ARM ou AMD micro), disque persistant — notre kit Docker fonctionne tel quel. Carte bancaire demandée pour la vérification (sans débit), capacité parfois rare selon la région, réclamation possible si la VM reste totalement inactive |
| **Hostinger VPS KVM** ou **OVH VPS** | VPS | ~5–8 €/mois | ✅ **Recommandé** : pas cher, support en français, domaine + serveur + boîtes mail au même endroit |
| **Hetzner Cloud** (CX22) | VPS | ~4–5 €/mois | ✅ Excellent rapport qualité/prix, très fiable (serveurs en Allemagne) |
| Railway / Render / Fly.io | PaaS | variable | ⚠️ Déploiement rapide, mais volume persistant à configurer et ports SMTP parfois limités |
| Vercel / Netlify, offres « gratuites » | Serverless | 0 € | ⛔ **À éviter** : base éphémère = comptes et soldes perdus au premier redémarrage, pas de SMTP direct |

\* Prix indicatifs à vérifier sur les sites des hébergeurs le jour de la commande.
Un VPS avec **1–2 Go de RAM** suffit largement au démarrage.

**Nom de domaine** (~10 €/an chez OVH, Hostinger, Ionos…) : choisis un nom libre, par exemple `ravencash.fr` s'il est disponible. Le `.fr` inspire confiance au public français.

---

## 🆙 100 % gratuit, sans carte : Serv00 (le choix 100 % gratuit ailleurs)

Serv00 est un hébergement **mutualisé gratuit** (Pologne) : inscription par email seulement, **aucune carte, aucune facturation possible**. Pas de Docker ni de root : on lance `node server.js` directement (notre app n'a aucune dépendance à compiler) derrière le proxy du panneau. Limites à connaître : ~512 Mo de RAM et 3 Go de disque (largement assez pour démarrer), IP partagée, et **connexion au compte au moins tous les 3 mois** sinon le compte peut être suspendu (mets-toi un rappel). Parfait pour lancer et tester ; quand le trafic grandira, on migrera avec la sauvegarde de la base.

1. Crée un compte sur **serv00.com** (garde l'email reçu : identifiant, adresse du panneau DevilWEB, adresse SSH).
2. Dans le panneau : **Additional services → Run your own applications → Enabled**.
3. **Port reservation → Add port** (note le numéro, ex. 12345) : c'est le port local de l'application.
4. En SSH (`ssh <user>@<hôte-ssh>.serv00.com`) : `devil binexec on`, puis dépose le site :
   `git clone --branch arena/18e6b143-takecash-2 https://github.com/ASALA77722/Takecash-2.git ravencash`
5. Prépare le lanceur (le port réservé + tes secrets, **uniquement sur le serveur**) :
   `cp start-serv00.sh start.sh && chmod 600 start.sh && nano start.sh`
   puis lance-le en arrière-plan : `nohup ./start.sh > ravencash.log 2>&1 &`
6. Dans le panneau : **WWW websites → Add new website**, domaine `<user>.serv00.net`, **Advanced settings → type « Proxy »**, cible `localhost:<port réservé>`, puis active le **SSL** sur la fiche du site.
7. Ouvre `https://<user>.serv00.net` → connecte-toi en admin → **« 📧 Envoyer un email de test »** (Administration → Paramètres) pour prouver que le SMTP part bien. Si Gmail 465 est bloqué, utilise le SMTP du compte Serv00 (`mail<sélection>.serv00.com`, ports 465/587) dans `start.sh`.

Garde-chiens (panneau → **Cron jobs**, toutes les heures, avec ton port) :

```bash
curl -sf http://127.0.0.1:<port>/health >/dev/null 2>&1 || (cd ~/ravencash && nohup ./start.sh >> ravencash.log 2>&1 &)
```

Mise à jour : `cd ~/ravencash && git pull`, puis relance le processus (`pkill -f 'node server.js'`, puis la commande `nohup` ci-dessus). Sauvegarde : télécharge régulièrement `data.db` (+ `data.db-wal`/`-shm`) par SFTP sur ton ordinateur.

## ☁️ Alternative ailleurs : Fly.io (carte requise, gratuit seulement ≤ 5 $/mois)

Fly.io fait tourner notre image Docker sur une petite machine **toujours allumée** à Paris (région `cdg`), avec le **HTTPS inclus** et un **volume persistant** pour la base SQLite. Le plan Free donne **5 $ d'usage chaque mois** (carte bancaire requise pour l'activer) : notre machine 512 Mo + volume 1 Go restent dans cette enveloppe. ⚠️ Si l'usage dépasse 5 $, Fly passe en facturation à la carte — surveille la page **Billing** de Fly.io les premiers mois.

Il faut un **ordinateur** (terminal) pour `flyctl` — pas possible depuis un téléphone.

```bash
# 0) flyctl installé (voir fly.io/docs/flyctl) puis, dans le dossier du site :
#    - choisis un nom unique au niveau mondial (ex. ravencash-12345)
#    - mets-le dans fly.toml à la ligne app = "..."

# 1) Créer l'application + le volume persistant de la base
fly auth login
fly apps create <ton-nom-unique>
fly volumes create ravencash_data --size 1 --region cdg --app <ton-nom-unique>

# 2) Réglages secrets (jamais dans le code, jamais dans un message)
fly secrets set APP_URL=https://<ton-nom-unique>.fly.dev \
  ADMIN_EMAIL=ton@email.fr ADMIN_PASSWORD="mot-de-passe-long-et-unique" \
  SMTP_HOST=smtp.gmail.com SMTP_PORT=465 SMTP_USER=ton@gmail.com \
  SMTP_PASS="mot-de-passe-application-gmail" MAIL_FROM=ton@gmail.com \
  --app <ton-nom-unique>
# (optionnel plus tard : GOOGLE_CLIENT_ID/SECRET, DISCORD_CLIENT_ID/SECRET)

# 3) Déployer puis regarder les journaux
fly deploy --app <ton-nom-unique>
fly logs --app <ton-nom-unique>
```

Ouvre ensuite `https://<ton-nom-unique>.fly.dev`, connecte-toi avec le compte admin créé via `ADMIN_EMAIL`/`ADMIN_PASSWORD`, et teste l'envoi via Administration → Paramètres → **« 📧 Envoyer un email de test »**.

⚠️ **Règles Fly à respecter** : une **seule machine** (la base SQLite ne se partage pas entre plusieurs machines — ne scale jamais à 2+), et pour les emails on envoie via un service SMTP authentifié (Gmail en 465 par ex.), jamais en direct sur le port 25.

### 🏆 Verdict du comparatif gratuit (vérifié sur les offres actuelles)

| Option gratuite | Ce qu'elle donne vraiment | Pour RavenCash |
|---|---|---|
| **Oracle Cloud Always Free — Ampere A1 (ARM)** | Jusqu'à **2 OCPU + 12 Go de RAM**, 200 Go de stockage, 10 To de sortie, **IPv4 publique gratuite**, régions EU (Paris, Francfort…) | ✅ **Le meilleur choix** : le plus de marge, proche des visiteurs français, notre image Docker est multi-architecture et sans dépendances natives (l'ARM ne pose aucun problème) |
| Google Cloud e2-micro | 1 Go de RAM, **régions US uniquement**, et l'**adresse IPv4 publique est facturée** (~3,65 $/mois après la 1ʳᵉ heure gratuite) | ❌ Pas vraiment gratuit pour un site public, trop juste en RAM |
| AWS / Azure | Crédits de 6 à 12 mois puis facturation | ❌ Temporaire |
| **Serv00** | **0 €, sans carte** : Node.js + SSH + ports réservés, sous-domaine `user.serv00.net` gratuit, ~512 Mo RAM / 3 Go disque (mutualisé) | ✅ **Le seul 100 % gratuit ailleurs qu'Oracle, sans aucun risque de facture** — compte à réactiver par une connexion tous les 3 mois, trafic modeste |
| **Fly.io (plan Free)** | **5 $ d'usage/mois avec carte**, machine toujours allumée (« no sleeping »), volume persistant, HTTPS inclus, région Paris (cdg) | ✅ **Gratuit tant que l'usage ≤ 5 $/mois** (notre machine 512 Mo + volume 1 Go y tient) — ⚠️ au-delà, la carte est débitée : surveiller la facturation |

## 🆓 Alternative gratuite : Oracle Cloud Always Free (si Fly.io ne convient pas)

1. Crée un compte sur [cloud.oracle.com/free](https://cloud.oracle.com/free) (email + **région d'accueil** : Paris si disponible, sinon Francfort ou Amsterdam — ce choix est définitif, prends une région européenne).
2. Vérification d'identité/carte bancaire : **aucun débit**, c'est uniquement la preuve que tu es réel.
3. **Compute → Instances → Create instance** : image **Ubuntu 24.04**, forme **VM.Standard.A1.Flex (ARM)** marquée **« Always Free eligible »**, réglée à **1 OCPU + 2 Go de RAM** et volume de démarrage de **50 Go** (le quota gratuit total est de 2 OCPU/12 Go — ne prends pas tout : voir l'avertissement ci-dessous), **IP publique attribuée**, clé SSH téléchargée (garde le fichier `.key` précieusement). Si A1 répond « out of host capacity », réessaie plus tard ou dans un autre domaine de disponibilité ; l'AMD `E2.1.Micro` (1 Go) n'est qu'un dépannage, trop juste pour Docker+Caddy+le site au quotidien.
4. Dans le **Security List** du réseau (VCN), autorise les ports entrants **22, 80, 443** depuis `0.0.0.0/0`.
5. Connecte-toi et continue avec l'installation Docker ci-dessous (identique sur ARM : notre image est multi-architecture et sans dépendances natives) :

```bash
ssh -i ta-clef.key ubuntu@IP_PUBLIQUE
```

⚠️ **Trois limites à connaître** :
- Oracle bloque le port SMTP **25** sortant — utilise le **465 ou le 587** (notre config Gmail en 465 fonctionne).
- **Inactivité** : Oracle peut réclamer une instance qui, sur 7 jours, reste sous **20 %** de CPU, de réseau **et** de mémoire (95ᵉ percentile). C'est pour cela qu'on prend une petite VM (1 OCPU/2 Go) : Docker + le site y consomment plus de 20 % de la mémoire, donc elle n'est pas « inactive ». Connecte-toi aussi à la console de temps en temps (un compte inactif 30 jours peut être suspendu).
- **Sauvegarde hors Oracle obligatoire** : une VM réclamée disparaît avec ses données. Exporte régulièrement ta sauvegarde `data.db` sur ton ordinateur (voir « Sauvegardes » plus bas).

Le jour où le site rapporte, migrer vers un VPS payant prend 10 minutes (sauvegarde `data.db` + même installation).

💡 **Domaine gratuit pour tester** : un sous-domaine DuckDNS (`ton-site.duckdns.org`, gratuit) pointé sur le VPS suffit pour démarrer et obtenir le HTTPS. Achète un vrai domaine (~10 €/an) avant l'ouverture publique.

---

## 🚀 Installation sur le VPS (copier-coller)

Prérequis : un VPS Ubuntu 24.04, ton domaine créé, et un enregistrement DNS **A** qui pointe `@` (et `www`) vers l'adresse IP du VPS.

```bash
# 1) Récupérer le site sur le VPS
git clone --branch arena/18e6b143-takecash-2 https://github.com/ASALA77722/Takecash-2.git ravencash
cd ravencash

# 2) Installation automatique (Docker + site) — au 1er lancement, le script
#    crée .env et s'arrête pour que tu le remplisses :
./install.sh
nano .env        # ← remplis DOMAIN, APP_URL, ADMIN_*, SMTP_* (voir le tableau ci-dessous)

# 3) Relance : démarre le site + HTTPS automatique via Caddy, puis vérifie
./install.sh
sudo docker compose logs -f app
```

Pare-feu (une fois) :

```bash
sudo ufw allow 22 && sudo ufw allow 80 && sudo ufw allow 443 && sudo ufw enable
```

Le port 3000 de l'application n'est **jamais** exposé sur Internet : seul Caddy (80/443) est public, et il demande le certificat HTTPS tout seul dès que le domaine pointe sur le serveur.

## ⚙️ Le fichier `.env` à remplir

| Variable | Valeur |
|---|---|
| `DOMAIN` | ton domaine, sans `https://` (ex. `ravencash.fr`) — sert à Caddy pour le HTTPS |
| `APP_URL` | `https://ton-domaine.fr` — liens dans les emails, cookies sécurisés |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | ton compte admin créé au **premier démarrage** (mot de passe long et unique) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | ta messagerie réelle (voir README) — **indispensable pour les emails de vérification** |
| `GOOGLE_CLIENT_ID/SECRET`, `DISCORD_CLIENT_ID/SECRET` | optionnel, plus tard (connexion sociale) |
| `DATABASE_PATH`, `TRUST_PROXY` | ⚠️ **Ne pas toucher** : le volume Docker et Caddy s'en occupent |

> 🔒 Le mot de passe SMTP et le mot de passe admin se mettent **dans le fichier `.env` du serveur**, jamais dans le code ni dans un message.

## ✅ Après le lancement (checklist)

1. Ouvre `https://ton-domaine.fr` → le cadenas HTTPS doit être présent.
2. Administration → Paramètres → **« 📧 Envoyer un email de test »** → vérifie ta boîte (et les indésirables). Si ça ne part pas, la messagerie est à corriger avant l'ouverture.
3. Crée un compte de test → l'email de vérification doit arriver → clique le lien → les missions se débloquent.
4. Administration → Paramètres → remplis les **mentions légales** (éditeur, adresse, email public, hébergeur).
5. Administration → Fournisseurs/Missions : ajoute tes partenaires réels (rien n'est affiché tant qu'il n'y a pas de mission réelle).
6. Quand la trésorerie le permet : Administration → **« Financer le budget »** du classement collectif.

## 💾 Sauvegardes (très important)

Toute la vie du site (comptes, soldes, points) tient dans **un seul fichier** : `data.db`, dans le volume Docker `ravencash-data`. Sauvegarde-le régulièrement, par exemple chaque semaine :

```bash
cd ravencash
sudo docker compose stop app
sudo docker run --rm -v ravencash_ravencash-data:/data -v "$PWD":/backup alpine \
  cp /data/data.db /backup/data-$(date +%Y%m%d).db
sudo docker compose start app
```

Sans Docker (par exemple Serv00) : `npm run backup` crée une copie SQLite cohérente de la base (même serveur en marche) et vérifie son intégrité dans `backups/` — copie ensuite ce fichier hors du serveur.

(Adapte le nom du volume si besoin : `docker volume ls`.) Copie ensuite le fichier `data-AAAA-MM-JJ.db` sur ton ordinateur ou un stockage externe.

## 🔄 Mettre à jour le site

```bash
cd ravencash
git pull
./install.sh
```

## ☁️ Cloudflare Workers (déploiement Git) — marche avec le kit du dépôt

Cloudflare **Pages** ne peut PAS héberger RavenCash (sites statiques uniquement :
l'API et la base SQLite seraient perdues). Il faut un projet **Workers** :
toute la logique tourne dans un **Durable Object** unique dont la base SQLite
(Cloudflare) remplace le fichier `data.db`. Le code est le même que le serveur
Node (`server.js` s'adapte automatiquement quand `RAVENCORE_CF=1`), et les
fichiers de `public/` sont servis comme assets statiques.

**Pourquoi le déploiement bloquait avant** : le dépôt n'avait ni `wrangler.toml`
ni point d'entrée Worker — Cloudflare cherchait un script à déployer et
échouait (« Missing entry-point… »), et un serveur Node classique ne peut pas
tourner tel quel dans un Worker. C'est corrigé : `wrangler.toml`,
`cloudflare/worker.mjs` et l'adaptateur DO sont dans le dépôt, testés avec
`wrangler dev` (inscription, mission, validation, classement OK sur workerd).

### Mise en route (tableau de bord Cloudflare)

1. **Workers & Pages → Create → Workers** (PAS Pages) → **Connect to Git** →
   sélectionne `ASALA77722/Takecash-2`, branche de production `main`.
2. Réglages de build (Settings → Build) : **Build command = vide**,
   **Deploy command = `npx wrangler deploy`** (valeurs par défaut).
3. Premier déploiement, puis l'URL publique s'affiche
   (`https://ravencash.<ton-compte>.workers.dev`). Ouvre-la pour vérifier.
4. **Variables** (Settings → Variables) : ajoute `APP_URL` = cette URL exacte,
   puis redéploie (Deployments → Retry deployment). Sans `APP_URL`, les liens
   des emails de vérification seraient faux.
5. **Secrets** (jamais dans le code) :
   `npx wrangler secret put ADMIN_PASSWORD` (+ `ADMIN_EMAIL` si tu veux un
   admin pré-créé, sinon le premier compte inscrit devient admin),
   `MAIL_WEBHOOK_URL` pour les emails (le SMTP brut est impossible dans un
   Worker : utilise un relais HTTP — voir `.env.example`, ou un service type
   Resend/Mailgun via leur API + webhook), et `GOOGLE_CLIENT_ID/SECRET`,
   `DISCORD_CLIENT_ID/SECRET` si tu actives le login social.
6. Remplis les coordonnées légales dans Administration → Paramètres, active
   la 2FA admin, et envoie-toi un email de test depuis l'admin.

### Limites du plan gratuit Cloudflare à connaître

- **Durable Objects** : ~100 000 requêtes/jour incluses — chaque appel API du
  site compte (pages, missions…). Largement suffisant au lancement ; si le
  trafic dépasse, Workers Paid (5 $/mois) lève le plafond.
- **Base** : la SQLite du Durable Object est persistante (10 Go max par DO) —
  les comptes et soldes survivent aux redéploiements. En revanche
  `npm run backup` (fichier local) ne s'applique pas : sauvegarde les données
  en important/exportant via le tableau de bord ou `wrangler` avant tout
  changement destructif de migration DO.
- **Emails** : pas de SMTP direct → `MAIL_WEBHOOK_URL` (relais HTTP) requis,
  sinon la vérification email reste indisponible (les visiteurs bloquent sur
  « email non vérifié » pour les missions). C'est LE point à régler pour un
  lancement public sur Cloudflare.
- **Mises à jour** : chaque push sur `main` redéploie automatiquement
  (Workers Builds). Test local du runtime : `npm run dev:cf`.

---

## 🛠️ En cas de problème

- **Le site ne répond pas** : `sudo docker compose logs -f` (app + Caddy), puis `sudo docker compose ps`.
- **Pas de cadenas HTTPS** : vérifie que le domaine pointe bien sur le VPS (DNS) et que les ports 80/443 sont ouverts (pare-feu ci-dessus) ; Caddy réessaie tout seul.
- **Les emails ne partent pas** : Administration → Paramètres → bouton « email de test » donne le vrai message d'erreur ; vérifie `SMTP_*` dans `.env` puis `sudo docker compose up -d` pour relancer avec la nouvelle config.
- **502 Bad Gateway** : l'application n'a pas démarré → `sudo docker compose logs app` dira pourquoi (souvent le `.env`).
- **Cloudflare : « Missing entry-point to Worker script or to assets directory »** : le projet a été créé en **Pages** alors qu'il faut un **Worker** (Workers & Pages → Create → Workers → Connect to Git, commande de déploiement `npx wrangler deploy`). Ne crée pas de projet Pages pour RavenCash.
