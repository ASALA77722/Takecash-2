/* RavenCash sur Cloudflare Workers — point d'entrée.
   Toutes les requêtes du worker (API, /health, security.txt) sont routées vers
   l'unique Durable Object « ravencash-main » qui héberge la base SQLite et
   toute la logique (voir server.js, section Cloudflare en fin de fichier).
   Les fichiers statiques de public/ sont servis directement par les assets
   Cloudflare (configuration [assets] dans wrangler.toml). */
import serverMod from '../server.js';

export const RavenCashApp = serverMod.RavenCashApp;

function appStub(env) {
  return env.APP.get(env.APP.idFromName('ravencash-main'));
}

export default {
  async fetch(request, env) {
    return appStub(env).fetch(request);
  },
  /* Cron horaire : relance la chaîne d'alarmes (toutes les 20 minutes ensuite). */
  async scheduled(_event, env) {
    await appStub(env).fetch(new Request('https://ravencash.internal/__cron'));
  }
};
