/* Resell en ligne : compte (email + mot de passe) et synchronisation des données avec Firebase.
   Chaque compte ne lit et n'écrit que users/{uid}/rec/* (règles Firestore).
   Un document par article ou commande : { c: 'stock' | 'achats', d: JSON de la ligne, n: ordre, t: date }. */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword, sendPasswordResetEmail, signOut, GoogleAuthProvider, signInWithPopup, signInWithRedirect } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, onSnapshot, query, where, getDoc, getDocFromCache, deleteDoc, writeBatch, setDoc, terminate, clearIndexedDbPersistence } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';

const RS = window.RS;
const fapp = initializeApp(window.FIREBASE_CONFIG);
const auth = getAuth(fapp);
const fdb = initializeFirestore(fapp, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
const COLLS = ['stock', 'achats', 'frais', 'cfg'];

/* empreinte courte d'une ligne (cyrb53) */
const hash = s => { let h1 = 0xdeadbeef, h2 = 0x41c6ce57; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); } h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909); h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909); return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36); };
const keyOf = (c, id) => c + '_' + id;

let U = null, S = {}, N = {}, ready = false, unsub = null, timer = null, pushing = Promise.resolve();
const store = () => RS.desk && U && localStorage.setItem('resell-cloud-' + U.uid, JSON.stringify({ S, N }));
const status = (phase, msg) => RS.cloud({ phase, email: U ? U.email : '', msg: msg || '' });

/* lignes locales : clé -> { c, r, j } (une ligne sans id en reçoit un) */
function localMap() {
  const L = {}, db = RS.db;
  for (const c of COLLS) for (const r of (db[c] = db[c] || [])) { if (!r.id) r.id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6); L[keyOf(c, r.id)] = { c, r, j: JSON.stringify(r) }; }
  return L;
}
/* ordre : chaque ligne a un rang n (plus grand = plus haut dans la liste) */
function rankFor(c, i) {
  const a = RS.db[c], up = i > 0 ? N[keyOf(c, a[i - 1].id)] : undefined, dn = i < a.length - 1 ? N[keyOf(c, a[i + 1].id)] : undefined;
  if (up === undefined) return Math.max(Date.now(), dn === undefined ? 0 : dn + 1);
  if (dn === undefined) return up - 1;
  return (up + dn) / 2;
}
const sortAll = () => { for (const c of COLLS) RS.db[c].sort((a, b) => (N[keyOf(c, b.id)] || 0) - (N[keyOf(c, a.id)] || 0)); };

/* envoi des lignes modifiées / supprimées depuis la dernière synchro */
function push() {
  if (!U || !ready) return;
  const L = localMap(), ops = []; let heavy = null;
  for (const c of COLLS) RS.db[c].forEach((r, i) => { const k = keyOf(c, r.id); if (N[k] === undefined) N[k] = rankFor(c, i); });
  for (const [k, v] of Object.entries(L)) { const h = hash(v.j); if (S[k] !== h) { if (v.j.length > 1e6) { heavy = v.r; continue; } S[k] = h; ops.push(['set', k, { c: v.c, d: v.j, n: N[k], t: Date.now() }]); } }
  for (const k of Object.keys(S)) if (!L[k]) { delete S[k]; delete N[k]; ops.push(['del', k]); if (k.startsWith('stock_')) ops.push(['del', 'ret_' + k.slice(6)]); }
  if (heavy && window.toast) window.toast((heavy.code || 'Article') + ' : photos trop lourdes, gardé sur cet appareil seulement');
  boxWatch();
  if (!ops.length) return;
  store();
  const uid = U.uid, col = collection(fdb, 'users', uid, 'rec');
  pushing = pushing.then(async () => {
    for (let i = 0; i < ops.length;) {
      const b = writeBatch(fdb); let n = 0, size = 0;
      while (i < ops.length && n < 400 && size < 4e6) { const o = ops[i++]; if (o[0] === 'set') { b.set(doc(col, o[1]), o[2]); size += o[2].d.length; } else b.delete(doc(col, o[1])); n++; }
      await b.commit();
    }
  }).catch(e => status('err', 'Synchronisation impossible : ' + (e.code || e.message)));
}
window.cloudSoon = () => { clearTimeout(timer); timer = setTimeout(push, 800); };

