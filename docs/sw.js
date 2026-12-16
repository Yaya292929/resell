const C = 'resell-pub-v3';
const FILES = ['./', 'index.html', 'app.js', 'seed.js', 'adds.js', 'firebase_config.js', 'cloud.js', 'manifest.json', 'icon.svg', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(C).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== C).map(x => caches.delete(x)))).then(() => self.clients.claim())); });
// Réseau d'abord (toujours la dernière version), cache en secours hors ligne.
self.addEventListener('fetch', e => {
  // fichiers du site : jamais la copie du cache HTTP (sinon une mise à jour peut arriver en retard)
  const same = new URL(e.request.url).origin === location.origin;
  e.respondWith((same ? fetch(e.request.mode === 'navigate' ? e.request.url : e.request, { cache: 'no-cache' }) : fetch(e.request)).then(r => { const c = r.clone(); caches.open(C).then(x => x.put(e.request, c)); return r; }).catch(() => caches.match(e.request)));
});
