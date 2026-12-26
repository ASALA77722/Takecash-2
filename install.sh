#!/usr/bin/env bash
# RavenCash — installation / mise à jour sur un VPS Ubuntu (voir HEBERGEMENT.md)
# Usage : ./install.sh
#   1er lancement : installe Docker, télécharge le site, crée .env et s'arrête
#                   → remplis .env (nano .env) puis relance ./install.sh
#   Ensuite     : met à jour le code et redémarre (sert aussi pour les mises à jour)
set -euo pipefail

REPO_URL="https://github.com/ASALA77722/Takecash-2.git"
REPO_BRANCH="${RAVENBRANCH:-arena/18e6b143-takecash-2}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "== RavenCash : installation / mise à jour =="

# --- Docker (si absent) ---
if ! command -v docker >/dev/null 2>&1; then
  echo "→ Installation de Docker..."
  curl -fsSL https://get.docker.com | sudo sh
fi
if [ "$(id -u)" -eq 0 ]; then DOCKER=docker; else DOCKER="sudo docker"; fi
$DOCKER --version >/dev/null
if ! $DOCKER compose version >/dev/null 2>&1; then
  echo "✖ Le plugin Docker Compose est introuvable. Réessaie : sudo apt install -y docker-compose-plugin"
  exit 1
fi

# --- Code du site (clone ou mise à jour) ---
if [ -f "$SCRIPT_DIR/docker-compose.yml" ]; then
  APP_DIR="$SCRIPT_DIR"
else
  APP_DIR="$HOME/ravencash"
  if [ -d "$APP_DIR/.git" ]; then
    echo "→ Mise à jour du site..."
    git -C "$APP_DIR" pull --ff-only
  else
    echo "→ Téléchargement du site..."
    git clone --branch "$REPO_BRANCH" --depth 1 "$REPO_URL" "$APP_DIR"
  fi
fi
cd "$APP_DIR"

# --- Configuration .env ---
if [ ! -f .env ]; then
  cp .env.example .env
  echo "→ Fichier .env créé depuis .env.example."
fi
if grep -q '^DOMAIN=votredomaine.fr' .env \
   || grep -q '^APP_URL=https://votredomaine.fr' .env \
   || grep -q '^ADMIN_PASSWORD=changez-ce-mot-de-passe' .env; then
  cat <<'EOF'

⚠️  Configuration incomplète — rien n'a été démarré.
    Édite le fichier .env et remplis au minimum :
      DOMAIN=ton-domaine.fr
      APP_URL=https://ton-domaine.fr
      ADMIN_EMAIL=...            (ton email admin)
      ADMIN_PASSWORD=...         (mot de passe long et unique)
      SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS / MAIL_FROM  (emails réels)
    Commande :  nano .env
    Puis relance :  ./install.sh
EOF
  exit 1
fi

# --- Démarrage ---
echo "→ Démarrage de RavenCash + certificat HTTPS automatique..."
$DOCKER compose up -d --build

echo ""
echo "✅ RavenCash démarre. Adresse du site : $(grep '^APP_URL=' .env | cut -d= -f2-)"
echo "   État      : $DOCKER compose ps"
echo "   Journaux  : $DOCKER compose logs -f app"
echo "   Test mail : Administration → Paramètres → « 📧 Envoyer un email de test »"
