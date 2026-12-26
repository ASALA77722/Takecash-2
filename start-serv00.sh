#!/bin/sh
# RavenCash sur Serv00 (100 % gratuit, sans Docker) — voir HEBERGEMENT.md.
# Sur le serveur : cp start-serv00.sh start.sh && chmod 600 start.sh && nano start.sh
# (les secrets restent dans start.sh SUR LE SERVEUR, jamais dans Git)
cd "$(dirname "$0")" || exit 1
export HOST=127.0.0.1
export PORT="${PORT:-3000}"   # <-- mets ici le port réservé dans le panneau Serv00
export NODE_ENV=production
export TRUST_PROXY=1          # derrière le proxy HTTPS de Serv00
# export ADMIN_IP_ALLOWLIST=ton-ip-publique  # optionnel : IP(s) autorisée(s) pour /api/admin/*
# Remplis ces lignes sur le serveur :
# export APP_URL=https://TON-USER.serv00.net
# export ADMIN_EMAIL=ton@email.fr
# export ADMIN_PASSWORD=mot-de-passe-long-et-unique
# export SMTP_HOST=smtp.gmail.com
# export SMTP_PORT=465
# export SMTP_USER=ton@gmail.com
# export SMTP_PASS=mot-de-passe-application-gmail
# export MAIL_FROM=ton@gmail.com
exec node server.js
