'use strict';
const VERSION = '1.88';
// ---------- Données ----------
const KEY = 'resell-data-v1';
let DB = { stock: [], achats: [], frais: [], cfg: [] };
const DESK = !!window.RESELL_APP; /* application de bureau : données dans un fichier sur le PC */
const CLOUD = !!window.FIREBASE_CONFIG; /* compte en ligne (cloud.js) : données synchronisées entre appareils */
let CSTATE = { phase: CLOUD ? 'init' : 'off', email: '', msg: '' };
/* erreurs de la page notées dans resell.log (diagnostic) */
const dbg = m => { if (DESK) fetch('/journal', { method: 'POST', headers: { 'X-Token': window.RESELL_APP.token }, body: String(m).slice(0, 3000) }).catch(() => {}); };
addEventListener('error', e => dbg('erreur : ' + e.message + ' @' + e.lineno));
try {
  const raw = DESK ? (window.RESELL_DATA ? JSON.stringify(window.RESELL_DATA) : null) : CLOUD ? null : localStorage.getItem(KEY);
  if (raw) DB = Object.assign(DB, JSON.parse(raw));
  else if (window.SEED && !CLOUD) DB = JSON.parse(JSON.stringify(window.SEED)); // premier lancement : données de départ
  // Remise à zéro unique (demandée) : remplace les anciennes données par les données de départ actuelles.
  if (window.SEED && !CLOUD && !localStorage.getItem('resell-reset-2')) {
    DB = JSON.parse(JSON.stringify(window.SEED));
    localStorage.setItem(KEY, JSON.stringify(DB));
    localStorage.setItem('resell-reset-2', '1');
  }
} catch (e) {}
// Ajouts livrés avec l'app (adds.js) : appliqués une seule fois par appareil, sans toucher au reste.
(function applyAdds() {
  if (!window.ADDS || (CLOUD && !DESK)) return;
  let done = []; try { done = JSON.parse(localStorage.getItem('resell-applied') || '[]'); } catch (e) {}
  let changed = false;
  for (const k of ['achats', 'stock']) for (const it of (window.ADDS[k] || [])) {
    if (done.includes(it.id)) continue;
    if (!DB[k].some(x => x.id === it.id)) DB[k].unshift({ ...it });
    done.push(it.id); changed = true;
  }
  for (const p of (window.PATCHES || [])) {
    if (done.includes(p.key)) continue;
    if (p.rule) DB.stock.forEach(x => { if (x.brand === p.rule.brand && (p.rule.type === undefined || x.type === p.rule.type)) Object.assign(x, p.rule.fields); });
    for (const [id, f] of Object.entries(p.stock || {})) { const it = DB.stock.find(x => x.id === id); if (it) Object.assign(it, f); }
    done.push(p.key); changed = true;
  }
  if (changed) { if (DESK) setTimeout(() => save(), 0); else localStorage.setItem(KEY, JSON.stringify(DB)); localStorage.setItem('resell-applied', JSON.stringify(done)); }
})();
let LAST = JSON.stringify(DB);
const save = (silent) => {
  postSoon();
  if (window.cloudSoon) window.cloudSoon();
  const s = JSON.stringify(DB);
  const prev = LAST; LAST = s;
  if (!silent && prev && prev !== s) showUndo(prev);
  if (!DESK) return CLOUD ? undefined : localStorage.setItem(KEY, s);
  pushData();
};
/* Envoi au fichier : un seul envoi à la fois (le plus récent gagne), 3 essais avant d'alerter.
   Plus de « keepalive » : Edge refuse ces envois au-delà de 64 Ko cumulés, et les données grossissent. */
let pushing = false, pushAgain = false;
function pushData(tries = 0) {
  if (pushing) { pushAgain = true; return; }
  pushing = true; pushAgain = false;
  const body = JSON.stringify(DB);
  fetch('/data', { method: 'POST', headers: { 'X-Token': window.RESELL_APP.token, 'Content-Type': 'application/json' }, body })
    .then(r => { if (!r.ok) throw new Error('réponse ' + r.status); pushing = false; if (pushAgain) pushData(); })
    .catch(e => {
      pushing = false;
      if (tries < 2) return setTimeout(() => pushData(tries + 1), 700 * (tries + 1));
      alert('Enregistrement impossible dans le fichier de données (' + e.message + ').\nNe ferme pas Resell : fais Données → Sauvegarde JSON.');
    });
}
addEventListener('beforeunload', e => { if (DESK && (pushing || pushAgain)) { e.preventDefault(); e.returnValue = ''; } });
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const eur = n => (n || 0).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });
const num = v => { const n = parseFloat(String(v ?? '').replace(/[^\d,.\-]/g, '').replace(',', '.')); return isNaN(n) ? 0 : n; };
const dfr = iso => iso ? iso.split('-').reverse().join('/') : '';
const r2 = n => Math.round(n * 100) / 100;

// ---------- Calculs ----------
function calcAchat(a) {
  const paid = num(a.paid), ref = num(a.refunded);
  // Comme dans ta feuille : le statut dépend du montant remboursé ; le reste ne compte que si « solde attendu » est coché.
  const manque = Math.max(0, r2(paid - ref));
  const total = paid > 0 && manque === 0;
  const type = ref <= 0 ? '' : (total ? 'Total' : 'Partiel');
  const statut = total ? 'Remboursé' : (ref > 0 ? 'Remboursé partiellement' : 'À traiter');
  if (a.lost && !total) return { type, reste: 0, statut: 'Non remboursable', cls: 'gr', perdu: manque };
  // Remboursé en partie sans solde attendu : rien d'autre n'arrivera, la partie manquante est perdue.
  return { type, reste: a.waiting ? manque : 0, statut, cls: total ? 'ok' : (a.waiting ? 'bl' : (ref > 0 ? 'wa' : 'ko')), perdu: !a.waiting && ref > 0 && !total ? manque : 0 };
}
// Taux de revente estimé (% du prix d'achat), réglable dans « Données »
let RATE = parseFloat(localStorage.getItem('resell-rate')) || 66;
const brandRate = b => { /* % du prix d'achat obtenu en moyenne sur les ventes de la marque */
  const so = DB.stock.filter(x => x.status === 'vendu' && x.brand === b && num(x.buy) > 0);
  if (!so.length) return null;
  const buy = so.reduce((t, x) => t + num(x.buy) * (x.qty || 1), 0), real = so.reduce((t, x) => t + num(x.real) * (x.qty || 1), 0);
  return buy > 0 ? Math.round(real / buy * 100) : null;
};
const brandSales = b => DB.stock.filter(x => x.status === 'vendu' && x.brand === b && num(x.buy) > 0).reduce((t, x) => t + (x.qty || 1), 0);
const rateTxt = b => { const r = brandRate(b), n = brandSales(b); return r === null ? RATE + ' % · taux général' : r + ' % · ' + n + ' vente' + (n > 1 ? 's' : ''); };
const rateFor = s => { const r = brandRate(s.brand); return r === null ? RATE : r; };
const prixVentes = s => num(s.buy) * rateFor(s) / 100; // d'après les ventes passées de la marque (sinon taux général)
const prixConseille = s => Math.max(num(s.expected) > 0 ? num(s.expected) : 0, prixVentes(s)); // le plus haut : prix visé ou ventes passées
const pct = s => num(s.buy) > 0 ? Math.round(num(s.real) / num(s.buy) * 100) : null; // vendu à X % du prix d'achat
const pctA = (v, s) => num(s.buy) > 0 && num(v) > 0 ? Math.round(num(v) / num(s.buy) * 100) + ' %' : ''; // un prix, en % du prix d'achat
const pctTag = s => s.status === 'vendu' && pctA(s.real, s) ? `<span class="ppa" title="du prix d’achat">${pctA(s.real, s)}</span>` : '';
const profit = s => s.status === 'vendu' ? num(s.real) * (s.qty || 1) : 0;
const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
let RETDAYS = parseInt(localStorage.getItem('resell-retdays')) || 30; // délai de retour après l'achat
let REFDAYS = parseInt(localStorage.getItem('resell-refdays')) || 14; // remboursement attendu après le retour
const stockSince = s => { const o = DB.achats.find(x => x.id === s.orderId); return (o && (o.receivedDate || o.date)) || s.added || ''; };
const ageDays = s => { const d = stockSince(s); return d ? daysBetween(d, today()) : null; };
const dortTxt = s => { const a = s.status === 'stock' ? ageDays(s) : null; return a >= 30 ? ` · <b class="${a >= 60 ? 'dort2' : 'dort'}">💤 ${a} j en stock</b>` : ''; };
const returnBy = a => a.returnBy || (a.date ? new Date(Date.parse(a.date) + RETDAYS * 864e5).toISOString().slice(0, 10) : '');
const okPhoto = p => typeof p === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(p);
const fold = v => String(v ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const hit = (hay, query) => { const x = fold(hay); return fold(query).split(/\s+/).filter(Boolean).every(w => x.includes(w)); };
const STLAB = { stock: 'en stock', vendu: 'vendu', retourne: 'retourné', attente: 'en attente', retire: 'retiré du stock' };
const artHay = s => { const o = DB.achats.find(x => x.id === s.orderId) || {}; return [s.code, s.brand, s.type, s.model, s.size, STLAB[s.status], o.num, o.site].join(' '); };
const ordHay = a => [a.num, a.site, a.email, a.notes, dfr(a.date), ...DB.stock.filter(s => s.orderId === a.id).map(s => [s.brand, s.type, s.model, s.size].join(' '))].join(' ');
function alerts() {
  const t = today(), out = [];
  for (const a of DB.achats) {
    const c = calcAchat(a), mute = a.mute || {};
    if (a.lost || c.statut === 'Remboursé') continue;
    if (!a.returned && !mute.ret && DB.stock.some(s => s.orderId === a.id && (s.status === 'stock' || s.status === 'attente'))) {
      const rb = returnBy(a), left = rb ? daysBetween(t, rb) : null;
      if (left !== null && left >= -3 && left <= 7) out.push({ a, k: 'ret', urgent: left <= 2, txt: left < 0 ? `Délai de retour dépassé depuis ${-left} j (${dfr(rb)})` : left === 0 ? 'Dernier jour pour retourner' : `Plus que ${left} j pour retourner (jusqu’au ${dfr(rb)})` });
    }
    if (!mute.ref && ((a.returned && num(a.refunded) <= 0) || a.waiting)) {
      const since = a.returnedDate || a.date, d = since ? daysBetween(since, t) : 0;
      if (d >= REFDAYS) out.push({ a, k: 'ref', urgent: d >= 2 * REFDAYS, txt: `Remboursement attendu depuis ${d} j${a.returnedDate ? '' : ' (depuis l’achat)'}${c.reste > 0 ? ' · reste ' + eur(c.reste) : ''}` });
    }
  }
  return out.sort((x, y) => y.urgent - x.urgent);
}

// ---------- État UI ----------
let view = 'accueil', q = '', fBrand = '', fStatus = '', fAch = '', vYear = '';
// Tri : clé + sens (asc = croissant), mémorisés sur l'appareil
let SORT = { stock: { k: 'recent', d: 'desc' }, achats: { k: 'date', d: 'desc' } };
try { Object.assign(SORT, JSON.parse(localStorage.getItem('resell-sort') || '{}')); } catch (e) {}
const orderDate = s => (DB.achats.find(o => o.id === s.orderId) || {}).date || '';
const STOCK_SORTS = { recent: ['Ajout récent', null], favs: ['Favoris / offres', s => (s.favs || 0) + 2 * (s.offers || []).length], pct: ['% du prix d’achat', s => s.status === 'vendu' ? pct(s) : null], benef: ['Bénéfice', s => s.status === 'vendu' ? profit(s) : null],
  buy: ['Prix d’achat', s => num(s.buy)], real: ['Prix de vente', s => s.status === 'vendu' ? num(s.real) : null], achat: ['Date d’achat', s => orderDate(s) || null],
  vente: ['Date de vente', s => s.soldDate || null], age: ['Ancienneté en stock', s => s.status === 'stock' ? ageDays(s) : null], brand: ['Marque', s => (s.brand || '').toLowerCase()], model: ['Modèle', s => (s.model || '').toLowerCase()] };
const ACH_SORTS = { date: ['Date d’achat', a => a.date || null], paid: ['Montant payé', a => num(a.paid)], refunded: ['Montant remboursé', a => num(a.refunded)],
  reste: ['Reste à rembourser', a => calcAchat(a).reste], site: ['Site', a => (a.site || '').toLowerCase()], statut: ['Statut', a => calcAchat(a).statut] };
function sortList(list, table, conf) {
  const f = table[conf.k] && table[conf.k][1]; if (!f) return conf.d === 'asc' ? list.slice().reverse() : list;
  const m = conf.d === 'asc' ? 1 : -1;
  return list.map((x, i) => [x, f(x), i]).sort((A, B) => {
    if (A[1] === null && B[1] === null) return A[2] - B[2];
    if (A[1] === null) return 1; if (B[1] === null) return -1; // sans valeur : toujours à la fin
    return (A[1] > B[1] ? 1 : A[1] < B[1] ? -1 : 0) * m || A[2] - B[2];
  }).map(x => x[0]);
}
function sortBar(view, table) {
  const c = SORT[view];
  return `<div class="bar" style="margin-top:-2px"><select data-sort="${view}">${Object.entries(table).map(([k, v]) => `<option value="${k}" ${c.k === k ? 'selected' : ''}>Trier : ${v[0]}</option>`).join('')}</select>
  <button class="chip" data-dir="${view}" style="flex:none;width:52px;font-size:18px">${c.d === 'asc' ? '↑' : '↓'}</button></div>`;
}

function render() {
  // connexion obligatoire ; sur PC, sans internet (cloud.js absent) un compte déjà utilisé ici laisse entrer avec le fichier local
  const gate = CLOUD && !CSTATE.email && CSTATE.phase !== 'nocloud';
  document.querySelector('nav').style.display = gate ? 'none' : '';
  $('#gs').style.display = gate ? 'none' : ''; $('#nt').style.display = gate ? 'none' : '';
  if (gate) { $('#title').textContent = 'Resell'; $('#fab').style.display = 'none'; $('#app').innerHTML = `<div class="card"><h3>☁️ Connexion</h3>${CSTATE.phase === 'init' ? '<p>Connexion…</p>' : loginForm()}</div>${installCard()}${DESK ? `<div class="card"><p>Version ${VERSION}</p><div class="btns"><button class="b sec" id="updChk">Vérifier les mises à jour</button></div><div class="s" id="updMsg"></div></div>` : ''}`; bind(); return; }
  codesMigrate();
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.v === view));
  $('#title').textContent = { accueil: 'Accueil', stock: 'Stock', achats: 'Achats & remboursements', ventes: 'Ventes', impression: 'Impression', data: 'Données' }[view];
  $('#fab').style.display = '';
  if (CLOUD && CSTATE.phase === 'sync' && !DB.stock.length && !DB.achats.length) { $('#app').innerHTML = skeleton(); return; }
  $('#app').innerHTML = { accueil: vAccueil, stock: vStock, achats: vAchats, ventes: vVentes, impression: vImpression, data: vData }[view]();
  badgeCheck(); if (view === 'accueil') goalCheck();
  $('#app').classList.toggle('anim', ANIM && !CALM());
  if (ANIM) { ANIM = false; if (view === 'accueil') countUp(); }
  const nA = alerts().length, nb = $('#nbAch'); if (nb) { nb.textContent = nA; nb.style.display = nA ? '' : 'none'; }
  ntBadge();
  bind(); if (view === 'impression') bindImpression();
}

const ACCENTS = [['indigo', 'Indigo', '#6366f1'], ['bleu', 'Bleu', '#2563eb'], ['vert', 'Vert', '#059669'], ['rose', 'Rose', '#db2777'], ['ambre', 'Ambre', '#d97706'], ['vinted', 'Vinted', '#09b1ba']];
function applyTheme() {
  const r = document.documentElement, a = localStorage.getItem('resell-acc') || 'indigo', m = localStorage.getItem('resell-mode') || 'auto';
  if (a !== 'indigo') r.dataset.acc = a; else delete r.dataset.acc;
  if (m === 'light' || m === 'dark' || m === 'creme' || m === 'noir') r.dataset.mode = m; else delete r.dataset.mode;
  themeIcon();
}
function themeCard() {
  const a = localStorage.getItem('resell-acc') || 'indigo', m = localStorage.getItem('resell-mode') || 'auto';
  return `<div class="card"><h3>🎨 Apparence</h3><div class="swatches">${ACCENTS.map(([k, l, c]) => `<button class="swatch ${a === k ? 'on' : ''}" data-acc="${k}"><i style="background:${c}"></i>${l}</button>`).join('')}</div>
  <div class="chips">${[['auto', 'Automatique'], ['light', 'Clair'], ['creme', 'Crème'], ['dark', 'Sombre'], ['noir', 'Noir']].map(([k, l]) => `<span class="chip ${m === k ? 'on' : ''}" data-mode="${k}">${l}</span>`).join('')}</div>
  <div class="chips"><span class="chip ${LOGOON ? 'on' : ''}" data-blogo="1">Logos des marques</span></div></div>`;
}
function vStock() {
  const all = DB.stock;
  const brands = [...new Set(all.map(s => s.brand).filter(Boolean))].sort();
  const names = accNames(); if (fAcc && !names.includes(fAcc)) fAcc = '';
  const list = sortList(all.filter(s => (!fBrand || s.brand === fBrand) && (!fStatus || statusMatch(s, fStatus)) && accMatch(s) &&
    (!q || hit(artHay(s), q))), STOCK_SORTS, SORT.stock);
  const inStock = all.filter(s => s.status === 'stock');
  const sold = all.filter(s => s.status === 'vendu');
  const val = inStock.reduce((t, s) => t + num(s.buy) * (s.qty || 1), 0);
  const ca = sold.reduce((t, s) => t + num(s.real) * (s.qty || 1), 0);
  const ben = sold.reduce((t, s) => t + profit(s), 0);
  const sb = sold.reduce((t, s) => t + num(s.buy) * (s.qty || 1), 0), moy = sb > 0 ? Math.round(ca / sb * 100) : null;
  const esp = inStock.reduce((t, x) => t + num(x.expected) * (x.qty || 1), 0), nEsp = inStock.filter(x => num(x.expected) > 0).reduce((t, x) => t + (x.qty || 1), 0);
  const qte = arr => arr.reduce((t, s) => t + (s.qty || 1), 0);
  const bw = fBrand ? all.filter(s => s.brand === fBrand) : all; // le compteur suit le filtre de marque
  const bwStock = bw.filter(s => s.status === 'stock'), potentiel = bwStock.reduce((t, x) => t + prixConseille(x) * (x.qty || 1), 0), potEsp = bwStock.reduce((t, x) => t + (num(x.expected) > 0 ? num(x.expected) : prixVentes(x)) * (x.qty || 1), 0), potVen = bwStock.reduce((t, x) => t + prixVentes(x) * (x.qty || 1), 0);
  const bRate = fBrand ? brandRate(fBrand) : null;
  const nStock = qte(bw.filter(s => s.status === 'stock')), nVendu = qte(bw.filter(s => s.status === 'vendu')), nRet = qte(bw.filter(s => s.status === 'retourne')), nAtt = qte(bw.filter(s => s.status === 'attente')), nRetire = qte(bw.filter(s => s.status === 'retire')), nDort = qte(bw.filter(s => s.status === 'stock' && ageDays(s) >= 60));
  return `<div class="kpis k4"><div><small>En stock${fBrand ? ' · ' + esc(fBrand) : ''}</small><b>${nStock}</b></div><div class="kgo" data-gsf="attente|"><small>🚚 En attente</small><b>${nAtt}</b></div><div><small>À vendre ≈</small><b class="acc">${eur(potentiel)}</b></div><div><small>Bénéfice</small><b class="${ben < 0 ? 'neg' : 'pos'}">${eur(ben)}</b></div></div>
  <details class="card more"><summary>Détails</summary><div class="s" style="margin-top:8px">${nVendu} vendu${nVendu > 1 ? 's' : ''} · ${nRet} retourné${nRet > 1 ? 's' : ''}${nAtt ? ' · ' + nAtt + ' en attente de livraison' : ''}${nRetire ? ' · ' + nRetire + ' retiré' + (nRetire > 1 ? 's' : '') : ''}${nDort ? ' · 💤 ' + nDort + ' depuis plus de 60 j' : ''}${fBrand ? (bRate !== null ? ` · vendus en moyenne à ${bRate} % du prix d’achat` : '') : (moy !== null ? ` · vendus en moyenne à ${moy} % du prix d’achat` : '')}</div>
  <div class="tot" style="grid-template-columns:1fr 1fr;margin:10px 0 0"><div><small>Valeur stock (achat)</small><b>${eur(val)}</b></div><div><small>Prix espéré</small><b>${eur(esp)}</b><div class="s" style="font-size:11px">${nEsp}/${nStock} articles</div></div><div><small>CA</small><b>${eur(ca)}</b></div><div><small>Prix espérés / selon tes ventes</small><b style="font-size:14px">${eur(potEsp)} / ${eur(potVen)}</b></div></div></details>
  <div class="bar"><input id="q" type="search" placeholder="Rechercher : nom, taille, couleur, n° de commande…" value="${esc(q)}"></div>
  ${sortBar('stock', STOCK_SORTS)}
  ${lotBar()}
  <div class="chips"><span class="chl">Statut</span>${chip('fStatus', '', 'Tous')}${chip('fStatus', 'stock', 'En stock')}${chip('fStatus', 'attente', '🚚 En attente')}${chip('fStatus', 'dort', '💤 +30 j')}${chip('fStatus', 'aposter', '📣 À poster')}${chip('fStatus', 'enligne', '🟢 En ligne')}${chip('fStatus', 'vendu', 'Vendu')}${DB.stock.some(x => x.ship === 'a') ? chip('fStatus', 'aexp', '📦 À expédier') : ''}${DB.stock.some(aRecevoir) ? chip('fStatus', 'arecevoir', '💶 À recevoir') : ''}${chip('fStatus', 'retourne', 'Retourné')}${DB.stock.some(x => x.status === 'retire') ? chip('fStatus', 'retire', '🚫 Retiré') : ''}
  </div>
  <div class="chips"><select id="fBrandSel" class="selchip"><option value="">Toutes les marques</option>${brands.map(b => `<option${fBrand === b ? ' selected' : ''}>${esc(b)}</option>`).join('')}</select>${names.length ? `<select id="fAccSel" class="selchip"><option value="">Tous les comptes</option>${names.map(n => `<option${fAcc === n ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>` : ''}<span class="chip ${GRP ? 'on' : ''}" data-grp="1">🗂️ Regroupé</span><span class="chip ${GRP ? '' : 'on'}" data-grp="0">Un par un</span><span class="chip ${VIT && !LIST ? 'on' : ''}" data-vit="1">🖼️ Vitrine</span><span class="chip ${LIST ? 'on' : ''}" data-list="1">📋 Liste</span></div>` + (list.length ? stockList(list, pcard) : '<div class="empty">Aucun article.<br>Appuie sur + pour en ajouter.</div>');
}
function chip(k, v, label) {
  const cur = k === 'fBrand' ? fBrand : fStatus;
  return `<span class="chip ${cur === v ? 'on' : ''}" data-k="${k}" data-v="${esc(v)}">${esc(label)}</span>`;
}

function vAchats() {
  const list = sortList(DB.achats.filter(a => (!q || hit(ordHay(a), q)) &&
    (!fAch || calcAchat(a).statut === fAch)), ACH_SORTS, SORT.achats);
  const paid = DB.achats.reduce((t, a) => t + num(a.paid), 0);
  const ref = DB.achats.reduce((t, a) => t + num(a.refunded), 0);
  const reste = DB.achats.reduce((t, a) => t + calcAchat(a).reste, 0), perdu = DB.achats.reduce((t, a) => t + (calcAchat(a).perdu || 0), 0);
  return alertsCard() + `<div class="tot" style="grid-template-columns:repeat(4,1fr)"><div><small>Payé</small><b>${eur(paid)}</b></div>
  <div><small>Remboursé</small><b class="pos">${eur(ref)}</b></div>
  <div><small>Reste</small><b class="${reste > 0 ? 'neg' : ''}">${eur(reste)}</b></div>
  <div><small>Perdu</small><b class="${perdu > 0 ? 'neg' : ''}">${eur(perdu)}</b></div></div>
  <div class="btns" style="margin:0 0 10px"><button class="b" data-a="mailOrder">📧 Coller un mail de commande</button></div>
  <div class="bar"><input id="q" type="search" placeholder="Rechercher : commande, site, article…" value="${esc(q)}"></div>
  ${sortBar('achats', ACH_SORTS)}
  <div class="chips">${['', 'À traiter', 'Remboursé partiellement', 'Remboursé', 'Non remboursable'].map(s =>
    `<span class="chip ${fAch === s ? 'on' : ''}" data-k="fAch" data-v="${s}">${s || 'Tous'}</span>`).join('')}</div>` +
    (list.length ? list.map(a => {
      const c = calcAchat(a);
      return `<div class="item ${c.cls}" data-id="${a.id}">
      <div class="row"><span class="t">${siteLogo(a.site)}${esc(a.site)}</span><b>${eur(num(a.paid))}</b></div>
      <div class="s">N° ${esc(a.num)} · ${dfr(a.date)}</div>${a.email ? `<div class="s">✉️ ${esc(a.email)}</div>` : ''}${retLine(a)}
      ${a.returned ? '<div class="s"><b>↩️ Retour effectué</b></div>' : ''}
      ${!isReceived(a) ? `<div class="row s"><span><b>🚚 En attente de livraison</b></span><button type="button" class="b recv" data-recv="${a.id}" style="flex:0 0 auto;padding:6px 14px">✅ Reçue</button></div>` : (a.receivedDate ? `<div class="s">✅ Reçue le ${dfr(a.receivedDate)}</div>` : '')}
      <div class="row s"><span>${c.statut}${c.type ? ' · ' + c.type : ''}${a.waiting ? ' · ⏳ solde attendu' : ''}</span>
      <span>Remb. ${eur(num(a.refunded))}${c.reste ? ` · reste <b>${eur(c.reste)}</b>` : ''}${c.perdu ? ` · perdu <b>${eur(c.perdu)}</b>` : ''}</span></div>
      ${num(a.paid) > 0 && (a.returned || num(a.refunded) > 0 || a.waiting) ? (r => `<div class="rbar"><i style="width:${r}%${r >= 100 ? ';background:var(--ok)' : ''}"></i></div>`)(Math.min(100, Math.round(num(a.refunded) / num(a.paid) * 100))) : ''}
      ${a.notes ? `<div class="s">📝 ${esc(a.notes)}</div>` : ''}${nArt(a.id)}${rentaLine(a)}</div>`;
    }).join('') : '<div class="empty">Aucune commande.<br>Appuie sur + pour en ajouter.</div>');
}

const nArt = id => { const L = DB.stock.filter(s => s.orderId === id), n = L.length, rt = L.filter(s => s.status === 'retourne').length; return n ? `<div class="s">👕 ${n} article${n > 1 ? 's' : ''} lié${n > 1 ? 's' : ''}${rt ? ` · ↩️ ${rt} retourné${rt > 1 ? 's' : ''}` : ''}</div>` : ''; };
function vData() {
  loadProfs();
  return themeCard() + accCard() + boxCard() + mailCard() + fondCard() + tplCard() + `<div class="card"><h3>ℹ️ Resell</h3><p>Version ${VERSION}${DESK ? ' · application de bureau' : ''}</p>${DESK ? '<div class="btns"><button class="b sec" id="updChk">Vérifier les mises à jour</button></div><div class="s" id="updMsg"></div>' : ''}</div>` + rappelsCard() + `<div class="card"><h3>👕 Stock</h3><p>${DB.stock.length} lignes. Colonnes : marque, type, modèle, prix achat, prix souhaité, prix vente, statut, date vente, quantité.</p>
  <div class="btns"><button class="b" data-a="imp" data-t="stock">Importer CSV</button><button class="b sec" data-a="exp" data-t="stock">Exporter</button></div></div>
  <div class="card"><h3>📦 Achats</h3><p>${DB.achats.length} commandes. Colonnes : n° commande, site, date, montant payé, retour, remboursé, solde attendu, notes.</p>
  <div class="btns"><button class="b" data-a="imp" data-t="achats">Importer CSV</button><button class="b sec" data-a="exp" data-t="achats">Exporter</button></div></div>
  <div class="card"><h3>📈 Bénéfice potentiel</h3><p>Taux de revente estimé : % du prix d’achat auquel tu comptes vendre. Le bénéfice potentiel = prix d’achat des articles en stock × ce taux.</p>
  <div class="g2"><input id="rate" type="number" inputmode="decimal" min="0" max="300" value="${RATE}"><button class="b" data-a="rate">Enregistrer</button></div>
  <div class="s" style="margin-top:8px">Moyenne réelle de tes ventes : ${(() => { const so = DB.stock.filter(x => x.status === 'vendu'), b = so.reduce((t, x) => t + num(x.buy) * (x.qty || 1), 0); return b > 0 ? Math.round(so.reduce((t, x) => t + num(x.real) * (x.qty || 1), 0) / b * 100) + ' %' : 'aucune vente'; })()}</div></div>
  ${cloudCard()}${installCard()}${bakCard()}<div class="card"><h3>💾 Sauvegarde complète</h3><p>${CLOUD && CSTATE.email ? 'Fichier de sauvegarde de toutes tes données.' : 'Les données restent uniquement sur cet appareil. Exporte régulièrement.'}</p>
  <div class="btns"><button class="b sec" data-a="bak">Sauvegarde JSON</button><button class="b sec" data-a="res">Restaurer JSON</button><button class="b sec" data-a="rst">Tout effacer</button></div></div>`;
}

// ---------- Événements ----------
function bind() {
  const qi = $('#q');
  if (qi) qi.oninput = e => { q = e.target.value; const p = e.target.selectionStart; render(); const n = $('#q'); n.focus(); n.setSelectionRange(p, p); };
  document.querySelectorAll('[data-sort]').forEach(el => el.onchange = () => { SORT[el.dataset.sort].k = el.value; localStorage.setItem('resell-sort', JSON.stringify(SORT)); render(); });
  document.querySelectorAll('[data-dir]').forEach(el => el.onclick = () => { const c = SORT[el.dataset.dir]; c.d = c.d === 'asc' ? 'desc' : 'asc'; localStorage.setItem('resell-sort', JSON.stringify(SORT)); render(); });
  document.querySelectorAll('.chip[data-k]').forEach(c => c.onclick = () => {
    const k = c.dataset.k, v = c.dataset.v;
    if (k === 'fBrand') fBrand = v; else if (k === 'fStatus') fStatus = v; else fAch = v; render();
  });
  /* .swatch : la page entière porte aussi data-acc (couleur choisie), sinon tout clic redessinait la page */
  document.querySelectorAll('.swatch[data-acc]').forEach(b => b.onclick = () => { localStorage.setItem('resell-acc', b.dataset.acc); applyTheme(); render(); });
  document.querySelectorAll('.chip[data-blogo]').forEach(c => c.onclick = () => { LOGOON = !LOGOON; localStorage.setItem('resell-logos', LOGOON ? '1' : '0'); render(); });
  document.querySelectorAll('.chip[data-mode]').forEach(c => c.onclick = () => { localStorage.setItem('resell-mode', c.dataset.mode); applyTheme(); render(); });
  document.querySelectorAll('details.grp').forEach(d => d.ontoggle = () => { d.open ? GOPEN.add(d.dataset.g) : GOPEN.delete(d.dataset.g); });
  const fbs = $('#fBrandSel'); if (fbs) fbs.onchange = () => { fBrand = fbs.value; render(); };
  const fas = $('#fAccSel'); if (fas) fas.onchange = () => { fAcc = fas.value; render(); };
  document.querySelectorAll('#app [data-rmacc]').forEach(b => b.onclick = e => { e.stopPropagation(); rmAcc(b.dataset.rmacc); render(); });
  document.querySelectorAll('[data-accren]').forEach(i => { i.onchange = () => renameAcc(i.dataset.accren, i.value); i.onkeydown = e => { if (e.key === 'Enter') i.blur(); }; });
  document.querySelectorAll('[data-accprof]').forEach(el => el.onchange = () => { const n = el.dataset.accprof; let a = ACCS.find(x => x.n === n); if (!a) ACCS.push(a = { n, p: '' }); a.p = el.value; saveAccs(); });
  document.querySelectorAll('[data-accdel]').forEach(b => b.onclick = () => { const n = b.dataset.accdel; if (!confirm('Supprimer le compte « ' + n + ' » ?\nIl est retiré des articles en vente ; les ventes passées gardent ce nom.')) return;
    ACCS = ACCS.filter(x => x.n !== n); saveAccs(); for (const k of Object.keys(MAILMAP)) if (MAILMAP[k] === n) delete MAILMAP[k]; saveMail(); for (const s of DB.stock) { if ((s.acc || []).includes(n)) { s.acc = s.acc.filter(x => x !== n); if (!s.acc.length) delete s.acc; } if ((s.toRemove || []).includes(n)) { s.toRemove = s.toRemove.filter(x => x !== n); if (!s.toRemove.length) delete s.toRemove; } } save(); render(); });
  const an = $('#accNew'); if (an) an.onkeydown = e => { if (e.key === 'Enter') action('accAdd'); };
  document.querySelectorAll('.chip[data-vit]').forEach(c => c.onclick = () => { VIT = LIST ? true : !VIT; LIST = false; localStorage.setItem('resell-vit', VIT ? '1' : '0'); localStorage.setItem('resell-list', '0'); ANIM = true; render(); });
  document.querySelectorAll('.chip[data-list]').forEach(c => c.onclick = () => { LIST = !LIST; localStorage.setItem('resell-list', LIST ? '1' : '0'); ANIM = true; render(); });
  document.querySelectorAll('[data-ls]').forEach(h => h.onclick = () => { const k = h.dataset.ls; LS = LS.k === k ? { k, d: -LS.d } : { k, d: 1 }; render(); });
  document.querySelectorAll('[data-lr]').forEach(r => r.onclick = () => { const id = r.dataset.lr; if (LOT) { const s = DB.stock.find(x => x.id === id); if (s && s.status === 'stock') { LOT.has(id) ? LOT.delete(id) : LOT.add(id); render(); } return; } ficheStock(id); });
  document.querySelectorAll('[data-gsf]').forEach(c => c.onclick = () => { const [f, a] = c.dataset.gsf.split('|'); dlg.close(); view = 'stock'; q = ''; fStatus = f; fAcc = a; fBrand = ''; ANIM = true; render(); window.scrollTo(0, 0); });
  document.querySelectorAll('.chip[data-grp]').forEach(c => c.onclick = () => { GRP = c.dataset.grp === '1'; localStorage.setItem('resell-grp', GRP ? '1' : '0'); render(); });
  document.querySelectorAll('.item').forEach(i => i.onclick = () => {
    if (view === 'stock' && LOT) { const s = DB.stock.find(x => x.id === i.dataset.id); if (s && s.status === 'stock') { LOT.has(s.id) ? LOT.delete(s.id) : LOT.add(s.id); render(); } return; }
    if (i._sw) return;
    view === 'stock' ? ficheStock(i.dataset.id) : formAchat(i.dataset.id);
  });
  if (view === 'stock' && !LOT && matchMedia('(pointer:coarse)').matches) document.querySelectorAll('.pgrid .item.pc').forEach(swipeable);
  if (dlg.open && dlg.classList.contains('fdlg') && CURF) markCur(CURF);
  document.querySelectorAll('[data-lot]').forEach(b => b.onclick = () => lotAction(b.dataset.lot));
  document.querySelectorAll('[data-recv]').forEach(b => b.onclick = e => { e.stopPropagation(); setReceived(b.dataset.recv, true); save(); render(); });
  document.querySelectorAll('[data-a]').forEach(b => b.onclick = () => action(b.dataset.a, b.dataset.t));
  const cp = $('#cPass'); if (cp) cp.onkeydown = e => { if (e.key === 'Enter') action('cin'); };
  document.querySelectorAll('[data-year]').forEach(c => c.onclick = () => { vYear = c.dataset.year; render(); });
  document.querySelectorAll('[data-qr]').forEach(c => c.onclick = () => { QR = c.dataset.qr; render(); });
  document.querySelectorAll('[data-fr]').forEach(c => c.onclick = () => formFrais(c.dataset.fr));
  document.querySelectorAll('[data-msug]').forEach(b => b.onclick = e => { e.stopPropagation(); mailApply(b.dataset.msug); });
  document.querySelectorAll('[data-mdel]').forEach(b => b.onclick = e => { e.stopPropagation(); sugDel(b.dataset.mdel); save(); render(); });
  document.querySelectorAll('[data-accmail]').forEach(el => el.onchange = () => { const n = el.dataset.accmail, a = el.value.trim().toLowerCase(); for (const k of Object.keys(MAILMAP)) if (MAILMAP[k] === n) delete MAILMAP[k]; if (a) { if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a)) return alert('Adresse e-mail invalide.'); MAILMAP[a] = n; if (!MAILADDR.includes(a)) MAILADDR.push(a); } saveMail(); el.style.outline = '2px solid var(--ok)'; setTimeout(() => el.style.outline = '', 1200); });
  document.querySelectorAll('[data-mmap]').forEach(el => el.onchange = () => { if (el.value) MAILMAP[el.dataset.mmap] = el.value; else delete MAILMAP[el.dataset.mmap]; saveMail(); });
  document.querySelectorAll('[data-tpl]').forEach(c => c.onclick = () => formTpl(c.dataset.tpl));
  document.querySelectorAll('[data-lbl]').forEach(b => b.onclick = e => { e.stopPropagation(); const s = DB.stock.find(x => x.id === b.dataset.lbl); if (s) lbOpen(s); });
  document.querySelectorAll('[data-ship]').forEach(b => b.onclick = e => { e.stopPropagation(); const ids = b.dataset.ship.split(','), L = DB.stock.filter(x => ids.includes(x.id)); if (L.length) { buzz(20); L.forEach(s => { s.ship = 'e'; s.shipDate = today(); lotSync(s); }); save(); render(); } });
  document.querySelectorAll('[data-drop]').forEach(b => b.onclick = e => { e.stopPropagation(); const [id, to] = b.dataset.drop.split('|'), s = DB.stock.find(x => x.id === id); if (s) { s.expected = +to; notePrice(s, +to); s.lastDrop = today(); save(); render(); } });
  document.querySelectorAll('[data-oa]').forEach(b => b.onclick = () => formAchat(b.dataset.oa));
  if ($('#goalF')) { // objectif : enregistré à chaque frappe, barres mises à jour en quittant la case, avec Entrée ou OK
    const keep = () => { GOAL = { ben: Math.max(0, r2(num($('#gBen').value))), n: Math.max(0, Math.round(num($('#gN').value))) }; localStorage.setItem('resell-goal', JSON.stringify(GOAL)); $('#goalMsg').textContent = GOAL.ben || GOAL.n ? '✓ Objectif enregistré' : ''; };
    ['#gBen', '#gN'].forEach(id => { const el = $(id); el.oninput = keep; el.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); keep(); render(); } }; });
    $('#goalOk').onclick = () => { keep(); render(); };
  }
  document.querySelectorAll('[data-os]').forEach(b => b.onclick = () => ficheStock(b.dataset.os));
  document.querySelectorAll('[data-go-dort]').forEach(b => b.onclick = () => { view = 'stock'; fStatus = 'dort'; render(); window.scrollTo(0, 0); });
  document.querySelectorAll('[data-mute]').forEach(b => b.onclick = e => { e.stopPropagation(); const [id, k] = b.dataset.mute.split('|'), a = DB.achats.find(x => x.id === id); if (a) { a.mute = Object.assign({}, a.mute, { [k]: true }); save(); render(); } });
}
document.querySelectorAll('nav button').forEach(b => b.onclick = () => { if (dlg.open) dlg.close(); view = b.dataset.v; q = ''; ANIM = true; render(); window.scrollTo(0, 0); });
$('#fab').onclick = () => view === 'stock' ? formStock() : view === 'achats' ? formAchat() : formExpress();
$('#gs').onclick = () => globalSearch();
$('#nt').onclick = () => showNotifs();
$('#ver').textContent = 'v' + VERSION;
document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'f') && (!dlg.open || dlg.classList.contains('side'))) { e.preventDefault(); globalSearch(); } if (e.key === 'Escape' && dlg.open && dlg.classList.contains('side')) dlg.close();
  if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && dlg.open && dlg.classList.contains('fdlg') && CURF && !/INPUT|TEXTAREA|SELECT/.test((document.activeElement || {}).tagName || '') && !document.querySelector('.phbig')) { e.preventDefault(); ficheStep(CURF, e.key === 'ArrowRight' ? 1 : -1); } });

// ---------- Formulaires ----------
const dlg = $('#dlg');
function formStock(id) {
  const s = DB.stock.find(x => x.id === id) || { status: 'stock', qty: 1 }, NAMES = accNames();
  const NEW = !s.id;
  dlg.innerHTML = `<form method="dialog" id="f"><h3 style="margin:0">${id ? 'Modifier' : 'Nouvel'} article</h3>
  <div class="g2"><div><label>Marque</label><input name="brand" list="bl" required value="${esc(s.brand)}"><datalist id="bl">${['AYBL', 'ON', 'ALO YOGA', 'GYMSHARK', 'TEVEO'].map(b => `<option>${b}`).join('')}</datalist></div>
  <div><label>Type</label><input name="type" placeholder="short, bra, leggings…" value="${esc(s.type)}"></div></div>
  <div class="g2"><div><label>Couleur / modèle</label><input name="model" value="${esc(s.model)}"></div><div><label>Taille</label><input name="size" placeholder="S, M, 38…" value="${esc(s.size)}"></div></div>
  <label>Photos</label>${retSw()}<div class="phgal" id="phg"></div><div class="btns" style="margin-top:6px"><button type="button" class="b sec" id="phAdd">📷 Ajouter des photos</button><button type="button" class="b sec" id="phEmb">✨ Embellir</button></div><input type="file" id="ph" accept="image/*" multiple hidden>
  <div class="g2"><div><label>Prix d'achat €</label><input name="buy" inputmode="decimal" value="${s.buy ?? ''}"></div>
  <div><label>Prix espéré €</label><input name="expected" inputmode="decimal" value="${s.expected ?? ''}"></div>
  <div><label>Prix de vente réel €</label><input name="real" inputmode="decimal" value="${s.real ?? ''}"></div>
  <div><label>Quantité</label><input name="qty" type="number" min="1" value="${s.qty || 1}"></div>
  <div><label>Statut</label><select name="status"><option value="attente" ${s.status === 'attente' ? 'selected' : ''}>En attente de livraison</option><option value="stock" ${s.status === 'stock' ? 'selected' : ''}>En stock</option><option value="vendu" ${s.status === 'vendu' ? 'selected' : ''}>Vendu</option><option value="retourne" ${s.status === 'retourne' ? 'selected' : ''}>Retourné</option><option value="retire" ${s.status === 'retire' ? 'selected' : ''}>Retiré du stock (sans vente)</option></select></div>
  <div><label>Date de vente</label><input name="soldDate" type="date" value="${s.soldDate || ''}"></div></div>
  ${s.status !== 'vendu' && s.status !== 'retourne' && s.status !== 'retire' ? (NAMES.length ? `<label>🟢 En ligne sur${s.online ? ' (depuis le ' + dfr(s.online) + ')' : ''}</label><div class="chips accs">${NAMES.map(n => `<label class="chip acck"><input type="checkbox" name="acc" value="${esc(n)}" ${(s.acc || []).includes(n) ? 'checked' : ''}>${accDot(n)}${esc(n)}</label>`).join('')}</div>` : `<label class="chk"><input type="checkbox" name="online" id="onl" ${s.online ? 'checked' : ''}> 🟢 En ligne sur Vinted${s.online ? ' depuis le ' + dfr(s.online) : ''}</label>`) : ''}
  ${NAMES.length ? `<div id="soldBox"><label>Vendu sur</label><select name="soldAcc"><option value="">—</option>${NAMES.concat(s.soldAcc && !NAMES.includes(s.soldAcc) ? [s.soldAcc] : []).map(n => `<option ${(s.soldAcc || ((s.acc || []).length === 1 ? s.acc[0] : '')) === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>` : ''}
  ${(s.toRemove || []).length ? `<div class="auto">⚠️ Encore en ligne sur : <b>${esc(s.toRemove.join(', '))}</b><div class="btns" style="margin-top:6px">${s.toRemove.map(n => `<button type="button" class="b sec" data-rmacc="${s.id}|${esc(n)}">✓ Retiré de ${esc(n)}</button>`).join('')}</div></div>` : ''}
  <label>Commande d'origine</label><select name="orderId"><option value="">— aucune —</option>${DB.achats.slice().sort((x, y) => (y.date || '').localeCompare(x.date || '')).map(o => `<option value="${o.id}" ${o.id === s.orderId ? 'selected' : ''}>${esc(o.site)} · ${dfr(o.date)}${o.num ? ' · ' + esc(o.num) : ''} · ${eur(num(o.paid))}</option>`).join('')}</select>
  ${(s.prices || []).length > 1 ? `<div class="s" style="margin-top:6px">💸 ${s.prices.map(x => eur(x.p) + ' <span class="mut">(' + dfr(x.d) + ')</span>').join(' → ')}</div>` : ''}
  <div class="auto" id="auto"></div>
  <div class="btns">${id ? '<button type="button" class="b del" id="del">Suppr.</button>' : ''}<button type="button" class="b sec" id="cx">Annuler</button><button class="b">OK</button></div>
  ${id && s.status === 'stock' ? '<div class="btns"><button type="button" class="b sec" id="ret">↩️ Marquer retourné</button></div>' : ''}
  ${id && (s.status === 'stock' || s.status === 'attente') ? '<div class="btns"><button type="button" class="b sec" id="retire">🚫 Retirer du stock (sans vente)</button></div>' : ''}
  ${id && s.status !== 'vendu' && s.qty > 1 ? '<div class="btns"><button type="button" class="b sec" id="sell1">Vendre 1 exemplaire</button></div>' : ''}
  ${s.status !== 'vendu' && s.status !== 'retourne' && s.status !== 'retire' ? `<div class="btns"><button type="button" class="b sec" id="annBtn">📝 Annonce Vinted</button></div>
  <div id="annBox" class="auto" hidden><label style="margin-top:0">État</label><select name="etat" id="annEtat">${ETATS.map(e => `<option ${(s.etat || ETATS[0]) === e ? 'selected' : ''}>${e}</option>`).join('')}</select>
  <label>Titre</label><div class="cp"><input id="annT"><button type="button" class="b sec" data-copy="annT">Copier</button></div>
  <label>Description</label><textarea id="annD" rows="9"></textarea><div class="btns" style="margin-top:6px"><button type="button" class="b sec" data-copy="annD">Copier la description</button></div>
  <div class="s" style="margin-top:8px">Prix conseillé : <b id="annP" style="color:var(--acc2)"></b></div>
  ${retSw('rs2')}<div class="btns" style="margin-top:8px">${NAMES.length ? `<select id="shAcc" style="flex:1;width:auto">${NAMES.map(n => `<option ${((s.acc || []).length ? NAMES.find(x => !s.acc.includes(x)) || s.acc[0] : NAMES[0]) === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>` : ''}<button type="button" class="b" id="shBtn" style="flex:2">📤 Partager vers Vinted</button></div><div class="s" id="shMsg"></div>
  ${NAMES.length ? '<div class="btns" style="margin-top:8px"><button type="button" class="b sec" id="annPost">✅ Postée sur ce compte : marquer en ligne</button></div>' : s.online ? '' : '<div class="btns" style="margin-top:8px"><button type="button" class="b" id="annPost">✅ Annonce postée : marquer en ligne</button></div>'}</div>` : `<input type="hidden" name="etat" value="${esc(s.etat || '')}">`}</form>`;
  const f = $('#f');
  let photos = photosOf(s), RV = null; const PH0 = photos.slice(), PW = phWait(f);
  const drawRv = v => { f.querySelectorAll('.rsw').forEach(x => x.hidden = !retOf(s)); if (retOf(s)) RV = retBind(f, () => retPhotos(s), () => drawPh(), v); };
  const drawPh = () => {
    if (RV && RV.v === 'ret' && RV.d) { $('#phg').innerHTML = RV.d.map((p, i) => `<div class="ph"><img src="${p}" alt="" data-big="${i}"></div>`).join(''); $('#phAdd').hidden = $('#phEmb').hidden = true; $('#phg').querySelectorAll('[data-big]').forEach(im => im.onclick = () => bigPhoto(RV.d, +im.dataset.big)); return; }
    $('#phg').innerHTML = photos.map((p, i) => `<div class="ph${i ? '' : ' main'}"><img src="${p}" alt="" data-big="${i}">${i ? `<button type="button" class="phb phm" data-main="${i}" title="Photo principale">★</button>` : ''}<button type="button" class="phb phr" data-rot="${i}" title="Tourner">⟳</button><button type="button" class="phb" data-rm="${i}" title="Retirer">✕</button></div>`).join('');
    $('#phAdd').hidden = photos.length >= MAXPH; $('#phEmb').hidden = !photos.length;
    $('#phg').querySelectorAll('[data-rm]').forEach(b => b.onclick = () => { photos.splice(+b.dataset.rm, 1); drawPh(); });
    $('#phg').querySelectorAll('[data-main]').forEach(b => b.onclick = () => { photos.unshift(photos.splice(+b.dataset.main, 1)[0]); drawPh(); });
    $('#phg').querySelectorAll('[data-rot]').forEach(b => b.onclick = () => PW.run(async () => { const i = +b.dataset.rot; photos[i] = await rotatePhoto(photos[i]); await fitPhotos(photos); drawPh(); }, 1));
    $('#phg').querySelectorAll('[data-big]').forEach(im => im.onclick = () => bigPhoto(photos, +im.dataset.big));
  };
  const takePh = files => PW.run(async tell => {
    let k = 0;
    for (const file of files) {
      tell(++k);
      if (!file || !/^image\//.test(file.type)) continue;
      if (photos.length >= MAXPH) { alert(MAXPH + ' photos maximum.'); break; }
      try { photos.push(await readPhoto(file)); } catch (e) { alert('Image illisible.'); }
    }
    await fitPhotos(photos); drawPh();
  }, files.length);
  drawPh(); drawRv('ori');
  $('#phAdd').onclick = () => $('#ph').click();
  $('#phEmb').onclick = () => { const d = { ...Object.fromEntries(new FormData(f)), code: s.code }; if (retOf(s) && !confirm('Remplacer les photos retouchées de cet article ?')) return; s.id = s.id || uid(); hdList(photos.slice()).then(H => embBox(H, annonce(d, d.etat || ETATS[0], 0).titre || 'article', s.id, async (L, fl) => { await retSave(s, L, fl); drawRv('ret'); })).catch(e => toast('Impossible : ' + e.message)); };
  $('#ph').onchange = e => { takePh([...e.target.files]); e.target.value = ''; };
  f.addEventListener('paste', e => { const it = [...((e.clipboardData || {}).items || [])].filter(x => x.type.startsWith('image/')); if (it.length) { e.preventDefault(); takePh(it.map(x => x.getAsFile())); } });
  const upd = () => { const d = new FormData(f); const p = d.get('status') === 'vendu' ? num(d.get('real')) * (+d.get('qty') || 1) : null;
    $('#auto').innerHTML = p === null ? `Bénéfice : — (non vendu)${num(d.get('buy')) > 0 ? ` · selon tes ventes (${(r => r === null ? RATE : r)(brandRate((d.get('brand') || '').trim().toUpperCase()))} %) : ${eur(num(d.get('buy')) * ((r => r === null ? RATE : r)(brandRate((d.get('brand') || '').trim().toUpperCase()))) / 100)} · prix conseillé : <b style="color:var(--acc2)">${eur(Math.max(num(d.get('expected')), num(d.get('buy')) * ((r => r === null ? RATE : r)(brandRate((d.get('brand') || '').trim().toUpperCase()))) / 100))}</b>` : ''}` : `Bénéfice : <b class="${p < 0 ? 'neg' : 'pos'}">${eur(p)}</b>` + (num(d.get('buy')) > 0 ? ` · vendu à <b>${Math.round(num(d.get('real')) / num(d.get('buy')) * 100)} %</b> du prix d’achat` : ''); };
  f.oninput = upd; upd();
  const annFill = () => { const d = { ...Object.fromEntries(new FormData(f)), code: s.code }, dr = baisse(s), a = annonce(d, d.etat || ETATS[0], dr); $('#annT').value = a.titre; $('#annD').value = a.desc; $('#annP').textContent = eur(a.prix) + (dr ? ` (−${dr} % : ${ageDays(s)} j en stock, sans baisse ${eur(a.base)})` : ''); };
  if ($('#annPost')) $('#annPost').onclick = () => { const pr = Math.ceil(prixFinal(s)); if (pr > 0 && num(f.elements.expected.value) !== pr && (!num(f.elements.expected.value) || baisse(s))) f.elements.expected.value = pr; if (NAMES.length) { const c = [...f.querySelectorAll('input[name=acc]')].find(x => x.value === $('#shAcc').value); if (c) c.checked = true; } else $('#onl').checked = true; f.requestSubmit(); };
  if ($('#shBtn')) $('#shBtn').onclick = async () => { const b = $('#shBtn'); annFill(); b.disabled = true; $('#shMsg').textContent = '…';
    try { $('#shMsg').textContent = await (async () => { const R = RV && retOf(s) ? await RV.get() : null; return shareListing(R || photos.slice(), $('#annT').value, $('#annD').value, NAMES.length ? $('#shAcc').value : '', R && { f: s.ret.f, id: s.id }); })(); } catch (e) { $('#shMsg').textContent = 'Partage impossible : ' + e.message; } b.disabled = false; };
  const soldVis = () => { const sb = $('#soldBox'); if (sb) sb.hidden = !(f.elements.status.value === 'vendu' || (s.qty > 1 && s.status !== 'vendu')); };
  f.addEventListener('change', soldVis); soldVis();
  f.querySelectorAll('[data-rmacc]').forEach(b => b.onclick = () => { rmAcc(b.dataset.rmacc); b.disabled = true; b.textContent = 'Retiré ✓'; });
  if ($('#annBtn')) { $('#annBtn').onclick = () => { const b = $('#annBox'); b.hidden = !b.hidden; if (!b.hidden) { if (RV && retOf(s)) RV.go(retDef(s) === 'ret' && photos.every(p => PH0.includes(p)) ? 'ret' : 'ori', true); annFill(); b.scrollIntoView({ block: 'nearest' }); } }; $('#annEtat').onchange = annFill; }
  f.querySelectorAll('[data-copy]').forEach(b => b.onclick = () => { const v = $('#' + b.dataset.copy).value, t = b.textContent; navigator.clipboard.writeText(v).then(() => { b.textContent = 'Copié ✓'; setTimeout(() => b.textContent = t, 1500); }, () => alert('Copie impossible : sélectionne le texte et fais Ctrl+C.')); });
  f.onsubmit = () => {
    if (PW.later(() => f.requestSubmit())) return false;
    const d = Object.fromEntries(new FormData(f));
    const o = { ...s, online: d.online === 'on' ? (s.online || today()) : '', size: (d.size || '').trim(), etat: d.etat || s.etat || '', photo: photos[0] || '', photos: photos.length > 1 ? photos.slice() : undefined, added: s.added || today(), id: s.id || uid(), orderId: d.orderId, brand: d.brand.trim().toUpperCase(), type: d.type, model: d.model, buy: num(d.buy), expected: num(d.expected), real: num(d.real), qty: Math.max(1, +d.qty || 1), status: d.status, soldDate: d.soldDate };
    if (!o.photos) delete o.photos;
    o.hk = hdStamp(photos); if (!o.hk) delete o.hk;
    if (retOf(o) && photos.some(p => !PH0.includes(p))) o.ret = { ...o.ret, o: 1 }; // nouvelles photos : les retouchées ne sont plus à jour
    if (NEW && (o.status === 'stock' || o.status === 'attente')) giveCode(o);
    if (NAMES.length) {
      if (f.querySelector('input[name=acc]')) { o.acc = new FormData(f).getAll('acc'); o.online = o.acc.length ? (s.online || today()) : ''; }
      o.soldAcc = o.status === 'vendu' ? (d.soldAcc || '') : '';
      if (o.status === 'vendu' && s.status !== 'vendu' && !o.soldAcc && (o.acc || []).length > 1) { alert('Choisis le compte Vinted où il a été vendu.'); f.elements.soldAcc.focus(); return false; }
      if (!o.soldAcc) delete o.soldAcc;
      if (o.status !== 'stock' && o.status !== 'attente' && (o.acc || []).length) closeListing(o, o.soldAcc);
      if (!(o.acc || []).length) delete o.acc;
    }
    if (o.status === 'vendu' && !o.soldDate) o.soldDate = new Date().toISOString().slice(0, 10);
    if (o.status === 'vendu' && s.status !== 'vendu') markSold(o);
    if (o.status !== 'vendu') { delete o.ship; delete o.lb; }
    notePrice(o, o.expected);
    o.removedDate = o.status === 'retire' ? (s.removedDate || today()) : '';
    if (o.status === 'retire') o.online = '';
    upsert(DB.stock, o); save(); render();
  };
  $('#cx').onclick = () => dlg.close();
  if (id) $('#del').onclick = () => { if (confirm('Supprimer cet article ?')) { DB.stock = DB.stock.filter(x => x.id !== id); save(); dlg.close(); render(); } };
  const rb = $('#ret');
  if (rb) rb.onclick = () => {
    s.status = 'retourne'; closeListing(s, ''); if (!(s.acc || []).length) delete s.acc; const o = DB.achats.find(x => x.id === s.orderId); if (o) { o.returned = true; o.returnedDate = o.returnedDate || today(); }
    save(); dlg.close(); render();
  };
  const rt = $('#retire');
  if (rt) rt.onclick = () => {
    if (!confirm('Retirer « ' + artName(s) + ' » du stock ?\nIl ne compte plus dans le stock ni dans les ventes. Tu pourras le remettre en stock avec le champ Statut.')) return;
    s.status = 'retire'; s.removedDate = today(); s.online = ''; closeListing(s, ''); delete s.acc; save(); dlg.close(); render();
  };
  const s1 = $('#sell1');
  if (s1) s1.onclick = () => {
    const price = prompt('Prix de vente réel (€) pour 1 exemplaire :', s.expected || ''); if (price === null) return;
    const sa = NAMES.length ? f.elements.soldAcc.value : '', c = { ...s, id: uid(), qty: 1, status: 'vendu', real: num(price), soldDate: new Date().toISOString().slice(0, 10) }; delete c.acc; delete c.toRemove; if (sa) c.soldAcc = sa; else delete c.soldAcc;
    markSold(c); s.qty--; DB.stock.push(c); if (!(s.acc || []).length) s.online = '';
    save(); dlg.close(); render();
  };
  openPanel();
}

function formAchat(id, mail) {
  const a = DB.achats.find(x => x.id === id) || { date: new Date().toISOString().slice(0, 10), received: false };
  dlg.innerHTML = `<form method="dialog" id="f"><h3 style="margin:0">${id ? 'Modifier' : 'Nouvelle'} commande</h3>
  ${id ? '' : `<button type="button" class="b sec" id="mailBtn" style="width:100%;margin-top:10px">📋 Remplir depuis le mail de commande</button><div id="mailBox" class="auto" hidden><textarea id="mailTxt" rows="7" placeholder="Ouvre le mail de confirmation, Ctrl+A, Ctrl+C, puis colle ici (Ctrl+V)"></textarea><div class="btns" style="margin-top:8px"><button type="button" class="b" id="mailGo">Remplir la commande</button></div><div class="s" id="mailMsg"></div></div>`}
  <div class="g2"><div><label>Site marchand</label><input name="site" list="sl" required value="${esc(a.site)}"><datalist id="sl">${[...new Set(DB.achats.map(x => x.site))].map(b => `<option>${esc(b)}`).join('')}</datalist></div>
  <div><label>N° de commande</label><input name="num" value="${esc(a.num)}"></div>
  <div><label>Date d'achat</label><input name="date" type="date" value="${a.date || ''}"></div>
  <div><label>Montant payé €</label><input name="paid" inputmode="decimal" required value="${a.paid ?? ''}"></div></div>
  <label>Adresse e-mail de la commande</label><input name="email" type="email" list="ml" autocomplete="off" value="${esc(a.email || '')}"><datalist id="ml">${[...new Set(DB.achats.map(x => x.email).filter(Boolean))].map(m => `<option>${esc(m)}`).join('')}</datalist>
  <label>Retour possible jusqu’au</label><input name="returnBy" type="date" value="${a.returnBy || ''}"><div class="s">Vide : ${RETDAYS} jours après l’achat${a.date && !a.returnBy ? ' (' + dfr(returnBy({ date: a.date })) + ')' : ''}</div>
  <label class="chk"><input type="checkbox" name="received" ${isReceived(a) ? 'checked' : ''}> ✅ Commande reçue (les articles passent en stock)</label>
  <label class="chk"><input type="checkbox" name="returned" ${a.returned ? 'checked' : ''}> Retour effectué</label>
  <div class="g2"><div><label>Montant remboursé €</label><input name="refunded" inputmode="decimal" value="${a.refunded ?? ''}"></div>
  <label class="chk"><input type="checkbox" name="waiting" ${a.waiting ? 'checked' : ''}> Solde attendu</label></div>
  <label class="chk"><input type="checkbox" name="lost" ${a.lost ? 'checked' : ''}> Ne sera jamais remboursé</label>
  <label>Notes</label><textarea name="notes" rows="2">${esc(a.notes)}</textarea>
  ${id ? articlesHtml(id) : ''}
  <div id="newArts"></div><button type="button" class="b sec" id="addArt" style="width:100%;margin-top:8px">+ Ajouter un article</button>
  <div class="auto" id="auto"></div>
  <div class="btns">${id ? '<button type="button" class="b del" id="del">Suppr.</button>' : ''}<button type="button" class="b sec" id="cx">Annuler</button><button class="b">OK</button></div></form>`;
  const f = $('#f');
  const read = () => { const d = new FormData(f); return { paid: num(d.get('paid')), refunded: num(d.get('refunded')), returned: d.get('returned') === 'on', lost: d.get('lost') === 'on', waiting: d.get('waiting') === 'on' }; };
  const upd = () => { const c = calcAchat(read()); $('#auto').innerHTML = `Type : <b>${c.type}</b> · Reste : <b>${eur(c.reste)}</b> · Statut : <b>${c.statut}</b>`; };
  f.oninput = upd; upd();
  const lastMail = site => { const o = DB.achats.filter(x => x.email && fold(x.site || '') === fold(site || '')).sort((x, y) => (y.date || '').localeCompare(x.date || ''))[0]; return o ? o.email : ''; };
  if (!id) f.elements.site.addEventListener('change', () => { if (!f.elements.email.value) f.elements.email.value = lastMail(f.elements.site.value.trim()); });
  f.onsubmit = () => {
    const d = new FormData(f);
    const oid = a.id || uid(), rec = d.get('received') === 'on'; addArts(d, oid, rec); upsert(DB.achats, { ...a, returnBy: d.get('returnBy') || '', returnedDate: d.get('returned') === 'on' ? (a.returnedDate || today()) : '', received: rec, receivedDate: a.receivedDate || '', id: oid, site: d.get('site').trim(), num: d.get('num'), email: (d.get('email') || '').trim(), date: d.get('date'), paid: num(d.get('paid')), returned: d.get('returned') === 'on', refunded: num(d.get('refunded')), waiting: d.get('waiting') === 'on', lost: d.get('lost') === 'on', notes: d.get('notes') });
    if (rec !== isReceived(a) || !a.id) setReceived(oid, rec);
    save(); render();
  };
  const ra = $('#retAll');
  if (ra) ra.onclick = () => {
    DB.stock.forEach(x => { if (x.orderId === id && (x.status === 'stock' || x.status === 'attente')) x.status = 'retourne'; });
    a.returned = true; a.returnedDate = a.returnedDate || today(); save(); formAchat(id); render();
  };
  const addRow = (v = {}) => {
    const div = document.createElement('div'); div.className = 'auto';
    const site = (f.elements.site.value || '').trim().toUpperCase();
    div.innerHTML = `<div class="g2"><input name="ab" placeholder="Marque" value="${esc(site)}"><input name="at" placeholder="Type (short, bra…)"></div>
    <div class="g2" style="margin-top:8px"><input name="am" placeholder="Couleur / modèle"><input name="as" placeholder="Taille"></div><div class="g2" style="margin-top:8px"><input name="ap" inputmode="decimal" placeholder="Prix d'achat €"><button type="button" class="b del">Retirer</button></div>`;
    div.querySelector('button').onclick = () => div.remove();
    for (const [k, n] of [['brand', 'ab'], ['type', 'at'], ['model', 'am'], ['size', 'as'], ['price', 'ap']]) if (v[k] !== undefined && v[k] !== '') div.querySelector(`[name=${n}]`).value = v[k];
    $('#newArts').appendChild(div); if (!v.model) div.querySelector('[name=at]').focus();
  };
  $('#addArt').onclick = () => addRow();
  if ($('#mailBtn')) {
    $('#mailBtn').onclick = () => { const b = $('#mailBox'); b.hidden = !b.hidden; if (!b.hidden) $('#mailTxt').focus(); };
    $('#mailTxt').addEventListener('paste', () => setTimeout(() => $('#mailGo').click(), 30));
    $('#mailGo').onclick = () => {
      const r = parseMail($('#mailTxt').value), el = f.elements, done = [];
      const dup = r.num && DB.achats.find(o => fold(o.num).replace(/[^a-z0-9]/g, '') === fold(r.num).replace(/[^a-z0-9]/g, ''));
      if (dup && confirm('La commande ' + r.num + ' (' + dup.site + ', ' + dfr(dup.date) + ') existe déjà.\nL’ouvrir au lieu d’en créer une nouvelle ?')) return formAchat(dup.id);
      if (r.site && !el.site.value) { el.site.value = r.site; done.push('site'); }
      if (r.num) { el.num.value = r.num; done.push('n° de commande'); }
      if (r.email) { el.email.value = r.email; done.push('e-mail'); } else if (!el.email.value && el.site.value) el.email.value = lastMail(el.site.value.trim());
      if (r.date) { el.date.value = r.date; done.push('date'); }
      if (r.total) { el.paid.value = String(r.total).replace('.', ','); done.push('montant'); }
      r.items.forEach(it => { for (let k = 0; k < (it.qty || 1); k++) addRow(it); });
      if (r.items.length) done.push(r.items.reduce((t, x) => t + (x.qty || 1), 0) + ' article(s)');
      $('#mailMsg').textContent = done.length ? 'Rempli : ' + done.join(', ') + '. Vérifie avant de cliquer OK.' : 'Rien reconnu dans ce texte : remplis à la main.';
      if (done.length) $('#mailBox').hidden = true, f.oninput();
    };
  }
  if (mail && $('#mailBtn')) {
    $('#mailBox').hidden = false; $('#mailTxt').focus();
    if (navigator.clipboard && navigator.clipboard.readText) navigator.clipboard.readText().then(t => { if (t && t.trim().length > 60 && !$('#mailTxt').value) { $('#mailTxt').value = t; $('#mailGo').click(); } }, () => {});
  }
  $('#cx').onclick = () => dlg.close();
  if (id) $('#del').onclick = () => { if (confirm('Supprimer cette commande ?')) { DB.achats = DB.achats.filter(x => x.id !== id); save(); dlg.close(); render(); } };
  openPanel();
}
function addArts(d, oid, received) {
  const ab = d.getAll('ab'), at = d.getAll('at'), am = d.getAll('am'), ap = d.getAll('ap'), as = d.getAll('as');
  ab.forEach((_, i) => {
    if (!(at[i] || am[i] || ap[i])) return;
    DB.stock.unshift(giveCode({ id: uid(), orderId: oid, brand: (ab[i] || '').trim().toUpperCase(), type: at[i] || '', model: am[i] || '', buy: num(ap[i]), expected: 0, real: 0, qty: 1, status: received ? 'stock' : 'attente', soldDate: '', size: (as[i] || '').trim(), added: today() }));
  });
}
function setReceived(oid, received) {
  const o = DB.achats.find(x => x.id === oid); if (o) { o.received = received; o.receivedDate = received ? (o.receivedDate || new Date().toISOString().slice(0, 10)) : ''; }
  DB.stock.forEach(x => { if (x.orderId !== oid) return; if (received && x.status === 'attente') x.status = 'stock'; if (!received && x.status === 'stock') x.status = 'attente'; });
}
const isReceived = a => a.received !== false; /* anciennes commandes : déjà reçues */
const artName = s => { const t = (s.type || '').trim(), m = (s.model || '').trim(); return m.toLowerCase().startsWith(t.toLowerCase()) ? m : (t + ' ' + m).trim(); };
function articlesHtml(oid) {
  const L = DB.stock.filter(s => s.orderId === oid);
  if (!L.length) return '<div class="auto">Aucun article lié. Ajoute-en depuis l’onglet Stock (champ « Commande d’origine »).</div>';
  const vendus = L.filter(s => s.status === 'vendu').length, ret = L.filter(s => s.status === 'retourne').length;
  return `<div class="auto"><b>Articles (${L.length}) · ${vendus} vendu${vendus > 1 ? 's' : ''} · ${ret} retourné${ret > 1 ? 's' : ''}</b>` +
    L.map(s => `<div class="row s"><span>${s.status === 'vendu' ? '✅' : s.status === 'retourne' ? '↩️ retourné –' : s.status === 'retire' ? '🚫 retiré –' : s.status === 'attente' ? '🚚 en attente –' : '📦'} ${esc(artName(s))}</span><span>${eur(num(s.buy))}${s.status === 'stock' ? ` → <b style="color:var(--acc2)">${eur(prixConseille(s))}</b>` : ''}</span></div>`).join('') +
    (L.some(s => s.status === 'stock' || s.status === 'attente') ? '<button type="button" class="b sec" id="retAll" style="width:100%;margin-top:8px">↩️ Marquer tous les articles retournés</button>' : '') + '</div>';
}
function upsert(arr, o) { const i = arr.findIndex(x => x.id === o.id); if (i >= 0) arr[i] = o; else arr.unshift(o); }

// ---------- CSV ----------
function parseCSV(text) {
  text = text.replace(/^﻿/, '');
  const first = text.split(/\r?\n/)[0] || '';
  const sep = [';', '\t', ','].map(c => [c, first.split(c).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = []; let row = [], cur = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else inQ = false; } else cur += c; }
    else if (c === '"') inQ = true;
    else if (c === sep) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim()));
}
const norm = s => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
function colIdx(head, names) { const h = head.map(norm); for (const n of names) { const i = h.findIndex(x => x.includes(n)); if (i >= 0) return i; } return -1; }
function toISO(v) {
  v = (v || '').trim(); if (!v) return '';
  let m = v.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})$/);
  if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`; }
  m = v.match(/^\d{4}-\d{2}-\d{2}/); return m ? m[0] : '';
}
const yes = v => /^(oui|o|yes|y|true|1|x|vrai|✓|✔)$/i.test((v || '').trim());
const hn0 = (h, names) => { const n = h.map(norm); for (const x of names) { const i = n.findIndex(y => y.includes(x)); if (i >= 0) return i; } return -1; };
function orderRef(id, num) {
  if (id && DB.achats.some(o => o.id === id)) return id;
  if (id) return id; // la commande sera importée ensuite avec le même id
  if (num) { const o = DB.achats.find(x => x.num && x.num.replace('#', '') === num.replace('#', '')); if (o) return o.id; }
  return '';
}
function importStock(rows) {
  const h = rows[0], I = { brand: colIdx(h, ['marque', 'brand']), type: colIdx(h, ['type']), model: colIdx(h, ['couleur', 'modele', 'model']),
    buy: h.map(norm).findIndex(x => x.startsWith('prixdachat') || x.startsWith('prixachat')), exp: colIdx(h, ['espere', 'souhaite']), real: colIdx(h, ['vente reel', 'ventereel', 'reel']), st: hn0(h, ['statut', 'status']), date: hn0(h, ['datevente', 'date']), qty: colIdx(h, ['quantite', 'qte', 'qty']), size: colIdx(h, ['taille', 'size']) };
  if (I.buy < 0) I.buy = colIdx(h, ['achat']);
  if (I.buy < 0) I.buy = colIdx(h, ['prix']);
  const hn = h.map(norm); I.oid = hn.indexOf('idcommande'); I.onum = hn.indexOf('ncommande');
  const g = (r, i) => i >= 0 ? (r[i] || '').trim() : '';
  const out = rows.slice(1).map(r => {
    const real = num(g(r, I.real)), st = g(r, I.st).toLowerCase();
    const sold = st.startsWith('vendu') || (I.st < 0 && real > 0), ret = st.startsWith('retourn');
    return { id: uid(), orderId: orderRef(g(r, I.oid), g(r, I.onum)), brand: g(r, I.brand).toUpperCase(), type: g(r, I.type), model: g(r, I.model), buy: num(g(r, I.buy)), expected: num(g(r, I.exp)), real, qty: Math.max(1, parseInt(g(r, I.qty)) || 1), status: sold ? 'vendu' : ret ? 'retourne' : st.startsWith('retir') ? 'retire' : st.includes('attente') ? 'attente' : 'stock', size: g(r, I.size), soldDate: toISO(g(r, I.date)) };
  }).filter(o => o.brand || o.type || o.model);
  return out;
}
function importAchats(rows) {
  const h = rows[0], I = { num: colIdx(h, ['commande', 'numero', 'num']), site: colIdx(h, ['site', 'marchand', 'marque']), date: colIdx(h, ['date']), paid: colIdx(h, ['paye', 'montant']),
    ret: colIdx(h, ['retour']), refd: colIdx(h, ['rembourse']), wait: colIdx(h, ['solde', 'attendu']), notes: colIdx(h, ['note', 'comment']), email: colIdx(h, ['mail']), lost: colIdx(h, ['jamais', 'perdu', 'nonrembours']) };
  I.id = h.map(norm).indexOf('id');
  const g = (r, i) => i >= 0 ? (r[i] || '').trim() : '';
  return rows.slice(1).map(r => {
    const refunded = num(g(r, I.refd));
    return { id: g(r, I.id) || uid(), num: g(r, I.num), site: g(r, I.site), date: toISO(g(r, I.date)), paid: num(g(r, I.paid)), returned: yes(g(r, I.ret)) || (I.ret < 0 && refunded > 0), refunded, waiting: yes(g(r, I.wait)), lost: yes(g(r, I.lost)), notes: g(r, I.notes), email: g(r, I.email) };
  }).filter(o => o.site || o.num || o.paid);
}
const csvCell = v => { v = String(v ?? ''); return /[;"\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
const toCSV = rows => '﻿' + rows.map(r => r.map(csvCell).join(';')).join('\r\n');
const fr = n => String(n ?? 0).replace('.', ',');
function download(name, content, type = 'text/csv;charset=utf-8') {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([content], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function action(a, t) {
  if (a === 'inst') return installApp();
  if (['cgo', 'cin', 'cup', 'cfg', 'cout'].includes(a)) { if (!window.cloudAct) return alert('Connexion impossible : vérifie internet.'); return window.cloudAct(a, ($('#cEmail') || {}).value, ($('#cPass') || {}).value); }
  if (a === 'rappels') { const r = parseInt($('#retd').value), f = parseInt($('#refd').value); if (!(r > 0 && f > 0)) return alert('Nombre de jours invalide.'); RETDAYS = r; REFDAYS = f; localStorage.setItem('resell-retdays', r); localStorage.setItem('resell-refdays', f); render(); return; }
  if (a === 'recap') return exportRecap();
  if (a === 'express') return formExpress();
  if (a === 'home') return formHome();
  if (a === 'codeGo') return globalSearch();
  if (a === 'vmail') return formVintedMail();
  if (/^box/.test(a)) return boxAct(a);
  if (a === 'mailGo') return mailRelever(true);
  if (a === 'fondToggle') { const on = !(FOND && FOND.on); if (on && !confirm('Lancer Resell au démarrage de Windows, en arrière-plan ?\nUne icône Resell apparaîtra près de l’horloge. Tu pourras le désactiver ici.')) return; return mailApi('/fond', { on }).then(f => { FOND = f; render(); toast(on ? '✅ Arrière-plan activé : effectif au prochain démarrage de Resell' : 'Arrière-plan désactivé'); }).catch(e => alert('Réglage impossible : ' + e.message)); }
  if (a === 'mailRe') { MAILLOG = []; saveMail(); return mailRelever(true, true); }
  if (a === 'mailOff') { if (!confirm('Débrancher la boîte mail ?\nLe mot de passe d’application est effacé de ce PC.')) return; return mailApi('/mail/debrancher', {}).then(st => { MAILST = st; render(); }); }
  if (a === 'mailOn') { const m = $('#mMsg'); m.textContent = 'Connexion…'; return mailApi('/mail/brancher', { adresse: $('#mAdr').value, motdepasse: $('#mPw').value }).then(st => { MAILST = st; render(); mailRelever(true); }).catch(e => { m.textContent = '⚠️ ' + e.message; }); }
  if (a === 'tplAdd') return formTpl('*');
  if (a === 'mailOrder') return formAchat(null, true);
  if (a === 'fraisAdd') return formFrais();
  if (a === 'bilan') return bilanPdf();
  if (a === 'bakNow') return backupNow(false).then(ok => alert(ok ? 'Sauvegarde faite.' : 'Sauvegarde impossible : ' + (BAK.err || '')));
  if (a === 'label') return labelPrint();
  if (a === 'bakDir') return fetch('/choisir-dossier', { headers: { 'X-Token': window.RESELL_APP.token } }).then(r => r.json()).then(j => { if (j.dossier) { BAK.dir = j.dossier; BAK.last = ''; saveBak(); backupNow(false); } }).catch(() => alert('Choix du dossier impossible.'));
  if (a === 'accAdd') { const n = ($('#accNew').value || '').trim().slice(0, 30); if (!n) return; if (accNames().includes(n)) return alert('Ce compte existe déjà.'); ACCS.push({ n, p: '' }); saveAccs(); render(); return; }
  if (a === 'goal') { GOAL = { ben: Math.max(0, r2(num($('#gBen').value))), n: Math.max(0, Math.round(num($('#gN').value))) }; localStorage.setItem('resell-goal', JSON.stringify(GOAL)); render(); return; }
  if (a === 'notif') {
    if (Notification.permission === 'granted') { localStorage.removeItem('resell-notif'); new Notification('Resell', { body: 'Les notifications fonctionnent. Tu seras prévenu des retours et remboursements à surveiller.', icon: 'icon-192.png' }); render(); return; }
    Notification.requestPermission().then(p => { if (p === 'granted') { localStorage.removeItem('resell-notif'); notifyAlerts(true); } render(); });
    return;
  }
  if (a === 'notifoff') { localStorage.setItem('resell-notif', 'off'); render(); return; }
  if (a === 'rate') { const v = parseFloat(String($('#rate').value).replace(',', '.')); if (!(v >= 0)) return alert('Taux invalide.'); RATE = v; localStorage.setItem('resell-rate', v); alert('Taux enregistré : ' + v + ' %'); render(); return; }
  if (a === 'exp' && t === 'stock') download('stock.csv', toCSV([['Marque', 'Type', 'Couleur/Modèle', 'Taille', 'Prix achat', 'Prix espéré', 'Prix vente réel', 'Statut', 'Date vente', 'Quantité', 'Bénéfice', '% du prix d’achat', 'En stock depuis (jours)', 'ID commande', 'N° commande'],
    ...DB.stock.map(s => [s.brand, s.type, s.model, s.size || '', fr(s.buy), fr(s.expected), s.status === 'vendu' ? fr(s.real) : '', s.status === 'vendu' ? 'Vendu' : s.status === 'retourne' ? 'Retourné' : s.status === 'retire' ? 'Retiré' : s.status === 'attente' ? 'En attente' : 'En stock', dfr(s.soldDate), s.qty, s.status === 'vendu' ? fr(r2(profit(s))) : '', s.status === 'vendu' && pct(s) !== null ? pct(s) + ' %' : '', s.status === 'stock' && ageDays(s) !== null ? ageDays(s) : '', s.orderId || '', (DB.achats.find(o => o.id === s.orderId) || {}).num || ''])]));
  if (a === 'exp' && t === 'achats') download('achats.csv', toCSV([['N° commande', 'Site', 'Date achat', 'Montant payé', 'Retour', 'Montant remboursé', 'Solde attendu', 'Jamais remboursé', 'Type remboursement', 'Reste à rembourser', 'Perdu', 'Statut', 'Notes', 'E-mail', 'ID'],
    ...DB.achats.map(x => { const c = calcAchat(x); return [x.num, x.site, dfr(x.date), fr(x.paid), x.returned ? 'Oui' : 'Non', fr(x.refunded), x.waiting ? 'Oui' : 'Non', x.lost ? 'Oui' : 'Non', c.type, fr(c.reste), fr(r2(c.perdu || 0)), c.statut, x.notes, x.email || '', x.id]; })]));
  if (a === 'imp') {
    const fi = $('#file'); fi.value = '';
    fi.onchange = async () => {
      const rows = parseCSV(await fi.files[0].text()); if (rows.length < 2) return alert('Fichier vide ou illisible.');
      const items = t === 'stock' ? importStock(rows) : importAchats(rows);
      if (!items.length) return alert('Aucune ligne reconnue. Vérifie les en-têtes de colonnes.');
      const rep = DB[t].length && confirm(`${items.length} lignes trouvées.\nOK = REMPLACER les ${DB[t].length} existantes\nAnnuler = AJOUTER aux existantes`);
      DB[t] = rep ? items : items.concat(DB[t]); save(); view = t; render(); alert(items.length + ' lignes importées.');
    };
    fi.click();
  }
  if (a === 'res') {
    const fi = $('#file'); fi.value = ''; fi.accept = '.json,application/json';
    fi.onchange = async () => {
      fi.accept = '.csv,text/csv,text/plain';
      let d; try { d = JSON.parse(await fi.files[0].text()); } catch (e) { return alert('Fichier illisible.'); }
      if (!Array.isArray(d.stock) || !Array.isArray(d.achats)) return alert('Ce fichier n’est pas une sauvegarde de l’app.');
      if (!confirm(`Remplacer toutes les données de cet appareil par la sauvegarde ?
${d.stock.length} articles, ${d.achats.length} commandes.`)) return;
      DB = { stock: d.stock, achats: d.achats, frais: Array.isArray(d.frais) ? d.frais : [], cfg: Array.isArray(d.cfg) ? d.cfg : [] }; save(); render(); alert('Sauvegarde restaurée.');
    };
    fi.click();
  }
  if (a === 'bak') download('sauvegarde-resell.json', JSON.stringify(DB, null, 1), 'application/json');
  if (a === 'rst' && confirm(CLOUD && CSTATE.email ? 'Effacer TOUTES les données de ton compte, sur tous tes appareils ?' : 'Effacer TOUTES les données de cet appareil ?')) { DB = { stock: [], achats: [], frais: [], cfg: [] }; save(); render(); }
}

/* ---------- rappels ---------- */
function alertsCard() {
  const L = alerts(); if (!L.length) return '';
  return `<div class="card"><h3>🔔 À surveiller (${L.length})</h3>${L.map(x => `<div class="alert ${x.urgent ? 'urg' : ''}" data-oa="${x.a.id}"><div class="row"><span><b>${esc(x.a.site)}</b>${x.a.num ? ' · ' + esc(x.a.num) : ''} · ${dfr(x.a.date)}</span><button type="button" class="chip" data-mute="${x.a.id}|${x.k}">Ignorer</button></div><div class="s">${x.k === 'ret' ? '↩️' : '💶'} ${x.txt}</div></div>`).join('')}</div>`;
}
function retLine(a) {
  if (a.returned || a.lost || !DB.stock.some(s => s.orderId === a.id && (s.status === 'stock' || s.status === 'attente'))) return '';
  const rb = returnBy(a); return rb && rb >= today() ? `<div class="s">↩️ Retour possible jusqu’au ${dfr(rb)}</div>` : '';
}
const rappelsCard = () => `<div class="card"><h3>🔔 Rappels</h3><div class="g2"><div><label>Délai de retour (jours après l’achat)</label><input id="retd" type="number" min="1" max="365" value="${RETDAYS}"></div><div><label>Remboursement attendu après (jours)</label><input id="refd" type="number" min="1" max="365" value="${REFDAYS}"></div></div><div class="btns"><button class="b" data-a="rappels">Enregistrer</button></div>${notifBlock()}</div>`;

/* ---------- ventes par mois ---------- */
const MOIS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
function periodMonths() {
  if (vYear) return Array.from({ length: 12 }, (_, i) => vYear + '-' + String(i + 1).padStart(2, '0'));
  const d = new Date(), out = [];
  for (let i = 11; i >= 0; i--) { const x = new Date(d.getFullYear(), d.getMonth() - i, 1); out.push(x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0')); }
  return out;
}
function salesStats(months) {
  const set = new Set(months), z = () => ({ n: 0, ca: 0, ben: 0, buy: 0, perdu: 0, reste: 0, trait: 0, nP: 0, nR: 0, nT: 0 }), by = Object.fromEntries(months.map(m => [m, z()])), brands = {}, accs = {}, tot = z();
  for (const s of DB.stock) {
    if (s.status !== 'vendu' || !s.soldDate || !set.has(s.soldDate.slice(0, 7))) continue;
    const q = s.qty || 1, b = brands[s.brand || '—'] = brands[s.brand || '—'] || z(), ac = accs[s.soldAcc || ''] = accs[s.soldAcc || ''] || z();
    for (const m of [by[s.soldDate.slice(0, 7)], b, ac, tot]) { m.n += q; m.ca += num(s.real) * q; m.ben += profit(s); m.buy += num(s.buy) * q; }
  }
  const ords = DB.achats.filter(a => a.date && set.has(a.date.slice(0, 7)));
  for (const a of ords) { const c = calcAchat(a), m = by[a.date.slice(0, 7)]; if (c.perdu > 0) { m.perdu += c.perdu; m.nP++; } if (c.reste > 0) { m.reste += c.reste; m.nR++; } const t = aTraiter(a); if (t > 0) { m.trait += t; m.nT++; } }
  const ach = { n: ords.length, paid: ords.reduce((t, a) => t + num(a.paid), 0), ref: ords.reduce((t, a) => t + num(a.refunded), 0), reste: ords.reduce((t, a) => t + calcAchat(a).reste, 0), perdu: ords.reduce((t, a) => t + (calcAchat(a).perdu || 0), 0), trait: ords.reduce((t, a) => t + aTraiter(a), 0) };
  return { by, brands, accs, tot, ach };
}
/* commande pas encore remboursée ni passée en attente : tout le montant payé reste à traiter */
const aTraiter = a => { const c = calcAchat(a); return c.statut === 'À traiter' && !c.reste ? Math.max(0, num(a.paid)) : 0; };
const mLabel = m => MOIS[+m.slice(5) - 1] + ' ' + m.slice(0, 4);
function chartSvg(by) {
  const ms = Object.keys(by), max = Math.max(1, ...ms.map(m => by[m].ca)), W = 600, H = 210, top = 24, bot = 26, bw = W / ms.length;
  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="Chiffre d’affaires par mois"><line x1="0" x2="${W}" y1="${H - bot}" y2="${H - bot}" stroke="var(--line)"/>` +
    ms.map((m, i) => { const v = by[m].ca, hh = Math.round(v / max * (H - top - bot)), w = bw * 0.62, x = i * bw + (bw - w) / 2, y = H - bot - hh;
      return `<g><title>${mLabel(m)} : ${eur(v)} · ${by[m].n} vente${by[m].n > 1 ? 's' : ''}</title>${v > 0 ? `<rect x="${x}" y="${y}" width="${w}" height="${hh}" rx="4" fill="var(--acc)"/><text x="${x + w / 2}" y="${y - 6}" text-anchor="middle" font-size="11" fill="var(--ink)">${Math.round(v)} €</text>` : ''}<text x="${i * bw + bw / 2}" y="${H - 8}" text-anchor="middle" font-size="12" fill="var(--mut)">${MOIS[+m.slice(5) - 1].replace('.', '')}</text></g>`; }).join('') + '</svg>';
}
function lossSvg(by) {
  const ms = Object.keys(by), max = Math.max(1, ...ms.map(m => by[m].perdu + by[m].reste + by[m].trait)), W = 600, H = 210, top = 24, bot = 26, bw = W / ms.length, k = H - top - bot;
  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="Pertes, remboursements en attente et à traiter par mois"><line x1="0" x2="${W}" y1="${H - bot}" y2="${H - bot}" stroke="var(--line)"/>` +
    ms.map((m, i) => { const p = by[m].perdu, r = by[m].reste, t = by[m].trait, hp = Math.round(p / max * k), hr = Math.round(r / max * k), ht = Math.round(t / max * k), w = bw * 0.62, x = i * bw + (bw - w) / 2, y0 = H - bot;
      return `<g><title>${mLabel(m)} : perdu ${eur(p)} · en attente ${eur(r)} · à traiter ${eur(t)}</title>${p > 0 ? `<rect x="${x}" y="${y0 - hp}" width="${w}" height="${hp}" fill="var(--ko)"/>` : ''}${r > 0 ? `<rect x="${x}" y="${y0 - hp - hr}" width="${w}" height="${hr}" fill="var(--wa)"/>` : ''}${t > 0 ? `<rect x="${x}" y="${y0 - hp - hr - ht}" width="${w}" height="${ht}" fill="var(--acc)"/>` : ''}${p + r + t > 0 ? `<text x="${x + w / 2}" y="${y0 - hp - hr - ht - 6}" text-anchor="middle" font-size="11" fill="var(--ink)">${Math.round(p + r + t)} €</text>` : ''}<text x="${i * bw + bw / 2}" y="${H - 8}" text-anchor="middle" font-size="12" fill="var(--mut)">${MOIS[+m.slice(5) - 1].replace('.', '')}</text></g>`; }).join('') + '</svg>';
}
function vVentes() {
  const years = [...new Set(DB.stock.filter(s => s.status === 'vendu' && s.soldDate).map(s => s.soldDate.slice(0, 4)).concat(DB.achats.map(a => (a.date || '').slice(0, 4))).filter(Boolean))].sort().reverse();
  const months = periodMonths(), st = salesStats(months), T = st.tot, per = vYear ? 'en ' + vYear : 'sur les 12 derniers mois', FR = sumFrais(fraisIn(months));
  const sansDate = DB.stock.filter(s => s.status === 'vendu' && !s.soldDate).reduce((t, s) => t + (s.qty || 1), 0);
  const marques = Object.entries(st.brands).sort((a, b) => b[1].ca - a[1].ca);
  const line = (l, v, c = '') => `<div class="row s" style="padding:3px 0"><span>${l}</span><b class="${c}">${v}</b></div>`;
  return `<div class="chips"><span class="chip ${vYear ? '' : 'on'}" data-year="">12 derniers mois</span>${years.map(y => `<span class="chip ${vYear === y ? 'on' : ''}" data-year="${y}">${y}</span>`).join('')}</div>
  <div class="tot" style="grid-template-columns:repeat(4,1fr)"><div><small>Ventes</small><b>${T.n}</b></div><div><small>CA</small><b>${eur(T.ca)}</b></div><div><small>Bénéfice</small><b class="${T.ben < 0 ? 'neg' : 'pos'}">${eur(T.ben)}</b></div><div><small>Net (− frais)</small><b class="${T.ben - FR < 0 ? 'neg' : 'pos'}">${eur(T.ben - FR)}</b></div></div>
  <div class="card"><h3>📊 Chiffre d’affaires par mois</h3>${T.n ? chartSvg(st.by) : `<p>Aucune vente ${per}.</p>`}</div>
  <div class="card"><h3>📉 Pertes et remboursements à venir${st.ach.perdu + st.ach.reste + st.ach.trait > 0 ? ` · ${eur(st.ach.perdu + st.ach.reste + st.ach.trait)}` : ''}</h3><div class="s">Par mois de commande · <span class="lg" style="background:var(--ko)"></span> perdu (jamais ou partiellement remboursé) · <span class="lg" style="background:var(--wa)"></span> en attente de remboursement · <span class="lg" style="background:var(--acc)"></span> à traiter</div>
  ${st.ach.perdu + st.ach.reste + st.ach.trait > 0 ? lossSvg(st.by) + `<table class="tbl" style="margin-top:8px"><tr><th>Mois</th><th>Perdu</th><th>En attente</th><th>À traiter</th><th>Total</th></tr>${months.slice().reverse().filter(m => st.by[m].perdu + st.by[m].reste + st.by[m].trait > 0).map(m => { const x = st.by[m]; return `<tr><td>${mLabel(m)}</td><td class="${x.perdu ? 'neg' : ''}">${eur(x.perdu)}${x.nP ? ` <span class="s">(${x.nP} cde${x.nP > 1 ? 's' : ''})</span>` : ''}</td><td>${eur(x.reste)}${x.nR ? ` <span class="s">(${x.nR} cde${x.nR > 1 ? 's' : ''})</span>` : ''}</td><td>${eur(x.trait)}${x.nT ? ` <span class="s">(${x.nT} cde${x.nT > 1 ? 's' : ''})</span>` : ''}</td><td><b>${eur(x.perdu + x.reste + x.trait)}</b></td></tr>`; }).join('')}<tr class="totr"><td>Total</td><td class="neg">${eur(st.ach.perdu)}</td><td>${eur(st.ach.reste)}</td><td>${eur(st.ach.trait)}</td><td>${eur(st.ach.perdu + st.ach.reste + st.ach.trait)}</td></tr></table>` : `<p>Aucune perte ${per}.</p>`}</div>
  <div class="card"><h3>📅 Détail par mois</h3><table class="tbl"><tr><th>Mois</th><th>Ventes</th><th>CA</th><th>Bénéfice</th></tr>${months.slice().reverse().map(m => { const x = st.by[m]; return `<tr class="${x.n ? '' : 'mut'}"><td>${mLabel(m)}</td><td>${x.n}</td><td>${eur(x.ca)}</td><td>${eur(x.ben)}</td></tr>`; }).join('')}<tr class="totr"><td>Total</td><td>${T.n}</td><td>${eur(T.ca)}</td><td>${eur(T.ben)}</td></tr></table>${sansDate ? `<div class="s" style="margin-top:6px">${sansDate} vente${sansDate > 1 ? 's' : ''} sans date de vente, non comptée${sansDate > 1 ? 's' : ''} ici.</div>` : ''}</div>
  <div class="card"><h3>🏷️ Par marque</h3>${marques.length ? `<table class="tbl"><tr><th>Marque</th><th>Ventes</th><th>CA</th><th>% achat</th><th>Vendu en</th></tr>${marques.map(([b, x]) => `<tr><td>${bTag(b)}</td><td>${x.n}</td><td>${eur(x.ca)}</td><td>${x.buy > 0 ? Math.round(x.ca / x.buy * 100) + ' %' : '—'}</td><td>${(d => d === null ? '—' : d + ' j')(brandDelay(b))}</td></tr>`).join('')}</table><div class="s" style="margin-top:6px">Vendu en : nombre moyen de jours entre la réception et la vente, sur toutes tes ventes de la marque.</div>` : `<p>Aucune vente ${per}.</p>`}</div>
  ${badgeCard()}${cumCard()}${pieCard(st)}${whenCard()}${delayCard()}${rentaCard()}${fraisCard(months, vYear || '· 12 derniers mois')}${rebuyCard()}${priceHistCard()}
  ${accNames().length || Object.keys(st.accs).some(Boolean) ? `<div class="card"><h3>👤 Par compte Vinted</h3><table class="tbl"><tr><th>Compte</th><th>Ventes</th><th>CA</th><th>Bénéfice</th></tr>${Object.entries(st.accs).sort((a, b) => b[1].ca - a[1].ca).map(([k, x]) => `<tr><td>${accDot(k)}${k ? esc(k) : 'Sans compte'}</td><td>${x.n}</td><td>${eur(x.ca)}</td><td>${eur(x.ben)}</td></tr>`).join('')}</table></div>` : ''}${dac7Card()}
  <div class="card"><h3>🧾 Récap ${vYear || 'des 12 derniers mois'}</h3>
  ${line('Ventes', T.n + ' · ' + eur(T.ca))}${line('Panier moyen', T.n ? eur(T.ca / T.n) : '—')}${line('Vendus en moyenne à', T.buy > 0 ? Math.round(T.ca / T.buy * 100) + ' % du prix d’achat' : '—')}
  ${line('Commandes passées', st.ach.n + ' · ' + eur(st.ach.paid))}${line('Remboursé sur ces commandes', eur(st.ach.ref), 'pos')}${line('Reste à rembourser', eur(st.ach.reste))}${line('À traiter', eur(st.ach.trait))}${line('Jamais remboursé', eur(st.ach.perdu), st.ach.perdu ? 'neg' : '')}
  ${line('Frais', eur(FR), FR ? 'neg' : '')}${line('Net (bénéfice − frais)', eur(T.ben - FR))}
  <div class="btns"><button class="b" data-a="bilan">📄 Bilan PDF</button><button class="b sec" data-a="recap">Exporter pour Excel (CSV)</button></div></div>`;
}
function exportRecap() {
  const months = periodMonths(), st = salesStats(months), T = st.tot;
  const rows = [['Récap Resell', vYear || '12 derniers mois'], [], ['Mois', 'Ventes', 'CA', 'Bénéfice', 'Prix d’achat des articles vendus', 'Perdu (commandes du mois)', 'En attente de remboursement', 'À traiter', 'Total pertes + à venir'],
    ...months.map(m => { const x = st.by[m]; return [mLabel(m), x.n, fr(r2(x.ca)), fr(r2(x.ben)), fr(r2(x.buy)), fr(r2(x.perdu)), fr(r2(x.reste)), fr(r2(x.trait)), fr(r2(x.perdu + x.reste + x.trait))]; }),
    ['Total', T.n, fr(r2(T.ca)), fr(r2(T.ben)), fr(r2(T.buy)), fr(r2(st.ach.perdu)), fr(r2(st.ach.reste)), fr(r2(st.ach.trait)), fr(r2(st.ach.perdu + st.ach.reste + st.ach.trait))], [],
    ['Marque', 'Ventes', 'CA', 'Bénéfice', '% du prix d’achat'], ...Object.entries(st.brands).sort((a, b) => b[1].ca - a[1].ca).map(([b, x]) => [b, x.n, fr(r2(x.ca)), fr(r2(x.ben)), x.buy > 0 ? Math.round(x.ca / x.buy * 100) + ' %' : '']), [],
    ['Frais', fr(r2(sumFrais(fraisIn(months))))], ['Net (bénéfice − frais)', fr(r2(T.ben - sumFrais(fraisIn(months))))], [],
    ['Commandes passées', st.ach.n], ['Montant payé', fr(r2(st.ach.paid))], ['Remboursé', fr(r2(st.ach.ref))], ['Reste à rembourser', fr(r2(st.ach.reste))], ['À traiter', fr(r2(st.ach.trait))], ['Jamais remboursé', fr(r2(st.ach.perdu))], [],
    ['Ventes détaillées'], ['Date de vente', 'Réf', 'Marque', 'Type', 'Couleur/Modèle', 'Taille', 'Quantité', 'Prix achat', 'Prix vente', 'Bénéfice', 'Compte Vinted'],
    ...DB.stock.filter(s => s.status === 'vendu' && s.soldDate && months.includes(s.soldDate.slice(0, 7))).sort((a, b) => a.soldDate.localeCompare(b.soldDate)).map(s => [dfr(s.soldDate), s.code || '', s.brand, s.type, s.model, s.size || '', s.qty || 1, fr(s.buy), fr(s.real), fr(r2(profit(s))), s.soldAcc || ''])];
  download('recap-resell-' + (vYear || '12-derniers-mois') + '.csv', toCSV(rows));
}

/* ---------- comptes Vinted ---------- */
// liste sur l'appareil [{n: nom, p: profil Chrome}] + noms déjà portés par les articles (synchronisés)
let ACCS = []; try { ACCS = JSON.parse(localStorage.getItem('resell-accs') || '[]').filter(a => a && a.n); } catch (e) {}
const saveAccs = () => localStorage.setItem('resell-accs', JSON.stringify(ACCS));
let fAcc = '';
function accNames() {
  const out = ACCS.map(a => a.n), seen = new Set(out), more = new Set();
  for (const x of DB.stock) for (const n of [...(x.acc || []), ...(x.toRemove || [])]) if (n && !seen.has(n)) more.add(n);
  return out.concat([...more].sort());
}
const accProf = n => (ACCS.find(a => a.n === n) || {}).p || '';
/* l'article quitte la vente : les autres comptes où il est en ligne sont à retirer */
function closeListing(o, soldOn) {
  const before = o.toRemove || [], r = [...new Set([...before, ...(o.acc || []).filter(n => n !== soldOn)])], fresh = r.filter(n => !before.includes(n));
  o.acc = []; if (r.length) o.toRemove = r; else delete o.toRemove;
  if (fresh.length && o.status === 'vendu') setTimeout(() => warnRemove(o, fresh), 600);
}
/* vendu sur un compte, encore en ligne ailleurs : prévenir tout de suite */
function warnRemove(o, accs) {
  const what = `${o.code ? o.code + ' · ' : ''}${o.brand} · ${artName(o)}`;
  toast(`⚠️ À retirer de ${accs.join(', ')} : ${what}`); buzz([30, 60, 30]);
  if (typeof canNotif === 'function' && canNotif() && Notification.permission === 'granted' && localStorage.getItem('resell-notif') !== 'off') {
    const n = new Notification('Resell · ⚠️ À retirer de Vinted', { body: `${what}\nEncore en ligne sur : ${accs.join(', ')}`, icon: 'icon-192.png', tag: 'rm-' + o.id, requireInteraction: true });
    n.onclick = () => { window.focus(); ficheStock(o.id); n.close(); };
  }
}
/* rappel tant que ce n'est pas fait : une fois par jour et par article (PC) */
function notifyRemove() {
  if (!canNotif() || Notification.permission !== 'granted' || localStorage.getItem('resell-notif') === 'off') return;
  const seen = lsj('resell-rmnotified', {}), t = today(), L = DB.stock.filter(s => (s.toRemove || []).length && seen[s.id] !== t);
  if (!L.length) return;
  const n = new Notification(L.length === 1 ? 'Resell · ⚠️ À retirer de Vinted' : `Resell · ⚠️ ${L.length} articles à retirer de Vinted`, { body: L.slice(0, 3).map(s => `${s.code ? s.code + ' · ' : ''}${s.brand} · ${artName(s)} → ${s.toRemove.join(', ')}`).join('\n'), icon: 'icon-192.png', tag: 'rm-rappel' });
  n.onclick = () => { window.focus(); view = 'accueil'; render(); n.close(); };
  L.forEach(s => seen[s.id] = t); localStorage.setItem('resell-rmnotified', JSON.stringify(seen));
}
function rmAcc(v) {
  const i = v.indexOf('|'), s = DB.stock.find(x => x.id === v.slice(0, i)), n = v.slice(i + 1); if (!s) return;
  s.toRemove = (s.toRemove || []).filter(x => x !== n); if (!s.toRemove.length) delete s.toRemove; save();
}
const accMatch = s => !fAcc || (s.acc || []).includes(fAcc) || s.soldAcc === fAcc || (s.toRemove || []).includes(fAcc);
const accTags = s => {
  const t = (s.status === 'vendu' ? (s.soldAcc ? [s.soldAcc] : []) : (s.acc || [])).map(n => `<span class="ptag" style="--c:${accColor(n)}">${esc(n)}</span>`).join('') + (s.status !== 'vendu' && lotMates(s).length ? `<span class="ptag" style="--c:var(--acc)">🧺 en lot</span>` : '') + (lotSold(s).length && s.status === 'vendu' ? `<span class="ptag" style="--c:var(--acc)">🧺 lot avec ${lotSold(s).map(x => esc(x.code || x.brand)).join(' + ')}</span>` : '') + ((s.toRemove || []).length ? `<span class="ptag warn">⚠️ retirer : ${esc(s.toRemove.join(', '))}</span>` : '');
  return t ? `<div class="ptags">${t}</div>` : '';
};
function removeCard() {
  const L = DB.stock.filter(s => (s.toRemove || []).length);
  if (!L.length) return '';
  return `<div class="card"><h3>⚠️ À retirer de Vinted (${L.length})</h3>${L.map(s => `<div class="res" data-os="${s.id}"><div class="row"><span><b>${esc(s.brand)}</b> · ${esc(artName(s))}${s.size ? ' · ' + esc(s.size) : ''}</span><span class="s">${STLAB[s.status] || ''}${s.soldAcc ? ' sur ' + esc(s.soldAcc) : ''}</span></div><div class="btns" style="margin-top:6px">${s.toRemove.map(n => `<button type="button" class="b sec" data-rmacc="${s.id}|${esc(n)}">✓ Retiré de ${esc(n)}</button>`).join('')}</div></div>`).join('')}</div>`;
}
/* DAC7 : Vinted déclare un compte dès 30 ventes ou 2 000 € dans l'année civile (un lot = une vente) */
function dac7(year) {
  const by = {};
  for (const s of DB.stock) {
    if (s.status !== 'vendu' || !(s.soldDate || '').startsWith(year)) continue;
    const k = s.soldAcc || '', x = by[k] = by[k] || { n: 0, ca: 0, lots: new Set() };
    x.ca += num(s.real) * (s.qty || 1);
    if (s.lot) { if (!x.lots.has(s.lot)) { x.lots.add(s.lot); x.n++; } } else x.n++;
  }
  return by;
}
function dac7Card() {
  const names = accNames(); if (!names.length) return '';
  const y = vYear || today().slice(0, 4), by = dac7(y), keys = names.concat(Object.keys(by).filter(k => !names.includes(k)).sort());
  return `<div class="card"><h3>🧾 Seuil DAC7 ${y} · par compte</h3>${keys.map(k => { const x = by[k] || { n: 0, ca: 0 }, hit = x.n >= 30 || x.ca >= 2000, p = Math.max(x.n / 30, x.ca / 2000);
    return `<div class="row s" style="margin-top:10px"><span>${accDot(k)}<b>${k ? esc(k) : 'Sans compte'}</b> · ${x.n}/30 ventes · ${eur(x.ca)} / 2 000 €</span><b class="${hit ? 'neg' : ''}">${hit ? '⚠️ seuil atteint' : Math.round(p * 100) + ' %'}</b></div><div class="prog"><i style="width:${Math.min(100, Math.round(p * 100))}%${hit ? ';background:var(--ko)' : p >= .8 ? ';background:var(--wa)' : ''}"></i></div>`; }).join('')}</div>`;
}
function accCard() {
  const names = accNames();
  const opt = (n, cur) => PROFS && PROFS.length ? `<select data-accprof="${esc(n)}" style="width:auto;flex:1"><option value="">Profil Chrome…</option>${PROFS.map(p => `<option value="${esc(p.dir)}" ${cur === p.dir ? 'selected' : ''}>${esc(p.nom)}${PROFS.filter(x => x.nom === p.nom).length > 1 ? ' (' + esc(p.dir) + ')' : ''}</option>`).join('')}</select>` : '';
  return `<div class="card"><h3>👤 Comptes Vinted</h3>${names.map(n => `<div class="accrow">${accDot(n)}<input data-accren="${esc(n)}" value="${esc(n)}">${DESK ? opt(n, accProf(n)) : ''}<button type="button" class="b sec" data-accdel="${esc(n)}">✕</button></div>${DESK ? `<div class="accrow accmail"><span>📧</span><input type="email" data-accmail="${esc(n)}" placeholder="Adresse e-mail de ce compte Vinted" autocomplete="off" value="${esc(Object.keys(MAILMAP).find(a => MAILMAP[a] === n) || '')}"></div>` : ''}`).join('')}
  <div class="accrow"><input id="accNew" placeholder="Nom du compte" autocomplete="off"><button type="button" class="b" data-a="accAdd">Ajouter</button></div></div>`;
}
let PROFS = null;
function loadProfs() {
  if (!DESK || PROFS) return;
  PROFS = [];
  fetch('/profils', { headers: { 'X-Token': window.RESELL_APP.token } }).then(r => r.json()).then(j => { PROFS = j.profils || []; if (view === 'data' && !dlg.open) render(); }).catch(() => {});
}
function renameAcc(old, nw) {
  nw = nw.trim(); if (!nw || nw === old) return render();
  if (accNames().includes(nw)) { alert('Ce compte existe déjà.'); return render(); }
  const a = ACCS.find(x => x.n === old); if (a) a.n = nw; else ACCS.push({ n: nw, p: '' });
  for (const s of DB.stock) {
    if ((s.acc || []).includes(old)) s.acc = s.acc.map(x => x === old ? nw : x);
    if ((s.toRemove || []).includes(old)) s.toRemove = s.toRemove.map(x => x === old ? nw : x);
    if (s.soldAcc === old) s.soldAcc = nw;
  }
  if (fAcc === old) fAcc = nw;
  for (const k of Object.keys(MAILMAP)) if (MAILMAP[k] === old) MAILMAP[k] = nw; saveMail();
  saveAccs(); save(); render();
}
function dataFile(p, i) {
  const m = p.match(/^data:(image\/(\w+));base64,(.*)$/), b = atob(m[3]), u = new Uint8Array(b.length);
  for (let k = 0; k < b.length; k++) u[k] = b.charCodeAt(k);
  return new File([u], 'photo_' + (i + 1) + '.' + (m[2] === 'jpeg' ? 'jpg' : m[2]), { type: m[1] });
}
/* partage : texte copié ; PC = photos dans un dossier ouvert + Vinted dans le profil Chrome du compte ; téléphone = menu Partager */
async function shareListing(photos, titre, desc, acc, ret) {
  const txt = titre + '\n\n' + desc;
  const cp = navigator.clipboard ? navigator.clipboard.writeText(txt).then(() => true, () => false) : Promise.resolve(false);
  const hs = {}; if (!DESK || !ret) photos = await hdList(photos, hs);
  const pet = hs.miss ? ` · ⚠️ ${hs.miss} photo${hs.miss > 1 ? 's' : ''} en petit (connexion), réessaie` : '';
  if (DESK) {
    const r = await fetch('/partage', { method: 'POST', headers: { 'X-Token': window.RESELL_APP.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ nom: titre, titre, desc, photos, profil: accProf(acc), ...(ret ? { retouchees: true, f: ret.f || null, id: ret.id } : {}) }) });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.erreur || 'erreur');
    return ((await cp) ? 'Texte copié · ' : '') + (ret ? 'photos retouchées' : 'photos originales') + ' dans le dossier ouvert' + (accProf(acc) ? ' · Vinted ouvert sur ' + acc : '') + pet;
  }
  const files = photos.map(dataFile);
  if (files.length && navigator.canShare && navigator.canShare({ files })) {
    try { await navigator.share({ files, title: titre, text: txt }); } catch (e) { if (e.name === 'AbortError') return ''; if (e.name === 'NotAllowedError') return '📷 Photos prêtes : appuie encore sur Partager'; throw e; }
    return ((await cp) ? 'Texte copié : colle-le dans la description' : '') + (acc ? ' · compte : ' + acc : '') + pet;
  }
  files.forEach((f, i) => setTimeout(() => { const a = document.createElement('a'); a.href = photos[i]; a.download = f.name; a.click(); }, i * 300));
  return (files.length ? 'Photos enregistrées' : 'Aucune photo') + ((await cp) ? ' · texte copié' : '') + (acc ? ' · compte : ' + acc : '');
}

/* ---------- historique des prix ---------- */
// s.prices = [{d, p}] : chaque prix demandé (prix espéré), le premier = prix de mise en vente
function notePrice(o, p) {
  p = r2(num(p)); if (!(p > 0)) return;
  const L = o.prices || [], last = L[L.length - 1];
  if (last && last.p === p) return;
  if (o.status === 'vendu' && last) return; // le prix de vente réel n'est pas un prix demandé
  o.prices = L.concat([{ d: today(), p }]).slice(-20);
}
function priceHistCard() {
  const S = DB.stock.filter(s => s.status === 'vendu' && s.soldDate && (s.prices || []).length);
  if (!S.length) return '';
  const avg = a => a.length ? a.reduce((t, x) => t + x, 0) / a.length : null;
  const nDrop = s => s.prices.filter((x, i) => i && x.p < s.prices[i - 1].p).length;
  const withDrop = S.filter(s => nDrop(s) > 0), noDrop = S.filter(s => !nDrop(s));
  const days = L => avg(L.map(s => Math.max(0, daysBetween(s.online || s.prices[0].d, s.soldDate))));
  const ofFirst = L => avg(L.filter(s => s.prices[0].p > 0).map(s => num(s.real) / s.prices[0].p * 100));
  const line = (l, v) => `<div class="row s" style="padding:3px 0"><span>${l}</span><b>${v}</b></div>`;
  const j = v => v === null ? '—' : Math.round(v) + ' j', pc = v => v === null ? '—' : Math.round(v) + ' %';
  const grp = L => L.length + (L.length ? ' · en ' + j(days(L)) + ' · à ' + pc(ofFirst(L)) + ' du 1er prix' : '');
  return `<div class="card"><h3>💸 Prix et délais de vente</h3>${line('Vendus sans baisse', grp(noDrop))}${line('Vendus après baisse', grp(withDrop))}${line('Baisses par article vendu', (avg(S.map(nDrop)) || 0).toFixed(1).replace('.', ','))}</div>`;
}

/* ---------- quoi racheter ---------- */
let QR = 'mod';
function rebuyCard() {
  const key = { mod: s => (s.brand || '—') + ' · ' + (noBrand(baseModel(s.model) || artName(s), s.brand) || s.type || '—'), brand: s => s.brand || '—', size: s => sizeOf(s) || '—' }[QR];
  const G = {};
  for (const s of DB.stock) {
    if (s.status !== 'vendu' && s.status !== 'stock') continue;
    const k = key(s), g = G[k] = G[k] || { n: 0, ca: 0, buy: 0, del: [], st: 0, dort: 0 }, q = s.qty || 1;
    if (s.status === 'vendu') { g.n += q; g.ca += num(s.real) * q; g.buy += num(s.buy) * q; const d = stockSince(s); if (d && s.soldDate) g.del.push(Math.max(0, daysBetween(d, s.soldDate))); }
    else { g.st += q; if (ageDays(s) >= 60) g.dort += q; }
  }
  const R = Object.entries(G).map(([k, g]) => { const pct = g.buy > 0 ? g.ca / g.buy * 100 : null, del = g.del.length ? g.del.reduce((t, x) => t + x, 0) / g.del.length : null;
    return { k, ...g, pct, del, score: g.n * ((pct || 60) / 100) * 30 / Math.max(10, del === null ? 60 : del) / (1 + g.dort) }; });
  const top = R.filter(x => x.n >= 2 && x.k !== '—').sort((a, b) => b.score - a.score).slice(0, 8);
  const sleep = R.filter(x => x.dort > 0).sort((a, b) => b.dort - a.dort || a.n - b.n).slice(0, 6);
  const row = (x, last) => `<tr><td>${esc(x.k)}</td><td>${x.n}</td><td>${x.pct === null ? '—' : Math.round(x.pct) + ' %'}</td><td>${x.del === null ? '—' : Math.round(x.del) + ' j'}</td><td>${last || ''}</td></tr>`;
  return `<div class="card"><h3>🛒 Quoi racheter</h3><div class="chips">${[['mod', 'Modèles'], ['brand', 'Marques'], ['size', 'Tailles']].map(([k, l]) => `<span class="chip ${QR === k ? 'on' : ''}" data-qr="${k}">${l}</span>`).join('')}</div>
  ${top.length ? `<table class="tbl"><tr><th>✅ Se vend bien</th><th>Vendus</th><th>% achat</th><th>Délai</th><th>Stock</th></tr>${top.map(x => row(x, x.st)).join('')}</table>` : '<p>Pas encore assez de ventes (2 minimum).</p>'}
  ${sleep.length ? `<table class="tbl" style="margin-top:10px"><tr><th>💤 Dort (+60 j)</th><th>Vendus</th><th>% achat</th><th>Délai</th><th>Dort</th></tr>${sleep.map(x => row(x, x.dort)).join('')}</table>` : ''}</div>`;
}

/* ---------- ajout express (déballage) ---------- */
let XP = { brand: '', order: '' };
function formExpress() {
  const cnt = {}; DB.stock.slice(0, 300).forEach(s => { if (s.brand) cnt[s.brand] = (cnt[s.brand] || 0) + 1; });
  const brands = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a]).slice(0, 8);
  const orders = DB.achats.slice().sort((x, y) => (y.date || '').localeCompare(x.date || '')).slice(0, 15);
  let photos = [];
  dlg.innerHTML = `<form method="dialog" id="f"><h3 style="margin:0">⚡ Ajout express</h3>
  <div class="phgal" id="phg"></div><div class="btns" style="margin-top:6px"><button type="button" class="b" id="xCam">📷 Photo</button></div><input type="file" id="xph" accept="image/*" capture="environment" hidden><input type="file" id="xph2" accept="image/*" multiple hidden>
  <label>Marque</label><div class="chips">${brands.map(b => `<span class="chip ${XP.brand === b ? 'on' : ''}" data-xb="${esc(b)}">${bTag(b)}</span>`).join('')}</div><input name="brand" value="${esc(XP.brand)}" autocomplete="off">
  <label>Taille</label><div class="chips">${TAILLES.map(t => `<span class="chip" data-xs="${t}">${t}</span>`).join('')}</div><input name="size" autocomplete="off">
  <div class="g2"><div><label>Type / modèle</label><input name="model" placeholder="facultatif"></div><div><label>Prix d'achat €</label><input name="buy" inputmode="decimal" placeholder="facultatif"></div></div>
  <label>Commande</label><select name="orderId"><option value="">— aucune —</option>${orders.map(o => `<option value="${o.id}" ${o.id === XP.order ? 'selected' : ''}>${esc(o.site)} · ${dfr(o.date)}${o.num ? ' · ' + esc(o.num) : ''}</option>`).join('')}</select>
  <div class="s" id="xMsg"></div>
  <div class="btns"><button type="button" class="b sec" id="cx">Fermer</button><button type="button" class="b sec" id="xNext">Ajouter + suivant</button><button class="b">Ajouter</button></div></form>`;
  const f = $('#f');
  const drawPh = () => { $('#phg').innerHTML = photos.map((p, i) => `<div class="ph${i ? '' : ' main'}"><img src="${p}" alt=""><button type="button" class="phb phr" data-rot="${i}">⟳</button><button type="button" class="phb" data-rm="${i}">✕</button></div>`).join(''); $('#phg').querySelectorAll('[data-rm]').forEach(b => b.onclick = () => { photos.splice(+b.dataset.rm, 1); drawPh(); }); $('#phg').querySelectorAll('[data-rot]').forEach(b => b.onclick = () => PW.run(async () => { const i = +b.dataset.rot; photos[i] = await rotatePhoto(photos[i]); await fitPhotos(photos); drawPh(); }, 1)); };
  const PW = phWait(f), take = files => PW.run(async tell => { let k = 0; for (const file of files) { if (!file || photos.length >= MAXPH) break; tell(++k); try { photos.push(await readPhoto(file)); } catch (e) { alert('Image illisible.'); } } await fitPhotos(photos); drawPh(); }, files.length);
  $('#xCam').onclick = () => (matchMedia('(pointer:coarse)').matches ? $('#xph') : $('#xph2')).click();
  $('#xph').onchange = $('#xph2').onchange = e => { take([...e.target.files]); e.target.value = ''; };
  f.addEventListener('paste', e => { const it = [...((e.clipboardData || {}).items || [])].filter(x => x.type.startsWith('image/')); if (it.length) { e.preventDefault(); take(it.map(x => x.getAsFile())); } });
  f.querySelectorAll('[data-xb]').forEach(c => c.onclick = () => { f.elements.brand.value = c.dataset.xb; f.querySelectorAll('[data-xb]').forEach(x => x.classList.toggle('on', x === c)); });
  f.querySelectorAll('[data-xs]').forEach(c => c.onclick = () => { f.elements.size.value = c.dataset.xs; f.querySelectorAll('[data-xs]').forEach(x => x.classList.toggle('on', x === c)); });
  const add = () => {
    const d = Object.fromEntries(new FormData(f)), brand = (d.brand || '').trim().toUpperCase();
    if (!brand) { $('#xMsg').textContent = 'Choisis une marque.'; f.elements.brand.focus(); return null; }
    const o = DB.achats.find(x => x.id === d.orderId), model = (d.model || '').trim(), ty = (TYPES.find(([k]) => fold(' ' + model).includes(k)) || [])[1] || '';
    const it = { id: uid(), brand, type: ty, model, size: (d.size || '').trim(), buy: num(d.buy), expected: 0, real: 0, qty: 1, status: o && !isReceived(o) ? 'attente' : 'stock', soldDate: '', orderId: d.orderId || '', added: today(), photo: photos[0] || '', etat: '' };
    if (photos.length > 1) it.photos = photos.slice();
    const hk = hdStamp(photos); if (hk) it.hk = hk;
    giveCode(it); DB.stock.unshift(it); XP = { brand, order: d.orderId || '' }; save();
    return it;
  };
  f.onsubmit = () => { if (PW.later(() => f.requestSubmit())) return false; if (!add()) return false; render(); };
  $('#xNext').onclick = () => { if (PW.later(() => $('#xNext').click())) return; const it = add(); if (!it) return; photos = []; drawPh(); ['size', 'model', 'buy'].forEach(k => f.elements[k].value = ''); f.querySelectorAll('[data-xs]').forEach(x => x.classList.remove('on')); $('#xMsg').textContent = '✓ ' + it.brand + (it.size ? ' · ' + it.size : '') + ' ajouté'; render(); };
  $('#cx').onclick = () => dlg.close();
  openPanel();
}

/* ---------- couleurs des comptes ---------- */
const ACOL = ['#8b5cf6', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#ef4444', '#14b8a6', '#64748b'];
function accColor(n) {
  const i = accNames().indexOf(n);
  if (i >= 0) return ACOL[i % ACOL.length];
  let h = 0; for (const c of String(n)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return ACOL[h % ACOL.length];
}
const accDot = n => n ? `<span class="adot" style="--c:${accColor(n)}"></span>` : '';

/* ---------- fiche article ---------- */
/* étapes d’une vente : 0 vendu · 1 expédié · 2 livré · 3 finalisé */
const STG = s => s.fini ? 3 : s.ship === 'l' ? 2 : s.ship === 'e' ? 1 : 0;
/* un lot vendu = un seul colis : tous ses articles suivent la même étape */
const lotSold = s => s.lot ? DB.stock.filter(x => x !== s && x.lot === s.lot && x.status === 'vendu') : [];
const lotSync = s => lotSold(s).forEach(x => ['ship', 'shipDate', 'delivered', 'fini', 'track', 'carrier'].forEach(k => { if (s[k] === undefined) delete x[k]; else x[k] = s[k]; }));
function lotHeal() { // article resté en arrière : il rejoint le plus avancé de son lot
  let ch = false; const top = {};
  DB.stock.forEach(s => { if (s.lot && s.status === 'vendu' && (!top[s.lot] || STG(s) > STG(top[s.lot]))) top[s.lot] = s; });
  Object.values(top).forEach(s => { if (lotSold(s).some(x => STG(x) < STG(s))) { lotSync(s); ch = true; } });
  return ch;
}
function setStage(s, n, date) {
  const d = date || today();
  // seule l’étape choisie reçoit la date : une étape sautée reste sans date (sinon les délais moyens seraient faussés)
  if (n >= 1) { s.ship = n >= 2 ? 'l' : 'e'; if (n === 1) s.shipDate = s.shipDate || d; } else { s.ship = 'a'; delete s.shipDate; }
  if (n >= 2) { if (n === 2) s.delivered = s.delivered || d; } else delete s.delivered;
  if (n >= 3) s.fini = s.fini || d; else delete s.fini;
}
const pillOf = s => s.status === 'vendu' && s.ship === 'a' ? ['wa', 'À expédier'] : s.status === 'vendu' && s.ship === 'e' ? ['bl', 'Expédié'] : s.status === 'vendu' && s.fini ? ['ok', 'Finalisé'] : s.status === 'vendu' && s.ship === 'l' ? ['ok', 'Livré'] : ({ vendu: ['ok', 'Vendu'], retourne: ['off', 'Retourné'], retire: ['off', 'Retiré'], attente: ['bl', 'En attente'] }[s.status] || (s.online ? ['on', 'En ligne'] : ['st', 'En stock']));
function markCur(id) { document.querySelectorAll('.item.pc.cur').forEach(x => x.classList.remove('cur')); const el = document.querySelector(`.item.pc[data-id="${id}"]`); if (el) el.classList.add('cur'); }
function setOnline(s, acc) {
  buzz(15);
  if (acc) s.acc = [...new Set([...(s.acc || []), acc])];
  s.online = s.online || today();
  const pr = Math.ceil(prixFinal(s)); if (pr > 0 && (!num(s.expected) || baisse(s))) s.expected = pr;
  notePrice(s, s.expected);
}
let CURF = '';
function ficheStock(id, dir) {
  const s = DB.stock.find(x => x.id === id); if (!s) return;
  CURF = id;
  let ph = photosOf(s); const st = s.status, NAMES = accNames(), o = DB.achats.find(x => x.id === s.orderId), pill = pillOf(s), live = st === 'stock' || st === 'attente';
  const info = (l, v) => v ? `<div class="row s"><span>${l}</span><b>${v}</b></div>` : '';
  const defAcc = NAMES.find(n => !(s.acc || []).includes(n)) || NAMES[0];
  dlg.innerHTML = `<div class="fiche">
  <div class="fgal" id="fgal">${ph.length ? ph.map((p, i) => `<img src="${p}" data-big="${i}" alt="">`).join('') : bNone(s.brand, 'pnoimg')}</div>
  <div class="fdots"></div>
  <button type="button" class="fx" id="fx" aria-label="Fermer">✕</button>
  ${(i => i >= 0 && LASTLIST.length > 1 ? `<div class="fpn"><button type="button" id="fPrev" ${i ? '' : 'disabled'}>‹</button><span>${i + 1} / ${LASTLIST.length}</span><button type="button" id="fNext" ${i < LASTLIST.length - 1 ? '' : 'disabled'}>›</button></div>` : '')(LASTLIST.indexOf(id))}
  <div class="fbody">
    ${retOf(s) ? retSw() : ''}<div class="pbrand">${bTag(s.brand)}${s.code ? `<span class="fcode">${esc(s.code)}</span>` : ''}</div><h2 class="fname">${esc(noBrand(String(s.model || '').trim() || artName(s), s.brand) || s.brand)}</h2>
    <div class="fmeta"><span class="pill static p-${pill[0]}">${pill[1]}</span>${s.size ? `<span class="psize">${esc(s.size)}</span>` : ''}${s.qty > 1 ? `<span class="psize">×${s.qty}</span>` : ''}${st === 'stock' && ageDays(s) >= 30 ? `<span class="psize">💤 ${ageDays(s)} j</span>` : ''}</div>
    ${accTags(s)}
    ${live && lotMates(s).length ? `<div class="auto">🧺 Posté en lot avec : ${lotMates(s).map(x => `<b>${x.code ? esc(x.code) + ' ' : ''}${esc(niceBrand((x.brand || '').toUpperCase()))} ${esc(artName(x))}${x.size ? ' ' + esc(x.size) : ''}</b>`).join(', ')}<div class="btns" style="margin-top:6px">${st === 'stock' ? '<button type="button" class="b" id="fLotSell">💰 Vendre le lot</button>' : ''}<button type="button" class="b sec" id="fLotOut">Retirer du lot</button></div></div>` : ''}
    ${st === 'vendu' ? `<div class="fsteps">${[['💰', 'Vendu', s.soldDate], ['📦', 'Expédié', s.shipDate], ['🏠', 'Livré', s.delivered], ['✅', 'Finalisé', s.fini]].map(([ic, l, d], k) => `<button type="button" class="fst${k < STG(s) ? ' on' : k === STG(s) ? ' cur' : ''}" data-stg="${k}">${ic} ${l}${d && k <= STG(s) ? `<small>${dfr(d).slice(0, 5)}</small>` : ''}</button>`).join('')}</div>` : ''}
    <div class="fprice">${st === 'vendu' ? `<b>${eur(num(s.real))}</b>${pctA(s.real, s) ? `<span class="ppa">${pctA(s.real, s)} du prix d’achat</span>` : ''}<span class="s">vendu le ${dfr(s.soldDate)}${s.soldAcc ? ' sur ' + esc(s.soldAcc) : ''}</span>` : live ? `<b>${eur(prixFinal(s))}</b>${pctA(prixFinal(s), s) ? `<span class="ppa">${pctA(prixFinal(s), s)} du prix d’achat</span>` : ''}<span class="s">prix conseillé${baisse(s) ? ' (−' + baisse(s) + ' %)' : ''}</span>` : `<b class="mut">${eur(num(s.buy))}</b><span class="s">prix d’achat</span>`}</div>
    ${(s.toRemove || []).length ? `<div class="auto">⚠️ Encore en ligne sur : <div class="btns" style="margin-top:6px">${s.toRemove.map(n => `<button type="button" class="b sec" data-frm="${esc(n)}">✓ Retiré de ${esc(n)}</button>`).join('')}</div></div>` : ''}
    <div class="finfo">${info('Prix d’achat', num(s.buy) ? eur(num(s.buy)) : '')}${info('Prix espéré', num(s.expected) ? eur(num(s.expected)) : '')}${info('Bénéfice', st === 'vendu' ? eur(profit(s)) : '')}${info('En stock depuis', st === 'stock' && ageDays(s) !== null ? ageDays(s) + ' j' : '')}${info('En ligne depuis', st === 'stock' && s.online ? daysBetween(s.online, today()) + ' j' : '')}${info('Commande', o ? esc(o.site) + ' · ' + dfr(o.date) : '')}${(s.prices || []).length > 1 ? info('Prix', s.prices.map(x => eur(x.p)).join(' → ')) : ''}${info('Expédié le', s.shipDate ? dfr(s.shipDate) : '')}${info('Livré le', s.delivered ? dfr(s.delivered) : '')}${info('Finalisé le', s.fini ? dfr(s.fini) : '')}${info('Favoris', s.favs ? '❤️ ' + s.favs : '')}${info('Offres reçues', (s.offers || []).length ? s.offers.slice(-4).map(o => (o.p ? eur(o.p) : '?') + ' (' + dfr(o.d) + ')').join(' · ') : '')}${info('Retours acheteur', (s.returns || []).length ? s.returns.map(r => dfr(r.d)).join(', ') : '')}</div>
    ${st === 'vendu' ? `<div class="btns" style="margin-top:12px;flex-wrap:wrap">${lbOf(s) && s.ship === 'a' ? '<button type="button" class="b sec" id="fLbl">🖨️ Bordereau</button>' : ''}<button type="button" class="b sec" id="fTrack">🚚 ${s.track ? 'N° ' + esc(s.track) : 'N° de suivi'}</button>${s.track ? `<a class="b sec" href="${trackUrl(s.track, s.carrier)}" target="_blank" rel="noopener">🔗 Suivre</a>` : ''}${s.ship === 'e' ? '<button type="button" class="b" id="fDeliv">✅ Livré</button>' : ''}<button type="button" class="b sec" id="fRet">🔁 Retour acheteur</button></div>` : ''}
    <div class="btns" style="margin-top:12px"><a class="b sec" href="${marketUrl(s)}" target="_blank" rel="noopener">🔎 Prix sur Vinted</a></div>
    ${live && NAMES.length ? `<div class="row s facc"><span>Partager sur</span><select id="fAcc">${NAMES.map(n => `<option ${n === defAcc ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>` : ''}
    ${live && retOf(s) ? `<div class="row s facc"><span>Photos à envoyer</span>${retSw('rs2')}</div>` : ''}
    <div class="s" id="shMsg"></div>
  </div>
  <div class="fbar"><button type="button" class="b sec" id="fEdit">✏️ Modifier</button>${st === 'vendu' && s.ship === 'a' ? `<button type="button" class="b" data-ship="${s.id}" id="fShip">✅ Expédié</button>` : ''}${live ? `<button type="button" class="b sec" id="fShare">📤 Partager</button>${st === 'stock' ? '<button type="button" class="b" id="fSell">✅ Vendu</button>' : ''}` : ''}</div></div>`;
  const gal = $('#fgal');
  const dots = () => dlg.querySelector('.fdots').innerHTML = ph.length > 1 ? ph.map((_, i) => `<i class="${i ? '' : 'on'}"></i>`).join('') : '', galB = () => { gal.querySelectorAll('[data-big]').forEach(im => im.onclick = () => bigPhoto(ph, +im.dataset.big)); dots(); }, ori = ph;
  galB();
  const RV = retOf(s) ? retBind(dlg.querySelector('.fiche'), () => retPhotos(s), L => { if (CURF !== id || !gal.isConnected || (!L && ph === ori)) return; ph = L || ori; gal.innerHTML = ph.map((p, i) => `<img src="${p}" data-big="${i}" alt="">`).join(''); gal.scrollLeft = 0; galB(); }, retDef(s)) : null;
  gal.onscroll = () => { const i = Math.round(gal.scrollLeft / gal.clientWidth); dlg.querySelectorAll('.fdots i').forEach((d, k) => d.classList.toggle('on', k === i)); };
  $('#fx').onclick = () => dlg.close();
  if ($('#fPrev')) { $('#fPrev').onclick = () => ficheStep(id, -1); $('#fNext').onclick = () => ficheStep(id, 1); }
  fichePager(dlg.querySelector('.fbody'), id);
  if (dir && !CALM()) { const fi = dlg.querySelector('.fiche'); fi.classList.add(dir > 0 ? 'fin-r' : 'fin-l'); }
  $('#fEdit').onclick = () => formStock(id);
  dlg.querySelectorAll('[data-frm]').forEach(b => b.onclick = () => { rmAcc(s.id + '|' + b.dataset.frm); render(); ficheStock(id); });
  if ($('#fSell')) $('#fSell').onclick = () => quickSell(s);
  if ($('#fLotSell')) $('#fLotSell').onclick = () => { LOT = new Set([s.id, ...lotMates(s).filter(x => x.status === 'stock').map(x => x.id)]); lotAction('sell'); };
  if ($('#fLotOut')) $('#fLotOut').onclick = () => { if (!confirm('Retirer cet article du lot ?')) return; const m = lotMates(s); delete s.lp; if (m.length === 1) delete m[0].lp; save(); render(); ficheStock(s.id); };
  if ($('#fShip')) $('#fShip').onclick = () => { s.ship = 'e'; s.shipDate = today(); lotSync(s); save(); render(); ficheStock(id); };
  if ($('#fLbl')) $('#fLbl').onclick = () => lbOpen(s);
  if ($('#fTrack')) $('#fTrack').onclick = () => formTrack(s);
  if ($('#fDeliv')) $('#fDeliv').onclick = () => { s.ship = 'l'; s.delivered = today(); lotSync(s); buzz(15); save(); render(); ficheStock(id); };
  if ($('#fRet')) $('#fRet').onclick = () => buyerReturn(s);
  dlg.querySelectorAll('[data-stg]').forEach(b => b.onclick = () => { const n = +b.dataset.stg; if (n === STG(s)) return; setStage(s, n); lotSync(s); buzz(15); save(); render(); ficheStock(id); });
  if ($('#fShare')) $('#fShare').onclick = async () => {
    const acc = $('#fAcc') ? $('#fAcc').value : '', a = annonce(s, s.etat || ETATS[0], baisse(s)), m = $('#shMsg');
    m.textContent = '…';
    try {
      const R = RV ? await RV.get() : null, r = await shareListing(R || ori, a.titre, a.desc, acc, R && { f: s.ret.f, id: s.id });
      m.innerHTML = esc(r) + (s.status === 'stock' && (acc ? !(s.acc || []).includes(acc) : !s.online) ? `<div class="btns" style="margin-top:8px"><button type="button" class="b" id="fOnl">🟢 Marquer en ligne${acc ? ' sur ' + esc(acc) : ''}</button></div>` : '');
      if ($('#fOnl')) $('#fOnl').onclick = () => { setOnline(s, acc); save(); render(); ficheStock(id); };
    } catch (e) { m.textContent = 'Partage impossible : ' + e.message; }
  };
  markCur(id);
  openPanel(true);
}
/* vente rapide : depuis la fiche ou en glissant la carte vers la gauche */
function quickSell(s, pre) {
  pre = pre || {};
  const NAMES = accNames(), acc = s.acc || [], def = pre.acc || (acc.length === 1 ? acc[0] : '');
  dlg.innerHTML = `<form method="dialog" id="f"><h3 style="margin:0">✅ Vendu${s.qty > 1 ? ' (1 exemplaire)' : ''}</h3><div class="s">${esc(s.brand)} · ${esc(artName(s))}${s.size ? ' · ' + esc(s.size) : ''}</div>
  <div class="g2"><div><label>Prix de vente €</label><input name="real" inputmode="decimal" required value="${pre.real ? String(pre.real).replace('.', ',') : Math.ceil(prixFinal(s)) || ''}"></div><div><label>Date</label><input name="date" type="date" value="${today()}"></div></div>
  ${NAMES.length ? `<label>Vendu sur</label><div class="chips">${NAMES.map(n => `<label class="chip acck"><input type="radio" name="acc" value="${esc(n)}" ${n === def ? 'checked' : ''}>${accDot(n)}${esc(n)}</label>`).join('')}</div>` : ''}
  <div class="s" id="qsPct"></div><div class="s" id="qsMsg"></div><div class="btns"><button type="button" class="b sec" id="cx">Annuler</button><button class="b">Vendu</button></div></form>`;
  const f = $('#f');
  const upd = () => { const v = pctA(f.elements.real.value, s); $('#qsPct').innerHTML = v ? `<b>${v}</b> du prix d’achat (${eur(num(s.buy))})` : ''; };
  f.oninput = upd; upd();
  f.onsubmit = () => {
    const real = num(f.elements.real.value), date = f.elements.date.value || today(), sa = NAMES.length ? (new FormData(f).get('acc') || '') : '';
    if (NAMES.length && acc.length > 1 && !sa) { $('#qsMsg').textContent = 'Choisis le compte où il a été vendu.'; return false; }
    if ((s.qty || 1) > 1) { const c = { ...s, id: uid(), qty: 1, status: 'vendu', real, soldDate: date }; delete c.acc; delete c.toRemove; if (sa) c.soldAcc = sa; else delete c.soldAcc; markSold(c); s.qty--; DB.stock.push(c); }
    else { s.status = 'vendu'; s.real = real; s.soldDate = date; markSold(s); if (sa) s.soldAcc = sa; if (acc.length) { closeListing(s, sa); delete s.acc; } }
    buzz(25); flashCard(s.id, 'bye', () => { save(); render(); });
  };
  $('#cx').onclick = () => dlg.close();
  openPanel();
}
/* glisser une carte : droite = en ligne, gauche = vendu (écran tactile) */
function quickOnline(s) {
  const NAMES = accNames();
  if (NAMES.length > 1) {
    dlg.innerHTML = `<form method="dialog" id="f"><h3 style="margin:0">🟢 En ligne sur</h3><div class="s">${esc(s.brand)} · ${esc(artName(s))}${s.size ? ' · ' + esc(s.size) : ''}</div>
    <div class="btns" style="flex-wrap:wrap">${NAMES.map(n => `<button type="button" class="b ${(s.acc || []).includes(n) ? 'sec' : ''}" data-qo="${esc(n)}" ${(s.acc || []).includes(n) ? 'disabled' : ''}>${accDot(n)}${esc(n)}${(s.acc || []).includes(n) ? ' ✓' : ''}</button>`).join('')}</div>
    <div class="btns"><button type="button" class="b sec" id="cx">Fermer</button></div></form>`;
    dlg.querySelectorAll('[data-qo]').forEach(b => b.onclick = () => { setOnline(s, b.dataset.qo); dlg.close(); flashCard(s.id, 'onl', () => { save(); render(); }); });
    $('#cx').onclick = () => dlg.close();
    return openPanel();
  }
  setOnline(s, NAMES[0] || ''); flashCard(s.id, 'onl', () => { save(); render(); });
}
function swipeable(el) {
  let x0 = 0, y0 = 0, dx = 0, mode = '';
  el.addEventListener('touchstart', e => { const t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; dx = 0; mode = ''; el.style.transition = 'none'; }, { passive: true });
  el.addEventListener('touchmove', e => {
    const t = e.touches[0], ddx = t.clientX - x0, ddy = t.clientY - y0;
    if (!mode) { if (Math.abs(ddx) > 12 && Math.abs(ddx) > Math.abs(ddy) * 1.5) mode = 'h'; else if (Math.abs(ddy) > 10) mode = 'v'; }
    if (mode !== 'h') return;
    e.preventDefault(); dx = ddx;
    el.style.transform = `translateX(${dx}px) rotate(${dx / 40}deg)`;
    const z = dx > 70 ? 'r' : dx < -70 ? 'l' : ''; if (z && el._z !== z) buzz(10); el._z = z;
    el.classList.toggle('swr', dx > 70); el.classList.toggle('swl', dx < -70);
  }, { passive: false });
  el.addEventListener('touchend', () => {
    el.style.transition = ''; el.style.transform = ''; el.classList.remove('swr', 'swl');
    if (mode !== 'h') return;
    el._sw = true; setTimeout(() => el._sw = false, 400);
    const s = DB.stock.find(x => x.id === el.dataset.id); if (!s || s.status !== 'stock') return;
    if (dx > 70) quickOnline(s); else if (dx < -70) quickSell(s);
  });
}

/* ---------- accueil : tableau de bord ---------- */
function ring(v, g, lab, sub) {
  const p = g > 0 ? Math.min(1, v / g) : 0, C = 2 * Math.PI * 30;
  return `<div class="ring"><svg viewBox="0 0 76 76"><circle cx="38" cy="38" r="30" class="rbg"/><circle cx="38" cy="38" r="30" class="rfg" style="stroke-dasharray:${C};stroke-dashoffset:${C * (1 - p)}${p >= 1 ? ';stroke:var(--ok)' : ''}"/><text x="38" y="43" text-anchor="middle">${Math.round(p * 100)}%</text></svg><div><b>${lab}</b><div class="s">${sub}</div></div></div>`;
}
function heroCard() {
  const x = monthSales(curMonth()), d = new Date(), ms = [];
  for (let i = 5; i >= 0; i--) { const y = new Date(d.getFullYear(), d.getMonth() - i, 1); ms.push(y.getFullYear() + '-' + String(y.getMonth() + 1).padStart(2, '0')); }
  const vals = ms.map(m => monthSales(m).ben), max = Math.max(1, ...vals), prev = vals[4];
  const diff = prev > 0 ? Math.round((x.ben - prev) / prev * 100) : null;
  const bars = `<svg viewBox="0 0 180 70" class="spark" aria-hidden="true">${vals.map((v, i) => { const h = Math.max(3, Math.round(v / max * 52)); return `<rect x="${i * 30 + 6}" y="${56 - h}" width="18" height="${h}" rx="4" class="${i === 5 ? 'cur' : ''}"/><text x="${i * 30 + 15}" y="68" text-anchor="middle">${MOIS[+ms[i].slice(5) - 1].slice(0, 3)}</text>`; }).join('')}</svg>`;
  const fm = sumFrais(fraisIn([curMonth()]));
  return `<div class="hero"><div class="hl"><small>Bénéfice en ${moisLong()}</small><b data-count="${x.ben}">${eur(x.ben)}</b><div class="s">${x.n} vente${x.n > 1 ? 's' : ''} · CA ${eur(x.ca)}${fm ? ' · net ' + eur(x.ben - fm) : ''}${diff !== null ? ` · <span class="${diff >= 0 ? 'pos' : 'neg'}">${diff >= 0 ? '▲' : '▼'} ${Math.abs(diff)} %</span>` : ''}</div>${forecast()}</div>${bars}</div>`;
}

/* ---------- achats : logo du site ---------- */
/* vrais logos : icône du site officiel de la marque, par le service d'icônes de Google (réglage « Logos des marques ») */
const LOGOS = { gymshark: 'gymshark.com', on: 'on.com', onrunning: 'on.com', aloyoga: 'aloyoga.com', alo: 'aloyoga.com', teveo: 'teveo.com', aybl: 'aybl.com', victoriassecret: 'victoriassecret.com', victoriasecret: 'victoriassecret.com', bellesdespins: 'bellesdespins.com', thenorthface: 'thenorthface.com', northface: 'thenorthface.com', zalando: 'zalando.fr', nike: 'nike.com', jordan: 'jordan.com', adidas: 'adidas.fr', lululemon: 'lululemon.com', vinted: 'vinted.fr', asos: 'asos.com', decathlon: 'decathlon.fr', shein: 'shein.com', zara: 'zara.com', uniqlo: 'uniqlo.com', jdsports: 'jdsports.fr', courir: 'courir.com', puma: 'puma.com', newbalance: 'newbalance.fr', underarmour: 'underarmour.fr', ellesse: 'ellesse.com', oneractive: 'oneractive.com', vuori: 'vuoriclothing.com', sweatybetty: 'sweatybetty.com', reebok: 'reebok.com', fila: 'fila.com', hm: 'hm.com', levis: 'levi.com', ralphlauren: 'ralphlauren.fr', poloralphlauren: 'ralphlauren.fr', tommyhilfiger: 'tommy.com', lacoste: 'lacoste.com', carhartt: 'carhartt-wip.com', carharttwip: 'carhartt-wip.com', stussy: 'stussy.com', patagonia: 'patagonia.com', columbia: 'columbia.com', salomon: 'salomon.com', asics: 'asics.com', hoka: 'hoka.com', champion: 'champion.com', calvinklein: 'calvinklein.fr', bershka: 'bershka.com', stradivarius: 'stradivarius.com', pullbear: 'pullandbear.com', pullandbear: 'pullandbear.com', mango: 'mango.com', skims: 'skims.com', nvgtn: 'nvgtn.com', darcsport: 'darcsport.com', youngla: 'youngla.com', fabletics: 'fabletics.fr', converse: 'converse.com', vans: 'vans.fr', arcteryx: 'arcteryx.com', moncler: 'moncler.com', napapijri: 'napapijri.fr' };
let LOGOON = localStorage.getItem('resell-logos') !== '0';
const bLogo = (b, cl) => { const d = LOGOON && LOGOS[fold(String(b || '')).replace(/[^a-z0-9]/g, '')]; return d ? `<img class="${cl || 'blogo'}" src="https://www.google.com/s2/favicons?domain=${d}&sz=128" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : ''; };
const bTag = b => bLogo(b) + esc(b);
/* article sans photo : l'initiale, recouverte par le logo quand il existe */
const bNone = (b, cl) => { const l = bLogo(b, 'blogo-xl'); return `<div class="${cl}${l ? ' haslogo' : ''}">${esc((b || '?').slice(0, 1))}${l}</div>`; };
function siteLogo(site) {
  const n = String(site || '?').trim(); let h = 0; for (const c of n.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const ini = n.split(/[\s.-]+/).filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase() || '?';
  return `<span class="slogo" style="--c:${ACOL[h % ACOL.length]}">${esc(ini)}${bLogo(site, 'blogo-in')}</span>`;
}

/* ---------- photos nettes : 1080 px, compressées sous ~150 ko (moins au-delà de 5 photos : l'article doit rester < 1 Mo en ligne) ---------- */
function fitJpeg(src, w, h, max = 150000, side = 1080, q0 = 0.82) {
  let k = Math.min(1, side / Math.max(w, h)), q = q0, out = '';
  const c = document.createElement('canvas'), x = c.getContext('2d');
  for (let n = 0; n < 12; n++) {
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    x.drawImage(src, 0, 0, c.width, c.height);
    out = c.toDataURL('image/jpeg', q);
    if (out.length <= max) break;
    if (q > 0.62) q -= 0.08; else k *= 0.85;
  }
  return out;
}

/* ---------- sauvegarde automatique (PC) ---------- */
let BAK = {}; try { BAK = JSON.parse(localStorage.getItem('resell-bak') || '{}'); } catch (e) {}
const saveBak = () => localStorage.setItem('resell-bak', JSON.stringify(BAK));
async function backupNow(auto) {
  if (!DESK || !BAK.dir) return false;
  let ok = false;
  try {
    const r = await fetch('/sauvegarde', { method: 'POST', headers: { 'X-Token': window.RESELL_APP.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ dossier: BAK.dir }) });
    const j = await r.json().catch(() => ({})); ok = r.ok;
    if (ok) { BAK.last = today(); BAK.err = ''; } else BAK.err = j.erreur || 'erreur';
  } catch (e) { BAK.err = 'erreur'; }
  saveBak(); if ((!auto || BAK.err) && view === 'data' && !dlg.open) render();
  return ok;
}
function autoBackup() { if (DESK && BAK.dir && (!BAK.last || daysBetween(BAK.last, today()) >= 7)) setTimeout(() => backupNow(true), 20000); }
function bakCard() {
  if (!DESK) return '';
  return `<div class="card"><h3>🗄️ Sauvegarde automatique</h3><div class="row s"><span>Dossier</span><b style="word-break:break-all;text-align:right">${BAK.dir ? esc(BAK.dir) : 'aucun'}</b></div>${BAK.dir ? `<div class="row s"><span>Dernière</span><b>${BAK.last ? dfr(BAK.last) : '—'}${BAK.err ? ' · ⚠️ ' + esc(BAK.err) : ''}</b></div><div class="s">Chaque semaine · 8 dernières gardées · photos comprises</div>` : ''}
  <div class="btns"><button class="b sec" data-a="bakDir">📁 ${BAK.dir ? 'Changer de dossier' : 'Choisir le dossier'}</button>${BAK.dir ? '<button class="b" data-a="bakNow">Sauvegarder maintenant</button>' : ''}</div></div>`;
}

/* ---------- rappels : baisse de prix, envois ---------- */
const onlineDays = s => s.status === 'stock' && s.online ? daysBetween(s.lastDrop || s.online, today()) : 0;
function dropList() {
  return DB.stock.filter(s => onlineDays(s) >= 30).map(s => { const cur = Math.ceil(num(s.expected) || prixConseille(s)); return { s, cur, to: Math.max(1, Math.floor(cur * 0.9)) }; }).filter(x => x.cur > 1).sort((a, b) => onlineDays(b.s) - onlineDays(a.s));
}
function dropCard() {
  const L = dropList(); if (!L.length) return '';
  return `<div class="card"><h3>📉 À baisser sur Vinted (${L.length})</h3>${L.slice(0, 8).map(({ s, cur, to }) => `<div class="res" data-os="${s.id}"><div class="row"><span><b>${esc(s.brand)}</b> · ${esc(artName(s))}${s.size ? ' · ' + esc(s.size) : ''}</span><span class="s">${onlineDays(s)} j sans vente</span></div><div class="row s" style="margin-top:6px"><span>${eur(cur)} → <b>${eur(to)}</b></span><button type="button" class="b sec" data-drop="${s.id}|${to}" style="flex:none;padding:6px 12px">✓ Baissé</button></div></div>`).join('')}</div>`;
}
const lotMates = s => s.lp ? DB.stock.filter(x => x.lp === s.lp && x.id !== s.id && (x.status === 'stock' || x.status === 'attente')) : [];
/* un article d'un lot vendu seul : le lot n'existe plus sur Vinted */
function lotBreak(o) {
  const m = lotMates(o); m.forEach(x => delete x.lp); delete o.lp;
  if (m.length) setTimeout(() => toast('⚠️ Cet article était dans un lot : supprime l’annonce du lot sur Vinted'), 400);
}
const markSold = o => { clearTimeout(window.lblT); window.lblT = setTimeout(() => { if (ntApply()) { save(true); if (!dlg.open) render(); } }, 900); if (o.lp && !o.lot) lotBreak(o); o.ship = 'a'; if (!o.soldDate || o.soldDate === today()) o.soldAt = new Date().toISOString(); else delete o.soldAt; };
/* un colis par vente : les articles vendus en lot partent ensemble */
function shipGroups() {
  const G = new Map();
  DB.stock.filter(s => s.status === 'vendu' && s.ship === 'a').forEach(s => { const k = s.lot ? 'l' + s.lot : s.id; if (!G.has(k)) G.set(k, []); G.get(k).push(s); });
  return [...G.values()];
}
const lotCode = s => s.code ? `<b>${esc(s.code)}</b>` : esc(s.brand);
const lotTot = L => eur(L.reduce((t, s) => t + num(s.real) * (s.qty || 1), 0));
const shImg = s => { const p = photosOf(s)[0]; return p ? `<img class="shimg" src="${p}" alt="" loading="lazy">` : '<span class="shimg">📦</span>'; };
const lotNames = L => L.map(s => `<div class="shl">${shImg(s)}<span>${s.code ? '<b>' + esc(s.code) + '</b> · ' : ''}${esc(s.brand)} · ${esc(artName(s))}${s.size ? ' · ' + esc(s.size) : ''}</span></div>`).join('');
function shipCard() {
  const G = shipGroups().sort((a, b) => (a[0].soldDate || '').localeCompare(b[0].soldDate || ''));
  if (!G.length) return '';
  return `<div class="card"><h3>📦 À expédier (${G.length})</h3>${G.map(L => { const s = L[0], n = s.soldDate ? daysBetween(s.soldDate, today()) : 0; return `<div class="res" data-os="${s.id}"><div class="row"><span>${L.length > 1 ? `🧺 <b>Lot de ${L.length}</b> · ${lotTot(L)}` : `<span class="shl">${shImg(s)}<span>${s.code ? '<b>' + esc(s.code) + '</b> · ' : ''}<b>${esc(s.brand)}</b> · ${esc(artName(s))}${s.size ? ' · ' + esc(s.size) : ''}</span></span>`}</span><span class="shb">${lbOf(s) ? `<button type="button" class="b sec" data-lbl="${s.id}" title="Bordereau" aria-label="Bordereau">🖨️</button>` : ''}<button type="button" class="b" data-ship="${L.map(x => x.id).join(',')}">✅ Expédié</button></span></div>${L.length > 1 ? `<div class="s" style="margin:6px 0">${lotNames(L)}</div>` : ''}<div class="s">vendu le ${dfr(s.soldDate)}${s.soldAcc ? ' · ' + accDot(s.soldAcc) + esc(s.soldAcc) : ''}${n >= 3 ? ` · <b class="neg">${n} j</b>` : ''}</div></div>`; }).join('')}</div>`;
}

/* ---------- frais et dépenses ---------- */
const FCATS = ['Emballage', 'Envoi', 'Boost / mise en avant', 'Dressing en vitrine', 'Autre'];
const fraisIn = months => { const set = new Set(months); return (DB.frais || []).filter(f => f.date && set.has(f.date.slice(0, 7))); };
const sumFrais = L => L.reduce((t, f) => t + num(f.amount), 0);
function fraisCard(months, per) {
  const L = fraisIn(months).sort((a, b) => b.date.localeCompare(a.date)), tot = sumFrais(L), byCat = {};
  L.forEach(f => byCat[f.cat || 'Autre'] = (byCat[f.cat || 'Autre'] || 0) + num(f.amount));
  return `<div class="card"><h3>🧾 Frais ${per}${tot ? ' · ' + eur(tot) : ''}</h3>${L.length ? `<div class="chips" style="margin:4px 0 8px">${Object.entries(byCat).sort((a, b) => b[1] - a[1]).map(([c, v]) => `<span class="psize">${esc(c)} · ${eur(v)}</span>`).join('')}</div>` + L.slice(0, 12).map(f => `<div class="res" data-fr="${f.id}"><div class="row"><span>${dfr(f.date)} · ${esc(f.label || f.cat || 'Frais')}${f.acc ? ' · ' + accDot(f.acc) + esc(f.acc) : ''}</span><b class="neg">−${eur(num(f.amount))}</b></div></div>`).join('') + (L.length > 12 ? `<div class="s" style="margin-top:6px">+ ${L.length - 12} autres</div>` : '') : '<p>Aucun frais noté.</p>'}
  <div class="btns"><button class="b sec" data-a="fraisAdd">+ Ajouter un frais</button></div></div>`;
}
function formFrais(id) {
  DB.frais = DB.frais || [];
  const f0 = DB.frais.find(x => x.id === id) || { date: today(), cat: FCATS[0] }, NAMES = accNames();
  dlg.innerHTML = `<form method="dialog" id="f"><h3 style="margin:0">${id ? 'Modifier le' : 'Nouveau'} frais</h3>
  <div class="g2"><div><label>Montant €</label><input name="amount" inputmode="decimal" required value="${f0.amount ?? ''}"></div><div><label>Date</label><input name="date" type="date" value="${f0.date}"></div></div>
  <label>Catégorie</label><div class="chips">${FCATS.map(c => `<label class="chip acck"><input type="radio" name="cat" value="${esc(c)}" ${f0.cat === c ? 'checked' : ''}>${esc(c)}</label>`).join('')}</div>
  <label>Détail</label><input name="label" placeholder="facultatif" value="${esc(f0.label || '')}">
  ${NAMES.length ? `<label>Compte</label><select name="acc"><option value="">—</option>${NAMES.map(n => `<option ${f0.acc === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>` : ''}
  <div class="btns">${id ? '<button type="button" class="b del" id="del">Suppr.</button>' : ''}<button type="button" class="b sec" id="cx">Annuler</button><button class="b">OK</button></div></form>`;
  const f = $('#f');
  f.onsubmit = () => {
    const d = Object.fromEntries(new FormData(f)), amount = r2(num(d.amount));
    if (!(amount > 0)) { f.elements.amount.focus(); return false; }
    const o = { id: f0.id || uid(), date: d.date || today(), cat: d.cat || 'Autre', label: (d.label || '').trim(), amount };
    if (d.acc) o.acc = d.acc;
    upsert(DB.frais, o); save(); render();
  };
  $('#cx').onclick = () => dlg.close();
  if (id) $('#del').onclick = () => { if (confirm('Supprimer ce frais ?')) { DB.frais = DB.frais.filter(x => x.id !== id); save(); dlg.close(); render(); } };
  openPanel();
}

/* ---------- prix du marché ---------- */
const marketUrl = s => 'https://www.vinted.fr/catalog?search_text=' + encodeURIComponent([niceBrand(s.brand || ''), noBrand(baseModel(s.model) || s.type || '', s.brand)].filter(Boolean).join(' ').slice(0, 80)) + '&order=relevance';

/* ---------- bilan PDF (impression) ---------- */
function bilanPdf() {
  const months = periodMonths(), st = salesStats(months), T = st.tot, per = vYear || '12 derniers mois', fr = fraisIn(months), F = sumFrais(fr);
  const y = vYear || today().slice(0, 4), dac = dac7(y);
  const tr = (cells, b) => `<tr${b ? ' class="b"' : ''}>${cells.map(c => `<td>${c}</td>`).join('')}</tr>`;
  const tbl = (head, rows) => `<table><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr>${rows.join('')}</table>`;
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Bilan Resell ${per}</title><style>
  body{font:12px/1.45 system-ui,Segoe UI,Roboto,sans-serif;color:#111;margin:24px}h1{font-size:22px;margin:0}h2{font-size:14px;margin:22px 0 6px;border-bottom:2px solid #111;padding-bottom:3px}
  .sub{color:#555;margin:2px 0 14px}.kp{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}.kp div{border:1px solid #ccc;border-radius:8px;padding:8px}.kp small{color:#555;display:block}.kp b{font-size:16px}
  table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:4px 6px;border-bottom:1px solid #ddd}th{background:#f2f2f2}td:not(:first-child),th:not(:first-child){text-align:right}tr.b td{font-weight:700;border-top:2px solid #111}
  .note{color:#555;font-size:11px;margin-top:6px}@page{margin:14mm}</style></head><body>
  <h1>Bilan Resell · ${esc(per)}</h1><div class="sub">Édité le ${dfr(today())}</div>
  <div class="kp"><div><small>Ventes</small><b>${T.n}</b></div><div><small>Chiffre d’affaires</small><b>${eur(T.ca)}</b></div><div><small>Bénéfice</small><b>${eur(T.ben)}</b></div><div><small>Net (frais déduits)</small><b>${eur(T.ben - F)}</b></div></div>
  <h2>Par mois</h2>${tbl(['Mois', 'Ventes', 'CA', 'Bénéfice', 'Frais'], months.map(m => { const x = st.by[m]; return tr([mLabel(m), x.n, eur(x.ca), eur(x.ben), eur(sumFrais(fraisIn([m])))]); }).concat([tr(['Total', T.n, eur(T.ca), eur(T.ben), eur(F)], 1)]))}
  ${Object.keys(st.accs).some(Boolean) ? `<h2>Par compte Vinted</h2>${tbl(['Compte', 'Ventes', 'CA', 'Bénéfice'], Object.entries(st.accs).sort((a, b) => b[1].ca - a[1].ca).map(([k, x]) => tr([k ? esc(k) : 'Sans compte', x.n, eur(x.ca), eur(x.ben)])))}
  <h2>Seuil DAC7 ${y} (30 ventes ou 2 000 € par compte)</h2>${tbl(['Compte', 'Ventes', 'CA', 'Seuil'], Object.entries(dac).map(([k, x]) => tr([k ? esc(k) : 'Sans compte', x.n, eur(x.ca), x.n >= 30 || x.ca >= 2000 ? 'atteint' : 'non atteint'])))}` : ''}
  <h2>Par marque</h2>${tbl(['Marque', 'Ventes', 'CA', '% du prix d’achat'], Object.entries(st.brands).sort((a, b) => b[1].ca - a[1].ca).map(([b, x]) => tr([esc(b), x.n, eur(x.ca), x.buy > 0 ? Math.round(x.ca / x.buy * 100) + ' %' : '—'])))}
  ${fr.length ? `<h2>Frais</h2>${tbl(['Catégorie', 'Montant'], Object.entries(fr.reduce((o, f) => (o[f.cat || 'Autre'] = (o[f.cat || 'Autre'] || 0) + num(f.amount), o), {})).map(([c, v]) => tr([esc(c), eur(v)])).concat([tr(['Total', eur(F)], 1)]))}` : ''}
  <h2>Achats et remboursements</h2>${tbl(['', 'Montant'], [tr(['Commandes passées', st.ach.n]), tr(['Payé', eur(st.ach.paid)]), tr(['Remboursé', eur(st.ach.ref)]), tr(['Reste à rembourser', eur(st.ach.reste)]), tr(['À traiter', eur(st.ach.trait)]), tr(['Jamais remboursé', eur(st.ach.perdu)])])}
  <div class="note">Bénéfice calculé comme dans Resell. Document indicatif, établi à partir des données saisies.</div></body></html>`;
  const fr2 = document.createElement('iframe'); fr2.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0';
  document.body.appendChild(fr2);
  const d = fr2.contentWindow.document; d.open(); d.write(html); d.close();
  setTimeout(() => { fr2.contentWindow.focus(); fr2.contentWindow.print(); setTimeout(() => fr2.remove(), 60000); }, 300);
}

/* ---------- accueil personnalisable ---------- */
const HOME = [['shortcuts', '⚡ Raccourcis'], ['kpis', 'Chiffres clés'], ['todo', '✅ À faire'], ['tip', '💡 Conseil du jour'], ['week', '🗓️ Cette semaine'], ['carousel', '🆕 Derniers ajouts'], ['alerts', '🔔 Retours et remboursements', false], ['ship', '📦 À expédier', false], ['remove', '⚠️ À retirer de Vinted', false], ['drop', '📉 À baisser', false], ['post', '📣 À mettre en vente', false], ['goal', '🎯 Objectif du mois'], ['att', '🚚 En attente de livraison'], ['dort', '💤 Stock qui dort'], ['recent', '✅ Dernières ventes']];
function homeOrder() {
  let L = []; try { L = JSON.parse(localStorage.getItem('resell-home') || '[]'); } catch (e) {}
  L = L.filter(x => x && HOME.some(h => h[0] === x.k));
  for (const [k, , on] of HOME) if (!L.some(x => x.k === k)) L.push({ k, on: on !== false });
  return L;
}
function formHome() {
  let L = homeOrder();
  const keep = () => { localStorage.setItem('resell-home', JSON.stringify(L)); render(); draw(); };
  const draw = () => {
    dlg.innerHTML = `<div><h3 style="margin:0 0 10px">⚙️ Personnaliser l’accueil</h3>${L.map((x, i) => `<div class="hrow"><label class="chk"><input type="checkbox" data-hon="${i}" ${x.on ? 'checked' : ''}>${esc(HOME.find(h => h[0] === x.k)[1])}</label><button type="button" class="b sec" data-hmv="${i}|-1" ${i ? '' : 'disabled'}>↑</button><button type="button" class="b sec" data-hmv="${i}|1" ${i < L.length - 1 ? '' : 'disabled'}>↓</button></div>`).join('')}
    <div class="btns"><button type="button" class="b sec" id="hreset">Par défaut</button><button type="button" class="b" id="cx">OK</button></div></div>`;
    dlg.querySelectorAll('[data-hon]').forEach(c => c.onchange = () => { L[+c.dataset.hon].on = c.checked; keep(); });
    dlg.querySelectorAll('[data-hmv]').forEach(b => b.onclick = () => { const [i, d] = b.dataset.hmv.split('|').map(Number); [L[i], L[i + d]] = [L[i + d], L[i]]; keep(); });
    $('#hreset').onclick = () => { L = HOME.map(([k, , on]) => ({ k, on: on !== false })); keep(); };
    $('#cx').onclick = () => dlg.close();
  };
  draw(); openPanel();
}

/* ---------- animations ---------- */
const CALM = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
let ANIM = true;
function countUp() {
  if (CALM()) return;
  document.querySelectorAll('[data-count]').forEach(el => {
    const v = +el.dataset.count, t0 = performance.now(), D = 700;
    const step = t => { const k = Math.min(1, (t - t0) / D), e = 1 - Math.pow(1 - k, 3); el.textContent = eur(v * e); if (k < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  });
}
/* petit effet sur la carte avant de redessiner (vendu / en ligne) */
function flashCard(id, cls, cb) {
  const el = document.querySelector(`.item.pc[data-id="${id}"]`);
  if (!el || CALM()) return cb();
  el.classList.add(cls); setTimeout(cb, 420);
}

/* ---------- vitrine ---------- */
let VIT = localStorage.getItem('resell-vit') === '1';

/* ---------- icône de l'onglet et de la fenêtre, couleur de la barre du téléphone ---------- */
function themeIcon() {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#0b7a82"/><path d="M24 14L12 21L16.5 31L21 29V50H43V29L47.5 31L52 21L40 14C38 19 26 19 24 14Z" fill="#fff" stroke="#fff" stroke-width="3" stroke-linejoin="round"/><path d="M26.5 40L31 35.5L34 38.5L38 33" fill="none" stroke="#ffc26e" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  let l = document.querySelector('link[rel="icon"]'); if (!l) { l = document.createElement('link'); l.rel = 'icon'; document.head.appendChild(l); }
  l.href = 'data:image/svg+xml,' + encodeURIComponent(svg);
  const m = document.querySelector('meta[name="theme-color"]'), h = getComputedStyle(document.documentElement).getPropertyValue('--hdr').trim(); if (m && h) m.content = h;
}

/* ---------- graphiques Ventes ---------- */
function donut(title, parts) {
  const tot = parts.reduce((t, p) => t + p[1], 0); if (!(tot > 0)) return '';
  let acc = 0;
  const segs = parts.map(([l, v, c]) => { const p = v / tot * 100, s = `<circle r="15.915" cx="21" cy="21" fill="none" stroke="${c}" stroke-width="6" stroke-dasharray="${p} ${100 - p}" stroke-dashoffset="${25 - acc}"><title>${esc(l)} : ${eur(v)} (${Math.round(p)} %)</title></circle>`; acc += p; return s; }).join('');
  return `<div class="donut"><div class="s"><b>${title}</b></div><svg viewBox="0 0 42 42">${segs}<text x="21" y="22.5" text-anchor="middle">${eur(tot).replace(/,\d\d/, '')}</text></svg><div class="leg">${parts.map(([l, v, c]) => `<div><i style="background:${c}"></i><span>${esc(l)}</span><b>${Math.round(v / tot * 100)} %</b></div>`).join('')}</div></div>`;
}
function pieCard(st) {
  const top = (obj, col) => { const E = Object.entries(obj).filter(([, x]) => x.ca > 0).sort((a, b) => b[1].ca - a[1].ca), out = E.slice(0, 5).map(([k, x], i) => [k || 'Sans compte', x.ca, col(k, i)]); const rest = E.slice(5).reduce((t, [, x]) => t + x.ca, 0); if (rest > 0) out.push(['Autres', rest, '#94a3b8']); return out; };
  const a = Object.keys(st.accs).some(Boolean) ? donut('Par compte', top(st.accs, k => k ? accColor(k) : '#94a3b8')) : '', b = donut('Par marque', top(st.brands, (k, i) => ACOL[i % ACOL.length]));
  return a || b ? `<div class="card"><h3>🥧 Répartition du CA</h3><div class="donuts">${a}${b}</div></div>` : '';
}
function cumCard() {
  const y = vYear || today().slice(0, 4), py = String(+y - 1), cur = today().slice(0, 7);
  const serie = yr => { let t = 0; return Array.from({ length: 12 }, (_, i) => { const m = yr + '-' + String(i + 1).padStart(2, '0'); if (m > cur) return null; t += monthSales(m).ben - sumFrais(fraisIn([m])); return t; }); };
  const A = serie(y), B = serie(py); if (!A.some(v => v) && !B.some(v => v)) return '';
  const all = A.concat(B).filter(v => v !== null), max = Math.max(1, ...all), min = Math.min(0, ...all), W = 600, H = 200, L = 8, R = 8, T = 18, Bt = 24;
  const X = i => L + i * (W - L - R) / 11, Y = v => T + (H - T - Bt) * (1 - (v - min) / (max - min || 1));
  const path = S => S.map((v, i) => v === null ? '' : `${X(i)},${Y(v)}`).filter(Boolean).join(' ');
  const last = A.reduce((k, v, i) => v === null ? k : i, -1);
  return `<div class="card"><h3>📈 Bénéfice net cumulé ${y}${last >= 0 ? ' · ' + eur(A[last]) : ''}</h3><div class="s"><span class="lg" style="background:var(--acc)"></span> ${y} · <span class="lg" style="background:var(--mut)"></span> ${py}</div>
  <svg viewBox="0 0 ${W} ${H}" class="chart cum"><line x1="0" x2="${W}" y1="${Y(0)}" y2="${Y(0)}" stroke="var(--line)"/>${B.some(v => v) ? `<polyline points="${path(B)}" fill="none" stroke="var(--mut)" stroke-width="2" stroke-dasharray="5 5"/>` : ''}
  ${last >= 0 ? `<polygon points="${X(0)},${Y(0)} ${path(A)} ${X(last)},${Y(0)}" fill="var(--acc)" opacity=".12"/><polyline points="${path(A)}" fill="none" stroke="var(--acc)" stroke-width="3" stroke-linejoin="round"/><circle cx="${X(last)}" cy="${Y(A[last])}" r="5" fill="var(--acc)"/>` : ''}
  ${MOIS.map((m, i) => `<text x="${X(i)}" y="${H - 6}" text-anchor="middle" font-size="11" fill="var(--mut)">${m.slice(0, 3)}</text>`).join('')}</svg></div>`;
}

/* ---------- recherche : récentes et raccourcis ---------- */
let RECENT = []; try { RECENT = JSON.parse(localStorage.getItem('resell-recent') || '[]'); } catch (e) {}
const keepRecent = v => { v = String(v || '').trim(); if (v.length < 2) return; RECENT = [v, ...RECENT.filter(x => x.toLowerCase() !== v.toLowerCase())].slice(0, 6); localStorage.setItem('resell-recent', JSON.stringify(RECENT)); };
function searchShortcuts() {
  const n = f => DB.stock.filter(s => statusMatch(s, f)).reduce((t, s) => t + (s.qty || 1), 0);
  const S = [['aexp', '', '📦 À expédier'], ['dort', '', '💤 Dort'], ['enligne', '', '🟢 En ligne'], ['aposter', '', '📣 À poster'], ['attente', '', '🚚 En attente']].map(([f, a, l]) => [f, a, l, n(f)]).filter(x => x[3]);
  for (const a of accNames()) { const c = DB.stock.filter(s => s.status === 'stock' && (s.acc || []).includes(a)).length; if (c) S.push(['enligne', a, '🟢 ' + a, c]); }
  return S.map(([f, a, l, c]) => `<span class="chip" data-gsf="${f}|${esc(a)}">${esc(l)} <b>${c}</b></span>`).join('');
}

/* ---------- codes courts (écrits à la main sur le sachet) ---------- */
const codeNum = c => { const m = /^A(\d+)$/.exec(c || ''); return m ? +m[1] : 0; };
const nextCode = () => 'A' + (DB.stock.reduce((t, s) => Math.max(t, codeNum(s.code)), 0) + 1);
function giveCode(o) { if (!o.code) o.code = nextCode(); return o; }
/* une seule fois, sur le PC une fois synchronisé : un code pour chaque article encore à vendre ou à expédier */
function codesMigrate() {
  if (!DESK || localStorage.getItem('resell-codes') === '1') return;
  if (CLOUD && CSTATE.phase !== 'ok' && CSTATE.phase !== 'nocloud') return;
  const L = DB.stock.filter(s => !s.code && (s.status === 'stock' || s.status === 'attente' || (s.status === 'vendu' && s.ship === 'a')));
  L.sort((a, b) => (stockSince(a) || '').localeCompare(stockSince(b) || '')).forEach(giveCode);
  localStorage.setItem('resell-codes', '1');
  if (L.length) save(true);
}
const codeTag = s => s.code ? `<span class="pcode">${esc(s.code)}</span>` : '';
const byCode = v => { const c = String(v || '').trim().toUpperCase(); return /^A\d+$/.test(c) ? DB.stock.filter(s => s.code === c) : []; };

/* ---------- modèles d'annonce par marque (synchronisés) ---------- */
const TPL_HELP = '{marque} {nom} {taille} {etat} {hashtags} {code}';
const tplFor = B => { const L = DB.cfg || []; return (L.find(x => x.id === 'tpl_' + B) || L.find(x => x.id === 'tpl_*') || {}).text || ''; };
function tplCard() {
  const L = (DB.cfg || []).filter(x => x.id.startsWith('tpl_'));
  return `<div class="card"><h3>📝 Modèles d’annonce</h3>${L.length ? L.map(x => `<div class="res" data-tpl="${esc(x.brand)}"><div class="row"><span><b>${x.brand === '*' ? 'Toutes les marques' : bTag(x.brand)}</b></span><span class="s">${esc(x.text.split('\n')[0].slice(0, 40))}…</span></div></div>`).join('') : '<p>Aucun modèle : la description standard est utilisée.</p>'}
  <div class="btns"><button class="b sec" data-a="tplAdd">+ Nouveau modèle</button></div></div>`;
}
function formTpl(brand) {
  DB.cfg = DB.cfg || [];
  const brands = [...new Set(DB.stock.map(s => s.brand).filter(Boolean))].sort(), cur = DB.cfg.find(x => x.id === 'tpl_' + brand);
  const def = cur ? cur.text : '{marque} – {nom}\n\nTaille : {taille}\nÉtat : {etat}\n\nEnvoi rapide et soigné 📦\nN’hésite pas si tu as des questions !\n\n{hashtags}';
  dlg.innerHTML = `<form method="dialog" id="f"><h3 style="margin:0">📝 Modèle d’annonce</h3>
  <label>Marque</label><select name="brand" ${cur ? 'disabled' : ''}><option value="*" ${brand === '*' ? 'selected' : ''}>Toutes les marques</option>${brands.map(b => `<option ${brand === b ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select>
  <label>Texte</label><textarea name="text" rows="11">${esc(def)}</textarea><div class="s">${TPL_HELP}</div>
  <label>Aperçu</label><div class="auto" id="tplPrev" style="white-space:pre-wrap"></div>
  <div class="btns">${cur ? '<button type="button" class="b del" id="del">Suppr.</button>' : ''}<button type="button" class="b sec" id="cx">Annuler</button><button class="b">OK</button></div></form>`;
  const f = $('#f');
  const prev = () => { const B = cur ? brand : f.elements.brand.value, s = DB.stock.find(x => x.status === 'stock' && (B === '*' || x.brand === B)) || { brand: B === '*' ? 'GYMSHARK' : B, model: 'Legging', size: 'M', code: 'A12' }; $('#tplPrev').textContent = annonce(s, ETATS[0], 0, f.elements.text.value).desc; };
  f.oninput = prev; prev();
  f.onsubmit = () => { const B = cur ? brand : f.elements.brand.value, text = f.elements.text.value.trim(); if (!text) return false; upsert(DB.cfg, { id: 'tpl_' + B, brand: B, text }); save(); render(); };
  $('#cx').onclick = () => dlg.close();
  if (cur) $('#del').onclick = () => { DB.cfg = DB.cfg.filter(x => x.id !== 'tpl_' + brand); save(); dlg.close(); render(); };
  openPanel();
}

/* ---------- rentabilité par commande : ventes + remboursé − payé ---------- */
function orderResult(a) {
  const L = DB.stock.filter(s => s.orderId === a.id), sold = L.filter(s => s.status === 'vendu'), open = L.filter(s => s.status === 'stock' || s.status === 'attente');
  const ventes = sold.reduce((t, s) => t + num(s.real) * (s.qty || 1), 0), res = ventes + num(a.refunded) - num(a.paid);
  const wait = calcAchat(a).reste > 0 || !!a.waiting || aTraiter(a) > 0;
  return { n: L.length, sold: sold.length, open: open.length, ventes, res, wait, done: L.length > 0 && !open.length && !wait };
}
function rentaCard() {
  const R = DB.achats.filter(a => num(a.paid) > 0).map(a => ({ a, ...orderResult(a) })).filter(x => x.n);
  if (!R.length) return '';
  const done = R.filter(x => x.done), tot = done.reduce((t, x) => t + x.res, 0), cours = R.filter(x => !x.done), tc = cours.reduce((t, x) => t + x.res, 0);
  const row = x => `<tr data-oa="${x.a.id}"><td>${esc(x.a.site)} · ${dfr(x.a.date)}</td><td>${eur(num(x.a.paid))}</td><td>${eur(x.ventes + num(x.a.refunded))}</td><td class="${x.res < 0 ? 'neg' : 'pos'}">${x.res >= 0 ? '+' : ''}${eur(x.res)}</td></tr>`;
  const best = done.slice().filter(x => x.res > 0).sort((a, b) => b.res - a.res).slice(0, 5), worst = done.slice().sort((a, b) => a.res - b.res).filter(x => x.res < 0).slice(0, 5);
  const head = l => `<tr><th>${l}</th><th>Payé</th><th>Revenu</th><th>Résultat</th></tr>`;
  return `<div class="card"><h3>💰 Rentabilité des commandes${done.length ? ' · ' + (tot >= 0 ? '+' : '') + eur(tot) : ''}</h3><div class="s">${done.length} commande${done.length > 1 ? 's' : ''} terminée${done.length > 1 ? 's' : ''} · ${R.length - done.length} en cours</div>${cours.length ? `<div class="row s" style="margin-top:6px"><span>⏳ En cours, pour l’instant</span><b class="${tc < 0 ? 'neg' : 'pos'}">${tc >= 0 ? '+' : ''}${eur(tc)}</b></div>` : ''}
  ${best.length ? `<table class="tbl" style="margin-top:8px">${head('🏆 Les plus rentables')}${best.map(row).join('')}</table>` : ''}${worst.length ? `<table class="tbl" style="margin-top:10px">${head('📉 En perte')}${worst.map(row).join('')}</table>` : ''}</div>`;
}
const rentaLine = a => { const x = orderResult(a); if (!x.n || !(num(a.paid) > 0) || !x.sold) return ''; return `<div class="s">💰 ${x.done ? 'Résultat' : 'Pour l’instant'} : <b class="${x.res < 0 ? 'neg' : 'pos'}">${x.res >= 0 ? '+' : ''}${eur(x.res)}</b>${x.done ? '' : x.open ? ` · ${x.open} encore à vendre` : ' · remboursement en attente'}</div>`; };

/* ---------- quand ça se vend ---------- */
const JOURS = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];
function whenCard() {
  const S = DB.stock.filter(s => s.status === 'vendu' && s.soldDate);
  if (S.length < 5) return '';
  const d = [0, 0, 0, 0, 0, 0, 0]; S.forEach(s => { d[(new Date(s.soldDate + 'T12:00').getDay() + 6) % 7] += s.qty || 1; });
  const H = S.filter(s => s.soldAt), h = Array(8).fill(0); H.forEach(s => { h[Math.floor(new Date(s.soldAt).getHours() / 3)] += s.qty || 1; });
  const bars = (vals, labs) => { const m = Math.max(1, ...vals), best = vals.indexOf(Math.max(...vals)); return `<div class="wbars">${vals.map((v, i) => `<div><b style="height:${Math.round(v / m * 72)}%" class="${i === best ? 'top' : ''}"></b><span>${labs[i]}</span><small>${v}</small></div>`).join('')}</div>`; };
  const bd = d.indexOf(Math.max(...d)), bh = h.indexOf(Math.max(...h));
  return `<div class="card"><h3>📅 Quand ça se vend</h3><div class="s">Meilleur jour : <b>${['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'][bd]}</b>${H.length >= 5 ? ` · meilleur créneau : <b>${bh * 3} h – ${bh * 3 + 3} h</b>` : ''}</div>${bars(d, JOURS)}
  ${H.length >= 5 ? bars(h, ['0h', '3h', '6h', '9h', '12h', '15h', '18h', '21h']) : `<div class="s" style="margin-top:6px">Heures : ${H.length}/5 ventes notées avec l’heure</div>`}</div>`;
}

/* ---------- délais moyens : vente → expédition → livraison → finalisé ---------- */
function delayCard() {
  const S = DB.stock.filter(s => s.status === 'vendu');
  const gap = (a, b) => { if (!a || !b) return null; const d = daysBetween(a, b); return d >= 0 && d <= 60 ? d : null; };
  const avg = L => L.length ? (L.reduce((x, y) => x + y, 0) / L.length).toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' j' : '—';
  const P = [['💰 → 📦 Vente → expédition', 'soldDate', 'shipDate'], ['📦 → 🏠 Expédition → livraison', 'shipDate', 'delivered', 1], ['🏠 → ✅ Livraison → finalisé', 'delivered', 'fini'], ['💰 → ✅ Vente → finalisé', 'soldDate', 'fini']]
    .map(([l, a, b, mn]) => [l, S.map(s => gap(s[a], s[b])).filter(x => x !== null && x >= (mn || 0))]);
  if (!P.some(([, L]) => L.length)) return '';
  const C = {}; S.forEach(s => { const g = gap(s.shipDate, s.delivered); if (g === null || g < 1) return; const k = (CARRIERS.find(c => c[0] === s.carrier) || [, 'Autre'])[1]; (C[k] = C[k] || []).push(g); });
  const late = S.filter(s => s.ship === 'a' && s.soldDate && daysBetween(s.soldDate, today()) >= 3).length;
  return `<div class="card"><h3>⏱️ Délais moyens</h3>${P.map(([l, L]) => `<div class="row s"><span>${l}</span><span><b>${avg(L)}</b>${L.length ? ` <span class="mut">(${L.length})</span>` : ''}</span></div>`).join('')}
  ${Object.keys(C).length ? `<div class="s" style="margin-top:8px"><b>Livraison par transporteur</b></div>${Object.entries(C).sort((a, b) => a[0].localeCompare(b[0])).map(([k, L]) => `<div class="row s"><span>${esc(k)}</span><span><b>${avg(L)}</b> <span class="mut">(${L.length})</span></span></div>`).join('')}` : ''}
  ${late ? `<div class="s" style="margin-top:8px">⚠️ <b>${late}</b> vente${late > 1 ? 's' : ''} pas encore expédiée${late > 1 ? 's' : ''} depuis 3 j ou plus</div>` : ''}</div>`;
}

/* ---------- vibrations (téléphone) ---------- */
const buzz = (ms = 12) => { try { if (navigator.vibrate && !CALM()) navigator.vibrate(ms); } catch (e) {} };

/* ---------- zoom photo (deux doigts, double-tap, molette) ---------- */
function zoomable(img, onIdle) {
  let sc = 1, x = 0, y = 0, d0 = 0, s0 = 1, p0 = null, lastTap = 0;
  const apply = () => { img.style.transform = `translate(${x}px,${y}px) scale(${sc})`; img.classList.toggle('zoomed', sc > 1.01); };
  const reset = () => { sc = 1; x = y = 0; apply(); };
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  img.style.touchAction = 'none';
  img.addEventListener('touchstart', e => {
    if (e.touches.length === 2) { d0 = dist(e.touches); s0 = sc; }
    else if (e.touches.length === 1) { const now = Date.now(); if (now - lastTap < 280) { sc > 1 ? reset() : (sc = 2.5, apply()); e.preventDefault(); } lastTap = now; p0 = { x: e.touches[0].clientX - x, y: e.touches[0].clientY - y }; }
  }, { passive: false });
  img.addEventListener('touchmove', e => {
    e.preventDefault();
    if (e.touches.length === 2 && d0) { sc = Math.min(5, Math.max(1, s0 * dist(e.touches) / d0)); if (sc === 1) x = y = 0; apply(); }
    else if (e.touches.length === 1 && sc > 1 && p0) { x = e.touches[0].clientX - p0.x; y = e.touches[0].clientY - p0.y; apply(); }
  }, { passive: false });
  img.addEventListener('touchend', e => { if (e.touches.length < 2) d0 = 0; });
  img.addEventListener('wheel', e => { e.preventDefault(); sc = Math.min(5, Math.max(1, sc * (e.deltaY < 0 ? 1.15 : 0.87))); if (sc === 1) x = y = 0; apply(); }, { passive: false });
  img.addEventListener('click', e => { e.stopPropagation(); if (sc > 1) reset(); else if (onIdle) onIdle(); });
  img.addEventListener('dblclick', e => { e.stopPropagation(); sc > 1 ? reset() : (sc = 2.5, apply()); });
}

/* ---------- fiche : article suivant / précédent ---------- */
let LASTLIST = [];
function ficheStep(id, d) {
  const L = LASTLIST.length ? LASTLIST : DB.stock.map(s => s.id), i = L.indexOf(id);
  if (i < 0) return;
  const j = i + d; if (j < 0 || j >= L.length) { buzz(30); return; }
  buzz(8); ficheStock(L[j], d);
}
function fichePager(el, id) {
  let x0 = 0, y0 = 0, mode = '';
  el.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; mode = ''; }, { passive: true });
  el.addEventListener('touchmove', e => { const dx = e.touches[0].clientX - x0, dy = e.touches[0].clientY - y0; if (!mode) { if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.6) mode = 'h'; else if (Math.abs(dy) > 10) mode = 'v'; } if (mode === 'h') el.style.transform = `translateX(${dx * 0.5}px)`; }, { passive: true });
  el.addEventListener('touchend', e => { el.style.transform = ''; if (mode !== 'h') return; const dx = e.changedTouches[0].clientX - x0; if (Math.abs(dx) > 70) ficheStep(id, dx < 0 ? 1 : -1); });
}

/* ---------- bandeau « Aujourd'hui » ---------- */
function todayStrip() {
  const h = new Date().getHours(), hi = h < 5 ? 'Bonne nuit' : h < 18 ? 'Bonjour' : 'Bonsoir', td = today();
  const sold = DB.stock.filter(s => s.status === 'vendu' && s.soldDate === td), n = sold.reduce((t, s) => t + (s.qty || 1), 0), ben = sold.reduce((t, s) => t + profit(s), 0);
  const ship = shipGroups().length, rm = DB.stock.filter(s => (s.toRemove || []).length).length, dr = dropList().length;
  const P = [n ? `<span class="tpos">✅ ${n} vente${n > 1 ? 's' : ''} · +${eur(ben)}</span>` : '<span>Pas encore de vente aujourd’hui</span>'];
  if (ship) P.push(`<span class="tgo" data-gsf="aexp|">📦 ${ship} à expédier</span>`);
  if (rm) P.push(`<span>⚠️ ${rm} à retirer</span>`);
  if (dr) P.push(`<span>📉 ${dr} à baisser</span>`);
  return `<div class="today"><b>${hi} 👋</b><div class="tline">${P.join('')}</div></div>`;
}

/* ---------- confettis et badges ---------- */
function confetti() {
  if (CALM()) return;
  const c = document.createElement('canvas'), W = c.width = innerWidth, H = c.height = innerHeight, x = c.getContext('2d');
  c.style.cssText = 'position:fixed;inset:0;z-index:80;pointer-events:none'; document.body.appendChild(c);
  const col = [getComputedStyle(document.documentElement).getPropertyValue('--acc').trim() || '#6366f1', '#f59e0b', '#10b981', '#ec4899', '#0ea5e9', '#fff'];
  const P = Array.from({ length: 140 }, () => ({ x: W / 2 + (Math.random() - .5) * W * .3, y: H * .35, vx: (Math.random() - .5) * 14, vy: -Math.random() * 14 - 4, r: Math.random() * 6 + 4, a: Math.random() * 6, c: col[Math.floor(Math.random() * col.length)] }));
  const t0 = performance.now();
  const step = t => { x.clearRect(0, 0, W, H); for (const p of P) { p.vy += .35; p.vx *= .99; p.x += p.vx; p.y += p.vy; p.a += .2; x.save(); x.translate(p.x, p.y); x.rotate(p.a); x.fillStyle = p.c; x.fillRect(-p.r / 2, -p.r / 4, p.r, p.r / 2); x.restore(); } if (t - t0 < 2200) requestAnimationFrame(step); else c.remove(); };
  requestAnimationFrame(step); buzz([20, 40, 20]);
}
function bigStats() {
  const by = {}; let n = 0, ben = 0;
  for (const s of DB.stock) if (s.status === 'vendu') { const q = s.qty || 1; n += q; ben += profit(s); if (s.soldDate) { const m = s.soldDate.slice(0, 7), x = by[m] = by[m] || { n: 0, ben: 0 }; x.n += q; x.ben += profit(s); } }
  const best = Object.entries(by).sort((a, b) => b[1].ben - a[1].ben)[0];
  return { n, ben, bestM: best ? best[0] : '', bestBen: best ? best[1].ben : 0, bestN: Math.max(0, ...Object.values(by).map(x => x.n)) };
}
const BADGES = [
  ['v10', '🥉', '10 ventes', s => [s.n, 10]], ['v50', '🥈', '50 ventes', s => [s.n, 50]], ['v100', '🥇', '100 ventes', s => [s.n, 100]], ['v250', '🏆', '250 ventes', s => [s.n, 250]], ['v500', '👑', '500 ventes', s => [s.n, 500]],
  ['b500', '💶', '500 € de bénéfice', s => [s.ben, 500]], ['b1000', '💰', '1 000 € de bénéfice', s => [s.ben, 1000]], ['b5000', '💎', '5 000 € de bénéfice', s => [s.ben, 5000]],
  ['m30', '🔥', '30 ventes en un mois', s => [s.bestN, 30]], ['acc3', '👥', '3 comptes Vinted', () => [accNames().length, 3]]];
function badgeCheck() {
  const st = bigStats(), got = BADGES.filter(b => { const [v, g] = b[3](st); return v >= g; }).map(b => b[0]);
  let seen = null; try { seen = JSON.parse(localStorage.getItem('resell-badges') || 'null'); } catch (e) {}
  if (!Array.isArray(seen)) { localStorage.setItem('resell-badges', JSON.stringify(got)); return; } // première fois : pas de fête pour l'existant
  const fresh = got.filter(k => !seen.includes(k));
  if (fresh.length) { localStorage.setItem('resell-badges', JSON.stringify([...new Set(seen.concat(got))])); const b = BADGES.find(x => x[0] === fresh[0]); setTimeout(() => { confetti(); toast(`${b[1]} Badge débloqué : ${b[2]}`); }, 300); }
}
function goalCheck() {
  if (!(GOAL.ben > 0 || GOAL.n > 0)) return;
  const x = monthSales(curMonth()), m = curMonth();
  const hit = (GOAL.ben > 0 ? x.ben >= GOAL.ben : true) && (GOAL.n > 0 ? x.n >= GOAL.n : true);
  if (hit && localStorage.getItem('resell-goalhit') !== m) { localStorage.setItem('resell-goalhit', m); setTimeout(() => { confetti(); toast('🎯 Objectif de ' + moisLong() + ' atteint !'); }, 400); }
}
function toast(msg) {
  let t = $('#toast'); if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.textContent = msg; t.className = 'show'; clearTimeout(undoT); undoT = setTimeout(() => t.className = '', 4000);
}
function badgeCard() {
  const st = bigStats();
  return `<div class="card"><h3>🏅 Badges</h3>${st.bestM ? `<div class="s">Meilleur mois : <b>${mLabel(st.bestM)}</b> · ${eur(st.bestBen)}</div>` : ''}<div class="badges">${BADGES.map(([k, ic, lab, f]) => { const [v, g] = f(st), ok = v >= g; return `<div class="badge2 ${ok ? 'ok' : ''}"><span>${ic}</span><b>${lab}</b><small>${ok ? '✓' : Math.floor(Math.min(v, g)).toLocaleString('fr-FR') + ' / ' + g.toLocaleString('fr-FR')}</small></div>`; }).join('')}</div></div>`;
}

/* ---------- chargement ---------- */
const skeleton = () => `<div class="sk sk-hero"></div><div class="kpis"><div class="sk"></div><div class="sk"></div><div class="sk"></div></div><div class="pgrid">${'<div class="sk sk-card"></div>'.repeat(6)}</div>`;

/* ---------- vue liste compacte ---------- */
let LIST = localStorage.getItem('resell-list') === '1', LS = { k: '', d: 1 };
const priceOf = s => s.status === 'vendu' ? num(s.real) : s.status === 'stock' ? prixFinal(s) : num(s.buy);
const LCOLS = [['code', 'Code', s => codeNum(s.code) || 1e9, 'lcode'], ['brand', 'Marque', s => s.brand || '', 'lbr'], ['name', 'Article', s => fold(artName(s)), 'lnm'], ['size', 'Taille', s => sizeOf(s), 'lsz'], ['price', 'Prix', priceOf, 'lpr'], ['st', 'Statut', s => pillOf(s)[1], 'lst']];
function listTable(list) {
  const L = list.slice(); const c = LCOLS.find(x => x[0] === LS.k);
  if (c) L.sort((a, b) => { const x = c[2](a), y = c[2](b); return (typeof x === 'number' ? x - y : String(x).localeCompare(String(y), 'fr', { numeric: true })) * LS.d; });
  LASTLIST = L.map(s => s.id);
  return `<table class="ltbl"><tr><th class="lth"></th>${LCOLS.map(([k, l, , cl]) => `<th class="${cl}" data-ls="${k}">${l}${LS.k === k ? (LS.d > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('')}</tr>${L.map(s => { const p = pillOf(s), ph = photosOf(s)[0];
    return `<tr class="lrow${LOT && LOT.has(s.id) ? ' sel' : ''}" data-lr="${s.id}"><td class="lth">${ph ? `<img src="${ph}" alt="" loading="lazy">` : bNone(s.brand, 'lno')}</td><td class="lcode">${esc(s.code || '')}</td><td class="lbr">${bTag(s.brand)}</td><td class="lnm">${esc(noBrand(baseModel(s.model) || artName(s), s.brand))}<div class="lsub">${esc(s.brand)}${sizeOf(s) ? ' · ' + esc(sizeOf(s)) : ''}${s.code ? ' · ' + esc(s.code) : ''}</div></td><td class="lsz">${esc(sizeOf(s))}</td><td class="lpr">${eur(priceOf(s))}${pctTag(s) ? `<div>${pctTag(s)}</div>` : ''}</td><td class="lst"><span class="pill static p-${p[0]}">${p[1]}</span></td></tr>`; }).join('')}</table>`;
}

/* ---------- accueil : raccourcis ---------- */
const shortcutsCard = () => `<div class="shorts"><button data-a="express"><span>⚡</span>Ajout express</button><button data-a="vmail"><span>💌</span>Mail Vinted</button><button data-a="mailOrder"><span>📧</span>Mail de commande</button><button data-a="codeGo"><span>🔢</span>Ouvrir un code</button><button data-gsf="aposter|"><span>📤</span>À poster</button><button data-a="label"><span>🖨️</span>Bordereau</button></div>`;

/* ---------- accueil : une seule liste « À faire », par urgence ---------- */
function todoList() {
  const T = mailTodos(), td = today();
  for (const s of DB.stock) {
    for (const n of s.toRemove || []) T.push({ u: 90, ic: '⚠️', t: `Retirer ${s.code ? '<b>' + esc(s.code) + '</b> ' : ''}de ${accDot(n)}${esc(n)}`, sub: `${esc(s.brand)} · ${esc(artName(s))}`, btn: `<button type="button" class="tdo" data-rmacc="${s.id}|${esc(n)}">✓</button>`, os: s.id });
  }
  for (const L of shipGroups()) { const s = L[0], d = s.soldDate ? daysBetween(s.soldDate, td) : 0, many = L.length > 1;
    T.push({ u: 100 + d, ic: '🧺', ph: many ? '' : shImg(s), t: many ? `Expédier le lot ${L.map(lotCode).join(' + ')} · ${lotTot(L)}` : `Expédier ${s.code ? '<b>' + esc(s.code) + '</b> · ' : ''}${esc(s.brand)} · ${esc(artName(s))}${s.size ? ' · ' + esc(s.size) : ''}`, sub: (many ? lotNames(L) + (s.soldAcc ? accDot(s.soldAcc) + esc(s.soldAcc) + ' · ' : '') : '') + (d ? `vendu il y a ${d} j` : 'vendu aujourd’hui'), btn: `${lbOf(s) ? `<button type="button" class="tdo tlb" data-lbl="${s.id}" title="Bordereau" aria-label="Bordereau">🖨️</button>` : ''}<button type="button" class="tdo" data-ship="${L.map(x => x.id).join(',')}">✓</button>`, os: s.id }); }
  for (const x of alerts()) T.push({ u: x.urgent ? 95 : 60, ic: x.k === 'ret' ? '↩️' : '💶', t: `${esc(x.a.site)}${x.a.num ? ' · ' + esc(x.a.num) : ''}`, sub: esc(x.txt), btn: `<button type="button" class="tdo" data-mute="${x.a.id}|${x.k}" title="Ignorer">✓</button>`, oa: x.a.id });
  for (const { s, cur, to } of dropList()) T.push({ u: 40 + Math.min(20, onlineDays(s) / 10), ic: '📉', t: `Baisser ${s.code ? '<b>' + esc(s.code) + '</b> · ' : ''}${esc(s.brand)} à <b>${eur(to)}</b>`, sub: `${eur(cur)} · ${onlineDays(s)} j sans vente`, btn: `<button type="button" class="tdo" data-drop="${s.id}|${to}">✓</button>`, os: s.id });
  for (const b of toPost().slice(0, 8)) { const f = b.items[0]; T.push({ u: 20, ic: '📣', t: `Poster ${esc(postName(b))}`, sub: `${b.n} en stock`, btn: '', os: f.id }); }
  return T.sort((a, b) => b.u - a.u);
}
function todoCard() {
  const T = todoList();
  if (!T.length) return `<div class="card"><h3>✅ À faire</h3><p>Rien à faire pour l’instant 🎉</p></div>`;
  const row = x => `<div class="todo${x.u >= 95 ? ' urg' : ''}" ${x.os ? `data-os="${x.os}"` : `data-oa="${x.oa}"`}>${x.ph || `<span class="tic">${x.ic}</span>`}<div class="ttx"><div>${x.t}</div><div class="s">${x.sub}</div></div>${x.btn}</div>`;
  return `<div class="card"><h3>✅ À faire (${T.length})</h3>${T.slice(0, 7).map(row).join('')}${T.length > 7 ? `<details class="more"><summary class="b sec">Voir les ${T.length - 7} autres</summary>${T.slice(7).map(row).join('')}</details>` : ''}</div>`;
}

/* ---------- prévision du mois ---------- */
function forecast() {
  const d = new Date(), day = d.getDate(), nd = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(), x = monthSales(curMonth());
  if (day < 3 || !x.ben) return '';
  const p = x.ben / day * nd, pm = new Date(d.getFullYear(), d.getMonth() - 1, 1), last = monthSales(pm.getFullYear() + '-' + String(pm.getMonth() + 1).padStart(2, '0')).ben;
  return `<div class="fc">📈 À ce rythme : <b>≈ ${eur(Math.round(p))}</b> fin ${moisLong()}${last ? ` · ${MOIS[pm.getMonth()]} : ${eur(last)}` : ''}</div>`;
}

/* ---------- cette semaine / semaine dernière ---------- */
function weekCard() {
  const d0 = new Date(), dow = (d0.getDay() + 6) % 7, iso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const mon = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() - dow), pmon = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() - 7), pend = new Date(pmon.getFullYear(), pmon.getMonth(), pmon.getDate() + dow);
  const agg = (a, b) => { const r = { n: 0, ca: 0, ben: 0 }; for (const s of DB.stock) if (s.status === 'vendu' && s.soldDate >= a && s.soldDate <= b) { const q = s.qty || 1; r.n += q; r.ca += num(s.real) * q; r.ben += profit(s); } return r; };
  const A = agg(iso(mon), iso(d0)), B = agg(iso(pmon), iso(pend));
  const cell = (l, a, b, f) => { const df = b ? Math.round((a - b) / b * 100) : null; return `<div><small>${l}</small><b>${f(a)}</b><span class="s">${df === null ? (a ? 'nouveau' : '—') : `<span class="${df >= 0 ? 'pos' : 'neg'}">${df >= 0 ? '▲' : '▼'} ${Math.abs(df)} %</span>`}</span></div>`; };
  return `<div class="card"><h3>🗓️ Cette semaine <span class="s">vs semaine dernière</span></h3><div class="wk">${cell('Ventes', A.n, B.n, v => v)}${cell('CA', A.ca, B.ca, eur)}${cell('Bénéfice', A.ben, B.ben, eur)}</div></div>`;
}

/* ---------- derniers ajouts ---------- */
function carouselCard() {
  const L = DB.stock.filter(s => s.status === 'stock' || s.status === 'attente').slice().sort((a, b) => (b.added || '').localeCompare(a.added || '')).slice(0, 14);
  if (!L.length) return '';
  return `<div class="card"><h3>🆕 Derniers ajouts</h3><div class="caro">${L.map(s => { const ph = photosOf(s)[0]; return `<div class="ci" data-os="${s.id}">${ph ? `<img src="${ph}" alt="" loading="lazy">` : bNone(s.brand, 'pnoimg')}${s.code ? `<span class="pcode">${esc(s.code)}</span>` : ''}<div class="s">${bTag(s.brand)}${s.size ? ' · ' + esc(s.size) : ''}</div></div>`; }).join('')}</div></div>`;
}

/* ---------- conseil du jour ---------- */
function tipCard() {
  const T = [], S = DB.stock, sold = S.filter(s => s.status === 'vendu' && s.soldDate);
  if (sold.length >= 5) { const d = [0, 0, 0, 0, 0, 0, 0]; sold.forEach(s => d[(new Date(s.soldDate + 'T12:00').getDay() + 6) % 7] += s.qty || 1); const b = d.indexOf(Math.max(...d)), j = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'][b], t = (new Date().getDay() + 6) % 7;
    T.push(t === b ? `C’est <b>${j}</b>, ton meilleur jour de vente : c’est le moment de poster ou de remonter tes annonces.` : `Ton meilleur jour de vente est le <b>${j}</b> : garde tes nouvelles annonces pour ce jour-là.`); }
  const dz = {}; S.filter(s => s.status === 'stock' && ageDays(s) >= 60).forEach(s => dz[s.brand] = (dz[s.brand] || 0) + (s.qty || 1));
  const db = Object.entries(dz).sort((a, b) => b[1] - a[1])[0]; if (db && db[1] >= 2) T.push(`<b>${db[1]} articles ${esc(niceBrand(db[0]))}</b> dorment depuis plus de 60 j : un lot ou une baisse de prix peut les débloquer.`);
  const tp = toPost().length; if (tp) T.push(`<b>${tp}</b> modèle${tp > 1 ? 's' : ''} en stock ne ${tp > 1 ? 'sont' : 'est'} pas en ligne : chaque annonce postée, c’est une chance de vente en plus.`);
  const y = today().slice(0, 4), dc = dac7(y); for (const [k, x] of Object.entries(dc)) if (k && (x.n >= 25 || x.ca >= 1700) && x.n < 30 && x.ca < 2000) T.push(`Le compte <b>${esc(k)}</b> approche du seuil DAC7 (${x.n}/30 ventes · ${eur(x.ca)}/2 000 €).`);
  const R = sold.map(sizeOf);
  const sz = {}; R.filter(Boolean).forEach(z => sz[z] = (sz[z] || 0) + 1); const bz = Object.entries(sz).sort((a, b) => b[1] - a[1])[0]; if (bz && bz[1] >= 5) T.push(`La taille <b>${esc(bz[0])}</b> est celle qui se vend le plus (${bz[1]} ventes) : privilégie-la à l’achat.`);
  if (!T.length) return '';
  const k = Math.floor(Date.parse(today()) / 864e5) % T.length;
  return `<div class="card tip"><h3>💡 Conseil du jour</h3><p>${T[k]}</p></div>`;
}

/* ---------- e-mails Vinted (PC) : détection des ventes, envois et livraisons ---------- */
const lsj = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k) || 'null'); return v === null ? d : v; } catch (e) { return d; } };
let MAILST = null, MAILMAP = lsj('resell-mailmap', {}), MAILADDR = lsj('resell-mailaddr', []), MAILLOG = lsj('resell-maillog', []), MAILBUSY = false;
let mapT = null;
const pushMap = () => { if (!DESK) return; clearTimeout(mapT); mapT = setTimeout(() => mailApi('/mail/map', { map: MAILMAP }).catch(() => {}), 500); };
const saveMail = () => { pushMap(); const bx = boite(); if (DESK && bx && Object.keys(MAILMAP).length && JSON.stringify(bx.map) !== JSON.stringify(MAILMAP)) { bx.map = { ...MAILMAP }; save(true); } localStorage.setItem('resell-mailmap', JSON.stringify(MAILMAP)); localStorage.setItem('resell-mailaddr', JSON.stringify(MAILADDR.slice(0, 12))); localStorage.setItem('resell-maillog', JSON.stringify(MAILLOG.slice(0, 20))); };
/* propositions tirées des e-mails : synchronisées (DB.cfg, « ms_<uid> »), visibles aussi sur le téléphone */
const sugList = () => (DB.cfg || []).filter(x => String(x.id).startsWith('ms_'));
const sugHas = uid => (DB.cfg || []).some(x => x.id === 'ms_' + uid);
function sugAdd(o) {
  DB.cfg = (DB.cfg || []).filter(x => !String(x.id).startsWith('ms_') || !x.date || daysBetween(x.date, today()) <= 45);
  DB.cfg.push({ id: 'ms_' + o.uid, ...o }); CHANGED = true;
}
const sugDel = id => { DB.cfg = (DB.cfg || []).filter(x => x.id !== id); };
const mailApi = (path, body) => fetch(path, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-Token': window.RESELL_APP.token, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  .then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.erreur || 'erreur'); return j; });
const MTYPE = { offre: '💬 offre', favori: '❤️ favori', vendu: '💰 vendu', etiquette: '🏷️ étiquette', envoye: '📦 envoyé', relais: '📍 en point relais', maj: '🔔 mise à jour', livre: '✅ livré', fini: '✅ terminé', annule: '↩️ annulé', perso: '🛍️ achat perso', argent: '💶 virement', message: '✉️ message', avis: '⭐ avis', info: '⚠️ Vinted', '': '—' };
function mailType(m) {
  // d'après les vrais e-mails Vinted (vendeur) ; les e-mails sur tes propres achats, offres et nouveautés sont ignorés
  const t = fold(m.objet + ' \n ' + m.texte.slice(0, 900));
  const o = fold(m.objet);
  if (/a mis en ligne un nouvel article|partagez votre experience/.test(o)) return '';
  if (/nouveaux? messages?|t.a envoye un message/.test(o)) return 'message';
  if (/transfert bancaire|virement/.test(o)) return 'argent';
  if (/evaluation/.test(o)) return 'avis';
  if (/confirme tes informations/.test(o)) return 'info';
  if (/shipping label|etiquette d.expedition|bordereau/.test(o)) return 'etiquette';
  if (/ton recu pour|ta commande est en cours|cours d.acheminement|ta commande .{0,40}(en route|arrive|livree)|ton colis .{0,20}en route|ton colis (est )?arrive|recupere ton colis|tu as achete/.test(o) || /ton recu pour la commande|ton paiement a ete recu/.test(t)) return 'perso';
  if (/ta commande est en cours|ta commande .{0,40}(en route|arrive|livree|t.attend)|ton colis t.attend|tu as achete/.test(t)) return 'perso';
  if (/nouvelle offre|te propose d.acheter|t.a fait une offre|offre de \d/.test(t)) return 'offre';
  if (/favori/.test(t)) return 'favori';
  if (/transaction a ete annulee|vente (a ete )?annulee|commande (a ete )?annulee/.test(t)) return 'annule';
  if (/nous allons nous occuper de ton colis|colis que tu as depose/.test(t)) return 'envoye';
  if (/transaction est finalisee|a ete realisee avec succes/.test(t)) return 'fini';
  if (/a recu sa commande|a bien recu/.test(t)) return 'livre';
  if (/en cours d.acheminement vers l.acheteur/.test(t)) return 'envoye';
  if (/attendons que .{1,40} recupere|disponible (au|en) point relais/.test(t)) return 'relais';
  if (/commande mise a jour/.test(t)) return 'maj';
  if (/s.est vendu|a achete .{3}|nouvelle vente/.test(t)) return 'vendu';
  if (/etiquette d.expedition/.test(t)) return 'etiquette';
  if (/colis (a ete )?depose|tu as envoye|a ete expedie|tu as depose|nous allons nous occuper de ton colis|pret a etre expedie|ton colis est en route vers|pris en charge/.test(t)) return 'envoye';
  return '';
}
const mailAcc = m => { const M = { ...((boite() || {}).map || {}), ...MAILMAP }; for (const a of m.to || []) if (M[a]) return M[a]; return ''; };
/* même clé pour le même e-mail, qu'il soit lu par le PC ou par le script Gmail (heure d'envoi + objet) */
const mailKey = m => { const t = Date.parse(m.date || ''); if (isNaN(t)) return String(m.uid || ''); const s = fold(m.objet).replace(/[^a-z0-9]/g, '').slice(0, 100); let h = 7; for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) >>> 0; return 'g' + Math.floor(t / 1000).toString(36) + h.toString(36); };
const mailTrack = m => { const t = m.objet + '\n' + m.texte, x = t.match(/num[ée]ro de suivi\s*:?\s*([A-Z0-9]{8,30})/i) || m.objet.match(/#\s?([A-Z0-9]{10,30})\b/i); if (!x) return null; const f = fold(t); return { n: x[1], c: /vinted go/.test(f) ? 'vintedgo' : /mondial relay/.test(f) ? 'mondialrelay' : /chronopost/.test(f) ? 'chronopost' : /colissimo|la poste/.test(f) ? 'colissimo' : guessCarrier(x[1]) }; };
const mailPrice = m => { const x = (m.texte.match(/(\d{1,4}[.,]\d{2})\s?€/) || m.texte.match(/€\s?(\d{1,4}[.,]\d{2})/) || [])[1]; return x ? num(x) : 0; };
const mailTitle = m => { const t = m.objet + '\n' + m.texte, x = m.objet.match(/^(.+?) shipping label\b/i) || m.objet.match(/^Nouveau message à propos de\s+(.+)$/i) || t.match(/D[ée]tails de la commande\s+(.+?)\s+\d{1,4}[.,]\d{2}\s?€/i) || t.match(/a achet[ée]\s+(.+?)\s+\d{1,4}[.,]\d{2}\s?€/i) || t.match(/Nouvelle offre pour\s+(.+?)$/im) || t.match(/te propose d.acheter\s+(.+?)(?:\s+(?:pour|à)\s+\d|\s+\d{1,4}[.,]\d{2}|$)/im) || t.match(/(?:ajouté|a ajouté)\s+(?:ton article\s+)?[«"]?(.+?)[»"]?\s+(?:à|a|dans)\s+ses favoris/i) || t.replace(/\s+/g, ' ').match(/La vente de (.{2,200}?) a [ée]t[ée] r[ée]alis[ée]e/i) || t.match(/livraison est estim[ée]e .{0,40}? pour\s+(.+?)\.(?:\s|$)/i) || t.match(/(?:Commande mise à jour pour|Étiquette d.expédition)\s+(.+?)(?:\s+[-–]\s+à utiliser|$)/im); return x ? x[1].replace(/\s*(\.\.\.|…)\s*$/, '').replace(/^[«"\s\u00a0]+|[»"\s\u00a0]+$/g, '').trim() : ''; };
const SANSNOM = /^\W*(la )?transaction est finalisee\W*$/;
function mailItem(m, kind, acc) {
  if (kind === 'fini' && SANSNOM.test(fold(m.titre || mailTitle(m) || m.objet))) { // nom absent de l'e-mail : la seule vente en cours de ce compte à ce prix
    const p = m.prix !== undefined ? num(m.prix) : mailPrice(m), j = (m.date || today()).slice(0, 10);
    const l = DB.stock.filter(s => acc && p > 0 && s.status === 'vendu' && s.soldAcc === acc && STG(s) < 3 && Math.abs(num(s.real) - p) < 0.01 && s.soldDate && s.soldDate <= j && daysBetween(s.soldDate, j) <= 45), v = l.filter(s => STG(s) === 2);
    if (!l.length && acc && p > 0) { const G = {}; DB.stock.forEach(s => { if (s.lot && s.status === 'vendu' && s.soldAcc === acc && STG(s) < 3 && s.soldDate && s.soldDate <= j && daysBetween(s.soldDate, j) <= 45) (G[s.lot] = G[s.lot] || []).push(s); });
      const g = Object.values(G).filter(L => L.length > 1 && Math.abs(L.reduce((t, s) => t + num(s.real) * (num(s.qty) || 1), 0) - p) < 0.02); return g.length === 1 ? g[0][0] : null; }
    return l.length === 1 ? l[0] : v.length === 1 ? v[0] : null;
  }
  const ttl = m.titre || mailTitle(m), T = ' ' + fold(ttl || (m.objet + ' ' + m.texte)).replace(/[^a-z0-9]+/g, ' ') + ' ';
  const md = (m.date || today()).slice(0, 10);
  const pool = DB.stock.filter(s => kind === 'vendu' ? s.status === 'stock' && (!acc || !(s.acc || []).length || s.acc.includes(acc)) : s.status === 'vendu' && (kind !== 'suivi' || s.ship !== 'l') && (!acc || !s.soldAcc || s.soldAcc === acc) && s.soldDate && s.soldDate <= md && daysBetween(s.soldDate, md) <= 30);
  const tw = ttl ? new Set(T.split(' ').filter(w => w.length >= 3 && w !== 'taille')).size : 0;
  const px = m.prix !== undefined ? num(m.prix) : mailPrice(m), eq = v => px > 0 && Math.abs(num(v) - px) < 0.01;
  let best = null, bs = 0, tie = false, ties = [];
  for (const s of pool) {
    const words = [...new Set(fold([s.brand, baseModel(s.model) || s.model, s.type].join(' ')).replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w.length >= 3))];
    let sc = words.filter(w => T.includes(' ' + w + ' ')).length;
    // envoi, livraison, fin : le nom doit vraiment correspondre (pas seulement la marque et la couleur)
    if (kind !== 'vendu' && !(s.code && T.includes(' ' + fold(s.code) + ' ')) && sc < 0.6 * Math.min(words.length, tw || words.length)) continue;
    const z = fold(sizeOf(s)); if (z && T.includes(' ' + z + ' ')) sc += 0.5;
    if (s.code && T.includes(' ' + fold(s.code) + ' ')) sc += 5;
    // le prix départage : prix de vente (ou affiché / proposé pour un article en stock) ; à la fin d'une vente, un prix différent compte contre
    if (px > 0 && sc > 0) { if (kind === 'vendu' ? eq(s.expected) || (s.offers || []).some(o => eq(o.p)) : eq(s.real)) sc += 1; else if (kind === 'fini' && num(s.real) > 0) sc -= 1; }
    if (sc > bs) { bs = sc; best = s; tie = false; ties = [s]; } else if (sc === bs && sc > 0) { tie = true; ties.push(s); }
  }
  if (tie && ties.every(x => grpKey(x) === grpKey(best) && sizeOf(x) === sizeOf(best))) { tie = false; if (kind === 'vendu') best = ties.find(x => x.online && acc && (x.acc || []).includes(acc)) || ties.find(x => x.online) || best;
    const ord = { envoye: [0, 1, 2, 3], relais: [1, 0, 2, 3], livre: [1, 0, 2, 3], fini: [2, 1, 0, 3] }[kind]; if (ord) best = ties.slice().sort((x, y) => ord.indexOf(STG(x)) - ord.indexOf(STG(y)))[0]; } // exemplaires identiques : celui en ligne, ou celui qui attend cette étape
  if (tie && kind !== 'vendu') { ties.sort((x, y) => (y.soldDate || '').localeCompare(x.soldDate || '')); if (ties[0].soldDate !== ties[1].soldDate) { best = ties[0]; tie = false; } } // envoi / livraison : la vente la plus récente
  if (tie && kind !== 'vendu' && ties[0].lot && ties.every(x => x.lot === ties[0].lot || x.soldDate !== ties[0].soldDate)) { best = ties[0]; tie = false; } // même lot, même colis
  return bs >= 2 && !tie ? best : null;
}
let CHANGED = false;
function mailNotify(kind, it, price, acc, objet) {
  if (!canNotif() || Notification.permission !== 'granted' || localStorage.getItem('resell-notif') === 'off') return;
  const lab = { vendu: '💰 Vendu', offre: '💬 Nouvelle offre', favori: '❤️ Nouveau favori', relais: '📍 Colis au point relais', maj: '🔔 Commande mise à jour', livre: '✅ Colis livré', fini: '✅ Vente terminée', annule: '↩️ Vente annulée', envoye: '📦 Colis envoyé', etiquette: '🏷️ Bordereau prêt', perso: '🛍️ Ton achat', argent: '💶 Virement en cours', message: '✉️ Nouveau message', avis: '⭐ Évaluation', info: '⚠️ Vinted' }[kind]; if (!lab) return;
  const other = kind === 'vendu' && it ? (it.acc || []).filter(n => n !== acc) : [];
  const n = new Notification('Resell · ' + lab, { body: (it ? `${it.code ? it.code + ' · ' : ''}${it.brand} · ${artName(it)}` : objet || 'Article non retrouvé') + (price && kind !== 'favori' ? ' · ' + eur(price) : '') + (acc ? ' · ' + acc : '') + (other.length ? '\n⚠️ Retire-le de : ' + other.join(', ') : ''), icon: 'icon-192.png', tag: 'mail-' + kind + (it ? it.id : '') });
  n.onclick = () => { window.focus(); if (it) ficheStock(it.id); else { view = 'accueil'; render(); } n.close(); };
}
function mailDigest(list, quiet) { // quiet : relecture → remplit seulement l’historique (pas de notif, rien dans À faire)
  CHANGED = false;
  for (const m of list) {
    for (const a of m.to || []) if (!MAILADDR.includes(a)) MAILADDR.push(a);
    const kind = m.kind !== undefined ? m.kind : mailType(m), acc = mailAcc(m), price = m.prix !== undefined ? num(m.prix) : mailPrice(m), key = mailKey(m), nd = ntDoc();
    if (!quiet && nd && NTI[kind] && ((nd.K || []).includes(key) || ntList().some(x => x.k === kind && Date.parse(x.d) === Date.parse(m.date) && x.o === ntObj(m)))) continue; // déjà traité par l'autre appareil
    const it = kind === 'etiquette' ? lblFind({ o: ntObj(m), d: m.date, acc }) || null : kind && !NTX[kind] ? mailItem(m, kind === 'maj' || kind === 'etiquette' ? 'hist' : kind === 'vendu' || kind === 'offre' || kind === 'favori' ? 'vendu' : kind === 'annule' ? 'suivi' : kind, acc) : null;
    const recent = m.date && Date.now() - Date.parse(m.date) < 6 * 3600e3;
    const known = ntList().some(x => x.u === m.uid || x.u === key); // déjà compté
    if ((kind === 'offre' || kind === 'favori') && it && !known && !(it.mu || []).includes(m.uid) && !(it.mu || []).includes(key)) {
      it.mu = (it.mu || []).concat([key]).slice(-30);
      if (kind === 'favori') it.favs = (it.favs || 0) + 1;
      else it.offers = (it.offers || []).concat([{ d: (m.date || today()).slice(0, 10), p: price }]).slice(-15);
      CHANGED = true;
    }
    if (recent && kind && !quiet) mailNotify(kind, it, price, acc, m.titre || m.objet);
    ntAdd(m, kind, it || (kind === 'livre' || kind === 'fini' || kind === 'envoye' || kind === 'relais' ? mailItem(m, 'hist', acc) : null), acc, price);
    if (!quiet && kind === 'offre' && m.date && Date.now() - Date.parse(m.date) < 3 * 864e5 && !sugHas(m.uid) && !sugHas(key)) sugAdd({ uid: key, kind, acc, price, item: it ? it.id : '', objet: m.objet.slice(0, 120), date: (m.date || '').slice(0, 10) });
    MAILLOG.unshift({ date: (m.date || '').slice(0, 10), objet: m.objet, to: (m.to || [])[0] || '', kind, acc, item: it ? it.id : '' });
    if (!quiet && (kind === 'vendu' || kind === 'annule')) {
      if (sugHas(m.uid) || sugHas(key)) continue;
      if (kind !== 'vendu' && !it) continue; // rien à rattacher
      const tr = kind === 'envoye' ? mailTrack(m) : null;
      const dup = it && kind !== 'vendu' && sugList().find(x => x.item === it.id && x.kind === kind);
      if (dup) { if (tr && !dup.track) { dup.track = tr.n; dup.carrier = tr.c; CHANGED = true; } continue; } // même colis, plusieurs e-mails
      sugAdd({ uid: key, kind, acc, price, item: it ? it.id : '', objet: m.objet.slice(0, 120), date: (m.date || '').slice(0, 10), track: tr ? tr.n : '', carrier: tr ? tr.c : '' });
    }
  }
  if (favFix()) CHANGED = true;
  if (ntApply()) CHANGED = true;
  saveMail(); if (CHANGED) save(true);
}
async function mailRelever(manual, again) {
  if (!DESK || MAILBUSY || !(MAILST && MAILST.branche)) return;
  MAILBUSY = true;
  try { const j = await mailApi('/mail/relever', again ? { depuis_zero: true } : {}); if (again) MAILLOG = []; mailDigest(j.mails || [], !!again); MAILST = await mailApi('/mail/etat'); if (manual) toast(`📧 ${(j.mails || []).length} e-mail${(j.mails || []).length > 1 ? 's' : ''} Vinted relevé${(j.mails || []).length > 1 ? 's' : ''}`); }
  catch (e) { if (manual) alert('Relevé impossible : ' + e.message); try { MAILST = await mailApi('/mail/etat'); } catch (x) {} }
  MAILBUSY = false; if (!dlg.open) render();
}
function mailStart() {
  if (!DESK) return;
  pushMap();
  setTimeout(() => { const f = favFix(); if (ntApply() || f) { save(true); if (!dlg.open) render(); } }, 16000);
  setTimeout(() => { const old = lsj('resell-mailsug', []); if (old.length) { old.forEach(o => { if (!sugHas(o.uid)) sugAdd(o); }); localStorage.removeItem('resell-mailsug'); save(true); } }, 15000);
  mailApi('/mail/etat').then(st => { MAILST = st; if (st.branche) { const fill = !ntDoc() && !localStorage.getItem('resell-ntfill'); if (fill) localStorage.setItem('resell-ntfill', '1'); const accs = !localStorage.getItem('resell-accfix') && Object.keys(MAILMAP).length > 0; setTimeout(() => mailRelever(false, fill || accs).then(() => { if (accs && !MAILST.erreur) localStorage.setItem('resell-accfix', '1'); }), 25000); setInterval(() => mailRelever(false), 2 * 3600e3); } }).catch(() => {});
}
/* vente d'un lot : l'e-mail Vinted ne nomme pas les articles ; un lot déjà validé au même prix, sur le même compte, compte pour un e-mail */
function lotMails() {
  const lots = {}, done = new Set(), used = new Set();
  DB.stock.forEach(s => { if (s.lot && s.status === 'vendu' && s.soldDate) { const l = lots[s.lot] = lots[s.lot] || { n: 0, p: 0, d: s.soldDate, acc: s.soldAcc || '' }; l.n++; l.p += num(s.real) * (num(s.qty) || 1); } });
  for (const x of sugList()) {
    if (x.kind !== 'vendu' || x.item || !(num(x.price) > 0) || !x.date) continue;
    const k = Object.keys(lots).find(k => { const l = lots[k], j = daysBetween(x.date, l.d); return !used.has(k) && l.n > 1 && Math.abs(l.p - num(x.price)) < 0.02 && (!x.acc || !l.acc || x.acc === l.acc) && j >= -1 && j <= 10; });
    if (k) { used.add(k); done.add(x.id); }
  }
  return done;
}
/* suggestions dans « À faire » */
function mailTodos() {
  const lotOk = lotMails();
  return sugList().map(x => { const i = x.id;
    const s = x.item && DB.stock.find(y => y.id === x.item);
    if ((x.kind === 'vendu' && s && s.status !== 'stock') || lotOk.has(i)) return null; // déjà fait à la main
    if (x.kind === 'offre') { if (s && s.status !== 'stock') return null; return { u: 115, ic: '💬', t: `Offre${x.price ? ' <b>' + eur(x.price) + '</b>' : ''} sur ${s ? `${s.code ? '<b>' + esc(s.code) + '</b> · ' : ''}${esc(s.brand)} · ${esc(artName(s))}` : esc(x.objet)}`, sub: `${x.acc ? accDot(x.acc) + esc(x.acc) + ' · ' : ''}${s ? 'prix conseillé ' + eur(prixFinal(s)) + ' · ' : ''}${dfr(x.date)} · à traiter sur Vinted`, btn: `<button type="button" class="tdo" data-mdel="${i}" title="Vu">✓</button>`, os: s ? s.id : '' }; }
    if (x.kind === 'annule' && (!s || s.status !== 'vendu')) return null;
    if (x.kind === 'envoye' || x.kind === 'livre' || x.kind === 'fini') return null; // automatique depuis 1.52
    if (x.kind !== 'vendu' && x.kind !== 'annule' && (!s || s.ship === 'l' || (x.kind === 'envoye' && s.ship === 'e' && s.track))) return null;
    const lab = { vendu: 'Vente détectée', envoye: 'Colis envoyé', livre: 'Colis livré', fini: 'Commande terminée', annule: 'Vente annulée' }[x.kind];
    return { u: 120, ic: '📧', t: `${lab} : ${s ? `${s.code ? '<b>' + esc(s.code) + '</b> · ' : ''}${esc(s.brand)} · ${esc(artName(s))}` : esc(x.objet)}`, sub: `${x.acc ? accDot(x.acc) + esc(x.acc) + ' · ' : ''}${x.price && x.kind === 'vendu' ? eur(x.price) + ' · ' : ''}${x.track ? '🚚 ' + esc(x.track) + ' · ' : ''}${dfr(x.date)}${x.kind === 'vendu' && !s ? ' · article à choisir' : ''}`, btn: `<button type="button" class="tdo" data-msug="${i}" title="Valider">✓</button><button type="button" class="tdo tno" data-mdel="${i}" title="Ignorer">✕</button>`, os: s ? s.id : '' };
  }).filter(Boolean);
}
function mailApply(i) {
  const x = sugList().find(y => y.id === i); if (!x) return;
  const s = x.item && DB.stock.find(y => y.id === x.item);
  if (x.kind === 'vendu') {
    if (s) { sugDel(i); save(true); return quickSell(s, { real: x.price, acc: x.acc }); }
    sugDel(i); save(true); toast('Choisis l’article vendu dans le stock'); view = 'stock'; fStatus = 'stock'; fAcc = x.acc || ''; render(); return;
  }
  if (x.kind === 'annule' && s) { sugDel(i); save(true); return buyerReturn(s); }
  if (s) { if (x.kind === 'envoye') { s.ship = 'e'; s.shipDate = s.shipDate || x.date || today(); if (x.track && !s.track) { s.track = x.track; s.carrier = x.carrier || guessCarrier(x.track); } } else { s.ship = 'l'; s.shipDate = s.shipDate || x.date || today(); s.delivered = x.date || today(); } lotSync(s); buzz(15); }
  sugDel(i); save(); render();
}
/* ---------- 🔔 notifications : e-mails Vinted relevés par le PC, synchronisés avec le téléphone ---------- */
const NTI = { vendu: '💰 Vendu', offre: '💬 Offre', favori: '❤️ Favori', envoye: '📦 Envoyé', relais: '📍 Au point relais', maj: '🔔 Mise à jour', livre: '✅ Livré', fini: '✅ Terminé', annule: '↩️ Annulé', etiquette: '🏷️ Bordereau', perso: '🛍️ Ton achat', argent: '💶 Virement', message: '✉️ Message', avis: '⭐ Évaluation', info: '⚠️ Vinted' };
const NTX = { perso: 1, argent: 1, message: 1, avis: 1, info: 1 }; // sans article vendu à rattacher
const ntDoc = () => (DB.cfg || []).find(x => x.id === 'notifs');
const ntList = () => { const d = ntDoc(); return d && Array.isArray(d.L) ? d.L : []; };
const ntObj = m => ((m.titre !== undefined ? m.titre : mailTitle(m)) || m.objet || '').slice(0, 90);
const ntSeen = () => localStorage.getItem('resell-ntseen') || '';
function ntAdd(m, kind, it, acc, price) {
  if (!NTI[kind]) return;
  let d = ntDoc(); if (!d) { d = { id: 'notifs', L: [] }; DB.cfg = (DB.cfg || []).concat([d]); }
  if (!Array.isArray(d.L)) d.L = [];
  const key = mailKey(m); if (!(d.K || []).includes(key)) { d.K = (d.K || []).concat([key]).slice(-200); CHANGED = true; }
  const old = d.L.find(x => x.u === m.uid || x.u === key); if (old) { if (acc && !old.acc) { old.acc = acc; CHANGED = true; } return; }
  const t = Date.parse(m.date || ''), iso = new Date(isNaN(t) ? Date.now() : t).toISOString();
  const same = it && kind !== 'etiquette' && kind !== 'maj' && kind !== 'offre' && kind !== 'favori' && d.L.find(x => x.item === it.id && x.k === kind && Math.abs(Date.parse(x.d) - Date.parse(iso)) < 3 * 864e5);
  const tr = kind !== 'envoye' ? null : m.kind !== undefined ? m.tr : mailTrack(m);
  if (same) { if (acc && !same.acc) { same.acc = acc; CHANGED = true; } if (price && !same.p) { same.p = price; CHANGED = true; } if (tr && !same.tr) { same.tr = tr.n; same.ca = tr.c; same.ap = false; CHANGED = true; } return; } // même colis, plusieurs e-mails
  d.L.push({ u: key, k: kind, d: iso, acc: acc || '', item: it ? it.id : '', p: price || 0, o: ntObj(m), ...(tr ? { tr: tr.n, ca: tr.c } : {}) });
  d.L.sort((a, b) => b.d.localeCompare(a.d)); d.L = d.L.slice(0, 60); CHANGED = true;
}
/* e-mails d’envoi, de livraison et de fin de transaction : l’étape avance toute seule (jamais en arrière) */
function favFix() { // ❤/💬 tombés sur un exemplaire hors ligne → l’exemplaire identique en ligne
  let ch = false;
  for (const s of DB.stock) {
    if (s.status !== 'stock' || s.online || !(s.favs || (s.offers || []).length)) continue;
    const sib = DB.stock.filter(x => x !== s && x.status === 'stock' && x.online && grpKey(x) === grpKey(s) && sizeOf(x) === sizeOf(s));
    if (sib.length !== 1) continue;
    const t = sib[0];
    t.favs = (t.favs || 0) + (s.favs || 0); t.offers = (t.offers || []).concat(s.offers || []).slice(-15); t.mu = (t.mu || []).concat(s.mu || []).slice(-30);
    delete s.favs; delete s.offers; delete s.mu; ch = true;
  }
  return ch;
}
/* étape donnée au mauvais article par un e-mail (avant la 1.60) : on l'annule et on la remet sur le bon */
function ntRepair() {
  const F = { envoye: 'shipDate', livre: 'delivered', fini: 'fini' }; let ch = false;
  for (const x of ntList()) {
    if (!F[x.k] || !x.item || !x.ap || SANSNOM.test(fold(x.o))) continue;
    const old = DB.stock.find(y => y.id === x.item), it = mailItem({ objet: x.o, texte: '', titre: x.o, prix: x.p, date: x.d, to: [] }, x.k, x.acc);
    if (!old || !it || it === old || (grpKey(it) === grpKey(old) && sizeOf(it) === sizeOf(old))) continue;
    if (old[F[x.k]] === (x.d || '').slice(0, 10)) { delete old[F[x.k]]; if (old.status === 'vendu') old.ship = old.fini || old.delivered ? 'l' : old.shipDate ? 'e' : 'a'; }
    x.item = it.id; x.ap = false; ch = true;
  }
  return ch;
}
/* bordereau → vente : les noms sont comparés en entier, couleur comprise (« Match Point Noir » n'est pas « Match Point Icy Sage ») */
const lblW = v => new Set(fold(v).replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w.length >= 3 && w !== 'taille'));
function lblFit(s, T) { // 0 à 1 : mots en commun entre le titre du bordereau et l'article (ou tout son lot)
  const W = lblW([s, ...lotSold(s)].map(x => x.brand + ' ' + x.model).join(' ')); if (!W.size || !T.size) return 0;
  lblW(s.type).forEach(w => { if (T.has(w)) W.add(w); });
  let n = 0; W.forEach(w => { if (T.has(w)) n++; }); return 2 * n / (W.size + T.size);
}
/* la vente de ce bordereau ; null = la vente n'est pas encore notée, undefined = rien d'assez ressemblant */
function lblFind(x) {
  const T = lblW(x.o), d = (x.d || '').slice(0, 10), z = sizeOf({ size: ((fold(x.o).match(/taille (\S+)$/) || [])[1] || '').toUpperCase() }), ok = s => !z || !sizeOf(s) || fold(sizeOf(s)) === fold(z);
  const taken = s => ntList().some(y => y !== x && y.k === 'etiquette' && y.item === s.id) ? 1 : 0;
  const L = DB.stock.filter(s => s.status === 'vendu' && s.soldDate && (!x.acc || !s.soldAcc || s.soldAcc === x.acc) && (q => q >= -3 && q <= 4)(daysBetween(s.soldDate, d)) && (ok(s) || s.lot)).map(s => ({ s, f: lblFit(s, T) })).sort((a, b) => b.f - a.f || taken(a.s) - taken(b.s) || STG(a.s) - STG(b.s));
  const top = L[0], cur = L.find(c => c.s.id === x.item), st = Math.max(0, ...DB.stock.filter(s => s.status === 'stock' && ok(s) && (!x.acc || !(s.acc || []).length || s.acc.includes(x.acc))).map(s => lblFit(s, T)));
  if (st >= 0.75 && st - (top ? top.f : 0) >= 0.15) return null;
  if (!top || top.f < 0.6) return undefined;
  return cur && (cur.f >= top.f - 0.001 || (cur.s.lot && cur.s.lot === top.s.lot)) ? cur.s : top.s;
}
function lblLink() {
  let ch = false;
  for (const x of ntList().slice().reverse()) { // du plus ancien au plus récent
    if (x.k !== 'etiquette' || !x.o) continue;
    const s = lblFind(x), id = s ? s.id : s === null ? '' : x.item || ''; if (id === (x.item || '')) continue;
    const old = DB.stock.find(y => y.id === x.item); if (old && old.lb && old.lb.d === x.d) delete old.lb;
    x.item = id; ch = true;
  }
  return ch;
}
function ntApply() {
  const K = { envoye: 1, livre: 2, fini: 3 }; let ch = DESK && ntRepair();
  for (const x of ntList()) {
    if (x.k === 'fini' && !x.item && SANSNOM.test(fold(x.o))) { const it = mailItem({ objet: x.o, texte: '', titre: x.o, prix: x.p, date: x.d, to: [] }, 'fini', x.acc); if (it) x.item = it.id; }
    if (!x.item && !x.ap && K[x.k] && x.o && !SANSNOM.test(fold(x.o))) { const it = mailItem({ objet: x.o, texte: '', titre: x.o, prix: x.p, date: x.d, to: [] }, x.k, x.acc); if (it && it.lot) x.item = it.id; }
    if (x.ap || !K[x.k] || !x.item) continue;
    const s = DB.stock.find(y => y.id === x.item), d = (x.d || '').slice(0, 10);
    if (s && s.status === 'vendu' && (!s.soldDate || d >= s.soldDate)) {
      if (STG(s) < K[x.k]) setStage(s, K[x.k], d);
      if (x.tr && !s.track) { s.track = x.tr; s.carrier = x.ca || guessCarrier(x.tr); }
    }
    x.ap = true; ch = true;
  }
  if (lblLink()) ch = true;
  // bordereau reçu avant que la vente soit notée : il était tombé sur un exemplaire identique déjà parti
  for (const x of ntList()) {
    if (x.k === 'etiquette' && !x.item && x.o && lblFind(x) !== null) { const it = mailItem({ objet: x.o, texte: '', titre: x.o, prix: 0, date: x.d, to: [] }, 'envoye', x.acc); if (it && !(it.shipDate && it.shipDate < x.d.slice(0, 10))) { x.item = it.id; ch = true; } }
    const s = x.k === 'etiquette' && x.item && DB.stock.find(y => y.id === x.item), d = (x.d || '').slice(0, 10);
    if (!s || s.status !== 'vendu' || !((s.shipDate && s.shipDate < d) || ntList().some(z => z !== x && z.k === 'etiquette' && z.item === x.item && z.d < x.d))) continue;
    const c = DB.stock.filter(y => y !== s && y.status === 'vendu' && y.soldAcc === s.soldAcc && grpKey(y) === grpKey(s) && sizeOf(y) === sizeOf(s) && y.soldDate && Math.abs(daysBetween(y.soldDate, d)) <= 3 && (!y.shipDate || y.shipDate >= d) && !ntList().some(z => z.k === 'etiquette' && z.item === y.id));
    if (c.length) { if (s.lb && s.lb.d === x.d) delete s.lb; x.item = c[0].id; ch = true; }
  }
  for (const x of ntList()) { // le bordereau reste attaché à la vente, même quand la notification disparaît
    const s = x.k === 'etiquette' && x.item && DB.stock.find(y => y.id === x.item);
    if (s && s.status === 'vendu' && !(s.shipDate && s.shipDate < x.d.slice(0, 10)) && (!s.lb || s.lb.d < x.d)) { s.lb = { d: x.d, o: x.o }; ch = true; }
  }
  if (lotHeal()) ch = true;
  return ch;
}
function ntBadge() {
  const b = $('#ntn'); if (!b) return;
  const n = ntList().filter(x => x.d > ntSeen()).length;
  b.textContent = n > 9 ? '9+' : n; b.style.display = n ? '' : 'none';
}
const ntWhen = iso => { const d = new Date(iso), hm = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }), j = d.toDateString() === new Date().toDateString() ? 'aujourd’hui' : d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }); return j + ' ' + hm; };
function showNotifs() {
  const L = ntList(), seen = ntSeen(); let f = '', fixed = false;
  L.forEach(x => { if (x.item || NTX[x.k] || x.k === 'vendu' || x.k === 'annule' || x.k === 'etiquette') return; const it = mailItem({ objet: x.o, texte: '', titre: x.o, prix: x.p, date: x.d, to: [] }, x.k === 'offre' || x.k === 'favori' ? 'vendu' : 'hist', x.acc); if (it) { x.item = it.id; fixed = true; } });
  if (fixed) save(true);
  dlg.innerHTML = `<div><div class="dtop"><div class="row"><h3>🔔 Notifications</h3><button type="button" class="b sec" id="cx" aria-label="Fermer">✕</button></div><div class="chips" id="ntf">${[['', 'Tout'], ['favori', '❤️'], ['offre', '💬'], ['vendu', '💰'], ['envoye', '📦'], ['relais', '📍'], ['livre', '✅'], ['perso', '🛍️'], ['message', '✉️'], ['argent', '💶']].map(([k, l]) => `<span class="chip${k ? '' : ' on'}" data-ntk="${k}">${l}</span>`).join('')}</div></div><div id="ntl"></div></div>`;
  const run = () => {
    const R = L.filter(x => !f || x.k === f || (f === 'livre' && x.k === 'fini') || (f === 'relais' && x.k === 'maj'));
    $('#ntl').innerHTML = R.length ? R.map(x => { const s = x.item && DB.stock.find(y => y.id === x.item), ph = s && photosOf(s)[0];
      return `<div class="res${x.d > seen ? ' ntnew' : ''}" data-nt="${s ? s.id : ''}">${ph ? `<img class="thumb sm" src="${ph}" alt="">` : ''}<div class="row"><span><b>${NTI[x.k] || x.k}</b>${x.p && x.k !== 'favori' ? ' · ' + eur(x.p) : ''}</span><span class="s">${ntWhen(x.d)}</span></div><div class="s">${s ? `${s.code ? '<b>' + esc(s.code) + '</b> · ' : ''}${esc(s.brand)} · ${esc(artName(s))}${s.size ? ' · ' + esc(s.size) : ''}` : esc(x.o.replace(/^[«"\s\u00a0]+|[»"\s\u00a0]+$/g, ''))}${x.acc ? ' · ' + accDot(x.acc) + esc(x.acc) : ''}</div></div>`; }).join('')
      : `<div class="empty">${DESK ? 'Aucune notification.' : 'Aucune notification.'}</div>`;
    $('#ntl').querySelectorAll('[data-nt]').forEach(e => e.onclick = () => { if (!e.dataset.nt) return; dlg.close(); view = 'stock'; render(); ficheStock(e.dataset.nt); });
  };
  $('#ntf').querySelectorAll('[data-ntk]').forEach(c => c.onclick = () => { f = c.dataset.ntk; $('#ntf').querySelectorAll('.chip').forEach(x => x.classList.toggle('on', x === c)); run(); });
  $('#cx').onclick = () => dlg.close();
  if (dlg.open && dlg.classList.contains('side')) dlg.close();
  dlg.classList.remove('side', 'fdlg'); document.body.classList.remove('withside'); dlg.classList.add('full');
  if (!dlg.open) dlg.showModal();
  run();
  if (L.length) localStorage.setItem('resell-ntseen', L[0].d);
  ntBadge();
}
/* ---------- 📱 notifications en direct : script Gmail de l'utilisateur → boîte aux lettres en ligne → téléphone ----------
   DB.cfg « boite » : { s: clé secrète de la boîte, v: clés de signature des notifications, subs: appareils abonnés, map: adresse → compte }.
   Le script ne connaît que la clé de la boîte : il peut y déposer un résumé d'e-mail, jamais lire ni modifier le stock. */
const boite = () => (DB.cfg || []).find(x => x.id === 'boite');
const boxDev = () => { let d = localStorage.getItem('resell-dev'); if (!d) { d = Math.random().toString(36).slice(2, 10); localStorage.setItem('resell-dev', d); } return d; };
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
let BOXST = { t: 0, err: '' }, BOXBUSY = false;
async function boxMake() {
  let b = boite(); if (b) return b;
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']), jwk = await crypto.subtle.exportKey('jwk', k.privateKey), pub = b64u(await crypto.subtle.exportKey('raw', k.publicKey));
  if ((b = boite())) return b; // reçue d'un autre appareil entre-temps
  b = { id: 'boite', s: [...crypto.getRandomValues(new Uint8Array(24))].map(x => x.toString(16).padStart(2, '0')).join(''), v: { pub, d: jwk.d }, subs: {}, map: { ...MAILMAP } };
  DB.cfg = (DB.cfg || []).concat([b]); save(true); return b;
}
const pushOk = () => !DESK && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const boxOn = () => { const b = boite(); return !!(b && pushOk() && Notification.permission === 'granted' && b.subs && b.subs[boxDev()]); };
/* où le service de notifications (sw.js) va lire les dernières nouvelles */
const boxCache = async b => { const c = await caches.open('resell-cfg'); if (b) await c.put('./boite', new Response(JSON.stringify({ u: `https://firestore.googleapis.com/v1/projects/${window.FIREBASE_CONFIG.projectId}/databases/(default)/documents/boites/${b.s}/push/last` }))); else await caches.delete('resell-cfg'); };
async function boxSub() {
  const b = await boxMake(), reg = await navigator.serviceWorker.ready; let sub = await reg.pushManager.getSubscription();
  if (sub && sub.options && sub.options.applicationServerKey && b64u(sub.options.applicationServerKey) !== b.v.pub) { await sub.unsubscribe(); sub = null; }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb64u(b.v.pub) });
  await boxCache(b);
  const x = boite() || b; x.subs = x.subs || {}; if (x.subs[boxDev()] !== sub.endpoint) { x.subs[boxDev()] = sub.endpoint; save(true); }
}
/* l'abonnement d'un téléphone peut être annulé par Android ou Chrome sans prévenir : vérifié et refait à chaque ouverture */
let BOXCHK = 0;
async function boxCheck() {
  if (BOXBUSY || !boxOn() || Date.now() - BOXCHK < 6e4) return;
  BOXCHK = Date.now(); BOXBUSY = true;
  try { await boxSub(); } catch (e) { BOXCHK = 0; console.warn('abonnement', e); }
  finally { BOXBUSY = false; }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) boxCheck(); });
async function boxAct(a) {
  if (a === 'boxTuto') { const d = $('#boxTuto'); if (d) d.open = true; return; }
  if (BOXBUSY) return; BOXBUSY = true;
  try {
    if (a === 'boxOn') {
      if (!pushOk()) { alert(IOS ? 'Installe d’abord Resell sur l’écran d’accueil, puis ouvre-la depuis son icône.' : 'Ce navigateur ne gère pas les notifications : ouvre Resell dans Chrome.'); return; }
      if (await Notification.requestPermission() !== 'granted') { alert('Notifications bloquées : autorise-les dans les réglages du navigateur pour ce site.'); return; }
      await boxSub(); (await navigator.serviceWorker.ready).showNotification('Resell', { body: 'Notifications activées sur ce téléphone', icon: 'icon-192.png', tag: 'resell-ok' });
    }
    if (a === 'boxOff') await boxOut();
    if (a === 'boxCopy') { const b = await boxMake(); await navigator.clipboard.writeText(gmailScript(b)); toast('📋 Script copié'); }
  } catch (e) { alert('Impossible : ' + e.message); }
  finally { BOXBUSY = false; if (!dlg.open) render(); }
}
async function boxOut() { // ce téléphone ne reçoit plus rien (bouton ou déconnexion)
  const b = boite(); if (b && b.subs && b.subs[boxDev()]) { delete b.subs[boxDev()]; save(true); }
  if (!pushOk()) return;
  const reg = await navigator.serviceWorker.getRegistration(), sub = reg && await reg.pushManager.getSubscription(); if (sub) await sub.unsubscribe();
  await boxCache(null);
}
function boxCard() {
  if (!CLOUD || !CSTATE.email) return '';
  const b = boite(), n = b ? Object.keys(b.subs || {}).length : 0, min = BOXST.t ? Math.round((Date.now() - BOXST.t) / 6e4) : -1, live = min >= 0 && min < 120;
  const etat = BOXST.err ? '⚠️ ' + BOXST.err : min < 0 ? 'À brancher' : live ? '✅ Branché' : '⚠️ Arrêté depuis ' + (min < 2880 ? Math.round(min / 60) + ' h' : Math.round(min / 1440) + ' j');
  return `<div class="card"><h3>📱 Notifications en direct</h3><div class="row s"><span>Gmail</span><b>${esc(etat)}</b></div><div class="row s"><span>${DESK ? 'Téléphones' : 'Ce téléphone'}</span><b>${DESK ? n || 'Aucun' : boxOn() ? '✅ Activé' : 'Désactivé'}</b></div>
  <div class="btns">${DESK ? '' : boxOn() ? '<button class="b sec" data-a="boxOff">Désactiver</button>' : '<button class="b" data-a="boxOn">Activer sur ce téléphone</button>'}<button class="b ${DESK && !live ? '' : 'sec'}" data-a="boxCopy">Copier le script Gmail</button></div>
  <details class="more tuto"><summary>📖 Tutoriel</summary><ol><li>Sur le téléphone : <b>Activer sur ce téléphone</b>.</li><li>Sur le PC : <b>Copier le script Gmail</b>.</li><li>Ouvre <a href="https://script.google.com/home/projects/create" target="_blank" rel="noopener">script.google.com</a> avec la boîte Gmail qui reçoit les e-mails Vinted.</li><li>Efface tout, colle, enregistre (Ctrl+S).</li><li>Choisis <b>installer</b> en haut, puis <b>Exécuter</b>, et autorise l’accès.</li></ol></details></div>`;
}

/* script à coller dans Google Apps Script : il reprend les fonctions de lecture ci-dessus, pour reconnaître les e-mails exactement comme l'app */
function gmailScript(b) {
  const src = [gsInstaller, gsRelever, gsArreter, gsLire, gsPousser, gsJeton, gsSigner, mailType, guessCarrier, mailTrack, mailPrice, mailTitle, mailKey, num, fold];
  const names = ['installer', 'relever', 'arreter', 'gsLire_', 'gsPousser_', 'gsJeton_', 'gsSigner_', 'mailType', 'guessCarrier', 'mailTrack', 'mailPrice', 'mailTitle', 'mailKey', 'num', 'fold'];
  let t = src.map((f, i) => { let s = f.toString().replace(/\r\n/g, '\n'); s = /^(async )?function/.test(s) ? s.replace(/^function\s+\w+/, 'function ' + names[i]) : `const ${names[i]} = ${s};`; return s; }).join('\n');
  t = t.replace(/\bgs(Lire|Pousser|Jeton|Signer)\(/g, 'gs$1_(').replace(/[\u0300-\u036f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).replace(/\u00a0/g, '\\u00a0');
  return `/* Resell : e-mails Vinted → téléphone. Script personnel, ne pas partager.\n   Lit seulement les e-mails de Vinted ; envoie à Resell l'article, le prix et l'étape, jamais le texte complet.\n   À lancer une fois : installer. Pour tout couper : arreter. */\nconst BOITE = '${b.s}';\nconst BASE = 'https://firestore.googleapis.com/v1/projects/${window.FIREBASE_CONFIG.projectId}/databases/(default)/documents/boites/' + BOITE;\nconst TITRES = ${JSON.stringify(BOXT)};\n${t}\n`;
}
const BOXT = { vendu: '💰 Vendu', offre: '💬 Nouvelle offre', favori: '❤️ Nouveau favori', envoye: '📦 Colis envoyé', relais: '📍 Colis au point relais', maj: '🔔 Commande mise à jour', livre: '✅ Colis livré', fini: '✅ Vente terminée', annule: '↩️ Vente annulée', etiquette: '🏷️ Bordereau prêt', perso: '🛍️ Ton achat', argent: '💶 Virement en cours', message: '✉️ Nouveau message', avis: '⭐ Évaluation', info: '⚠️ Vinted' };
/* eslint-disable no-undef : fonctions exécutées chez Google, jamais dans l'app */
function gsInstaller() {
  const P = PropertiesService.getScriptProperties();
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  P.deleteAllProperties();
  P.setProperty('depuis', String(Math.floor(Date.now() / 1000)));
  GmailApp.search('from:vinted newer_than:1d', 0, 1); // demande l'autorisation de lire la boîte
  const box = gsLire('');
  if (!box) throw new Error('Boîte introuvable : ouvre Resell (connecté), puis recopie le script.');
  gsPousser(box, [{ id: 'ok' + Date.now(), t: 'Resell', b: 'Gmail est branché : tu recevras tes ventes ici.' }]);
  ScriptApp.newTrigger('relever').timeBased().everyMinutes(1).create();
  relever();
  console.log('✅ Branché. Téléphones : ' + Object.keys(box.subs || {}).length);
}
function gsArreter() { ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t)); console.log('Arrêté.'); }
function gsRelever() {
  const verrou = LockService.getScriptLock(); if (!verrou.tryLock(500)) return;
  const P = PropertiesService.getScriptProperties(), t0 = Date.now(), jour = new Date().toISOString().slice(0, 10);
  let u = JSON.parse(P.getProperty('temps') || '{}'); if (u.j !== jour) u = { j: jour, ms: 0 };
  try {
    if (u.ms > 50 * 6e4 && new Date().getMinutes() % 5) return; // limite gratuite de Google : 90 min de calcul par jour
    const depuis = Number(P.getProperty('depuis')) || Math.floor(t0 / 1000), vus = JSON.parse(P.getProperty('vus') || '[]');
    const fils = GmailApp.search('from:vinted after:' + (depuis - 900), 0, 40), news = [];
    if (fils.length) GmailApp.getMessagesForThreads(fils).forEach(f => f.forEach(g => {
      if (vus.includes(g.getId()) || g.getDate().getTime() < (depuis - 900) * 1000 || !/vinted/i.test(g.getFrom())) return;
      const d = new Date(g.getHeader('Date')), to = [g.getHeader('To'), g.getHeader('Delivered-To'), g.getHeader('X-Forwarded-For')].join(' ').toLowerCase().match(/[^\s<>,;"']+@[^\s<>,;"']+/g) || [];
      const m = { date: (isNaN(d) ? g.getDate() : d).toISOString(), objet: g.getSubject().slice(0, 300), texte: g.getPlainBody().replace(/[ \t\u00a0]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim().slice(0, 6000), to: [...new Set(to)].slice(0, 3) };
      news.push({ g: g.getId(), m, k: mailType(m) });
    }));
    news.sort((a, b) => a.m.date.localeCompare(b.m.date));
    const bons = news.filter(x => TITRES[x.k]);
    if (bons.length) {
      const box = gsLire(''); if (!box) throw new Error('boîte fermée');
      const L = [];
      bons.forEach(({ m, k }) => {
        const id = mailKey(m), titre = mailTitle(m).slice(0, 90), p = mailPrice(m), acc = (box.map || {})[m.to.find(a => (box.map || {})[a])] || '';
        const r = UrlFetchApp.fetch(BASE + '/mails?documentId=' + id, { method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ fields: { j: { stringValue: JSON.stringify({ uid: id, kind: k, date: m.date, to: m.to, objet: m.objet.slice(0, 160), titre, prix: p, tr: k === 'envoye' ? mailTrack(m) : null }) } } }) });
        const c = r.getResponseCode(); if (c !== 200 && c !== 409) throw new Error('dépôt refusé ' + c); // 409 : déjà déposé
        L.push({ id, t: TITRES[k] + (p && k !== 'favori' ? ' · ' + p.toFixed(2).replace('.', ',') + ' €' : ''), b: (titre || m.objet.slice(0, 90)) + (acc ? ' · ' + acc : '') });
      });
      gsPousser(box, L);
    }
    if (news.length) P.setProperty('vus', JSON.stringify(vus.concat(news.map(x => x.g)).slice(-250)));
    P.setProperty('depuis', String(Math.floor(t0 / 1000)));
    if (t0 - Number(P.getProperty('etat') || 0) > 30 * 6e4) {
      UrlFetchApp.fetch(BASE + '/push/etat', { method: 'patch', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ fields: { j: { stringValue: JSON.stringify({ t: t0 }) } } }) });
      P.setProperty('etat', String(t0));
    }
  } catch (e) { console.warn(String(e)); } // réessayé à la minute suivante
  finally { u.ms += Date.now() - t0; P.setProperty('temps', JSON.stringify(u)); verrou.releaseLock(); }
}
function gsLire(chemin) {
  const r = UrlFetchApp.fetch(BASE + chemin, { muteHttpExceptions: true }), c = r.getResponseCode();
  if (c === 404 || c === 403) return null;
  if (c !== 200) throw new Error('lecture ' + c);
  return JSON.parse(JSON.parse(r.getContentText()).fields.j.stringValue);
}
/* le téléphone reçoit un signal vide, puis lit lui-même « push/last » */
function gsPousser(box, L) {
  const P = PropertiesService.getScriptProperties(), last = L.slice().reverse().concat(JSON.parse(P.getProperty('last') || '[]')).slice(0, 8);
  const w = UrlFetchApp.fetch(BASE + '/push/last', { method: 'patch', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ fields: { j: { stringValue: JSON.stringify({ t: Date.now(), L: last }) } } }) });
  if (w.getResponseCode() !== 200) throw new Error('écriture ' + w.getResponseCode());
  P.setProperty('last', JSON.stringify(last));
  Object.values(box.subs || {}).forEach(url => {
    try {
      const r = UrlFetchApp.fetch(url, { method: 'post', payload: '', muteHttpExceptions: true, headers: { TTL: '86400', Urgency: 'high', Authorization: 'vapid t=' + gsJeton(url, box.v) + ', k=' + box.v.pub } });
      if (r.getResponseCode() >= 300) console.warn('notification ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 200));
    } catch (e) { console.warn(String(e)); }
  });
}
function gsJeton(url, v) {
  const P = PropertiesService.getScriptProperties(), aud = url.match(/^https:\/\/[^/]+/)[0], J = JSON.parse(P.getProperty('jetons') || '{}'), t = Math.floor(Date.now() / 1000);
  if (J[aud] && J[aud].k === v.pub && J[aud].x > t + 600) return J[aud].j;
  const enc = o => Utilities.base64EncodeWebSafe(JSON.stringify(o)).replace(/=+$/, ''), corps = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc({ aud, exp: t + 43200, sub: 'https://yaya292929.github.io/resell/' });
  const j = corps + '.' + gsSigner(corps, v.d);
  J[aud] = { j, k: v.pub, x: t + 43200 }; P.setProperty('jetons', JSON.stringify(J)); return j;
}
/* signature ES256 (P-256) : absente de Google Apps Script */
function gsSigner(texte, d64) {
  const p = BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff'), n = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
  const G = [BigInt('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'), BigInt('0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5')], O = BigInt(0), I = BigInt(1), D = BigInt(2), T = BigInt(3);
  const mod = (a, m) => ((a % m) + m) % m;
  const inv = (a, m) => { let [x, y, u, v] = [mod(a, m), m, I, O]; while (x > I) { const q = y / x; [x, y, u, v] = [y % x, x, v - q * u, u]; } return mod(u, m); };
  const add = (A, B) => { if (!A) return B; if (!B) return A; let l; if (A[0] === B[0]) { if (mod(A[1] + B[1], p) === O) return null; l = mod((T * A[0] * A[0] - T) * inv(D * A[1], p), p); } else l = mod((B[1] - A[1]) * inv(B[0] - A[0], p), p); const x = mod(l * l - A[0] - B[0], p); return [x, mod(l * (A[0] - x) - A[1], p)]; };
  const mul = k => { let R = null, Q = G; while (k > O) { if (k & I) R = add(R, Q); Q = add(Q, Q); k >>= I; } return R; };
  const big = b => BigInt('0x' + b.map(x => ((x + 256) % 256).toString(16).padStart(2, '0')).join(''));
  const oct = v => { const h = v.toString(16).padStart(64, '0'), r = []; for (let i = 0; i < 64; i += 2) { const x = parseInt(h.slice(i, i + 2), 16); r.push(x > 127 ? x - 256 : x); } return r; };
  const cle = Utilities.base64DecodeWebSafe(d64 + '='.repeat((4 - d64.length % 4) % 4)), d = big(cle), h = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, texte, Utilities.Charset.UTF_8);
  const k = mod(big(Utilities.computeHmacSha256Signature(h, cle)), n - I) + I, r = mod(mul(k)[0], n), s = mod(inv(k, n) * (big(h) + r * d), n);
  return Utilities.base64EncodeWebSafe(oct(r).concat(oct(s))).replace(/=+$/, '');
}

let FOND = null;
function fondCard() {
  if (!DESK) return '';
  if (!FOND) { mailApi('/fond').then(f => { FOND = f; if (view === 'data' && !dlg.open) render(); }).catch(() => {}); return ''; }
  return `<div class="card"><h3>🖥️ Arrière-plan</h3><div class="row s"><span>Démarrer avec Windows, icône près de l’horloge, e-mails relevés toutes les 10 min, notifications même fenêtre fermée</span></div>
  <div class="btns"><button class="b ${FOND.on ? 'sec' : ''}" data-a="fondToggle">${FOND.on ? 'Désactiver' : 'Activer'}</button></div><div class="s">${FOND.on ? '✅ Activé' : 'Désactivé'}${FOND.on && !FOND.exe ? ' (effectif avec Resell.exe)' : ''}</div></div>`;
}
function mailCard() {
  if (!DESK) return '';
  if (!MAILST) { mailApi('/mail/etat').then(st => { MAILST = st; if (view === 'data' && !dlg.open) render(); }).catch(() => {}); return ''; }
  const names = accNames(), on = MAILST.branche;
  const tuto = `<details class="more tuto"${on ? '' : ' open'}><summary>📖 Tutoriel</summary>
  <h4>1. Mot de passe d’application (boîte principale)</h4><ol>
  <li>Ouvre <a href="https://myaccount.google.com/security" target="_blank" rel="noopener">ton compte Google → Sécurité</a> et active la <b>validation en deux étapes</b> si ce n’est pas déjà fait.</li>
  <li>Va sur <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener">myaccount.google.com/apppasswords</a>, écris <b>Resell</b> comme nom, puis <b>Créer</b>.</li>
  <li>Copie le code de 16 lettres affiché et colle-le ci-dessous avec ton adresse Gmail principale. Le code est chiffré sur ce PC.</li></ol>
  <h4>2. Transfert depuis tes autres boîtes (dans chacune)</h4><ol>
  <li>Gmail → ⚙️ → <b>Voir tous les paramètres</b> → onglet <b>Transfert et POP/IMAP</b> → <b>Ajouter une adresse de transfert</b> → ton adresse principale.</li>
  <li>Gmail envoie un code à ta boîte principale : ouvre l’e-mail et valide.</li>
  <li>Laisse <b>« Désactiver le transfert »</b> coché (sinon tous tes e-mails partiraient).</li>
  <li>Dans la barre de recherche Gmail, clique sur l’icône des filtres ⚙︎ à droite, écris <b>vinted</b> dans « De », puis <b>Créer un filtre</b> → coche <b>Transférer à</b> → ton adresse principale → <b>Créer le filtre</b>.</li></ol>
  <h4>3. Dans Resell</h4><ol><li>Dans <b>👤 Comptes Vinted</b> (juste au-dessus), écris sous chaque compte l’<b>adresse e-mail</b> de ce compte Vinted. La boîte principale n’a besoin d’aucun compte.</li><li>Clique <b>Relever maintenant</b>.</li><li>Les ventes, envois et livraisons détectés arrivent dans <b>✅ À faire</b> sur l’accueil : ✓ pour valider, ✕ pour ignorer.</li></ol></details>`;
  if (!on) return `<div class="card"><h3>📧 Ventes Vinted par e-mail</h3>${tuto}<label>Adresse Gmail principale</label><input id="mAdr" type="email" autocomplete="off" placeholder="adresse@gmail.com"><label>Mot de passe d’application</label><input id="mPw" type="password" autocomplete="new-password" placeholder="16 lettres"><div class="btns"><button class="b" data-a="mailOn">Brancher</button></div><div class="s" id="mMsg">${MAILST.erreur ? '⚠️ ' + esc(MAILST.erreur) : ''}</div></div>`;
  return `<div class="card"><h3>📧 Ventes Vinted par e-mail</h3><div class="row s"><span>Boîte</span><b>${esc(MAILST.adresse)}</b></div><div class="row s"><span>Dernier relevé</span><b>${MAILST.dernier ? dfr(MAILST.dernier.slice(0, 10)) + ' ' + MAILST.dernier.slice(11, 16) : '—'}${MAILST.erreur ? ' · ⚠️ ' + esc(MAILST.erreur) : ''}</b></div>
  ${MAILADDR.length ? `<label>Adresse → compte Vinted</label>${MAILADDR.map(a => `<div class="accrow"><span class="s" style="flex:1;word-break:break-all">${esc(a)}</span><select data-mmap="${esc(a)}" style="width:auto;flex:1"><option value="">—</option>${names.map(n => `<option ${MAILMAP[a] === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>`).join('')}` : ''}
  <div class="btns"><button class="b" data-a="mailGo">${MAILBUSY ? '…' : 'Relever maintenant'}</button><button class="b sec" data-a="mailRe">Relire 30 jours</button><button class="b sec" data-a="mailOff">Débrancher</button></div>
  ${MAILLOG.length ? `<details class="more"><summary>Derniers e-mails Vinted</summary>${MAILLOG.slice(0, 15).map(l => `<div class="row s" style="padding:4px 0;border-bottom:1px solid var(--line)"><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${dfr(l.date)} · ${esc(l.objet)}</span><b style="flex:none;margin-left:8px">${MTYPE[l.kind] || '—'}${l.item ? ' · ' + esc((DB.stock.find(s => s.id === l.item) || {}).code || '✓') : ''}</b></div>`).join('')}</details>` : ''}${tuto}</div>`;
}

/* ---------- coller un e-mail Vinted (PC et téléphone) ---------- */
function formVintedMail() {
  const NAMES = accNames();
  dlg.innerHTML = `<form method="dialog" id="f"><h3 style="margin:0">📧 Coller un mail Vinted</h3>
  <textarea id="vmTxt" rows="8" placeholder="Ouvre l’e-mail Vinted, tout sélectionner, copier, puis colle ici"></textarea>
  ${NAMES.length ? `<label>Compte</label><select id="vmAcc"><option value="">—</option>${NAMES.map(n => `<option>${esc(n)}</option>`).join('')}</select>` : ''}
  <div class="auto" id="vmRes" hidden></div>
  <div class="btns"><button type="button" class="b sec" id="cx">Fermer</button><button type="button" class="b" id="vmGo">Lire</button></div></form>`;
  const go = () => {
    const txt = $('#vmTxt').value.trim(); if (!txt) return;
    const lines = txt.split(/\r?\n/), m = { objet: (lines.find(l => /vend|livr|envoy|termin|colis|commande|sold/i.test(l)) || lines[0] || '').slice(0, 200), texte: txt, to: [] };
    const kind = mailType(m), acc = $('#vmAcc') ? $('#vmAcc').value : '', price = mailPrice(m), it = kind ? mailItem(m, kind === 'annule' ? 'suivi' : kind, acc) : null, box = $('#vmRes');
    box.hidden = false;
    if (!kind) { box.innerHTML = 'Type d’e-mail non reconnu.'; return; }
    if (kind === 'relais' || kind === 'maj' || kind === 'etiquette' || NTX[kind]) { box.innerHTML = `<b>${MTYPE[kind]}</b> · rien à faire`; return; }
    box.innerHTML = `<b>${MTYPE[kind]}</b>${price && kind === 'vendu' ? ' · ' + eur(price) : ''}<div class="s">${it ? `${it.code ? '<b>' + esc(it.code) + '</b> · ' : ''}${esc(it.brand)} · ${esc(artName(it))}${it.size ? ' · ' + esc(it.size) : ''}` : 'Article non retrouvé'}</div><div class="btns" style="margin-top:8px">${it ? `<button type="button" class="b" id="vmOk">${kind === 'vendu' ? '✅ Marquer vendu' : kind === 'envoye' ? '📦 Marquer expédié' : kind === 'annule' ? '↩️ Annuler la vente' : '✅ Marquer livré'}</button>` : kind === 'vendu' ? '<button type="button" class="b sec" id="vmPick">Choisir l’article</button>' : ''}</div>`;
    if ($('#vmOk')) $('#vmOk').onclick = () => { if (kind === 'vendu') return quickSell(it, { real: price, acc }); if (kind === 'annule') return buyerReturn(it); if (kind === 'envoye') { it.ship = 'e'; it.shipDate = it.shipDate || today(); } else { it.ship = 'l'; it.delivered = today(); } lotSync(it); buzz(15); save(); dlg.close(); render(); };
    if ($('#vmPick')) $('#vmPick').onclick = () => { dlg.close(); view = 'stock'; fStatus = 'stock'; fAcc = acc; ANIM = true; render(); };
  };
  $('#vmGo').onclick = go; $('#vmTxt').addEventListener('paste', () => setTimeout(go, 30)); $('#cx').onclick = () => dlg.close();
  openPanel(); $('#vmTxt').focus();
}

/* ---------- n° de suivi ---------- */
const CARRIERS = [['colissimo', 'Colissimo'], ['chronopost', 'Chronopost'], ['mondialrelay', 'Mondial Relay'], ['vintedgo', 'Vinted Go']];
const guessCarrier = n => { n = String(n || '').trim().toUpperCase(); return /^\d[A-Z]\d{11}$/.test(n) ? 'colissimo' : /^[A-Z]{2}\d{9}[A-Z]{2}$/.test(n) ? 'chronopost' : /^\d{8}$/.test(n) ? 'mondialrelay' : ''; };
const trackUrl = (n, c) => { n = encodeURIComponent(String(n || '').trim()); return c === 'colissimo' ? 'https://www.laposte.fr/outils/suivre-vos-envois?code=' + n : c === 'chronopost' ? 'https://www.chronopost.fr/tracking-no-cms/suivi-page?listeNumerosLT=' + n : 'https://t.17track.net/fr#nums=' + n; };
function formTrack(s) {
  dlg.innerHTML = `<form method="dialog" id="f"><h3 style="margin:0">🚚 Suivi du colis</h3><div class="s">${s.code ? '<b>' + esc(s.code) + '</b> · ' : ''}${esc(s.brand)} · ${esc(artName(s))}</div>
  <label>N° de suivi</label><input name="track" autocomplete="off" value="${esc(s.track || '')}">
  <label>Transporteur</label><div class="chips">${CARRIERS.map(([k, l]) => `<label class="chip acck"><input type="radio" name="car" value="${k}" ${(s.carrier || '') === k ? 'checked' : ''}>${l}</label>`).join('')}</div>
  <div class="btns"><button type="button" class="b sec" id="cx">Annuler</button><button class="b">OK</button></div></form>`;
  const f = $('#f');
  f.elements.track.oninput = () => { const g = guessCarrier(f.elements.track.value); if (g && !new FormData(f).get('car')) f.querySelector(`input[value="${g}"]`).checked = true; };
  f.onsubmit = () => { const t = f.elements.track.value.trim(); s.track = t; s.carrier = new FormData(f).get('car') || guessCarrier(t); if (!t) { delete s.track; delete s.carrier; } if (t && s.ship === 'a') { s.ship = 'e'; s.shipDate = s.shipDate || today(); } lotSync(s); save(); render(); ficheStock(s.id); };
  $('#cx').onclick = () => ficheStock(s.id);
  openPanel();
}

/* ---------- retour par l'acheteur ---------- */
function buyerReturn(s) {
  if (!confirm('Retour de l’acheteur pour « ' + artName(s) + ' » ?\nL’article revient en stock et la vente est annulée.')) return;
  s.returns = (s.returns || []).concat([{ d: today(), prix: num(s.real), acc: s.soldAcc || '' }]);
  s.status = 'stock'; s.real = 0; s.soldDate = ''; s.online = ''; ['soldAcc', 'ship', 'shipDate', 'delivered', 'track', 'carrier', 'soldAt', 'lot', 'lp', 'lb'].forEach(k => delete s[k]);
  buzz(20); save(); render(); ficheStock(s.id); toast('🔁 Article remis en stock');
}

/* prix déjà écrit : sélectionné à l'entrée et au premier clic, ce qu'on tape le remplace (« 60 » + « 78 » ne fait plus 6078) */
let PXF = null;
const isPx = e => e && e.tagName === 'INPUT' && e.inputMode === 'decimal' && e.value;
document.addEventListener('focusin', e => { PXF = isPx(e.target) ? e.target : null; if (PXF) PXF.select(); });
document.addEventListener('click', e => { const p = PXF; PXF = null; if (p && e.target === p) setTimeout(() => { if (document.activeElement === p) p.select(); }, 0); }); // le navigateur efface la sélection juste après le clic
document.addEventListener('input', () => { PXF = null; });

/* ---------- photo ---------- */
const MAXPH = 12; // une ligne en ligne doit rester sous 1 Mo : au-delà de 5 photos, chacune est un peu plus compressée
const phBudget = n => n <= 5 ? 150000 : Math.floor(930000 / (n + 1));
/* recompresse les photos trop lourdes pour que l'article entier tienne en ligne */
async function fitPhotos(list) {
  const max = phBudget(list.length);
  for (let i = 0; i < list.length; i++) if (list[i].length > max) { const p = list[i], k = hdKey(p); list[i] = await new Promise(res => { const img = new Image(); img.onload = () => res(fitJpeg(img, img.width, img.height, max)); img.onerror = () => res(p); img.src = p; }); if (k) hdLink(list[i], k); }
  return list;
}
/* ---------- grandes photos (1600 px) : un document en ligne par photo, à part de l'article qui ne garde qu'une copie légère.
   s.hk = { empreinte de la copie légère : clé }. Elles servent pour Vinted et pour ✨ Embellir. ---------- */
const HDC = new Map(), HDL = new Map(), HDNEW = new Set(); // clé → photo ; copie légère → clé ; pas encore envoyées
const phSig = p => { let a = 7, b = 11; for (let i = 0; i < p.length; i++) { const c = p.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b, 31) + c | 0; } return (a >>> 0).toString(36) + (b >>> 0).toString(36); };
const hdFit = (src, w, h) => fitJpeg(src, w, h, 700000, 1600, 0.86);
function hdLink(p, k) { HDL.set(p, k); if (HDL.size > 150) HDL.delete(HDL.keys().next().value); }
function hdKeep(k, d) { HDC.set(k, d); if (HDC.size > 40) for (const x of HDC.keys()) if (!HDNEW.has(x)) { HDC.delete(x); break; } }
function hdNew(p, d) { if (!window.cloudHd || !(d.length > p.length)) return; const k = uid() + Math.random().toString(36).slice(2, 6); HDNEW.add(k); hdKeep(k, d); hdLink(p, k); }
function hdKey(p) {
  if (HDL.has(p)) return HDL.get(p);
  if (!DB.stock.some(s => s.hk || (s.ret && s.ret.hk))) return '';
  const g = phSig(p); for (const s of DB.stock) { const k = (s.hk && s.hk[g]) || (s.ret && s.ret.hk && s.ret.hk[g]); if (k) { hdLink(p, k); return k; } }
  return '';
}
/* à l'enregistrement : liens des photos gardées, envoi des nouvelles */
function hdStamp(L) {
  const hk = {};
  for (const p of L) { const k = hdKey(p); if (!k) continue; hk[phSig(p)] = k; if (!HDNEW.has(k)) continue;
    HDNEW.delete(k); window.cloudHd.put(k, HDC.get(k)).catch(e => toast('Grande photo non synchronisée : ' + (e.code || e.message)));
    let d = (DB.cfg || []).find(x => x.id === 'hdk'); if (!d) { d = { id: 'hdk', K: {} }; DB.cfg = (DB.cfg || []).concat([d]); } d.K[k] = today(); }
  return Object.keys(hk).length ? hk : null;
}
/* photos en grand quand elles existent, sinon la copie légère ; st.miss = grandes photos pas arrivées */
async function hdList(L, st) {
  return Promise.all(L.map(async p => {
    const k = hdKey(p); if (!k) return p; if (HDC.has(k)) return HDC.get(k);
    let d = null; try { d = window.cloudHd ? await Promise.race([window.cloudHd.get(k), new Promise(z => setTimeout(z, 20000))]) : null; } catch (e) {}
    if (!d || !okPhoto(d)) { if (st) st.miss = (st.miss || 0) + 1; return p; }
    hdKeep(k, d); return d;
  }));
}
/* ménage (PC) : grandes photos qu'aucun article en vente, ou vendu depuis moins de 60 jours, n'utilise */
async function hdClean() {
  const c = (DB.cfg || []).find(x => x.id === 'hdk'); if (!DESK || !c || !window.cloudHd || CSTATE.phase !== 'ok') return;
  const U = new Set(), t = today(); for (const s of DB.stock) if (s.status === 'stock' || s.status === 'attente' || (s.status === 'vendu' && daysBetween(s.soldDate || t, t) < 60)) [s.hk, s.ret && s.ret.hk].forEach(h => h && Object.values(h).forEach(k => U.add(k)));
  const old = Object.keys(c.K).filter(k => !U.has(k) && daysBetween(c.K[k], t) >= 7).slice(0, 100); let n = 0;
  for (const k of old) try { await window.cloudHd.del(k); delete c.K[k]; n++; } catch (e) { break; }
  if (n) save(true);
}
const photosOf = s => { const a = (Array.isArray(s.photos) && s.photos.length ? s.photos : [s.photo]).filter(okPhoto); return a; };
function bigPhoto(list, i) {
  const o = document.createElement('div'); o.className = 'phbig';
  let show = () => { o.innerHTML = `<img src="${list[i]}" alt="">${list.length > 1 ? `<button type="button" class="phnav" data-d="-1">‹</button><button type="button" class="phnav r" data-d="1">›</button><div class="phcount">${i + 1} / ${list.length}</div>` : ''}`; o.querySelectorAll('[data-d]').forEach(b => b.onclick = e => { e.stopPropagation(); i = (i + +b.dataset.d + list.length) % list.length; show(); }); };
  const show0 = show; show = () => { show0(); const im = o.querySelector('img'); if (im) zoomable(im, () => o.remove()); };
  show(); o.onclick = () => o.remove();
  (dlg.open ? dlg : document.body).appendChild(o);
}
/* ---------- ✨ embellir : lumière, contraste, cadrage 3:4 ; les photos de l'article ne changent pas ---------- */
const EL = new Float32Array(256).map((_, i) => { const a = i / 255; return a <= .04045 ? a / 12.92 : ((a + .055) / 1.055) ** 2.4; });
const eSr = a => a <= .0031308 ? a * 12.92 : 1.055 * a ** (1 / 2.4) - .055, eSm = x => { const t = x < 0 ? 0 : x > 1 ? 1 : x; return t * t * (3 - 2 * t); }, eCl = (x, a = 0, b = 1) => x < a ? a : x > b ? b : x;
/* flou : 3 passes de moyenne glissante (≈ gaussien d'écart type s) */
function eBlur(p, W, H, s) {
  const r = Math.max(1, Math.round((Math.sqrt(4 * s * s + 1) - 1) / 2)), d = 2 * r + 1; let a = p, b = new Float32Array(p.length);
  const line = (src, dst, o, st, n) => { let t = src[o] * r; for (let i = 0; i <= r; i++) t += src[o + Math.min(i, n - 1) * st]; for (let i = 0; i < n; i++) { dst[o + i * st] = t / d; t += src[o + Math.min(i + r + 1, n - 1) * st] - src[o + Math.max(i - r, 0) * st]; } };
  a = Float32Array.from(p);
  for (let k = 0; k < 3; k++) { for (let y = 0; y < H; y++) line(a, b, y * W, 1, W); for (let x = 0; x < W; x++) line(b, a, x, W, H); }
  return a;
}
/* o = { c: centre du cadrage (null = photo entière), w: [x, y] zone blanche touchée ou null } */
function embellir(im, o) {
  const w = im.naturalWidth, h = im.naturalHeight, c = document.createElement('canvas'), x = c.getContext('2d', { willReadFrequently: true });
  let g = [1, 1, 1], wl = null;
  if (o.w) {
    const a = Math.max(0, Math.round((o.w[0] - .03) * w)), b = Math.max(0, Math.round((o.w[1] - .018) * h)), zw = Math.min(w - a, Math.max(4, Math.round(w * .06))), zh = Math.min(h - b, Math.max(4, Math.round(h * .036)));
    c.width = zw; c.height = zh; x.drawImage(im, -a, -b);
    const d = x.getImageData(0, 0, zw, zh).data, P = []; for (let i = 0; i < d.length; i += 4) { const r = EL[d[i]], v = EL[d[i + 1]], u = EL[d[i + 2]]; P.push([r, v, u, .2126 * r + .7152 * v + .0722 * u]); }
    P.sort((p, q) => p[3] - q[3]); const T = P.slice(Math.floor(P.length * .6)), md = k => T.map(p => p[k]).sort((p, q) => p - q)[T.length >> 1], m = [md(0), md(1), md(2)];
    wl = .2126 * m[0] + .7152 * m[1] + .0722 * m[2]; g = m.map(v => eCl(wl / Math.max(v, 1e-4), .6, 1.7));
  }
  let sx = 0, sy = 0, sw = w, sh = h, W, H;
  if (o.c !== null && w > h) { sw = Math.min(w, h * 4 / 3); sx = eCl(o.c * w - sw / 2, 0, w - sw); W = 1440; H = 1080; }
  else if (o.c !== null) { sh = Math.min(h, w * 4 / 3); sy = eCl(o.c * h - sh / 2, 0, h - sh); W = 1080; H = 1440; }
  if (o.c === null || Math.abs(sw / sh - W / H) > .01) { const k = 1440 / Math.max(sw, sh); W = Math.round(sw * k); H = Math.round(sh * k); }
  c.width = W; c.height = H; x.imageSmoothingQuality = 'high'; x.drawImage(im, sx, sy, sw, sh, 0, 0, W, H);
  const I = x.getImageData(0, 0, W, H), d = I.data, N = W * H, F = new Float32Array(N * 3), Y = new Float32Array(N);
  /* article noir ou très vif : ni éclairci ni décalé (mesuré au centre de la photo) */
  const M = []; for (let y = H * .3 | 0; y < H * .7; y += 6) for (let a = W * .28 | 0; a < W * .72; a += 6) { const i = (y * W + a) * 4, mx = Math.max(d[i], d[i + 1], d[i + 2]); M.push([(.2126 * d[i] + .7152 * d[i + 1] + .0722 * d[i + 2]) / 255, 1 - Math.min(d[i], d[i + 1], d[i + 2]) / Math.max(mx, 1)]); }
  const med = k => M.map(m => m[k]).sort((p, q) => p - q)[M.length >> 1], cl = med(0), sat0 = med(1), noir = cl < .3, vif = !noir && sat0 > .55, fonce = cl < .5;
  const e = noir ? (wl && wl < .55 ? 1.12 : 1) : vif || (fonce && !wl) ? 1 : wl ? eCl(.8 / wl, 1, 1.35) : 1.12, ws = wl ? eSr(wl) : 1, q0 = .4;
  for (let i = 0, j = 0, k = 0; i < N; i++, j += 4, k += 3) {
    let r = EL[d[j]], v = EL[d[j + 1]], u = EL[d[j + 2]];
    if (wl) { const R = r * g[0], V = v * g[1], U = u * g[2], sat = 1 - Math.min(R, V, U) / Math.max(R, V, U, 1e-4), z = eSm((eSr(.2126 * r + .7152 * v + .0722 * u) / ws - .55) / .3) * eSm((.45 - sat) / .25), p = q0 * (1 - eSm((sat - .5) / .2)), q = p + (.9 - p) * z; r *= g[0] ** q; v *= g[1] ** q; u *= g[2] ** q; }
    r *= e; v *= e; u *= e;
    if (r > .8) r = .8 + .2 * (1 - Math.exp((.8 - r) / .2)); if (v > .8) v = .8 + .2 * (1 - Math.exp((.8 - v) / .2)); if (u > .8) u = .8 + .2 * (1 - Math.exp((.8 - u) / .2));
    r = eSr(r); v = eSr(v); u = eSr(u);
    const l = .2126 * r + .7152 * v + .0722 * u, t = (l - .022 * Math.sin(2 * Math.PI * l)) / Math.max(l, 1e-4);
    F[k] = r = Math.min(1, r * t); F[k + 1] = v = Math.min(1, v * t); F[k + 2] = u = Math.min(1, u * t); Y[i] = .2126 * r + .7152 * v + .0722 * u;
  }
  const S = eBlur(Y, W, H, 1.4), n = new Float32Array(N), gam = fonce ? 1 : vif ? .95 : .92;
  for (let i = 0; i < N; i++) { const f = Y[i] - S[i]; Y[i] = eCl(Math.abs(f) > .0157 ? Y[i] + .35 * f : Y[i]); const l = Y[i] ** gam; n[i] = eCl(l - .035 * Math.sin(2 * Math.PI * l)); S[i] = f; }
  const B = eBlur(n, W, H, 28);
  for (let y = 0, i = 0; y < H; y++) for (let a = 0; a < W; a++, i++) {
    let t = eCl(n[i] + .12 * (n[i] - B[i]) * (1 - eCl((n[i] - .75) / .2)));
    if (o.c !== null) { const r = Math.hypot((a / W - .5) * 1.7, (y / H - .5) * 1.9); if (r > .62) t *= 1 - .24 * Math.min(1, (r - .62) / .6) ** 1.5; }
    const k = i * 3, j = i * 4, add = Math.abs(S[i]) > .0157 ? .35 * S[i] : 0, ra = t / Math.max(Y[i], .004), r = Math.max(0, F[k] + add) * ra, v = Math.max(0, F[k + 1] + add) * ra, u = Math.max(0, F[k + 2] + add) * ra, m = Math.max(1, r, v, u);
    d[j] = r / m * 255 + .5; d[j + 1] = v / m * 255 + .5; d[j + 2] = u / m * 255 + .5;
  }
  x.putImageData(I, 0, 0);
  return c.toDataURL('image/jpeg', .93);
}
/* ---------- photos retouchées : à part des originales. s.ret = { n, t, f: fichiers du PC, k: clé en ligne } ; copie légère en ligne pour le téléphone ---------- */
const RETC = new Map();
const retOf = s => s && s.ret && s.ret.n ? s.ret : null, retDef = s => s.ret.o ? 'ori' : 'ret';
const deskPost = async (url, o) => { const r = await fetch(url, { method: 'POST', headers: { 'X-Token': window.RESELL_APP.token, 'Content-Type': 'application/json' }, body: JSON.stringify(o) }), j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.erreur || 'erreur'); return j; };
async function retPhotos(s) {
  const r = retOf(s); if (!r) return [];
  const id = r.k || s.id, k = id + '|' + r.t; if (RETC.has(k)) return RETC.get(k);
  let L = null;
  if (DESK && r.f) try { const j = await deskPost('/retouchees/lire', { f: r.f }); if (j.photos.length && j.photos.every(okPhoto)) L = j.photos; } catch (e) {}
  if (!L && window.cloudRet) try { L = await window.cloudRet.get(id, r.t); } catch (e) {}
  if (!L || !L.length || !L.every(okPhoto)) throw new Error('photos retouchées pas encore synchronisées');
  retKeep(k, L); return L;
}
function retKeep(k, L) { RETC.set(k, L); if (RETC.size > 6) RETC.delete(RETC.keys().next().value); }
/* enregistre les retouchées d'un article (L : photos, f : fichiers sur le PC) */
async function retSave(s, L, f) {
  s.id = s.id || uid();
  const r = { n: L.length, t: Date.now(), k: s.id, ...(f ? { f } : {}) }, light = await fitPhotos(L.slice());
  if (window.cloudHd) { for (let i = 0; i < L.length; i++) if (L[i] !== light[i]) { const im = await new Promise(z => { const m = new Image(); m.onload = () => z(m); m.onerror = () => z(null); m.src = L[i]; }); if (im) hdNew(light[i], hdFit(im, im.width, im.height)); } const hk = hdStamp(light); if (hk) r.hk = hk; }
  if (window.cloudRet) window.cloudRet.put(s.id, light, r.t).catch(e => toast('Photos retouchées non synchronisées : ' + (e.code || e.message)));
  else if (!DESK) throw new Error('pas de connexion au compte');
  retKeep(s.id + '|' + r.t, DESK ? L : light); s.ret = r;
  const o = DB.stock.find(x => x.id === s.id); if (o) { o.ret = r; save(true); }
}
const retSw = cls => `<div class="rsw ${cls || ''}"><button type="button" data-rv="ret">✨ Retouchées</button><button type="button" data-rv="ori">Originales</button></div>`;
/* choix Retouchées / Originales : le même pour l'affichage et pour l'envoi */
function retBind(root, L, show, v0) {
  const st = { v: 'ori', d: null, last: null };
  const paint = () => root.querySelectorAll('[data-rv]').forEach(b => b.classList.toggle('on', b.dataset.rv === st.v));
  st.go = (v, quiet) => {
    st.v = v; paint(); if (v === 'ori') { st.last = null; show(null); return; }
    const p = st.last = (async () => { await 0; try { st.d = st.d || await L(); if (st.last === p && root.isConnected) show(st.d); } catch (e) { if (st.last !== p) return; st.v = 'ori'; paint(); show(null); if (!quiet) toast(e.message[0].toUpperCase() + e.message.slice(1)); throw e; } })(); p.catch(() => {}); return p;
  };
  st.reset = () => { st.d = null; };
  st.get = async () => { if (st.v !== 'ret') return null; await st.last; return st.d; }; // null = originales
  st.bind = () => { root.querySelectorAll('[data-rv]').forEach(b => b.onclick = () => st.go(b.dataset.rv)); paint(); };
  st.bind(); if (v0) st.go(v0, true); return st;
}
/* une seule fois sur le PC : relie les photos déjà retouchées à la main (photos_retouchees/_index.json : empreinte de l'originale → fichier) */
let RETLK = false;
async function retLink() {
  if (!DESK || RETLK || !window.cloudRet || CSTATE.phase !== 'ok') return; RETLK = true;
  try {
    const j = await deskPost('/retouchees/index', {}), I = j.index || {}; if (!j.v || localStorage.getItem('resell-ret-idx') === String(j.v)) return;
    const sha = async p => [...new Uint8Array(await crypto.subtle.digest('SHA-1', await dataFile(p, 0).arrayBuffer()))].map(b => b.toString(16).padStart(2, '0')).join('');
    let n = 0;
    for (const id of DB.stock.map(s => s.id)) {
      const s = DB.stock.find(x => x.id === id), ph = s ? photosOf(s) : []; if (!ph.length || s.ret) continue;
      const f = []; for (const p of ph) f.push(I[await sha(p)]); if (!f.every(Boolean)) continue;
      const q = await deskPost('/retouchees/lire', { f }); if (!q.photos.every(okPhoto)) continue;
      const t = Date.now(); await window.cloudRet.put(id, await fitPhotos(q.photos.slice()), t);
      const o = DB.stock.find(x => x.id === id); if (o && !o.ret) { o.ret = { n: f.length, t, k: id, f }; n++; save(true); }
    }
    localStorage.setItem('resell-ret-idx', String(j.v)); if (n) { toast(`✨ ${n} articles reliés à leurs photos retouchées`); if (!dlg.open) render(); }
  } catch (e) { RETLK = false; }
}

/* aperçu : ‹ › passe d'une photo à l'autre, « Avant » compare, glisser recadre, « Blanc » corrige la couleur d'après une zone blanche */
async function embBox(photos, nom, id, onSave) {
  const imgs = await Promise.all(photos.map(p => new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ko(new Error('photo illisible')); i.src = p; })));
  const O = imgs.map(() => ({ c: .55, w: null })), out = []; let i = 0, av = false, pick = false, busy = false, gone = false;
  const b = document.createElement('div'); b.className = 'emb';
  b.innerHTML = `<div class="embt"><b>✨ Embellir</b><span id="ebN"></span><button type="button" class="b sec" id="ebX" aria-label="Fermer">✕</button></div>
  <div class="embv"><img id="ebI" alt="" draggable="false">${photos.length > 1 ? '<button type="button" class="phnav" data-ed="-1" aria-label="Précédente">‹</button><button type="button" class="phnav r" data-ed="1" aria-label="Suivante">›</button>' : ''}</div>
  <div class="embb"><button type="button" class="b sec" id="ebA">Avant</button><button type="button" class="b sec" id="ebC">Entière</button><button type="button" class="b sec" id="ebW">Blanc</button></div>
  <button type="button" class="b" id="ebS">Enregistrer</button>`;
  (dlg.open ? dlg : document.body).appendChild(b);
  const $e = k => b.querySelector(k), im = $e('#ebI'), wait = () => new Promise(r => setTimeout(r, 20)), get = k => out[k] || (out[k] = embellir(imgs[k], O[k]));
  const show = async () => {
    $e('#ebN').textContent = `${i + 1} / ${photos.length}`; $e('#ebA').classList.toggle('on', av); $e('#ebC').textContent = O[i].c === null ? 'Recadrer' : 'Entière'; $e('#ebW').classList.toggle('on', pick || !!O[i].w); $e('#ebW').textContent = pick ? 'Touche une zone blanche' : O[i].w ? 'Blanc ✓' : 'Blanc';
    im.style.cursor = pick ? 'crosshair' : 'grab';
    if (av || pick) { im.src = photos[i]; return; }
    const k = i; if (!out[k]) { im.style.opacity = .5; await wait(); } if (gone) return; const r = get(k); if (k === i && !av && !pick) { im.src = r; im.style.opacity = 1; }
  };
  const go = d => { i = (i + d + photos.length) % photos.length; av = pick = false; im.style.opacity = 1; show(); };
  const ov = dlg.style.overflow; dlg.style.overflow = 'hidden';
  const onC = () => { if (!dlg.open) end(); }, end = () => { gone = true; dlg.style.overflow = ov; dlg.removeEventListener('close', onC); b.remove(); };
  dlg.addEventListener('close', onC);
  b.onclick = e => e.stopPropagation(); $e('#ebX').onclick = end;
  b.querySelectorAll('[data-ed]').forEach(x => x.onclick = () => go(+x.dataset.ed));
  $e('#ebA').onclick = () => { av = !av; pick = false; show(); };
  $e('#ebC').onclick = () => { O[i].c = O[i].c === null ? .55 : null; out[i] = null; av = pick = false; show(); };
  $e('#ebW').onclick = () => { if (O[i].w) { O[i].w = null; out[i] = null; pick = false; } else pick = !pick; av = false; show(); };
  let dr = null;
  im.onpointerdown = e => { if (busy) return; e.preventDefault(); const q = im.getBoundingClientRect();
    if (pick) { O[i].w = [eCl((e.clientX - q.left) / q.width), eCl((e.clientY - q.top) / q.height)]; out[i] = null; pick = false; show(); return; }
    if (av || O[i].c === null) return; const n = imgs[i], l = n.naturalWidth > n.naturalHeight; dr = { l, p: l ? e.clientX : e.clientY, c: O[i].c, z: l ? q.width / Math.min(1, n.naturalHeight * 4 / 3 / n.naturalWidth) : q.height / Math.min(1, n.naturalWidth * 4 / 3 / n.naturalHeight), d: 0 }; try { im.setPointerCapture(e.pointerId); } catch (x) {} };
  im.onpointermove = e => { if (!dr) return; dr.d = (dr.l ? e.clientX : e.clientY) - dr.p; im.style.transform = `translate${dr.l ? 'X' : 'Y'}(${dr.d}px)`; };
  im.onpointerup = im.onpointercancel = () => { if (!dr) return; const n = imgs[i], f = dr.l ? Math.min(1, n.naturalHeight * 4 / 3 / n.naturalWidth) : Math.min(1, n.naturalWidth * 4 / 3 / n.naturalHeight), t = dr; dr = null; im.style.transform = ''; if (Math.abs(t.d) < 3) return; O[i].c = eCl(eCl(t.c, f / 2, 1 - f / 2) - t.d / t.z, f / 2, 1 - f / 2); out[i] = null; show(); };
  $e('#ebS').onclick = async () => {
    if (busy) return; busy = true; const s = $e('#ebS'); s.disabled = true;
    try {
      const L = []; for (let k = 0; k < photos.length; k++) { s.textContent = `${k + 1} / ${photos.length}`; await wait(); if (gone) return; L.push(get(k)); }
      const j = DESK ? await deskPost('/embellir', { nom, photos: L, id }) : null; if (gone) return;
      await onSave(L, j && j.f); toast('✨ Photos retouchées enregistrées');
      end();
    } catch (e) { toast('Impossible : ' + e.message); }
    busy = false; s.disabled = false; s.textContent = 'Enregistrer';
  };
  show();
}

/* tourne une photo d'un quart de tour vers la droite */
async function rotatePhoto(p) {
  const st = {}, k = hdKey(p), big = k ? (await hdList([p], st))[0] : p;
  return new Promise((res, rej) => { const img = new Image(); img.onload = () => { const c = document.createElement('canvas'); c.width = img.height; c.height = img.width; const x = c.getContext('2d'); x.translate(c.width, 0); x.rotate(Math.PI / 2); x.drawImage(img, 0, 0); const n = fitJpeg(c, c.width, c.height); if (k && !st.miss) hdNew(n, hdFit(c, c.width, c.height)); res(n); }; img.onerror = rej; img.src = big; });
}
/* photos en cours de lecture : le formulaire attend la fin avant d'enregistrer (sinon l'article part incomplet, ou trop lourd pour la synchro) */
function phWait(f) {
  const st = { n: 0, go: null }, bt = () => [...f.querySelectorAll('button.b:not([type]), #xNext')];
  st.run = async (job, m) => { st.n++; bt().forEach(b => { b.dataset.t = b.dataset.t || b.textContent; b.disabled = true; b.textContent = '📷 …'; }); try { await job(k => bt().forEach(b => { b.textContent = `📷 ${k} / ${m}`; })); } finally { if (!--st.n) { bt().forEach(b => { b.disabled = false; b.textContent = b.dataset.t; delete b.dataset.t; }); const g = st.go; st.go = null; if (g && f.isConnected) g(); } } };
  st.later = g => { if (!st.n) return false; st.go = g; return true; };
  return st;
}
function readPhoto(file) {
  return new Promise((res, rej) => {
    const img = new Image(), u = URL.createObjectURL(file);
    img.onload = () => { URL.revokeObjectURL(u); const p = fitJpeg(img, img.width, img.height); hdNew(p, hdFit(img, img.width, img.height)); res(p); };
    img.onerror = () => { URL.revokeObjectURL(u); rej(new Error('image')); };
    img.src = u;
  });
}

/* ---------- recherche globale ---------- */
function globalSearch() {
  dlg.innerHTML = `<div><div class="dtop" style="padding-bottom:10px"><div class="row"><h3>🔍 Rechercher partout</h3><button type="button" class="b sec" id="cx" aria-label="Fermer">✕</button></div><input id="gq" type="search" placeholder="Nom, taille, couleur, n° de commande, site…" autocomplete="off"></div><div id="gres" style="margin-top:10px"></div></div>`;
  const run = () => {
    const v = $('#gq').value.trim(), box = $('#gres');
    if (!v) { box.innerHTML = `<div class="s"><b>Raccourcis</b></div><div class="chips">${searchShortcuts()}</div>${RECENT.length ? `<div class="s" style="margin-top:10px"><b>Récentes</b></div><div class="chips">${RECENT.map(r => `<span class="chip" data-rq="${esc(r)}">🕘 ${esc(r)}</span>`).join('')}</div>` : ''}`;
      box.querySelectorAll('[data-rq]').forEach(c => c.onclick = () => { $('#gq').value = c.dataset.rq; run(); });
      box.querySelectorAll('[data-gsf]').forEach(c => c.onclick = () => { const [f, a] = c.dataset.gsf.split('|'); dlg.close(); view = 'stock'; q = ''; fStatus = f; fAcc = a; fBrand = ''; ANIM = true; render(); window.scrollTo(0, 0); });
      return; }
    const C = byCode(v), A = C.length ? C : DB.stock.filter(s => hit(artHay(s), v)), O = C.length ? [] : DB.achats.filter(a => hit(ordHay(a), v));
    box.innerHTML = (A.length ? `<div class="s"><b>👕 Articles (${A.length})</b></div>` + A.slice(0, 40).map(s => `<div class="res" data-gs="${s.id}">${okPhoto(s.photo) ? `<img class="thumb sm" src="${s.photo}" alt="">` : ''}<div class="row"><span><b>${esc(s.brand)}</b> · ${esc(artName(s))}${s.size ? ' · ' + esc(s.size) : ''}</span><span class="badge">${esc(STLAB[s.status] || '')}</span></div><div class="s">${(DB.achats.find(o => o.id === s.orderId) || {}).num ? '📦 ' + esc(DB.achats.find(o => o.id === s.orderId).num) + ' · ' : ''}Achat ${eur(num(s.buy))}${s.status === 'vendu' ? ' · vendu ' + eur(num(s.real)) + (pctA(s.real, s) ? ' (' + pctA(s.real, s) + ')' : '') : ''}</div></div>`).join('') : '') +
      (O.length ? `<div class="s" style="margin-top:8px"><b>📦 Commandes (${O.length})</b></div>` + O.slice(0, 40).map(a => `<div class="res" data-go="${a.id}"><div class="row"><span><b>${esc(a.site)}</b>${a.num ? ' · ' + esc(a.num) : ''} · ${dfr(a.date)}</span><span>${eur(num(a.paid))}</span></div></div>`).join('') : '') ||
      '<div class="empty">Rien trouvé.</div>';
    box.querySelectorAll('[data-gs]').forEach(e => e.onclick = () => { keepRecent(v); dlg.close(); view = 'stock'; render(); ficheStock(e.dataset.gs); });
    box.querySelectorAll('[data-go]').forEach(e => e.onclick = () => { keepRecent(v); dlg.close(); view = 'achats'; render(); formAchat(e.dataset.go); });
  };
  $('#gq').oninput = run; $('#cx').onclick = () => dlg.close();
  $('#gq').onkeydown = e => { if (e.key !== 'Enter') return; const L = byCode($('#gq').value); if (L.length === 1) { dlg.close(); view = 'stock'; render(); ficheStock(L[0].id); return; } keepRecent($('#gq').value); };
  if (dlg.open && dlg.classList.contains('side')) dlg.close();
  dlg.classList.remove('side', 'fdlg'); document.body.classList.remove('withside'); dlg.classList.add('full');
  if (!dlg.open) dlg.showModal();
  run(); $('#gq').focus();
}

/* ---------- fiche : fenêtre, ou panneau à droite sur grand écran ---------- */
const WIDE = () => window.matchMedia('(min-width: 1100px)').matches;
function openPanel(fiche) {
  dlg.classList.toggle('fdlg', !!fiche); dlg.classList.remove('full');
  if (WIDE()) {
    if (dlg.open && !dlg.classList.contains('side')) dlg.close();
    dlg.classList.add('side'); document.body.classList.add('withside');
    if (!dlg.open) dlg.show();
    dlg.scrollTop = 0;
  } else {
    if (dlg.open) dlg.close();
    dlg.classList.remove('side'); document.body.classList.remove('withside');
    dlg.showModal();
  }
}
dlg.addEventListener('close', () => { if (!dlg.open) { dlg.classList.remove('side', 'fdlg', 'full'); document.body.classList.remove('withside'); markCur(''); } });

/* ---------- annonce Vinted ---------- */
const ETATS = ['Neuf avec étiquette', 'Neuf sans étiquette', 'Très bon état', 'Bon état'];
const reEsc = v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const niceBrand = b => b.length <= 4 && !b.includes(' ') ? b : b.toLowerCase().replace(/(^|\s)\S/g, c => c.toUpperCase());
/* Vinted refuse les mots en majuscules : « CLUB PANTS » -> « Club pants » (tailles XS, XL… gardées) */
const TAILLE_MAJ = /^(?:X{0,3}S|M|X{0,4}L|\d?XL|TU)$/;
const sansMaj = t => String(t || '').replace(/(?<![\p{L}])\p{Lu}{2,}(?![\p{L}])/gu, w => TAILLE_MAJ.test(w) ? w : w.toLowerCase())
  .split('\n').map(l => l.startsWith('#') ? l : l.replace(/^(\P{L}*)(\p{Ll})/u, (m, a, b) => a + b.toUpperCase())).join('\n');
function annonce(d, etat, drop = 0, tpl) {
  const B = (d.brand || '').trim().toUpperCase(), brand = niceBrand(B), sz = (d.size || '').trim();
  const ty = (d.type || '').trim(), mo = (d.model || '').trim();
  let nom = !ty || hit(mo, ty) ? mo || ty : artName({ type: ty, model: mo }); // pas de « Short Match Point Short »
  if (B) nom = nom.replace(new RegExp('\\b' + reEsc(B) + '\\b', 'ig'), '').replace(/\s+/g, ' ').replace(/^[\s\-–·]+|[\s\-–·]+$/g, '').trim();
  // Vinted refuse les titres avec des symboles : lettres, chiffres et espaces seulement
  const tz = sz || sizeOf(d) || '';
  const clean = t => String(t || '').replace(tz ? new RegExp('\\(\\s*' + reEsc(tz) + '\\s*\\)', 'gi') : /$^/, ' ').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  const titre = [clean(brand), clean(nom), tz ? 'taille ' + clean(tz) : ''].filter(Boolean).join(' ').slice(0, 100).trim();
  const tags = [B, d.type].filter(Boolean).map(x => '#' + fold(x).replace(/[^a-z0-9]/g, '')).filter(x => x.length > 1);
  const rate = (r => r === null ? RATE : r)(brandRate(B)), base = Math.ceil(Math.max(num(d.expected), num(d.buy) * rate / 100)), prix = Math.ceil(base * (1 - drop / 100));
  const desc = `${brand}${nom ? ' – ' + nom : ''}\n\n${sz ? 'Taille : ' + sz + '\n' : ''}État : ${etat}\n\nEnvoi rapide et soigné 📦\nN’hésite pas si tu as des questions !\n\n${tags.join(' ')}`;
  const T = tpl !== undefined ? tpl : tplFor(B);
  const out = T ? T.replace(/\{marque\}/g, brand).replace(/\{nom\}/g, nom).replace(/\{taille\}/g, sz).replace(/\{etat\}/g, etat).replace(/\{hashtags\}/g, tags.join(' ')).replace(/\{code\}/g, d.code || '').replace(/\n{3,}/g, '\n\n').trim() : desc + (d.code ? '\n\nRéf. ' + d.code : '');
  return { titre: sansMaj(titre), desc: sansMaj(out), prix, base };
}

/* ---------- objectif du mois ---------- */
let GOAL = {}; try { GOAL = JSON.parse(localStorage.getItem('resell-goal') || '{}'); } catch (e) {}
const curMonth = () => today().slice(0, 7);
const moisLong = () => new Date().toLocaleString('fr-FR', { month: 'long' });
function monthSales(m) { const r = { n: 0, ben: 0, ca: 0 }; for (const s of DB.stock) if (s.status === 'vendu' && (s.soldDate || '').startsWith(m)) { r.n += s.qty || 1; r.ben += profit(s); r.ca += num(s.real) * (s.qty || 1); } return r; }
const progBar = (v, g, lab) => { const p = g > 0 ? Math.min(100, Math.round(v / g * 100)) : 0; return `<div class="row s" style="margin-top:8px"><span>${lab}</span><b>${p >= 100 ? '✅ ' : ''}${p} %</b></div><div class="prog"><i style="width:${p}%${p >= 100 ? ';background:var(--ok)' : ''}"></i></div>`; };
function goalCard() {
  const x = monthSales(curMonth()), has = GOAL.ben > 0 || GOAL.n > 0;
  return `<div class="card"><h3>🎯 Objectif de ${moisLong()}</h3>` +
    (has ? `<div class="rings">${GOAL.ben > 0 ? ring(x.ben, GOAL.ben, 'Bénéfice', `${eur(x.ben)} / ${eur(GOAL.ben)}`) : ''}${GOAL.n > 0 ? ring(x.n, GOAL.n, 'Ventes', `${x.n} / ${GOAL.n}`) : ''}</div>` : '<p>Aucun objectif fixé.</p>') +
    `<details class="more"${has ? '' : ' open'}><summary>Modifier l’objectif</summary><div id="goalF" class="goalf"><div><label>Bénéfice visé (€)</label><input id="gBen" type="text" autocomplete="off" inputmode="decimal" placeholder="ex. 500" value="${GOAL.ben || ''}"></div><div><label>Nombre de ventes visé</label><input id="gN" type="text" autocomplete="off" inputmode="numeric" placeholder="ex. 30" value="${GOAL.n || ''}"></div><button type="button" class="b" id="goalOk">OK</button></div></details><div class="s" id="goalMsg" style="margin-top:6px"></div></div>`;
}

/* ---------- accueil ---------- */
function vAccueil() {
  const x = monthSales(curMonth()), mois = moisLong(), qte = a => a.reduce((t, s) => t + (s.qty || 1), 0);
  const inStock = DB.stock.filter(s => s.status === 'stock'), att = DB.stock.filter(s => s.status === 'attente');
  const dort = inStock.filter(s => ageDays(s) >= 30).sort((a, b) => ageDays(b) - ageDays(a));
  const reste = DB.achats.reduce((t, a) => t + calcAchat(a).reste, 0), perdu = DB.achats.reduce((t, a) => t + (calcAchat(a).perdu || 0), 0);
  const pot = inStock.reduce((t, s) => t + prixConseille(s) * (s.qty || 1), 0);
  const du = DB.stock.filter(aRecevoir), duT = du.reduce((t, s) => t + num(s.real) * (s.qty || 1), 0);
  const recent = DB.stock.filter(s => s.status === 'vendu' && s.soldDate).sort((a, b) => b.soldDate.localeCompare(a.soldDate)).slice(0, 5);
  const artRow = (s, right, sub) => `<div class="res" data-os="${s.id}">${okPhoto(s.photo) ? `<img class="thumb sm" src="${s.photo}" alt="">` : ''}<div class="row"><span>${s.code ? `<span class="pcode" style="float:none;margin-right:6px">${esc(s.code)}</span>` : ''}<b>${esc(s.brand)}</b> · ${esc(artName(s))}${s.size ? ' · ' + esc(s.size) : ''}</span>${right}</div>${sub ? `<div class="s">${sub}</div>` : ''}</div>`;
  const H = { kpis: `<div class="kpis k4"><div><small>En stock</small><b>${qte(inStock)}</b><div class="s" style="font-size:11px">≈ ${eur(pot)}</div></div><div class="kgo" data-gsf="attente|"><small>🚚 En attente</small><b>${qte(att)}</b><div class="s" style="font-size:11px">de livraison</div></div><div><small>Remb. en attente</small><b class="${reste > 0 ? 'neg' : ''}">${eur(reste)}</b>${perdu ? `<div class="s" style="font-size:11px">perdu ${eur(perdu)}</div>` : ''}</div><div><small>En ligne</small><b class="acc">${qte(inStock.filter(s => s.online))}</b><div class="s" style="font-size:11px">sur ${qte(inStock)}</div></div><div class="kgo" data-gsf="arecevoir|" style="grid-column:1/-1;display:flex;justify-content:space-between;align-items:center"><span><small>💶 À recevoir de Vinted</small><span class="s" style="font-size:11px">${du.length ? `${qte(du)} vente${qte(du) > 1 ? 's' : ''} en cours` : 'Aucune vente en cours'}</span></span><b class="${duT > 0 ? 'pos' : ''}">${eur(duT)}</b></div></div>`,
  shortcuts: shortcutsCard(), todo: todoCard(), tip: tipCard(), week: weekCard(), carousel: carouselCard(),
  alerts: alertsCard(), ship: shipCard(), remove: removeCard(), drop: dropCard(), post: postCard(), goal: goalCard(),
  att: (att.length ? `<div class="card"><h3>🚚 En attente de livraison (${qte(att)})</h3>${[...new Set(att.map(s => s.orderId))].map(oid => { const o = DB.achats.find(a => a.id === oid); const n = att.filter(s => s.orderId === oid).length; return o ? `<div class="res" data-oa="${o.id}"><div class="row"><span><b>${esc(o.site)}</b>${o.num ? ' · ' + esc(o.num) : ''} · ${dfr(o.date)}</span><span>${n} article${n > 1 ? 's' : ''}</span></div></div>` : ''; }).join('')}</div>` : ''),
  dort: `<div class="card"><h3>💤 Stock qui dort${dort.length ? ' (' + qte(dort) + ')' : ''}</h3>${dort.length ? dort.slice(0, 6).map(s => artRow(s, `<b class="${ageDays(s) >= 60 ? 'dort2' : 'dort'}">${ageDays(s)} j</b>`, 'À vendre ≈ ' + eur(prixFinal(s)))).join('') + (dort.length > 6 ? `<button class="b sec" data-go-dort style="width:100%;margin-top:8px">Voir les ${qte(dort)} articles</button>` : '') : '<p>Rien ne dort depuis plus de 30 jours.</p>'}</div>`,
  recent: `<div class="card"><h3>✅ Dernières ventes</h3>${recent.length ? recent.map(s => artRow(s, `<span>${dfr(s.soldDate)} · <b class="pos">${eur(num(s.real) * (s.qty || 1))}</b> ${pctTag(s)}</span>`)).join('') : '<p>Aucune vente pour l’instant.</p>'}</div>` };
  return todayStrip() + heroCard() + homeOrder().filter(x => x.on).map(x => H[x.k] || '').join('') + `<div class="btns" style="justify-content:center"><button class="b sec" data-a="home">⚙️ Personnaliser l’accueil</button></div>`;
}

/* ---------- notifications Windows (rappels) ---------- */
const canNotif = () => DESK && 'Notification' in window;
function notifBlock() {
  if (!canNotif()) return '';
  const p = Notification.permission, off = localStorage.getItem('resell-notif') === 'off';
  const etat = p === 'denied' ? 'Bloquées dans la fenêtre de Resell.' : p !== 'granted' ? 'Pas encore activées.' : off ? 'Coupées.' : 'Activées : une notification par rappel et par jour, tant que Resell est ouvert (même réduit).';
  return `<h3 style="margin-top:16px">Notifications Windows</h3><p>${etat}</p>${p === 'denied' ? '' : `<div class="btns"><button class="b ${p === 'granted' && !off ? 'sec' : ''}" data-a="notif">${p === 'granted' ? (off ? 'Réactiver' : 'Tester') : 'Activer'}</button>${p === 'granted' && !off ? '<button class="b sec" data-a="notifoff">Couper</button>' : ''}</div>`}`;
}
function notifyAlerts(force) {
  if (!canNotif() || Notification.permission !== 'granted' || localStorage.getItem('resell-notif') === 'off') return;
  let seen = {}; try { seen = JSON.parse(localStorage.getItem('resell-notified') || '{}'); } catch (e) {}
  const t = today(), L = alerts(), fresh = L.filter(x => force || seen[x.a.id + '|' + x.k] !== t);
  if (!fresh.length) return;
  const n = new Notification(fresh.length === 1 ? 'Resell : ' + fresh[0].a.site : `Resell : ${fresh.length} rappels`, { body: fresh.slice(0, 3).map(x => `${x.a.site}${x.a.num ? ' ' + x.a.num : ''} : ${x.txt}`).join('\n'), tag: 'resell-rappels', icon: 'icon-192.png' });
  n.onclick = () => { window.focus(); view = 'achats'; render(); n.close(); };
  const keep = {}; L.forEach(x => keep[x.a.id + '|' + x.k] = t);
  localStorage.setItem('resell-notified', JSON.stringify(keep));
}
if (canNotif()) { setTimeout(() => { notifyAlerts(false); notifyPost(); notifyRemove(); }, 8000); setInterval(() => { notifyAlerts(false); notifyPost(); notifyRemove(); }, 3600 * 1000); }

/* ---------- en ligne sur Vinted, baisse de prix ---------- */
/* vente dont Vinted n'a pas encore versé l'argent : jusqu'à « Finalisé », ou 5 jours après la livraison si l'e-mail de fin n'est pas arrivé */
const aRecevoir = s => s.status === 'vendu' && !s.fini && (s.ship === 'a' || s.ship === 'e' || (s.ship === 'l' && !!s.delivered && daysBetween(s.delivered, today()) < 5));
function statusMatch(s, f) {
  if (f === 'arecevoir') return aRecevoir(s);
  if (f === 'dort') return s.status === 'stock' && ageDays(s) >= 30;
  if (f === 'aposter') return s.status === 'stock' && !s.online;
  if (f === 'enligne') return s.status === 'stock' && !!s.online;
  if (f === 'aexp') return s.status === 'vendu' && s.ship === 'a';
  return s.status === f;
}
const onlineTxt = s => s.status !== 'stock' ? '' : s.online ? ` · <b class="onl">🟢 en ligne depuis ${daysBetween(s.online, today())} j</b>` : ' · 📣 à poster';
const baisse = s => { const a = s.status === 'stock' ? ageDays(s) : null; return a >= 60 ? 20 : a >= 30 ? 10 : 0; };
const prixFinal = s => r2(prixConseille(s) * (1 - baisse(s) / 100));

/* ---------- délai de vente par marque ---------- */
function brandDelay(b) {
  const L = DB.stock.filter(s => s.status === 'vendu' && s.brand === b && s.soldDate && stockSince(s)).map(s => Math.max(0, daysBetween(stockSince(s), s.soldDate)));
  return L.length ? Math.round(L.reduce((t, x) => t + x, 0) / L.length) : null;
}

/* ---------- vente en lot ---------- */

/* ---------- regroupement des articles identiques (même marque, type et modèle) ---------- */
let GRP = localStorage.getItem('resell-grp') !== '0';
const GOPEN = new Set();
const TAILLES = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL'];
/* modèle sans la taille (la couleur reste) : « Match Point Short - Rich Bordeaux × 2 (S) » -> « Match Point Short - Rich Bordeaux » */
const SZRE = '(?:xxs|xs|s|m|l|xl|xxl|xxxl|[2-4]xl|small|medium|large|(?:extra|x{1,3})[- ]?(?:small|large)|\\d{2})';
const baseModel = m => String(m || '').replace(/\s[×x]\s?\d+\b.*$/i, '').replace(/\s[×x]\s+\p{L}[\p{L}'’-]*/giu, '').replace(new RegExp('\\s*\\(\\s*' + SZRE + '\\s*\\)\\s*$', 'i'), '').replace(new RegExp('\\s+' + SZRE + '$', 'i'), '').replace(/\s+/g, ' ').trim();
const grpKey = s => fold([s.brand, baseModel(s.model)].map(x => String(x || '').trim().replace(/\s+/g, ' ')).join('|'));
/* taille d'un article : le champ Taille, sinon celle écrite à la fin du nom (« … Small », « … (S) ») */
const sizeOf = s => {
  const m = String(s.model || '').replace(/\s[×x]\s?\d+\b(?=\s*(?:\(|$))/i, '').match(new RegExp('(?:\\(\\s*|\\s)(' + SZRE + ')\\s*\\)?\\s*$', 'i'));
  const v = (String(s.size || '').trim() || (m ? m[1] : '')).toUpperCase().replace(/[\s-]+/g, '');
  return v.replace(/^EXTRA/, 'X').replace(/SMALL$/, 'S').replace(/LARGE$/, 'L').replace(/^MEDIUM$/, 'M').replace(/^([234])XL$/, (a, n) => 'X'.repeat(+n) + 'L');
};
/* à mettre en vente : même article et même taille, du stock mais aucun exemplaire en ligne */
function toPost() {
  const g = new Map();
  DB.stock.filter(s => s.status === 'stock').forEach(s => {
    const gk = grpKey(s), size = sizeOf(s), k = gk + '|' + size;
    if (!g.has(k)) g.set(k, { k, gk, size, n: 0, on: false, items: [] });
    const b = g.get(k); b.n += s.qty || 1; b.on = b.on || !!s.online; b.items.push(s);
  });
  return [...g.values()].filter(b => !b.on).sort((a, b) => b.n - a.n);
}
const postName = b => `${b.items[0].brand} · ${baseModel(b.items[0].model) || b.items[0].type}${b.size ? ' · ' + b.size : ''}`;
function postCard() {
  const L = toPost(); if (!L.length) return '';
  const row = b => { const f = b.items.find(x => okPhoto(x.photo)) || b.items[0]; return `<div class="res" data-os="${f.id}">${okPhoto(f.photo) ? `<img class="thumb sm" src="${f.photo}" alt="">` : ''}<div class="row"><span>${esc(postName(b))}</span><b>${b.n} en stock</b></div></div>`; };
  return `<div class="card"><h3>📣 À mettre en vente (${L.length})</h3>${L.slice(0, 6).map(row).join('')}${L.length > 6 ? `<details class="more"><summary class="b sec">Voir les ${L.length - 6} autres</summary>${L.slice(6).map(row).join('')}</details>` : ''}</div>`;
}
/* une notification par article et par taille, une fois par jour */
function notifyPost() {
  if (!canNotif() || Notification.permission !== 'granted' || localStorage.getItem('resell-notif') === 'off') return;
  let seen = {}; try { seen = JSON.parse(localStorage.getItem('resell-notified-post') || '{}'); } catch (e) {}
  const t = today(), L = toPost(), fresh = L.filter(b => seen[b.k] !== t), keep = {};
  L.forEach(b => keep[b.k] = t);
  localStorage.setItem('resell-notified-post', JSON.stringify(keep));
  if (!fresh.length) return;
  const n = new Notification(fresh.length === 1 ? 'Resell : article à mettre en vente' : `Resell : ${fresh.length} articles à mettre en vente`, { body: fresh.slice(0, 3).map(b => `${postName(b)} (${b.n} en stock)`).join('\n'), tag: 'resell-a-poster', icon: 'icon-192.png' });
  n.onclick = () => { window.focus(); view = 'accueil'; render(); n.close(); };
}
let postT = null;
const postSoon = () => { clearTimeout(postT); postT = setTimeout(notifyPost, 60000); };
/* carte produit : grande photo, marque, nom, taille, prix */
const noBrand = (name, brand) => { const b = String(brand || '').trim(); return b && name.toLowerCase().startsWith(b.toLowerCase() + ' ') ? name.slice(b.length).trim() : name; };
function pcard(s) {
  const ph = photosOf(s), st = s.status;
  const pill = pillOf(s);
  const price = st === 'vendu' ? `${pctTag(s)}<b>${eur(num(s.real))}</b>` : st === 'stock' ? `${baisse(s) ? `<span class="s">−${baisse(s)} %</span>` : ''}<b>${eur(prixFinal(s))}</b>` : `<b class="mut">${eur(num(s.buy))}</b>`;
  return `<div class="item pc${LOT && LOT.has(s.id) ? ' sel' : ''}${st === 'retourne' || st === 'retire' ? ' pc-off' : ''}" data-id="${s.id}"><div class="pimg">${ph.length ? `<img src="${ph[0]}" alt="" loading="lazy">` : bNone(s.brand, 'pnoimg')}<span class="pill p-${pill[0]}">${pill[1]}</span>${st === 'stock' && ageDays(s) >= 30 ? '<span class="pz">💤</span>' : ''}${s.qty > 1 ? `<span class="pq">×${s.qty}</span>` : ''}${ph.length > 1 ? `<span class="pn">📷 ${ph.length}</span>` : ''}${s.favs || (s.offers || []).length ? `<span class="pfav">${s.favs ? '❤️ ' + s.favs : ''}${s.favs && (s.offers || []).length ? ' · ' : ''}${(s.offers || []).length ? '💬 ' + s.offers.length : ''}</span>` : ''}</div>
  <div class="pb"><div class="pbrand">${bTag(s.brand)}${codeTag(s)}</div><div class="pname">${esc(noBrand(baseModel(s.model) || artName(s), s.brand))}</div>${accTags(s)}<div class="pmeta">${s.size ? `<span class="psize">${esc(s.size)}</span>` : ''}${price}</div></div></div>`;
}
function stockList(list, card) {
  if (view === 'stock') LASTLIST = list.map(s => s.id);
  if (LIST && view === 'stock') return listTable(list);
  return `<div class="pgrid${VIT ? ' vit' : ''}">${stockCards(list, card)}</div>`;
}
function stockCards(list, card) {
  if (!GRP) return list.map(card).join('');
  const groups = new Map(), post = toPost();
  list.forEach(s => { const k = grpKey(s); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(s); });
  return [...groups].map(([k, L]) => {
    if (L.length < 2) return card(L[0]);
    const n = L.reduce((t, x) => t + (x.qty || 1), 0), cnt = st => L.filter(x => x.status === st).reduce((t, x) => t + (x.qty || 1), 0);
    const parts = [['stock', 'en stock'], ['attente', 'en attente'], ['vendu', 'vendu'], ['retourne', 'retourné'], ['retire', 'retiré']].map(([st, lab]) => { const c = cnt(st); return c ? c + ' ' + lab + (c > 1 && st !== 'stock' && st !== 'attente' ? 's' : '') : ''; }).filter(Boolean).join(' · ');
    const sizes = [...new Set(L.filter(x => x.status === 'stock' || x.status === 'attente').map(x => String(x.size || '').trim().toUpperCase()).filter(Boolean))]
      .sort((a, b) => { const i = TAILLES.indexOf(a), j = TAILLES.indexOf(b); return i >= 0 && j >= 0 ? i - j : a.localeCompare(b, 'fr', { numeric: true }); });
    const stk = L.filter(x => x.status === 'stock'), vend = stk.reduce((t, x) => t + prixFinal(x) * (x.qty || 1), 0);
    const ph = L.find(x => okPhoto(x.photo)), f = L[0], live = L.some(x => x.status === 'stock' || x.status === 'attente');
    return `<details class="grp gcard ${live ? '' : 'grp-off'}" data-g="${esc(k)}" ${GOPEN.has(k) || LOT || q ? 'open' : ''}><summary class="pc gsum"><div class="pimg">${ph ? `<img src="${ph.photo}" alt="" loading="lazy">` : bNone(f.brand, 'pnoimg')}<span class="pill p-st">×${n}</span></div>
      <div class="pb"><div class="pbrand">${bTag(f.brand)}</div><div class="pname">${esc(noBrand(baseModel(f.model) || f.model, f.brand))}</div><div class="s">${parts}</div><div class="pmeta">${sizes.map(z => `<span class="psize">${esc(z)}</span>`).join('')}${vend ? `<b>${eur(vend)}</b>` : ''}</div>${(P => P.length ? `<div class="s"><b class="apost">📣 Pas en vente${P.some(b => b.size) ? ' : ' + P.map(b => esc(b.size || 'sans taille') + (b.n > 1 ? ' (×' + b.n + ')' : '')).join(', ') : ''}</b></div>` : '')(post.filter(b => b.gk === k))}</div></summary>
      <div class="pgrid gin">${L.map(card).join('')}</div></details>`;
  }).join('');
}
let LOT = null;
function lotBar() {
  if (!LOT) return `<div class="btns" style="margin:0 0 10px"><button class="b" data-a="express">⚡ Ajout express</button><button class="b sec" data-lot="start">🧺 Lot</button></div>`;
  const L = DB.stock.filter(s => LOT.has(s.id)), base = L.reduce((t, s) => t + prixFinal(s), 0);
  return `<div class="card lotbar"><b>🧺 Lot : ${L.length} article${L.length > 1 ? 's' : ''} choisi${L.length > 1 ? 's' : ''}</b>${L.length ? ` · prix conseillé du lot ≈ ${eur(base)}` : ''}<div class="s">Clique sur les articles en stock pour les ajouter ou les retirer.</div>
  <div class="btns" style="margin-top:10px"><button class="b sec" data-lot="cancel">Annuler</button><button class="b sec" data-lot="post" ${L.length < 2 ? 'disabled' : ''}>📣 Poster ce lot</button><button class="b" data-lot="sell" ${L.length < 2 ? 'disabled' : ''}>💰 Vendre ce lot</button></div></div>`;
}
/* annonce Vinted d'un lot : titre, description, prix et photos de tous les articles */
const LOT_TITLE = 50;
function lotAnnonce(L, RL) {
  const A = L.map(x => ({ s: x, a: annonce(x, x.etat || ETATS[0], 0, null) }));
  // titre court (Vinted coupe les titres longs) : « Lot Aybl Short S et Brassière M »
  const nb = x => (x.brand || '').trim().toLowerCase().replace(/(^|\s)\S/g, c => c.toUpperCase()), one = new Set(L.map(nb)).size === 1, kind = x => (x.type || artName(x).split(' ')[0] || 'Article').trim();
  const mk = (sz, br) => ('Lot ' + (one && br ? nb(L[0]) + ' ' : '') + L.map(x => [!one && br ? nb(x) : '', kind(x), sz ? (x.size || '').trim() : ''].filter(Boolean).join(' ')).join(' et ')).replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  let titre = [mk(1, 1), mk(0, 1), mk(1, 0), mk(0, 0)].find(t => t.length <= LOT_TITLE) || mk(0, 1);
  if (titre.length > LOT_TITLE) titre = titre.slice(0, LOT_TITLE + 1).replace(/\s+\S*$/, '').replace(/\s+et$/, '');
  const tags = [...new Set(L.flatMap(x => [x.brand, x.type]).filter(Boolean).map(x => '#' + fold(x).replace(/[^a-z0-9]/g, '')).filter(x => x.length > 1))];
  const desc = sansMaj(`Lot de ${L.length} articles :\n\n${A.map(({ s: x, a }) => `• ${a.titre} – ${x.etat || ETATS[0]}`).join('\n')}\n\nEnvoi rapide et soigné 📦\nN’hésite pas si tu as des questions !\n\n${tags.join(' ')}`) + (L.some(x => x.code) ? '\n\nRéf. ' + L.map(x => x.code).filter(Boolean).join(' ') : '');
  const lists = L.map((x, i) => RL && RL[i] || photosOf(x)), photos = [], fl = [];
  for (let k = 0; photos.length < 20 && lists.some(l => l[k]); k++) lists.forEach((l, i) => { if (l[k] && photos.length < 20) { photos.push(l[k]); fl.push(RL && RL[i] && L[i].ret.f ? L[i].ret.f[k] : null); } });
  return { titre, desc, f: fl.every(Boolean) ? fl : null, prix: Math.ceil(L.reduce((t, x) => t + prixFinal(x), 0)), photos };
}
function lotPost(L) {
  const a = lotAnnonce(L), NAMES = accNames();
  dlg.innerHTML = `<form method="dialog" id="f"><h3 style="margin:0">📣 Poster un lot de ${L.length} articles</h3>
  ${L.some(retOf) ? retSw() : ''}<div class="phgal" id="lotG">${a.photos.map((p, i) => `<div class="ph${i ? '' : ' main'}"><img src="${p}" alt=""></div>`).join('')}</div>
  <label>Titre</label><div class="cp"><input id="lotT" value="${esc(a.titre)}"><button type="button" class="b sec" data-copy="lotT">Copier</button></div>
  <label>Description</label><textarea id="lotD" rows="10">${esc(a.desc)}</textarea><div class="btns" style="margin-top:6px"><button type="button" class="b sec" data-copy="lotD">Copier la description</button></div>
  <div class="s" style="margin-top:8px">Prix conseillé du lot : <b style="color:var(--acc2)">${eur(a.prix)}</b> (somme des prix conseillés)</div>
  <div class="btns" style="margin-top:8px">${NAMES.length ? `<select id="lotAcc" style="flex:1;width:auto">${NAMES.map(n => `<option>${esc(n)}</option>`).join('')}</select>` : ''}<button type="button" class="b" id="lotSh">📤 Partager vers Vinted</button></div><div class="s" id="lotMsg"></div>
  <div class="btns"><button type="button" class="b sec" id="cx">Fermer</button><button class="b">✅ Lot posté : marquer en ligne</button></div></form>`;
  const f = $('#f'), acc = () => $('#lotAcc') ? $('#lotAcc').value : ''; let ra = null;
  const RV = L.some(retOf) ? retBind(f, async () => { const RL = []; for (const x of L) RL.push(retOf(x) ? await retPhotos(x) : null); ra = lotAnnonce(L, RL); return ra.photos; }, P => { $('#lotG').innerHTML = (P || a.photos).map((p, i) => `<div class="ph${i ? '' : ' main'}"><img src="${p}" alt=""></div>`).join(''); }, L.some(x => retOf(x) && x.ret.o) ? 'ori' : 'ret') : null;
  f.querySelectorAll('[data-copy]').forEach(b => b.onclick = () => { const v = $('#' + b.dataset.copy).value, t = b.textContent; navigator.clipboard.writeText(v).then(() => { b.textContent = 'Copié ✓'; setTimeout(() => b.textContent = t, 1500); }, () => alert('Copie impossible : sélectionne le texte à la main.')); });
  $('#lotSh').onclick = async () => { const b = $('#lotSh'); b.disabled = true; $('#lotMsg').textContent = '…';
    try { $('#lotMsg').textContent = await (async () => { const R = RV ? await RV.get() : null; return shareListing(R || a.photos.slice(), $('#lotT').value, $('#lotD').value, acc(), R && { f: ra.f, id: 'lot-' + L.map(x => x.id).join('-').slice(0, 90) }); })(); } catch (e) { $('#lotMsg').textContent = 'Partage impossible : ' + e.message; } b.disabled = false; };
  f.onsubmit = () => {
    const n = acc(), lp = uid();
    L.forEach(x => { x.online = x.online || today(); if (n) x.acc = [...new Set([...(x.acc || []), n])]; x.lp = lp; });
    LOT = null; save(); render(); toast(`📣 ${L.length} articles marqués en ligne${n ? ' sur ' + n : ''}`);
  };
  $('#cx').onclick = () => dlg.close();
  openPanel();
}
function lotAction(a) {
  if (a === 'start') { LOT = new Set(); fStatus = 'stock'; render(); return; }
  if (a === 'cancel') { LOT = null; render(); return; }
  const L = DB.stock.filter(s => LOT.has(s.id) && s.status === 'stock'); if (L.length < 2) return;
  if (a === 'post') return lotPost(L);
  const base = L.reduce((t, s) => t + prixFinal(s), 0);
  dlg.innerHTML = `<form method="dialog" id="f"><h3 style="margin:0">🧺 Vendre ${L.length} articles en lot</h3>
  <div class="g2"><div><label>Prix total du lot €</label><input name="total" inputmode="decimal" required value="${Math.round(base)}"></div><div><label>Date de vente</label><input name="date" type="date" value="${today()}"></div></div>
  ${accNames().length ? `<label>Vendu sur</label><select name="soldAcc"><option value="">—</option>${accNames().map(n => `<option>${esc(n)}</option>`).join('')}</select>` : ''}
  <div class="auto" id="lotDet"></div>
  <div class="btns"><button type="button" class="b sec" id="cx">Annuler</button><button class="b">Vendre</button></div></form>`;
  const f = $('#f');
  const split = () => { const tot = num(f.elements.total.value), w = L.map(s => prixFinal(s) || num(s.buy) || 1), sw = w.reduce((t, x) => t + x, 0); let acc = 0;
    return L.map((s, i) => { const v = i === L.length - 1 ? r2(tot - acc) : r2(tot * w[i] / sw); acc = r2(acc + v); return v; }); };
  const upd = () => { const p = split(); $('#lotDet').innerHTML = '<b>Répartition (selon le prix conseillé de chaque article)</b>' + L.map((s, i) => `<div class="row s"><span>${esc(s.brand)} · ${esc(artName(s))}${s.qty > 1 ? ' (1 sur ' + s.qty + ')' : ''}</span><span>${pctA(p[i], s) ? `<span class="ppa">${pctA(p[i], s)}</span> ` : ''}<b>${eur(p[i])}</b></span></div>`).join('') + (b => b > 0 ? `<div class="s" style="margin-top:6px">Lot : <b>${Math.round(num(f.elements.total.value) / b * 100)} %</b> du prix d’achat (${eur(b)})</div>` : '')(L.every(s => num(s.buy) > 0) ? L.reduce((t, s) => t + num(s.buy), 0) : 0); };
  f.oninput = upd; upd();
  f.onsubmit = () => {
    const p = split(), date = f.elements.date.value || today(), lot = uid(), sa = f.elements.soldAcc ? f.elements.soldAcc.value : '';
    L.forEach((s, i) => {
      if ((s.qty || 1) > 1) { s.qty--; const c = { ...s, id: uid(), qty: 1, status: 'vendu', real: p[i], soldDate: date, lot }; delete c.acc; delete c.toRemove; if (sa) c.soldAcc = sa; markSold(c); DB.stock.push(c); if (!(s.acc || []).length) s.online = ''; }
      else { Object.assign(s, { status: 'vendu', real: p[i], soldDate: date, lot }); markSold(s); if (sa) s.soldAcc = sa; if ((s.acc || []).length) { closeListing(s, sa); delete s.acc; } }
    });
    LOT = null; save(); render();
  };
  $('#cx').onclick = () => dlg.close();
  openPanel();
}

/* ---------- Annuler la dernière modification ---------- */
let undoT = null;
function showUndo(prev) {
  let t = $('#toast'); if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.innerHTML = 'Enregistré <button type="button" id="undoBtn">↶ Annuler</button>'; t.className = 'show';
  $('#undoBtn').onclick = () => {
    DB = JSON.parse(prev); LOT = null; save(true); if (dlg.open) dlg.close(); render();
    t.textContent = 'Modification annulée'; clearTimeout(undoT); undoT = setTimeout(() => t.className = '', 2500);
  };
  clearTimeout(undoT); undoT = setTimeout(() => t.className = '', 8000);
}

/* ---------- commande depuis un mail ---------- */
const SITES = [['gymshark', 'Gymshark'], ['teveo', 'Teveo'], ['aybl', 'AYBL'], ['alo yoga', 'Alo Yoga'], ['aloyoga', 'Alo Yoga'], ['zalando', 'Zalando'], ['on-running', 'On'], ['on.com', 'On'], ['on running', 'On'], ['nike', 'Nike'], ['adidas', 'Adidas'], ['lululemon', 'Lululemon'], ['asos', 'ASOS'], ['decathlon', 'Decathlon'], ['shein', 'Shein'], ['zara', 'Zara'], ['uniqlo', 'Uniqlo'], ['vinted', 'Vinted'], ['jd sports', 'JD Sports'], ['jdsports', 'JD Sports'], ['courir', 'Courir'], ['puma', 'Puma'], ['new balance', 'New Balance'], ['under armour', 'Under Armour'], ['the north face', 'The North Face'], ['ellesse', 'Ellesse'], ['oner active', 'Oner Active'], ['buffbunny', 'Buffbunny'], ['vuori', 'Vuori']];
const TYPES = [['short', 'Short'], ['legging', 'Legging'], ['brassi', 'Brassière'], [' bra', 'Bra'], ['collant', 'Legging'], ['tights', 'Legging'], ['string', 'String'], ['triangle', 'Haut de maillot'], ['bikini', 'Bikini'], ['maillot', 'Maillot'], ['culotte', 'Culotte'], ['crop', 'Crop top'], ['débardeur', 'Débardeur'], ['tank', 'Débardeur'], ['t-shirt', 'T-shirt'], [' tee', 'T-shirt'], ['hoodie', 'Hoodie'], ['sweat', 'Sweat'], ['jogger', 'Jogger'], ['jogging', 'Jogging'], ['pantalon', 'Pantalon'], ['pants', 'Pantalon'], ['veste', 'Veste'], ['jacket', 'Veste'], ['chaussure', 'Chaussures'], ['sneaker', 'Chaussures'], ['shoe', 'Chaussures'], ['top', 'Top'], ['chaussette', 'Chaussettes'], ['sock', 'Chaussettes']];
const MOISFR = { janvier: 1, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6, juillet: 7, aout: 8, septembre: 9, octobre: 10, novembre: 11, decembre: 12, january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const PRICE = /(?:(?:€|(?<![a-z])eur)\s*(\d{1,5}(?:[.,]\d{1,2})?)(?![\d.,]*\d)|(\d{1,5}(?:[.,]\d{1,2})?)\s*(?=€|eur\b))/gi;
const lastPrice = l => { const all = [...l.matchAll(PRICE)]; return all.length ? all[all.length - 1] : null; };
const SIZE_ONLY = /^(?:XXXS|XXS|XS|S|M|L|XL|XXL|XXXL|TU|\d{2}(?:[.,]5)?|\d{1,2}\/\d{1,2})$/i;
const MOIS_ABR = { janv: 1, jan: 1, fevr: 2, fev: 2, feb: 2, mars: 3, mar: 3, avr: 4, apr: 4, mai: 5, may: 5, juin: 6, jun: 6, juil: 7, jul: 7, aout: 8, aug: 8, sept: 9, sep: 9, oct: 10, nov: 11, dec: 12 };
const LABEL = /^(?:taille|size|tg|qt[ée]|quantit[ée]|qty|quantity|couleur|colou?r|r[ée]f|sku|article|prix|price)(?![a-zà-ÿ])/i;
const NOTITEM = /(?<![a-zà-ÿ])(?:total|sous-total|subtotal|livraison|shipping|exp[ée]dition|tva|vat|taxe|r[ée]duction|remise|discount|code|promo|pay[ée]|paid|frais|montant|remboursement|cr[ée]dit|carte|paypal|klarna|économis|saving)/i;
function parseMail(txt) {
  const r = { site: '', num: '', date: '', total: 0, items: [], email: '' }; if (!txt || !txt.trim()) return r;
  { const to = txt.match(/^[ \t]*(?:[àa]|to|pour|destinataire)[ \t]*:[^\n]*?([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/im); if (to) r.email = to[1].toLowerCase(); }
  txt = txt.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, '');
  const low = fold(txt), snd = txt.match(/^[ \t]*([^<\n]{2,50}?)\s*<([^>\s]+@[^>\s]+)>/m);
  if (snd) { const sl = fold(snd[0]); for (const [k, v] of SITES) if (sl.includes(k)) { r.site = v; break; } }
  if (!r.site && snd) r.site = snd[1].replace(/\b(?:team|[ée]quipe|service client|customer service|no-?reply|newsletter)\b/gi, '').replace(/["']/g, '').trim();
  if (!r.site) for (const [k, v] of SITES) if (low.includes(k)) { r.site = v; break; }
  if (!r.site) { const dm = txt.match(/^[ \t]*(?:de|from|exp[ée]diteur)[ \t]*:[^\n]*?@(?:[\w-]+\.)*?([\w-]{3,})\.(?:com|fr|co\.uk|eu|de|es|it|net|shop|store)\b/im); if (dm && !/^(?:gmail|outlook|hotmail|yahoo|icloud|mail|email|orders?|shop|noreply|no-reply|info|news)$/i.test(dm[1])) r.site = dm[1].charAt(0).toUpperCase() + dm[1].slice(1); }
  let m = txt.match(/(?:commande|order|bestellung)\s*(?:n[°ºo]\.?|no\.?|num[ée]ro|number|#)?\s*[:#]?\s*#?\s*([A-Z]{0,5}-?\d[\dA-Z.\-]{3,})/i) || txt.match(/#\s?(\d{4,})/);
  if (m) r.num = ((m[0].includes('#') ? '#' : '') + m[1].replace(/^#/, '')).replace(/[.\-]+$/, ''); // tel qu'écrit dans le mail
  m = txt.match(/\b(\d{1,2})[\/.](\d{1,2})[\/.](\d{2,4})\b/);
  if (m) r.date = toISO(m[0]);
  else { m = fold(txt).match(/\b(\d{1,2})(?:er)?\s+(janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre|january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{4})\b/); if (m) r.date = `${m[3]}-${String(MOISFR[m[2]]).padStart(2, '0')}-${m[1].padStart(2, '0')}`; }
  if (!r.date) { m = fold(txt).match(/\b(\d{1,2})\s+(janv|jan|fevr|fev|feb|mars|mar|avr|apr|mai|may|juin|jun|juil|jul|aout|aug|sept|sep|oct|nov|dec)\.?(?:\s+(\d{4}))?(?![a-z])/); if (m) { let y = m[3] || today().slice(0, 4); let d = `${y}-${String(MOIS_ABR[m[2]]).padStart(2, '0')}-${m[1].padStart(2, '0')}`; if (!m[3] && d > today()) d = (+y - 1) + d.slice(4); r.date = d; } }
  const lines = txt.split(/\r?\n/).map(l => l.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const pv = l => { const x = lastPrice(l); return x ? num(x[1] || x[2]) : null; };
  const noPrice = l => { const x = lastPrice(l); return x ? (l.slice(0, x.index) + l.slice(x.index + x[0].length)).trim() : l; };
  // total : la dernière ligne « Total » (pas sous-total), sinon le prix le plus haut
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) if (/\btotal\b/i.test(lines[i]) && !/sous|sub/i.test(lines[i])) { const v = pv(lines[i]) ?? (lines[i + 1] ? pv(lines[i + 1]) : null); if (v) { r.total = v; end = i; break; } }
  const reco = lines.findIndex(l => /vous aimeriez|recommand|compl[ée]tez (?:le|votre) look|articles similaires|you may also like|you might also like|d[ée]couvrez aussi/i.test(l));
  if (reco >= 0 && reco < end) end = reco;
  const BRANDS = new Set(SITES.map(x => fold(x[1])).concat(DB.stock.map(x => fold(x.brand)).filter(Boolean)));
  // articles : une ligne avec un prix qui n'est ni total, ni livraison, ni réduction (et avant les suggestions)
  for (let i = 0; i < end; i++) {
    const L = lines[i], v = pv(L); if (v === null || v <= 0 || NOTITEM.test(L) || (i > 0 && NOTITEM.test(lines[i - 1]) && noPrice(L).length < 3)) continue;
    let name = noPrice(L).replace(/\b(?:qt[ée]|quantit[ée]|qty|quantity)\s*[:x]?\s*\d+/i, '').replace(/[x×]\s*\d+\b/, '').replace(/\s*(?:€|(?<![a-zà-ÿ])eur\b)\s*/gi, ' ').replace(/[\s:–\-|]+$/, '').trim();
    if (LABEL.test(name)) name = '';
    let brand = '';
    if (name.replace(/[^a-zA-Zà-ÿ]/g, '').length < 3) {
      const parts = [];
      for (let k = i - 1; k >= 0 && k >= i - 7 && parts.length < 2; k--) {
        const P = lines[k], fp = fold(P);
        if (pv(P) !== null || NOTITEM.test(P) || /\d{1,2}[\/.]\d{1,2}[\/.]\d{2,4}|\b(?:19|20)\d{2}\b|^(?:num[ée]ro|date|article\b)|\b(?:commande|order|r[ée]sum[ée]|summary|r[ée]capitulatif)\b/i.test(P)) break;
        if (LABEL.test(P) || SIZE_ONLY.test(P)) continue;
        if (BRANDS.has(fp)) { brand = brand || P; continue; } // ligne « On », « Gymshark »… : c'est la marque
        if (parts.length && fold(parts[0]) && fp.includes(fold(parts[0]))) { parts[0] = P; continue; } // même nom en plus long
        if (parts.length && fold(parts[0]).includes(fp)) continue;
        parts.unshift(P);
      }
      name = parts.join(' ').replace(/\s*[x×]\s*\d+\s*$/i, '').trim();
    }
    if (name.replace(/[^a-zA-Zà-ÿ]/g, '').length < 3) continue;
    const near = [lines[i - 2], lines[i - 1], L, lines[i + 1], lines[i + 2]].filter(Boolean).join(' | ');
    const nearL = [lines[i - 2], lines[i - 1], lines[i + 1]].filter(Boolean);
    let sz = (near.match(/\b(?:taille|size|tg)\s*[:\-]?\s*([A-Z0-9]{1,4}(?:\/[A-Z0-9]{1,3})?)\b/i) || [])[1] || '';
    if (!sz) { const so = nearL.find(x => SIZE_ONLY.test(x)); if (so) sz = so; }
    if (!sz) { const m2 = name.match(/[\/\-–]\s*(XXS|XS|S|M|L|XL|XXL|\d{2})\s*$/i); if (m2) { sz = m2[1]; name = name.slice(0, m2.index).replace(/[\s\/\-–]+$/, ''); } }
    const qty = parseInt((near.match(/\b(?:qt[ée]|quantit[ée]|qty|quantity)\s*[:x]?\s*(\d+)/i) || L.match(/[x×]\s*(\d+)\b/) || near.match(/(?:^|\s)[x×]\s*(\d+)\b/) || [])[1]) || 1;
    const fn = ' ' + fold(name); let type = ''; for (const [w, t] of TYPES) if (fn.includes(w)) { type = t; break; }
    r.items.push({ model: name.slice(0, 120), brand: brand.toUpperCase(), type, size: sz.toUpperCase(), v, qty: Math.min(qty, 20) });
  }
  // prix affiché par ligne : total de la ligne ou prix à l'unité ? on garde ce qui colle le mieux au total
  const sumLine = r.items.reduce((t, x) => t + x.v, 0), sumUnit = r.items.reduce((t, x) => t + x.v * x.qty, 0);
  const perUnit = r.total ? Math.abs(sumUnit - r.total) < Math.abs(sumLine - r.total) : false;
  r.items.forEach(x => { x.price = String(r2(perUnit ? x.v : x.v / x.qty)).replace('.', ','); delete x.v; });
  if (!r.total && r.items.length) r.total = r2(perUnit ? sumUnit : sumLine);
  return r;
}

/* ---------- installer l'app sur le téléphone (icône sur l'écran d'accueil) ---------- */
let installEvt = null;
const IOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; if (!dlg.open) render(); });
addEventListener('appinstalled', () => { installEvt = null; if (!dlg.open) render(); });
const installCard = () => DESK || installed() || (!installEvt && !IOS) ? '' : `<div class="card"><div class="btns" style="margin:0"><button class="b" data-a="inst" style="flex:1">📲 Installer l'app</button></div></div>`;
async function installApp() {
  if (installEvt) { const e = installEvt; e.prompt(); try { await e.userChoice; } catch (x) {} installEvt = null; render(); return; }
  if (IOS) return alert('Dans Safari : touche le bouton Partager (carré avec une flèche), puis « Sur l’écran d’accueil ».');
}

/* ---------- compte en ligne ---------- */
const loginForm = () => `<div class="btns" style="margin-top:0"><button class="b" data-a="cgo" style="flex:1">Continuer avec Google</button></div><div class="s" style="text-align:center;margin:10px 0">ou</div><input id="cEmail" type="email" autocomplete="username" placeholder="Email"><input id="cPass" type="password" autocomplete="current-password" placeholder="Mot de passe" style="margin-top:8px"><div class="btns"><button class="b" data-a="cin">Se connecter</button><button class="b sec" data-a="cup">Créer un compte</button><button class="b sec" data-a="cfg">Mot de passe oublié</button></div><div class="s" id="cMsg">${esc(CSTATE.msg)}</div>`;
function cloudCard() {
  if (!CLOUD) return '';
  if (!CSTATE.email && CSTATE.phase !== 'nocloud') return `<div class="card"><h3>☁️ Compte en ligne</h3>${CSTATE.phase === 'init' ? '<p>Connexion…</p>' : loginForm()}</div>`;
  const st = { sync: '⏳ Synchronisation…', ok: '✓ Synchronisé', offline: '⚠️ Hors ligne', err: '⚠️ ' + CSTATE.msg }[CSTATE.phase] || '';
  if (CSTATE.phase === 'nocloud') return `<div class="card"><h3>☁️ Compte en ligne</h3><p>${esc(localStorage.getItem('resell-cloud-last') || '')}<br><span class="s">⚠️ Hors ligne</span></p></div>`;
  return `<div class="card"><h3>☁️ Compte en ligne</h3><p>${esc(CSTATE.email)}<br><span class="s">${esc(st)}</span></p><div class="btns"><button class="b sec" data-a="cout">Se déconnecter</button></div></div>`;
}
let cloudLater = false;
const cloudRender = () => { if (dlg.open) cloudLater = true; else render(); };
dlg.addEventListener('close', () => { if (cloudLater && !dlg.open) { cloudLater = false; render(); } });
window.RS = {
  desk: DESK,
  get db() { return DB; }, set db(v) { DB = v; },
  boite,
  mails(L) { mailDigest(L.map(x => ({ ...x, texte: '' }))); cloudRender(); }, // déposés par le script Gmail
  box(o) { BOXST = { ...BOXST, ...o }; if (o.t) boxCheck(); if (view === 'data') cloudRender(); },
  boxOut: () => boxOut(),
  synced() { LAST = JSON.stringify(DB); if (DESK) pushData(); cloudRender(); setTimeout(retLink, 4000); clearTimeout(window.hdT); window.hdT = setTimeout(hdClean, 60000); },
  cloud(s) {
    const was = CSTATE.email; CSTATE = s;
    if (s.email) localStorage.setItem('resell-cloud-last', s.email);
    if (view === 'data' && !dlg.open && $('#cMsg') && !s.email && !was) { $('#cMsg').textContent = s.msg; return; } // garde ce qui est tapé
    cloudRender();
  }
};
if (CLOUD) setTimeout(() => { if (CSTATE.phase === 'init' && !window.cloudAct) { CSTATE = DESK && localStorage.getItem('resell-cloud-last') ? { phase: 'nocloud', email: '', msg: '' } : { phase: 'out', email: '', msg: 'Connexion impossible : vérifie internet.' }; cloudRender(); } }, 10000);
render();
if (!DESK && 'serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js');
  navigator.serviceWorker.addEventListener('message', e => { if (e.data === 'notifs' && !dlg.open) showNotifs(); });
}

/* ---------- mises à jour (application de bureau) ---------- */
const vcmp = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let k = 0; k < Math.max(x.length, y.length); k++) { const d = (x[k] || 0) - (y[k] || 0); if (d) return d; } return 0; };
async function checkUpdate(force) {
  if (!DESK) return null;
  try {
    const r = await fetch('/maj-app' + (force ? '?forcer=1' : ''), { headers: { 'X-Token': window.RESELL_APP.token } });
    const u = await r.json(); if (!u.actif || !u.version) return u;
    const mine = u.installe || VERSION, bar = $('#updBar');
    if (vcmp(u.version, mine) > 0 && localStorage.getItem('resell-upd-later') !== u.version && !bar) {
      const b = document.createElement('div'); b.id = 'updBar'; b.className = 'updbar';
      b.innerHTML = `<b>Nouvelle version ${esc(u.version)}</b>${u.notes ? ' : ' + esc(u.notes) : ''}<div class="btns" style="margin-top:8px"><button class="b" id="updGo">Installer et redémarrer</button><button class="b sec" id="updLater">Plus tard</button></div>`;
      document.body.prepend(b);
      $('#updLater').onclick = () => { localStorage.setItem('resell-upd-later', u.version); b.remove(); };
      $('#updGo').onclick = async () => {
        $('#updGo').disabled = true; $('#updGo').textContent = 'Téléchargement…';
        try { const x = await fetch('/maj-app/installer', { headers: { 'X-Token': window.RESELL_APP.token } }); const j = await x.json(); if (!x.ok) throw new Error(j.erreur || x.status);
          b.innerHTML = '<b>Version ' + esc(j.version) + ' installée : Resell redémarre…</b>'; setTimeout(() => { try { window.close(); } catch (e) {} }, 2500);
        } catch (e) { $('#updGo').disabled = false; $('#updGo').textContent = 'Installer et redémarrer'; alert('Mise à jour impossible : ' + e.message); }
      };
    }
    return u;
  } catch (e) { return null; }
}
if (DESK) { setTimeout(() => checkUpdate(false), 3000); autoBackup(); mailStart(); }
/* version en ligne (téléphone) : même bandeau que sur PC ; « Mettre à jour » recharge les nouveaux fichiers */
async function checkWebUpdate() {
  try {
    const u = await (await fetch('version.json?t=' + Date.now(), { cache: 'no-store' })).json();
    if (!u.version || vcmp(u.version, VERSION) <= 0 || $('#updBar') || localStorage.getItem('resell-upd-later') === u.version) return;
    const b = document.createElement('div'); b.id = 'updBar'; b.className = 'updbar';
    b.innerHTML = `<b>Nouvelle version ${esc(u.version)}</b>${u.notes ? ' : ' + esc(u.notes) : ''}<div class="btns" style="margin-top:8px"><button class="b" id="updGo">Mettre à jour</button><button class="b sec" id="updLater">Plus tard</button></div>`;
    document.body.prepend(b);
    $('#updLater').onclick = () => { localStorage.setItem('resell-upd-later', u.version); b.remove(); };
    $('#updGo').onclick = () => location.reload();
  } catch (e) {}
}
if (!DESK && location.protocol.startsWith('http')) { setTimeout(checkWebUpdate, 3000); setInterval(checkWebUpdate, 3600e3); document.addEventListener('visibilitychange', () => { if (!document.hidden) checkWebUpdate(); }); }
document.addEventListener('click', async e => {
  if (e.target && e.target.id === 'updChk') {
    const m = $('#updMsg'); if (m) m.textContent = 'Vérification…';
    localStorage.removeItem('resell-upd-later');
    const u = await checkUpdate(true);
    if (m) m.textContent = !u ? 'Vérification impossible.' : u.erreur ? 'Vérification impossible pour le moment.' : vcmp(u.version, u.installe || VERSION) > 0 ? 'Version ' + u.version + ' disponible : voir le bandeau en haut.' : 'Resell est à jour.';
  }
});

/* ---------- bordereaux : cadre 10 × 15, seul ce qui est dedans est imprimé ---------- */
const LW = 100, LH = 150, LTXT = DESK ? 'Glisse ton bordereau ici' : 'Ouvrir un bordereau';
/* étiquette d'une page (mm) : la zone au format colis qui contient les codes-barres sans rien couper */
function labFind(g, W, H, mw, mh) {
  const cw = Math.floor(mw), ch = Math.floor(mh), kx = W / mw, ky = H / mh, N = (cw + 1) * (ch + 1);
  const ink = new Uint8Array(cw * ch), cov = new Float32Array(cw * ch);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    let n = 0, t = 0;
    for (let j = Math.floor(y * ky); j < (y + 1) * ky && j < H; j++) for (let i = Math.floor(x * kx); i < (x + 1) * kx && i < W; i++) { t++; if (g[j * W + i] < 128) n++; }
    ink[y * cw + x] = n ? 1 : 0; cov[y * cw + x] = t ? n / t : 0;
  }
  const integ = f => { const S = new Float64Array(N); for (let y = 0; y < ch; y++) { let l = 0; for (let x = 0; x < cw; x++) { l += f(y * cw + x); S[(y + 1) * (cw + 1) + x + 1] = S[y * (cw + 1) + x + 1] + l; } } return S; };
  const cl = (v, m) => v < 0 ? 0 : v > m ? m : v;
  const sum = (S, x0, y0, x1, y1) => { x0 = cl(x0, cw); x1 = cl(x1, cw); y0 = cl(y0, ch); y1 = cl(y1, ch); return x1 <= x0 || y1 <= y0 ? 0 : S[y1 * (cw + 1) + x1] - S[y0 * (cw + 1) + x1] - S[y1 * (cw + 1) + x0] + S[y0 * (cw + 1) + x0]; };
  const I = integ(i => ink[i]), V = integ(i => cov[i]), bar = new Uint8Array(cw * ch);
  for (let y = 0; y + 9 <= ch; y++) for (let x = 0; x + 9 <= cw; x++) {
    const v = sum(V, x, y, x + 9, y + 9) / 81;
    if (v > .22 && v < .75 && sum(I, x, y, x + 9, y + 9) >= 79) for (let j = 0; j < 9; j++) for (let i = 0; i < 9; i++) bar[(y + j) * cw + x + i] = 1;
  }
  const B = integ(i => bar[i]); if (B[N - 1] < 81) return null;
  let best = null;
  for (const [a, b] of [[1, 0], [0, 1]]) for (let sw = 76; sw <= 118; sw += 6) for (let sh = 106; sh <= 166; sh += 6) {
    const w = a ? sw : sh, h = b ? sw : sh;
    for (let y = -4; y + h <= ch + 4; y += 2) for (let x = -4; x + w <= cw + 4; x += 2) {
      const nb = sum(B, x, y, x + w, y + h); if (nb < 81) continue;
      const cross = sum(I, x, y, x + w, y + 1) + sum(I, x, y + h - 1, x + w, y + h) + sum(I, x, y, x + 1, y + h) + sum(I, x + w - 1, y, x + w, y + h);
      const sc = nb + .3 * sum(I, x, y, x + w, y + h) - 30 * cross - .01 * w * h - 25 * (Math.max(0, sw - 106) + Math.max(0, sh - 154));
      if (!best || sc > best.sc) best = { sc, x, y, w, h };
    }
  }
  if (!best) return null;
  let x0 = cl(best.x, cw), y0 = cl(best.y, ch), x1 = cl(best.x + best.w, cw), y1 = cl(best.y + best.h, ch);
  /* un bord qui tranche du texte : on va jusqu'au prochain blanc, dehors d'abord, sinon dedans (sans toucher aux codes) */
  const edge = (p, dir, max, L, lost) => {
    if (p <= 0 || p >= max || L(dir < 0 ? p - 1 : p) <= 3 || L(dir < 0 ? p : p - 1) <= 3) return p;
    for (let k = 1; k <= 14; k++) { const q = p + dir * k; if (q <= 0 || q >= max) return cl(q, max); if (L(dir < 0 ? q - 1 : q) <= 3) return q; }
    for (let k = 1; k <= 14; k++) { const q = p - dir * k; if (lost(q)) break; if (L(dir < 0 ? q : q - 1) <= 3) return q; }
    return p;
  };
  const row = y => sum(I, x0, y, x1, y + 1), col = x => sum(I, x, y0, x + 1, y1);
  y0 = edge(y0, -1, ch, row, q => sum(B, x0, y0, x1, q) > 0); y1 = edge(y1, 1, ch, row, q => sum(B, x0, q, x1, y1) > 0);
  x0 = edge(x0, -1, cw, col, q => sum(B, x0, y0, q, y1) > 0); x1 = edge(x1, 1, cw, col, q => sum(B, q, y0, x1, y1) > 0);
  while (x1 - x0 > 9 && !sum(I, x0, y0, x0 + 1, y1)) x0++;
  while (x1 - x0 > 9 && !sum(I, x1 - 1, y0, x1, y1)) x1--;
  while (y1 - y0 > 9 && !sum(I, x0, y0, x1, y0 + 1)) y0++;
  while (y1 - y0 > 9 && !sum(I, x0, y1 - 1, x1, y1)) y1--;
  /* place libre dans le cadre : on le décale pour que son bord tombe dans un blanc */
  const w = x1 - x0, h = y1 - y0, land = w > h, FW = land ? LH : LW, FH = land ? LW : LH, sc = Math.min((FW - 4) / w, (FH - 4) / h, 2.5), m = 2 / sc;
  const slide = (p, len, full, cut) => {
    const free = full - len; let bt = 0, bc = Infinity;
    for (let t = 0; t <= free / 2; t++) for (const d of [t, -t]) { const a = p - free / 2 + d, c = cut(Math.floor(a - m)) + cut(Math.floor(a + full + m)); if (c < bc - 2) { bc = c; bt = d; } }
    return p - free / 2 + bt;
  };
  const fw = (FW - 4) / sc, fh = (FH - 4) / sc;
  const ry = slide(y0, h, fh, y => sum(I, x0, y, x1, y + 1)), rx = slide(x0, w, fw, x => sum(I, x, y0, x + 1, y1));
  return { x: rx, y: ry, w: fw, h: fh, sc: best.sc };
}
/* place un rectangle de la page (mm) au centre du cadre */
function labFit(pw, ph, b, m, rot) {
  if (rot === undefined) rot = b.w > b.h ? 270 : 0;
  const q = rot % 180 ? { w: b.h, h: b.w } : { w: b.w, h: b.h };
  q.x = rot === 0 ? b.x : rot === 90 ? ph - b.y - b.h : rot === 180 ? pw - b.x - b.w : b.y;
  q.y = rot === 0 ? b.y : rot === 90 ? b.x : rot === 180 ? ph - b.y - b.h : pw - b.x - b.w;
  const s = Math.min((LW - 2 * m) / q.w, (LH - 2 * m) / q.h, 2.5);
  return { rot, s, x: (LW - q.w * s) / 2 - q.x * s, y: (LH - q.h * s) / 2 - q.y * s };
}
let LAB = null;
/* téléphone : le PDF est lu par pdf.js (chargé à la première ouverture), rien ne quitte l'appareil */
let PDFJS = null;
const pdfJs = () => PDFJS || (PDFJS = import('./pdfjs/pdf.min.mjs').then(m => { m.GlobalWorkerOptions.workerSrc = new URL('pdfjs/pdf.worker.min.mjs', location.href).href; return m; }).catch(e => { PDFJS = null; throw new Error('connexion nécessaire la première fois'); }));
/* bordereau reçu par e-mail pour cette vente (ou pour son lot) : lu dans la boîte par le PC */
const lbOf = s => DESK && s.status === 'vendu' ? [s, ...lotSold(s)].map(x => x.lb).filter(Boolean).sort((a, b) => b.d.localeCompare(a.d))[0] : null;
const lbOpen = s => { const lb = lbOf(s); if (lb) labelPrint({ lb, name: 'bordereau ' + (s.code || '') }); };
async function labOpen(f) {
  if (DESK) { const doc = await (f.lb ? labApi('/bordereau/mail', JSON.stringify(f.lb)) : labApi('/bordereau', f)); return { doc, im: await Promise.all(doc.pages.map(p => new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ko; i.src = p.png; }))) }; }
  const L = await pdfJs(), data = new Uint8Array(await f.arrayBuffer()), im = [], pages = [];
  let d; try { d = await L.getDocument({ data, isEvalSupported: false }).promise; } catch (e) { throw new Error('PDF illisible ou protégé'); }
  for (let i = 1; i <= Math.min(6, d.numPages); i++) {
    const pj = await d.getPage(i), v1 = pj.getViewport({ scale: 1 }), v = pj.getViewport({ scale: Math.min(200 / 72, 2600 / Math.max(v1.width, v1.height)) }), c = document.createElement('canvas');
    c.width = Math.round(v.width); c.height = Math.round(v.height);
    await pj.render({ canvasContext: c.getContext('2d'), viewport: v, background: '#fff' }).promise;
    im.push(c); pages.push({ w: v1.width / 72 * 25.4, h: v1.height / 72 * 25.4, pj });
  }
  return { doc: { id: '', pages }, im };
}
/* contenu exact du cadre en PDF 10 × 15, noir et blanc, 406 points par pouce (2 × l'imprimante à étiquettes) */
async function labPdf(P, v) {
  const D = 406, k = D / 25.4, W = Math.round(LW * k / 8) * 8, H = Math.round(LH * k), c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d', { willReadFrequently: true }); x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
  await P.pj.render({ canvasContext: x, viewport: P.pj.getViewport({ scale: v.s * D / 72, rotation: (P.pj.rotate + v.rot) % 360, offsetX: v.x * k, offsetY: v.y * k }), background: '#fff' }).promise;
  const d = x.getImageData(0, 0, W, H).data, g = new Uint8Array(W * H), out = new Uint8Array(W / 8 * H), M = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = d[j] * .299 + d[j + 1] * .587 + d[j + 2] * .114;
  for (let y = 0, i = 0; y < H; y++) for (let a = 0; a < W; a++, i++) {
    const q = g[i]; let w = q >= 128;
    if (q > 40 && q < 235 && a > 1 && y > 1 && a < W - 2 && y < H - 2 && Math.abs(g[i - 2] - q) < 12 && Math.abs(g[i + 2] - q) < 12 && Math.abs(g[i - 2 * W] - q) < 12 && Math.abs(g[i + 2 * W] - q) < 12) w = q > (M[(y >> 1 & 3) * 4 + (a >> 1 & 3)] + .5) * 16;
    if (w) out[y * W / 8 + (a >> 3)] |= 128 >> (a & 7);
  }
  return pdfBits([{ W, H, out }], LW, LH);
}
/* PDF en noir et blanc, une image par page, à la taille exacte (mm) */
async function pdfBits(L, wmm, hmm) {
  const parts = [], off = []; let n = 0; const add = t => { const b = typeof t === 'string' ? new TextEncoder().encode(t) : t; parts.push(b); n += b.length; }, obj = t => { off.push(n); add(off.length + ' 0 obj\n'); add(t); };
  const pw = (wmm / 25.4 * 72).toFixed(3), ph = (hmm / 25.4 * 72).toFixed(3), cs = `q ${pw} 0 0 ${ph} 0 0 cm /I Do Q`;
  add('%PDF-1.4\n');
  obj('<</Type/Catalog/Pages 2 0 R>>\nendobj\n'); obj(`<</Type/Pages/Kids[${L.map((_, k) => 4 + k * 2 + ' 0 R').join(' ')}]/Count ${L.length}>>\nendobj\n`);
  obj(`<</Length ${cs.length}>>\nstream\n${cs}\nendstream\nendobj\n`);
  for (let k = 0; k < L.length; k++) {
    const { W, H, out } = L[k], z = new Uint8Array(await new Response(new Blob([out]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
    obj(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${pw} ${ph}]/Resources<</XObject<</I ${5 + k * 2} 0 R>>>>/Contents 3 0 R>>\nendobj\n`);
    obj(`<</Type/XObject/Subtype/Image/Width ${W}/Height ${H}/ColorSpace/DeviceGray/BitsPerComponent 1/Filter/FlateDecode/Length ${z.length}>>\nstream\n`); add(z); add('\nendstream\nendobj\n');
  }
  const at = n, N = off.length + 1; add(`xref\n0 ${N}\n0000000000 65535 f \n${off.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<</Size ${N}/Root 1 0 R>>\nstartxref\n${at}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}
const labApi = (p, body) => fetch(p, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-Token': window.RESELL_APP.token }, body }).then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.erreur || r.status); return j; });
/* ---------- 🖨️ impression : bordereaux 10 × 15 et étiquettes 8 × 4 avec le code de l'article ---------- */
const EW = 80, EH = 40;
let ETQ = new Map(), ETQQ = '', ETQF = 'stock', ETO = { dx: 0, dy: 0, z: 100, nom: false }; try { ETO = { ...ETO, ...JSON.parse(localStorage.getItem('resell-etq') || '{}') }; } catch (e) {}
const etqSub = s => [noBrand(baseModel(s.model) || artName(s), s.brand), s.size].filter(Boolean).join(' · ');
/* dessine une étiquette ; k = points par millimètre */
function etqDraw(x, k, code, sub, dx = 0, dy = 0, z0 = 100) {
  x.fillStyle = '#fff'; x.fillRect(0, 0, EW * k, EH * k); x.fillStyle = '#000'; x.textAlign = 'center'; x.textBaseline = 'alphabetic';
  let f = (sub ? 19 : 22) * z0 / 100; x.font = `bold ${f * k}px Arial, sans-serif`; const w = x.measureText(code).width / k; if (w > 72) f *= 72 / w; x.font = `bold ${f * k}px Arial, sans-serif`;
  const m = x.measureText(code), h = m.actualBoundingBoxAscent - m.actualBoundingBoxDescent, cy = (sub ? 16.5 : 20) * k;
  x.fillText(code, (EW / 2 + dx) * k + (m.actualBoundingBoxLeft - m.actualBoundingBoxRight) / 2, cy + dy * k + h / 2);
  if (sub) { const i = sub.lastIndexOf(' · '), z = i > 0 ? sub.slice(i) : ''; let t = i > 0 ? sub.slice(0, i) : sub; x.font = `bold ${3.8 * z0 / 100 * k}px Arial, sans-serif`; while (t.length > 4 && x.measureText(t + z).width > 72 * k) t = t.replace(/…$/, '').slice(0, -1).trimEnd() + '…'; x.fillText(t + z, (EW / 2 + dx) * k, (32 + dy) * k); }
}
const etqList = () => [...ETQ].map(([id, n]) => ({ s: DB.stock.find(x => x.id === id), n })).filter(x => x.s && x.s.code);
function vImpression() {
  return `<div class="card"><h3>📦 Bordereau 10 × 15</h3><div class="btns"><button type="button" class="b" data-a="label">Ouvrir un bordereau</button></div></div>
  <div class="card" id="etq"><h3>🏷️ Étiquettes 8 × 4</h3>
  <input id="eqQ" type="search" placeholder="Code, marque, modèle…" autocomplete="off" value="${esc(ETQQ)}">
  <div class="chips" style="margin:10px 0 0">${[['stock', 'En stock'], ['attente', 'En attente'], ['vendu', 'À expédier']].map(([k, l]) => `<button type="button" class="chip" data-ef="${k}">${l}</button>`).join('')}</div>
  <div class="eql" id="eqL"></div>
  <div id="eqB"></div></div>`;
}
function bindImpression() {
  if (!$('#etq')) return;
  const find = () => { const v = ETQQ.trim(), C = v ? byCode(v) : []; return (C.length ? C : DB.stock.filter(s => s.code && (v ? hit(artHay(s), v) : ETQF === 'vendu' ? s.status === 'vendu' && s.ship === 'a' : s.status === ETQF))).filter(s => s.code).sort((a, b) => (parseInt(String(b.code).slice(1)) || 0) - (parseInt(String(a.code).slice(1)) || 0)); };
  const list = () => {
    const L = find(); $('#eqL').innerHTML = L.slice(0, 80).map(s => { const p = photosOf(s)[0], on = ETQ.has(s.id); return `<button type="button" class="eqi${on ? ' on' : ''}" data-ei="${s.id}">${p ? `<img src="${p}" alt="" loading="lazy">` : '<i></i>'}<b>${esc(s.code)}</b><span>${esc(niceBrand((s.brand || '').toUpperCase()))} ${esc(etqSub(s))}</span><em>${on ? '✓' : ''}</em></button>`; }).join('') || '<div class="s" style="padding:10px 0">Aucun article</div>';
    $('#eqL').querySelectorAll('[data-ei]').forEach(b => b.onclick = () => { const i = b.dataset.ei; ETQ.has(i) ? ETQ.delete(i) : ETQ.set(i, 1); b.classList.toggle('on', ETQ.has(i)); b.querySelector('em').textContent = ETQ.has(i) ? '✓' : ''; bar(); });
    document.querySelectorAll('[data-ef]').forEach(b => { b.classList.toggle('on', !ETQQ && b.dataset.ef === ETQF); b.onclick = () => { ETQF = b.dataset.ef; ETQQ = $('#eqQ').value = ''; list(); }; });
  };
  const keep = () => localStorage.setItem('resell-etq', JSON.stringify(ETO)), total = () => etqList().reduce((t, x) => t + x.n, 0);
  const prev = () => { const c = $('#eqC'), L = etqList(); if (!c || !L.length) return; const k = 8; c.width = EW * k; c.height = EH * k; const s = L[L.length - 1].s; etqDraw(c.getContext('2d'), k, s.code, ETO.nom ? etqSub(s) : '', ETO.dx, ETO.dy, ETO.z); };
  const bar = () => {
    const L = etqList(), b = $('#eqB'); if (!L.length) { b.innerHTML = ''; return; }
    let prs = []; try { prs = JSON.parse(localStorage.getItem('resell-prn') || '[]'); } catch (e) {}
    const sel = localStorage.getItem('resell-prn-sel') || '', d = prs.find(p => p.nom === sel) || prs.find(p => p.dpi === 203) || prs.find(p => p.defaut) || prs[0], mm = v => (v > 0 ? '+' : '') + String(v).replace('.', ',') + ' mm', lab = k => k === 'z' ? `Taille ${ETO.z} %` : (k === 'dx' ? '↔ ' : '↕ ') + mm(ETO[k]);
    b.innerHTML = `<canvas id="eqC" class="eqc"></canvas>
    <div class="chips" style="margin:10px 0">${L.map(({ s, n }) => `<span class="chip on eqn"><button type="button" data-en="${s.id}|-1" aria-label="Moins">−</button><b>${esc(s.code)}${n > 1 ? ' ×' + n : ''}</b><button type="button" data-en="${s.id}|1" aria-label="Plus">+</button></span>`).join('')}</div>
    <label class="chk"><input type="checkbox" id="eqN" ${ETO.nom ? 'checked' : ''}> Nom et taille</label>
    <details class="more"><summary>Taille et centrage</summary>${['z', 'dx', 'dy'].map(k => `<div class="row s eqd"><span>${lab(k)}</span><span><button type="button" class="b sec" data-ed2="${k}|${k === 'z' ? -5 : -.5}">−</button><button type="button" class="b sec" data-ed2="${k}|${k === 'z' ? 5 : .5}">+</button></span></div>`).join('')}</details>
    ${DESK ? `<select id="eqP" aria-label="Imprimante" style="margin-top:10px">${prs.length ? prs.map(p => `<option${p === d ? ' selected' : ''}>${esc(p.nom)}</option>`).join('') : '<option value="">Recherche des imprimantes…</option>'}</select>` : ''}
    <div class="btns" style="margin-top:10px"><button type="button" class="b sec" id="eqX">Vider</button><button type="button" class="b" id="eqGo" style="flex:2">${DESK ? 'Imprimer' : 'Enregistrer en PDF'} (${total()})</button></div>`;
    prev();
    b.querySelectorAll('[data-en]').forEach(x => x.onclick = () => { const [i, v] = x.dataset.en.split('|'), n = Math.min(20, ETQ.get(i) + +v); n < 1 ? ETQ.delete(i) : ETQ.set(i, n); bar(); list(); });
    $('#eqN').onchange = e => { ETO.nom = e.target.checked; keep(); prev(); };
    b.querySelectorAll('[data-ed2]').forEach(x => x.onclick = () => { const [k, v] = x.dataset.ed2.split('|'); ETO[k] = k === 'z' ? Math.max(40, Math.min(130, ETO.z + +v)) : Math.max(-15, Math.min(15, ETO[k] + +v)); keep(); x.closest('.eqd').firstChild.textContent = lab(k); prev(); });
    $('#eqX').onclick = () => { ETQ.clear(); bar(); list(); };
    if ($('#eqP')) $('#eqP').onchange = () => localStorage.setItem('resell-prn-sel', $('#eqP').value);
    $('#eqGo').onclick = async () => {
      const g = $('#eqGo'), T = etqList(); if (!T.length || (DESK && !$('#eqP').value)) return; g.disabled = true; const t = g.textContent; g.textContent = DESK ? 'Impression…' : 'Préparation…';
      try {
        const dpi = DESK ? Math.min(600, (prs.find(p => p.nom === $('#eqP').value) || {}).dpi || 203) : 406, k = dpi / 25.4, P = T.map(({ s, n }) => { const c = document.createElement('canvas'); c.width = Math.round(EW * k); c.height = Math.round(EH * k); etqDraw(c.getContext('2d', { willReadFrequently: true }), k, s.code, ETO.nom ? etqSub(s) : '', ETO.dx, ETO.dy, ETO.z); return { c, n }; });
        if (DESK) { await deskPost('/etiquettes', { imprimante: $('#eqP').value, pages: P.map(({ c, n }) => ({ png: c.toDataURL('image/png'), n })) }); toast('🖨️ Étiquettes envoyées à l’imprimante'); }
        else { const f = await pdfBits(P.flatMap(({ c, n }) => { const b1 = bitsOf(c); return Array(n).fill(b1); }), EW, EH), a = document.createElement('a'), u = URL.createObjectURL(f); a.href = u; a.download = T.length === 1 ? `etiquette ${T[0].s.code}.pdf` : `etiquettes (${total()}).pdf`; a.click(); setTimeout(() => URL.revokeObjectURL(u), 60000); toast('Étiquettes enregistrées dans Téléchargements'); }
      } catch (e) { toast('Impossible : ' + e.message); }
      g.disabled = false; g.textContent = t;
    };
  };
  $('#eqQ').oninput = e => { ETQQ = e.target.value; list(); };
  list(); bar();
  if (DESK) labApi('/imprimantes').then(j => { const o = localStorage.getItem('resell-prn'), n = JSON.stringify(j.imprimantes); localStorage.setItem('resell-prn', n); if (o !== n && $('#etq')) bar(); }).catch(() => {});
}
/* image noir et blanc d'un dessin : 1 bit par point */
function bitsOf(c) {
  const W = c.width, H = c.height, d = c.getContext('2d').getImageData(0, 0, W, H).data, B = Math.ceil(W / 8), out = new Uint8Array(B * H);
  for (let y = 0, j = 0; y < H; y++) for (let a = 0; a < W; a++, j += 4) if (d[j] > 127) out[y * B + (a >> 3)] |= 128 >> (a & 7);
  return { W, H, out };
}

function labelPrint(file) {
  if (dlg.open) dlg.close();
  dlg.classList.remove('side', 'fdlg', 'full'); document.body.classList.remove('withside'); markCur('');
  let prs = []; try { prs = JSON.parse(localStorage.getItem('resell-prn') || '[]'); } catch (e) {}
  dlg.innerHTML = `<div class="lab"><div class="dtop" style="padding-bottom:2px"><div class="row"><h3>🖨️ Bordereau 10 × 15</h3><button type="button" class="b sec" id="cx" aria-label="Fermer">✕</button></div></div>
  <div class="labs" id="lbS"><canvas id="lbC"></canvas><button type="button" class="labd" id="lbO"><span>📄</span><b>${LTXT}</b></button></div>
  <div class="labt"><button type="button" data-lb="rot" title="Tourner" aria-label="Tourner">↻</button><button type="button" data-lb="out" title="Réduire" aria-label="Réduire">−</button><button type="button" data-lb="in" title="Agrandir" aria-label="Agrandir">+</button><button type="button" data-lb="auto">Auto</button><button type="button" data-lb="open">Ouvrir</button><span id="lbP"></span></div>
  ${DESK ? `<div class="labp"><select id="lbI" aria-label="Imprimante"></select><input id="lbN" type="number" min="1" max="20" value="1" aria-label="Copies"></div>
  <div class="btns" style="margin-top:10px"><button type="button" class="b" id="lbGo" disabled>Imprimer</button></div>` : `<div class="btns" style="margin-top:10px"><button type="button" class="b" id="lbSv" disabled>Enregistrer</button><button type="button" class="b sec" id="lbGo" disabled>Partager</button></div>`}<input type="file" id="lbF" accept="application/pdf,.pdf" hidden></div>`;
  dlg.showModal();
  const cv = $('#lbC'), box = $('#lbS'), cx = cv.getContext('2d'), st = LAB = { doc: null, pg: 0, im: [], v: null, busy: false }, live = () => LAB === st && dlg.open && $('#lbC') === cv;
  const G = () => { const W = box.clientWidth, H = box.clientHeight, p = Math.min((H - 28) / LH, (W - 28) / LW); return { W, H, p, x: (W - LW * p) / 2, y: (H - LH * p) / 2 }; };
  const draw = () => {
    if (!live()) return;
    const g = G(), d = devicePixelRatio || 1; cv.width = g.W * d; cv.height = g.H * d; cx.setTransform(d, 0, 0, d, 0, 0);
    cx.fillStyle = '#fff'; cx.fillRect(g.x, g.y, LW * g.p, LH * g.p);
    if (st.v) {
      const P = st.doc.pages[st.pg], v = st.v, k = v.s * g.p, rw = v.rot % 180 ? P.h : P.w, rh = v.rot % 180 ? P.w : P.h;
      cx.save(); cx.translate(g.x + v.x * g.p + rw * k / 2, g.y + v.y * g.p + rh * k / 2); cx.rotate(v.rot * Math.PI / 180); cx.imageSmoothingQuality = 'high';
      cx.fillStyle = '#fff'; cx.fillRect(-P.w * k / 2, -P.h * k / 2, P.w * k, P.h * k); cx.drawImage(st.im[st.pg], -P.w * k / 2, -P.h * k / 2, P.w * k, P.h * k); cx.restore();
      cx.fillStyle = '#0b0f19a8'; cx.beginPath(); cx.rect(0, 0, g.W, g.H); cx.rect(g.x, g.y, LW * g.p, LH * g.p); cx.fill('evenodd');
    }
    cx.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--acc'); cx.lineWidth = 2; cx.strokeRect(g.x - 1, g.y - 1, LW * g.p + 2, LH * g.p + 2);
    $('#lbO').style.display = st.v ? 'none' : ''; $('#lbGo').disabled = !st.v || st.busy || (DESK && !$('#lbI').value); if (!DESK) $('#lbSv').disabled = $('#lbGo').disabled;
    const n = st.doc ? st.doc.pages.length : 0;
    $('#lbP').innerHTML = n > 1 ? `<button type="button" data-pg="-1" aria-label="Page précédente">‹</button>${st.pg + 1}/${n}<button type="button" data-pg="1" aria-label="Page suivante">›</button>` : '';
    $('#lbP').querySelectorAll('button').forEach(b => b.onclick = () => { st.pg = (st.pg + +b.dataset.pg + n) % n; auto(); });
  };
  const find = i => {
    const P = st.doc.pages[i]; if (P.f !== undefined) return P.f;
    const im = st.im[i], c = document.createElement('canvas'); c.width = im.naturalWidth || im.width; c.height = im.naturalHeight || im.height;
    const x = c.getContext('2d', { willReadFrequently: true }); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height).data, g = new Uint8Array(c.width * c.height);
    for (let k = 0, j = 0; k < g.length; k++, j += 4) g[k] = d[j] * .299 + d[j + 1] * .587 + d[j + 2] * .114;
    return P.f = labFind(g, c.width, c.height, P.w, P.h);
  };
  const auto = () => {
    if (!st.doc) return; const P = st.doc.pages[st.pg], all = { x: 0, y: 0, w: P.w, h: P.h }, small = Math.min(P.w, P.h) <= 120 && Math.max(P.w, P.h) <= 170;
    st.v = small ? labFit(P.w, P.h, all, 0) : (f => f ? labFit(P.w, P.h, f, 2) : labFit(P.w, P.h, all, 2))(find(st.pg)); draw();
  };
  const zoom = (f, mx = LW / 2, my = LH / 2) => { const v = st.v; if (!v) return; const s = Math.max(.2, Math.min(8, v.s * f)), r = s / v.s; v.x = mx - (mx - v.x) * r; v.y = my - (my - v.y) * r; v.s = s; draw(); };
  const rotate = () => { const v = st.v; if (!v) return; const P = st.doc.pages[st.pg], rh = v.rot % 180 ? P.w : P.h, ux = LW / 2 - v.x, uy = LH / 2 - v.y; v.rot = (v.rot + 90) % 360; v.x = LW / 2 - (rh * v.s - uy); v.y = LH / 2 - ux; draw(); };
  const load = async f => {
    if (!f || st.busy) return; st.busy = true; st.v = null; st.doc = null; draw(); const t = $('#lbO').querySelector('b'); t.textContent = 'Ouverture…';
    try {
      const { doc, im } = await labOpen(f);
      if (!live()) return;
      st.doc = doc; st.im = im; st.nom = f.name; const sc = doc.pages.map((_, i) => (find(i) || { sc: -1e9 }).sc); st.pg = sc.indexOf(Math.max(...sc)); st.busy = false; t.textContent = LTXT; auto();
    } catch (e) { if (live()) { st.busy = false; t.textContent = LTXT; draw(); toast('Bordereau impossible à ouvrir : ' + (e.message || 'fichier illisible')); } }
  };
  st.load = load;
  if (DESK) {
    const fill = L => { const s = $('#lbI'), old = s.value || localStorage.getItem('resell-prn-sel') || '', d = L.find(p => p.nom === old) || L.find(p => p.dpi === 203) || L.find(p => p.defaut) || L[0]; s.innerHTML = L.length ? L.map(p => `<option${p === d ? ' selected' : ''}>${esc(p.nom)}</option>`).join('') : '<option value="">Recherche des imprimantes…</option>'; draw(); };
    fill(prs);
    labApi('/imprimantes').then(j => { localStorage.setItem('resell-prn', JSON.stringify(j.imprimantes)); if (!live()) return; if (j.imprimantes.length) fill(j.imprimantes); else { $('#lbI').innerHTML = '<option value="">Aucune imprimante</option>'; draw(); } }).catch(() => {});
    $('#lbI').onchange = () => { localStorage.setItem('resell-prn-sel', $('#lbI').value); draw(); };
  }
  /* un doigt ou la souris : déplacer ; deux doigts : zoomer */
  const pts = new Map(), mid = () => { const L = [...pts.values()], n = L.length; return { x: L.reduce((a, p) => a + p.x, 0) / n, y: L.reduce((a, p) => a + p.y, 0) / n, d: n > 1 ? Math.hypot(L[0].x - L[1].x, L[0].y - L[1].y) : 0 }; };
  cv.onpointerdown = e => { if (!st.v || pts.size > 1) return; try { cv.setPointerCapture(e.pointerId); } catch (x) {} pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); };
  cv.onpointermove = e => {
    if (!pts.has(e.pointerId) || !st.v) return;
    const a = mid(); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); const b = mid(), g = G(), q = cv.getBoundingClientRect();
    st.v.x += (b.x - a.x) / g.p; st.v.y += (b.y - a.y) / g.p;
    if (a.d > 10 && b.d > 10) zoom(b.d / a.d, (b.x - q.left - g.x) / g.p, (b.y - q.top - g.y) / g.p); else draw();
  };
  cv.onpointerup = cv.onpointercancel = e => pts.delete(e.pointerId);
  cv.addEventListener('wheel', e => { e.preventDefault(); const g = G(), q = cv.getBoundingClientRect(); zoom(Math.exp(-Math.max(-120, Math.min(120, e.deltaY)) / 900), (e.clientX - q.left - g.x) / g.p, (e.clientY - q.top - g.y) / g.p); }, { passive: false });
  dlg.querySelectorAll('[data-lb]').forEach(b => b.onclick = () => ({ rot: rotate, in: () => zoom(1.05), out: () => zoom(1 / 1.05), auto, open: () => $('#lbF').click() })[b.dataset.lb]());
  $('#lbO').onclick = () => { if (!st.busy) $('#lbF').click(); }; $('#lbF').onchange = e => { load(e.target.files[0]); e.target.value = ''; };
  $('#cx').onclick = () => dlg.close();
  if (!DESK) {
    const make = async () => { const v = st.v, key = JSON.stringify([st.pg, v]); if (st.out && st.out.key === key) return st.out.f; const b = await labPdf(st.doc.pages[st.pg], v); st.out = { key, f: new File([b], String(st.nom || 'bordereau').replace(/\.pdf$/i, '') + '-10x15.pdf', { type: 'application/pdf' }) }; return st.out.f; };
    const run = (b, act) => async () => { if (!st.v || st.busy) return; const t = b.textContent; st.busy = true; draw(); b.textContent = 'Préparation…'; try { await act(await make()); } catch (e) { if (e.name !== 'AbortError') toast(e.name === 'NotAllowedError' ? 'Bordereau prêt : appuie encore sur Partager' : 'Impossible : ' + e.message); } st.busy = false; if (live()) { b.textContent = t; draw(); } };
    const can = (() => { try { return navigator.canShare && navigator.canShare({ files: [new File(['x'], 'a.pdf', { type: 'application/pdf' })] }); } catch (e) { return false; } })();
    $('#lbGo').onclick = run($('#lbGo'), f => navigator.share({ files: [f] })); if (!can) $('#lbGo').style.display = 'none';
    $('#lbSv').onclick = run($('#lbSv'), f => { const a = document.createElement('a'), u = URL.createObjectURL(f); a.href = u; a.download = f.name; a.click(); setTimeout(() => URL.revokeObjectURL(u), 60000); toast('Bordereau enregistré dans Téléchargements'); });
  } else $('#lbGo').onclick = async () => {
    const v = st.v; if (!v || st.busy) return; st.busy = true; draw(); $('#lbGo').textContent = 'Impression…';
    try { await labApi('/bordereau/imprimer', JSON.stringify({ id: st.doc.id, page: st.pg, rot: v.rot, s: v.s, x: v.x, y: v.y, imprimante: $('#lbI').value, copies: +$('#lbN').value || 1 })); toast('🖨️ Bordereau envoyé à l’imprimante'); }
    catch (e) { toast('Impression impossible : ' + e.message); }
    st.busy = false; if (live()) { $('#lbGo').textContent = 'Imprimer'; draw(); }
  };
  const ro = new ResizeObserver(draw); ro.observe(box); const end = () => { if (live()) return; dlg.removeEventListener('close', end); ro.disconnect(); if (LAB === st) LAB = null; }; dlg.addEventListener('close', end);
  draw(); if (file) load(file); else if (!DESK) pdfJs().catch(() => {});
}
/* un PDF glissé n'importe où dans Resell ouvre le cadre */
if (DESK) {
  const hasF = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  addEventListener('dragover', e => { if (hasF(e) && !e.defaultPrevented) { e.preventDefault(); if (LAB) $('#lbS').classList.add('on'); } });
  addEventListener('dragleave', e => { if (!e.relatedTarget && $('#lbS')) $('#lbS').classList.remove('on'); });
  addEventListener('drop', e => {
    if ($('#lbS')) $('#lbS').classList.remove('on');
    if (!hasF(e) || e.defaultPrevented) return; e.preventDefault();
    const f = [...e.dataTransfer.files].find(x => x.type === 'application/pdf' || /\.pdf$/i.test(x.name));
    if (!f) { if (LAB) toast('Ce fichier n’est pas un PDF'); return; }
    if (LAB) LAB.load(f); else if (!dlg.open || dlg.classList.contains('side')) labelPrint(f);
  });
}