/* photos retouchées : un document à part par article (« ret_<id> »), lu seulement quand on l'ouvre */
window.cloudRet = {
  put: async (id, L, t) => { if (!U) throw new Error('non connecté'); await setDoc(doc(fdb, 'users', U.uid, 'rec', 'ret_' + id), { c: 'ret', d: JSON.stringify(L), n: 0, t }); },
  get: async (id, t) => { if (!U) return null; const d = await getDoc(doc(fdb, 'users', U.uid, 'rec', 'ret_' + id)); return d.exists() && d.data().t >= t ? JSON.parse(d.data().d) : null; }
};

/* grandes photos : un document par photo (« hd_<clé> »), jamais modifié ensuite : la copie de l'appareil suffit */
const hdRef = k => { if (!U) throw new Error('non connecté'); return doc(fdb, 'users', U.uid, 'rec', 'hd_' + k); };
window.cloudHd = {
  put: async (k, d) => setDoc(hdRef(k), { c: 'hd', d, n: 0, t: Date.now() }),
  get: async k => { const r = hdRef(k); let d = null; try { d = await getDocFromCache(r); } catch (e) {} if (!d || !d.exists()) d = await getDoc(r); return d.exists() ? d.data().d : null; },
  del: async k => deleteDoc(hdRef(k))
};

/* 📱 boîte aux lettres du script Gmail : boites/{clé} { uid, j }, mails/{id} { j }, push/etat { j } */
let boxS = '', boxH = '', boxStop = [], boxT = null, online = false;
function boxEnd() { boxStop.forEach(f => f()); boxStop = []; boxS = ''; boxH = ''; clearTimeout(boxT); }
async function boxWatch() {
  if (!U || !ready || !online) return;
  const b = RS.boite && RS.boite(); if (!b || !b.s) { if (boxS) boxEnd(); return; }
  const j = JSON.stringify({ map: b.map || {}, subs: b.subs || {}, v: b.v }), h = b.s + hash(j);
  if (h === boxH) return;
  boxH = h; const uid = U.uid;
  try {
    await setDoc(doc(fdb, 'boites', b.s), { uid, j });
    if (!U || U.uid !== uid || boxS === b.s) return;
    boxStop.forEach(f => f()); boxS = b.s;
    const lost = e => { RS.box({ err: 'accès refusé' }); boxEnd(); boxT = setTimeout(boxWatch, 6e4); };
    boxStop = [
      onSnapshot(collection(fdb, 'boites', b.s, 'mails'), { includeMetadataChanges: true }, snap => { if (!snap.metadata.fromCache && !snap.metadata.hasPendingWrites && snap.size) boxTake(snap.docs); }, lost),
      onSnapshot(doc(fdb, 'boites', b.s, 'push', 'etat'), d => { try { if (d.exists()) RS.box({ t: JSON.parse(d.data().j).t, err: '' }); } catch (e) {} }, lost)
    ];
  } catch (e) { boxH = ''; RS.box({ err: e.code === 'permission-denied' ? 'accès refusé' : 'hors ligne' }); clearTimeout(boxT); boxT = setTimeout(boxWatch, 6e4); }
}
const boxDone = new Set();
async function boxTake(docs) {
  const N2 = docs.filter(d => !boxDone.has(d.id)); if (!N2.length || !ready) return;
  const L = [];
  for (const d of N2) { boxDone.add(d.id); try { L.push({ ...JSON.parse(d.data().j), uid: d.id }); } catch (e) {} }
  L.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  RS.mails(L); push(); await pushing; // les données d'abord, le courrier est jeté ensuite
  const b = writeBatch(fdb); N2.forEach(d => b.delete(d.ref)); b.commit().catch(() => {});
}

