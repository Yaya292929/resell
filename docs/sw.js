const C = 'resell-pub-v6';
const FILES = ['./', 'index.html', 'app.js', 'seed.js', 'adds.js', 'firebase_config.js', 'cloud.js', 'manifest.json', 'icon.svg', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(C).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x.startsWith('resell-pub') && x !== C).map(x => caches.delete(x)))).then(() => self.clients.claim())); });
// Réseau d'abord (toujours la dernière version), cache en secours hors ligne.
self.addEventListener('fetch', e => {
  // fichiers du site : jamais la copie du cache HTTP (sinon une mise à jour peut arriver en retard)
  const same = new URL(e.request.url).origin === location.origin;
  e.respondWith((same ? fetch(e.request.mode === 'navigate' ? e.request.url : e.request, { cache: 'no-cache' }) : fetch(e.request)).then(r => { const c = r.clone(); caches.open(C).then(x => x.put(e.request, c)); return r; }).catch(() => caches.match(e.request)));
});
// Notification en direct : le signal est vide, les dernières nouvelles sont lues dans la boîte de l'utilisateur.
self.addEventListener('push', e => e.waitUntil((async () => {
  const c = await caches.open('resell-cfg'), g = await c.match('./boite'), opt = { icon: 'icon-192.png', badge: 'icon-192.png' };
  let L = [];
  try {
    const d = await (await fetch((await g.json()).u, { cache: 'no-store' })).json(), v = await c.match('./vus'), vus = v ? await v.json() : [];
    L = JSON.parse(d.fields.j.stringValue).L.filter(x => !vus.includes(x.id)).slice(0, v ? 5 : 1);
    await c.put('./vus', new Response(JSON.stringify(vus.concat(JSON.parse(d.fields.j.stringValue).L.map(x => x.id)).slice(-60))));
  } catch (x) {}
  if (!L.length) return self.registration.showNotification('Resell', { ...opt, body: 'Du nouveau sur Vinted', tag: 'resell' });
  for (const x of L.reverse()) await self.registration.showNotification(x.t, { ...opt, body: x.b, tag: x.id });
})()));
self.addEventListener('notificationclick', e => { e.notification.close(); e.waitUntil((async () => {
  const w = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))[0];
  if (w) { await w.focus(); w.postMessage('notifs'); } else await self.clients.openWindow('./index.html');
})()); });
