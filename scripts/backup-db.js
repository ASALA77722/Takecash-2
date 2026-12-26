'use strict';
/* Sauvegarde SQLite cohérente de RavenCash.
   Usage : npm run backup
   Variables : DATABASE_PATH (défaut ./data.db), BACKUP_DIR (défaut ./backups).
   Le serveur peut rester en marche : VACUUM INTO produit un instantané atomique,
   puis l'intégrité du fichier copié est vérifiée (PRAGMA integrity_check). */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const src = process.env.DATABASE_PATH || path.join(__dirname, '..', 'data.db');
const outDir = process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups');

if (!fs.existsSync(src)) {
  console.error('[RavenCash] Base introuvable : ' + src + ' (vérifie DATABASE_PATH).');
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dest = path.join(outDir, 'data-' + stamp + '.db');
if (fs.existsSync(dest)) {
  console.error('[RavenCash] Sauvegarde déjà existante : ' + dest);
  process.exit(1);
}

const db = new DatabaseSync(src);
try {
  db.exec("VACUUM INTO '" + dest.replace(/'/g, "''") + "'");
} finally {
  db.close();
}

const check = new DatabaseSync(dest, { readOnly: true });
try {
  const row = check.prepare('PRAGMA integrity_check').get();
  const status = row ? Object.values(row)[0] : '';
  if (status !== 'ok') throw new Error('integrity_check = ' + status);
} finally {
  check.close();
}

console.log('[RavenCash] Sauvegarde vérifiée : ' + dest);
console.log('[RavenCash] Copie ce fichier HORS du serveur (ordinateur/autre stockage).');