/* première synchro : fusionne ce qui est sur l'appareil et ce qui est en ligne */
function reconcile(docs) {
  const R = {}; for (const d of docs) { const x = d.data(); R[d.id] = x; }
  const L = localMap(), keep = { stock: [], achats: [], frais: [], cfg: [] };
  const fresh = RS.desk && !Object.keys(S).length; // premier lien de ce PC : son fichier fait foi en cas de différence
  for (const [k, x] of Object.entries(R)) {
    if (!COLLS.includes(x.c)) continue; // type venu d'une version plus récente
    const h = hash(x.d), loc = L[k];
    if (loc) {
      if (hash(loc.j) === h || (S[k] !== h && !fresh)) { keep[x.c].push(hash(loc.j) === h ? loc.r : JSON.parse(x.d)); S[k] = h; } // identique, ou modifiée en ligne : la version en ligne gagne
      else keep[x.c].push(loc.r); // modifiée seulement sur cet appareil : sera renvoyée
      N[k] = x.n;
    } else if (S[k] === h) { /* supprimée sur cet appareil : S[k] reste, push() la supprimera en ligne */ }
    else { keep[x.c].push(JSON.parse(x.d)); S[k] = h; N[k] = x.n; }
  }
  for (const [k, v] of Object.entries(L)) if (!R[k]) {
    if (S[k]) { delete S[k]; delete N[k]; } // supprimée en ligne
    else keep[v.c].push(v.r); // nouvelle sur cet appareil : sera envoyée
  }
  // les lignes nouvelles sur cet appareil gardent leur place relative
  for (const c of COLLS) { const loc = RS.db[c].map(r => keyOf(c, r.id)); loc.forEach((k, i) => { if (N[k] === undefined) { const prev = loc.slice(0, i).reverse().find(x => N[x] !== undefined); N[k] = prev ? N[prev] - 1e-3 * (i + 1) : Date.now() + loc.length - i; } }); }
  for (const k of Object.keys(S)) if (!R[k] && !L[k]) delete S[k];
  RS.db = { ...RS.db, stock: keep.stock, achats: keep.achats, frais: keep.frais, cfg: keep.cfg };
  sortAll();
  ready = true;
  if (RS.desk) localStorage.setItem('resell-cloud-owner', U.uid);
  RS.synced();
  push();
  store();
}

/* changements reçus en direct (autre appareil) */
function live(snap) {
  let changed = false;
  for (const ch of snap.docChanges()) {
    if (ch.doc.metadata.hasPendingWrites) continue;
    const k = ch.doc.id;
    if (ch.type === 'removed') {
      if (S[k] === undefined) continue;
      const x = k.indexOf('_'), c = k.slice(0, x), id = k.slice(x + 1);
      if (!COLLS.includes(c)) continue;
      RS.db[c] = RS.db[c].filter(r => r.id !== id); delete S[k]; delete N[k]; changed = true; continue;
    }
    const v = ch.doc.data(), h = hash(v.d);
    if (!COLLS.includes(v.c)) continue;
    if (S[k] === h) { if (N[k] !== v.n) { N[k] = v.n; changed = true; } continue; } // même contenu : on garde quand même le rang en ligne
    const r = JSON.parse(v.d), a = RS.db[v.c], i = a.findIndex(x => x.id === r.id);
    S[k] = h; N[k] = v.n;
    if (i >= 0) a[i] = r; else { a.push(r); }
    changed = true;
  }
  if (changed) { sortAll(); store(); RS.synced(); }
}

