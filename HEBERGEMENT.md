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

## 🆓 Démarrer gratuitement avec Oracle Cloud Always Free

1. Crée un compte sur [cloud.oracle.com/free](https://cloud.oracle.com/free) (email + **région d'accueil** : Paris si disponible, sinon Francfort ou Amsterdam — ce choix est définitif, prends une région européenne).
2. Vérification d'identité/carte bancaire : **aucun débit**, c'est uniquement la preuve que tu es réel.
3. **Compute → Instances → Create instance** : image **Ubuntu 24.04**, forme marquée **« Always Free eligible »** (Ampere A1 Flex ARM, ou AMD `E2.1.Micro` si A1 indisponible), **IP publique attribuée**, clé SSH téléchargée (garde le fichier `.key` précieusement).
4. Dans le **Security List** du réseau (VCN), autorise les ports entrants **22, 80, 443** depuis `0.0.0.0/0`.
5. Connecte-toi et continue avec l'installation Docker ci-dessous (identique sur ARM : notre image est multi-architecture et sans dépendances natives) :

```bash
ssh -i ta-clef.key ubuntu@IP_PUBLIQUE
```

⚠️ **Deux limites à connaître** : Oracle bloque le port SMTP **25** sortant — utilise le **465 ou le 587** (notre config Gmail en 465 fonctionne). Et Oracle peut réclamer une VM totalement inactive : connecte-toi de temps en temps et surveille les emails d'Oracle. Le jour où le site rapporte, migrer vers un VPS payant prend 10 minutes (sauvegarde `data.db` + même installation).

💡 **Domaine gratuit pour tester** : un sous-domaine DuckDNS (`ton-site.duckdns.org`, gratuit) pointé sur le VPS suffit pour démarrer et obtenir le HTTPS. Achète un vrai domaine (~10 €/an) avant l'ouverture publique.

---

## 🚀 Installation sur le VPS (copier-coller)

Prérequis : un VPS Ubuntu 24.04, ton domaine créé, et un enregistrement DNS **A** qui pointe `@` (et `www`) vers l'adresse IP du VPS.

```bash
# 1) Outils de base + Docker
sudo apt update && sudo apt install -y git curl
curl -fsSL https://get.docker.com | sh

# 2) Récupérer le site
git clone https://github.com/ASALA77722/Takecash-2.git ravencash
cd ravencash

# 3) Configuration (à remplir, voir la liste ci-dessous)
cp .env.example .env
nano .env

# 4) Lancer (application + HTTPS automatique via Caddy)
sudo docker compose up -d --build

# 5) Vérifier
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

(Adapte le nom du volume si besoin : `docker volume ls`.) Copie ensuite le fichier `data-AAAA-MM-JJ.db` sur ton ordinateur ou un stockage externe.

## 🔄 Mettre à jour le site

```bash
cd ravencash
git pull
sudo docker compose up -d --build
```

## 🛠️ En cas de problème

- **Le site ne répond pas** : `sudo docker compose logs -f` (app + Caddy), puis `sudo docker compose ps`.
- **Pas de cadenas HTTPS** : vérifie que le domaine pointe bien sur le VPS (DNS) et que les ports 80/443 sont ouverts (pare-feu ci-dessus) ; Caddy réessaie tout seul.
- **Les emails ne partent pas** : Administration → Paramètres → bouton « email de test » donne le vrai message d'erreur ; vérifie `SMTP_*` dans `.env` puis `sudo docker compose up -d` pour relancer avec la nouvelle config.
- **502 Bad Gateway** : l'application n'a pas démarré → `sudo docker compose logs app` dira pourquoi (souvent le `.env`).