function start(user) {
  // PC déjà lié à un autre compte : on ne mélange jamais les données de deux comptes
  const owner = RS.desk && localStorage.getItem('resell-cloud-owner');
  if (owner && owner !== user.uid) {
    if (!confirm('Ce PC contient les données d’un autre compte Resell.\nLes remplacer par celles de ' + (user.email || 'ce compte') + ' ?')) { signOut(auth); return; }
    RS.db = { ...RS.db, stock: [], achats: [], frais: [], cfg: [] };
  }
  U = user; ready = false; S = {}; N = {};
  if (RS.desk) try { const o = JSON.parse(localStorage.getItem('resell-cloud-' + user.uid) || '{}'); S = o.S || {}; N = o.N || {}; } catch (e) {}
  status('sync');
  unsub = onSnapshot(query(collection(fdb, 'users', user.uid, 'rec'), where('c', 'in', COLLS)), { includeMetadataChanges: true }, snap => {
    if (!ready) { if (RS.desk && snap.metadata.fromCache) return; reconcile(snap.docs); }
    else live(snap);
    status(snap.metadata.fromCache ? 'offline' : 'ok');
    online = !snap.metadata.fromCache; boxWatch();
  }, e => status('err', 'Synchronisation impossible : ' + (e.code || e.message)));
}
function stop() { boxEnd(); boxDone.clear(); online = false; if (unsub) unsub(); unsub = null; U = null; ready = false; S = {}; N = {}; }

const FR = { 'auth/invalid-credential': 'Email ou mot de passe incorrect.', 'auth/wrong-password': 'Email ou mot de passe incorrect.', 'auth/user-not-found': 'Email ou mot de passe incorrect.', 'auth/invalid-email': 'Email invalide.', 'auth/missing-password': 'Mot de passe manquant.', 'auth/email-already-in-use': 'Un compte existe déjà avec cet email.', 'auth/weak-password': 'Mot de passe trop court (6 caractères minimum).', 'auth/network-request-failed': 'Pas de connexion internet.', 'auth/too-many-requests': 'Trop d’essais : réessaie plus tard.', 'auth/missing-email': 'Email manquant.', 'auth/popup-closed-by-user': 'Connexion Google annulée.', 'auth/cancelled-popup-request': 'Connexion Google annulée.', 'auth/unauthorized-domain': 'Connexion Google non autorisée sur cette adresse.', 'auth/account-exists-with-different-credential': 'Cet email a déjà un compte avec mot de passe : connecte-toi avec.' };
window.cloudAct = async (a, email, pass) => {
  email = (email || '').trim();
  try {
    if (a === 'cgo') {
      status('out', 'Connexion Google…');
      const p = new GoogleAuthProvider(); p.setCustomParameters({ prompt: 'select_account' });
      try { await signInWithPopup(auth, p); }
      catch (e) { if (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment') await signInWithRedirect(auth, p); else throw e; }
    }
    else if (a === 'cin') { status('out', 'Connexion…'); await signInWithEmailAndPassword(auth, email, pass || ''); }
    else if (a === 'cup') { status('out', 'Création du compte…'); await createUserWithEmailAndPassword(auth, email, pass || ''); }
    else if (a === 'cfg') { await sendPasswordResetEmail(auth, email); status('out', 'Email envoyé à ' + email + '.'); }
    else if (a === 'cout') {
      if (!RS.desk) { try { await RS.boxOut(); } catch (e) {} push(); if (online) await boxWatch(); }
      await pushing; stop(); localStorage.removeItem('resell-cloud-last'); await signOut(auth);
      if (!RS.desk) { await terminate(fdb); await clearIndexedDbPersistence(fdb).catch(() => {}); location.reload(); }
    }
  } catch (e) { status(U ? 'err' : 'out', FR[e.code] || ('Erreur : ' + (e.code || e.message))); }
};

onAuthStateChanged(auth, user => {
  if (user && (!U || U.uid !== user.uid)) { stop(); start(user); }
  else if (!user) { stop(); status('out'); }
});
