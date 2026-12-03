'use strict';
/* Талбайн шалгалт v2: нэг цэг = нэг дэлгэц. Зураг авна → ✓ Зөв эсвэл ✗ Зөрүү.
   Өгөгдөл утсанд (IndexedDB) түрүүлж хадгалагдаад, сүлжээ орохоор сервер рүү явна. */
const CYCLE = ['', 'З', 'Х', 'Б'];
const VNAME = { 'Т': 'Тохирсон', 'З': 'Зөрсөн', 'Х': 'Хийгдээгүй', 'Б': 'Боломжгүй' };
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  kids.flat().forEach((k) => k != null && e.append(k));
  return e;
};
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, '0')).join('');

let DATA = null;
let SERVER = { latest: {}, photos: {} };
let syncing = false;
let lastError = '';
let renderSeq = 0;
let GPS = null;

/* ---------- IndexedDB ---------- */
let dbp = null;
function db() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('talbai', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('drafts', { keyPath: 'point' });
        r.result.createObjectStore('queue', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
    t.onerror = t.onabort = () => rej(t.error);
  });
}
const getDraft = (p) => tx('drafts', 'readonly', (s) => s.get(p));
const putDraft = (d) => tx('drafts', 'readwrite', (s) => s.put(d));
const allDrafts = () => tx('drafts', 'readonly', (s) => s.getAll());
const queueAll = () => tx('queue', 'readonly', (s) => s.getAll());
const queuePut = (i) => tx('queue', 'readwrite', (s) => s.put(i));
const queueDel = (id) => tx('queue', 'readwrite', (s) => s.delete(id));

/* ---------- API ---------- */
// Inside the Android app v2+ there is no server: the app itself stores everything on the phone (TalbaiApp.local()).
const LOCAL = (() => { try { return !!(window.TalbaiApp && window.TalbaiApp.local && window.TalbaiApp.local()); } catch (e) { return false; } })();
const PWA = !!(window.TalbaiApp && window.TalbaiApp.pwa);   // iPhone: IndexedDB, сервергүй (local.js)
const token = () => localStorage.getItem('token') || (LOCAL ? 'local' : '');
const b64 = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1] || '');
  r.onerror = () => rej(r.error);
  r.readAsDataURL(blob);
});
async function localApi(path, opts) {
  const A = window.TalbaiApp;
  const u = new URL(path, location.href);
  let code = 200, body;
  if (u.pathname === '/api/points') body = await A.points();
  else if (u.pathname === '/api/status') body = await A.status();
  else if (u.pathname === '/api/record') body = await A.saveRecord(opts.body);
  else if (u.pathname === '/api/photo') {
    const q = u.searchParams;
    body = PWA ? await A.savePhoto(q.get('id'), q.get('point'), q.get('slot'), opts.body.type || 'image/jpeg', opts.body)
      : A.savePhoto(q.get('id'), q.get('point'), q.get('slot'), opts.body.type || 'image/jpeg', await b64(opts.body));
  } else { code = 404; body = '{"error":"not found"}'; }
  if (body && body.startsWith('{"error"')) code = 400;
  return new Response(body, { status: code, headers: { 'Content-Type': 'application/json' } });
}
async function api(path, opts = {}) {
  if (LOCAL && path.startsWith('/api/')) return localApi(path, opts);
  // With no signal but Tailscale up, a request hangs instead of failing: always give up after a while.
  const ms = opts.method === 'POST' ? (opts.body instanceof Blob ? 120000 : 20000) : 8000;
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  let r;
  try {
    r = await fetch(path, { ...opts, signal: ac.signal, headers: { ...(opts.headers || {}), 'X-Token': token() } });
  } finally { clearTimeout(t); }
  if (r.status === 401) { const e = new Error('token'); e.auth = true; throw e; }
  return r;
}

/* ---------- Sync ---------- */
async function updateSync() {
  const q = await queueAll();
  const failed = q.filter((i) => i.failed).length;
  const n = q.length - failed;
  const b = $('sync');
  b.classList.toggle('off', lastError === 'сүлжээ');
  if (lastError === 'token') b.textContent = '⚠ Код';
  else if (failed) b.textContent = `⚠ ${failed} татгалзсан`;
  else if (n) b.textContent = `${syncing ? '⟳' : '⏳'} ${n}`;
  else if (LOCAL) b.textContent = '💾 Гаргах';
  else if (lastError === 'сүлжээ') b.textContent = '○ Сүлжээгүй';
  else b.textContent = '✓ Илгээсэн';
}
async function syncNow() {
  if (syncing) return;
  syncing = true;
  await updateSync();
  try {
    const items = (await queueAll()).filter((i) => !i.failed).sort((a, b) => a.t - b.t);
    for (const it of items) {
      let r;
      if (it.kind === 'record') {
        r = await api('/api/record', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(it.body) });
      } else {
        const q = new URLSearchParams({ id: it.id, point: it.point, slot: it.slot });
        r = await api(`/api/photo?${q}`, { method: 'POST', headers: { 'Content-Type': it.blob.type || 'image/jpeg' }, body: it.blob });
      }
      if (r.ok) {
        await queueDel(it.id);
      } else if (r.status >= 400 && r.status < 500) {
        // The server will never accept it: keep it on the phone, stop retrying, and say so once.
        it.failed = r.status;
        await queuePut(it);
        toast(`${it.point}: сервер татгалзав (${r.status}). Утсанд хадгалагдсан.`);
      } else {
        throw new Error(String(r.status));
      }
      await updateSync();
    }
    const st = await api('/api/status');
    if (st.ok) SERVER = await st.json();
    lastError = '';
    if (location.hash === '#/list') render();
    else if (MAP) { await refreshStates(); drawMarkers(); paintNear(); }
  } catch (e) {
    lastError = e.auth ? 'token' : 'сүлжээ';
  } finally {
    syncing = false;
    await updateSync();
  }
}

/* ---------- Helpers ---------- */
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast.h);
  toast.h = setTimeout(() => t.classList.add('hidden'), 3500);
}
function distanceM(a, b, c, d) {
  const R = 6371000, r = Math.PI / 180;
  const x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
const fmtDist = (d) => (d > 999 ? `${(d / 1000).toFixed(1)} км` : `${d} м`);
const distTo = (p) => (GPS && p.lat ? Math.round(distanceM(GPS.lat, GPS.lon, p.lat, p.lon)) : null);
function watchGps() {
  if (!navigator.geolocation) return;
  navigator.geolocation.watchPosition(
    (p) => { GPS = { lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.round(p.coords.accuracy) }; showDist(); onMapGps(); },
    () => {}, { enableHighAccuracy: true, maximumAge: 15000 });
}
async function thumbnail(file) {
  try {
    const bmp = await createImageBitmap(file);
    const s = 160 / Math.max(bmp.width, bmp.height);
    const c = el('canvas', { width: Math.round(bmp.width * s), height: Math.round(bmp.height * s) });
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.6);
  } catch (e) { return ''; } // e.g. HEIC the browser cannot decode; the original still uploads
}
const byId = (id) => DATA.points.find((p) => p.id === id);
const checksOf = (p) => DATA.checks[p.kind];
const isPole = (p) => ['cctv', 'red', 'speed', 'tshon'].includes(p.kind);
const KIND = { tshon: 'Тэмдэгтийн шон', cctv: 'CCTV 15 м', red: 'Улаан гэрэл', speed: 'Хурдны', nij: 'Ниж худаг', sh: 'ТБУХ-1 худаг', shm: 'Шинэ худаг · муфт', ex: 'P-C худаг', exm: 'Муфттай худаг', leg: 'Трасс' };
const isEx = (p) => p.kind === 'ex' || p.kind === 'exm';

function stateOf(p, drafts) {
  const d = drafts[p.id];
  const checks = (d && d.saved && d.checks) || (SERVER.latest[p.id] && SERVER.latest[p.id].checks);
  if (!checks || !Object.keys(checks).length) return ['', 'Шалгаагүй']; // an empty save from the old app is not a check
  const vals = Object.values(checks);
  if (vals.includes('Х') && vals.every((v) => v === 'Х')) return ['bad', 'Байхгүй'];
  if (vals.some((v) => v === 'З' || v === 'Х')) return ['bad', 'Зөрүүтэй'];
  return ['done', 'Зөв'];
}

/* Next point: the pole's own well first, then the nearest unchecked point, else route order. */
async function nextPoint(fromId) {
  const drafts = Object.fromEntries((await allDrafts()).map((d) => [d.point, d]));
  const open = (p) => !stateOf(p, drafts)[0];
  const from = fromId && byId(fromId);
  if (from && from.well && byId(from.well) && open(byId(from.well))) return from.well;
  const todo = DATA.points.filter(open);
  if (!todo.length) return null;
  const located = GPS ? todo.filter((p) => p.lat) : [];
  if (located.length) return located.sort((a, b) => distTo(a) - distTo(b) || isPole(b) - isPole(a))[0].id;
  const i = from ? DATA.points.indexOf(from) : -1;
  return (DATA.points.slice(i + 1).find(open) || todo[0]).id;
}

/* ---------- Header ---------- */
/* icon: what the top-left button shows; target: the hash it opens */
function setHeader(title, sub, icon, target) {
  $('title').textContent = title;
  $('sub').textContent = sub || '';
  $('back').textContent = icon || '';
  $('back').dataset.target = target || '';
  $('back').classList.toggle('hidden', !icon);
}
function showDist() {
  const e = $('dist');
  if (!e) return;
  const p = byId(e.dataset.id);
  const d = p && distTo(p);
  e.textContent = d == null ? (p && p.lat ? 'GPS…' : '') : `${fmtDist(d)} · ±${GPS.acc} м`;
  e.classList.toggle('hidden', !e.textContent);
}

/* ---------- DWG crop viewer: pinch to zoom, drag to pan, double tap to zoom ---------- */
function openCrop(p, url) {
  const img = el('img', { src: url, alt: p.id, draggable: false });
  const close = el('button', { className: 'zclose', type: 'button', textContent: '✕', ariaLabel: 'Хаах' });
  const z = el('div', { id: 'zoom', className: 'pz' }, img, close,
    el('div', { className: 'pzcap', textContent: `${p.id} · ${p.drawing} · хойд зүг дээшээ · 120×160 м` }));
  close.addEventListener('click', () => z.remove());
  document.body.append(z);
  let s = 1, tx = 0, ty = 0, base = 1;
  const pts = new Map();
  let last = null, lastTap = 0;
  const apply = () => { img.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`; };
  const fit = () => {
    const w = img.naturalWidth || 1320, h = img.naturalHeight || 1760;
    base = Math.min(z.clientWidth / w, z.clientHeight / h);
    s = base * 1.8; tx = (z.clientWidth - w * s) / 2; ty = (z.clientHeight - h * s) / 2; apply(); // open zoomed on the point (image centre)
  };
  const zoomAt = (cx, cy, ns) => {
    ns = Math.min(Math.max(ns, base * 0.8), base * 8);
    tx = cx - (cx - tx) * (ns / s); ty = cy - (cy - ty) * (ns / s); s = ns; apply();
  };
  if (img.complete && img.naturalWidth) fit(); else img.addEventListener('load', fit);
  z.addEventListener('pointerdown', (e) => {
    if (e.target === close) return;
    z.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (pts.size === 1) {
      const now = Date.now();
      if (now - lastTap < 300) zoomAt(e.clientX, e.clientY, s > base * 1.5 ? base : s * 2.5);
      lastTap = now;
    }
    last = null;
  });
  z.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, [e.clientX, e.clientY]);
    const v = [...pts.values()];
    if (v.length === 1) {
      if (last && last.n === 1) { tx += v[0][0] - last.x; ty += v[0][1] - last.y; apply(); }
      last = { n: 1, x: v[0][0], y: v[0][1] };
    } else {
      const cx = (v[0][0] + v[1][0]) / 2, cy = (v[0][1] + v[1][1]) / 2, d = Math.hypot(v[0][0] - v[1][0], v[0][1] - v[1][1]);
      if (last && last.n === 2) { tx += cx - last.x; ty += cy - last.y; zoomAt(cx, cy, s * (d / last.d)); }
      last = { n: 2, x: cx, y: cy, d };
    }
  });
  const up = (e) => { pts.delete(e.pointerId); last = null; };
  z.addEventListener('pointerup', up);
  z.addEventListener('pointercancel', up);
  z.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(e.clientX, e.clientY, s * (e.deltaY < 0 ? 1.2 : 1 / 1.2)); }, { passive: false });
}

/* ---------- Scanned drawing page (secondary, full screen) ---------- */
function openZoom(p) {
  const img = el('img', { src: `/plans/p${p.plan.p}.jpg`, alt: p.drawing, draggable: false });
  const wrap = el('div', { className: 'zwrap' }, img);
  const close = el('button', { className: 'zclose', type: 'button', textContent: '✕', ariaLabel: 'Хаах' });
  const z = el('div', { id: 'zoom' }, wrap, close);
  if (p.plan.x != null) wrap.append(el('span', { className: 'zring' }));
  close.addEventListener('click', () => z.remove());
  document.body.append(z);
  const go = () => {
    const w = img.naturalWidth;
    img.style.width = `${w}px`;
    const ring = wrap.querySelector('.zring');
    if (ring) {
      ring.style.left = `${p.plan.x * w}px`;
      ring.style.top = `${p.plan.y * img.naturalHeight}px`;
      z.scrollTo(p.plan.x * w - z.clientWidth / 2, p.plan.y * img.naturalHeight - z.clientHeight / 2);
    }
  };
  if (img.complete && img.naturalWidth) go(); else img.addEventListener('load', go);
}

/* ---------- Map: built once, stays behind every view ---------- */
const CROP_VER = '3'; // bump when the DWG crops are re-rendered, so phones fetch the new ones
const NEAR_M = 60;
const LABEL_ZOOM = 18;
const TILES = {
  sat: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', 'Esri'],
  osm: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png', '© OpenStreetMap'],
  cad: ['/cad/{z}/{x}/{y}.png', 'Ажлын зураг (DWG)'],
};
const TILE_NAMES = [['sat', 'Дагуул'], ['cad', 'CAD'], ['osm', 'Схем']];
const DOT = { '': '#9ca3af', done: '#16a34a', bad: '#dc2626' };
let EXW = null, CABLE_TIPS = null, TRACE_LINES = null, MAP = null, ME = null, MEACC = null, TRACE = null, MARKS = null, LABELS = null, FOCUS = null, BASE = null;
let STATES = {}, follow = true, lastNear = '', tileMode = 'sat';
const store = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } return null; };

async function loadTrace() {
  if (!TRACE) { try { const r = await fetch('/trace.geojson'); if (r.ok) TRACE = await r.json(); } catch (e) { /* offline, not cached yet */ } }
  return TRACE;
}
function bearing(a, b, c, d) {
  const r = Math.PI / 180, y = Math.sin((d - b) * r) * Math.cos(c * r);
  const x = Math.cos(a * r) * Math.sin(c * r) - Math.sin(a * r) * Math.cos(c * r) * Math.cos((d - b) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}
async function refreshStates() {
  const drafts = Object.fromEntries((await allDrafts()).map((d) => [d.point, d]));
  STATES = Object.fromEntries(DATA.points.map((p) => [p.id, stateOf(p, drafts)[0]]));
  return drafts;
}
const SHAPE = { tshon: 'pole', cctv: 'pole', red: 'pole', speed: 'pole', nij: 'nij', sh: 'sh', shm: 'sh', ex: 'ex', exm: 'ex' };
function markerIcon(p) {
  const shape = SHAPE[p.kind] || 'nij';
  const num = p.id.split('-')[1];
  const st = STATES[p.id] || 'todo';
  // pole: big circle with its number · Ниж: small diamond · ШХ: square with its number
  const html = shape === 'nij' || shape === 'ex' ? '' : `<b>${num}</b>`;
  const size = shape === 'pole' ? 30 : shape === 'sh' ? 24 : shape === 'ex' ? 14 : 16;
  return L.divIcon({ className: `mk ${shape} ${st} ${p.kind}`, html, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
}
function drawMarkers() {
  if (!MAP) return;
  MARKS.clearLayers();
  if (EXW) EXW.clearLayers();
  for (const p of DATA.points.filter((q) => q.lat)) {
    const pole = isPole(p);
    const mk = L.marker([p.lat, p.lon], { icon: markerIcon(p), zIndexOffset: pole ? 1000 : p.kind === 'sh' ? 500 : 0, keyboard: false })
      .on('click', () => { location.hash = `#/p/${encodeURIComponent(p.id)}`; });
    mk.bindTooltip(p.id, { permanent: true, direction: 'right', offset: [pole ? 14 : 10, 0], className: pole ? 'mtip' : isEx(p) ? 'mtip small ex' : 'mtip small' });
    (isEx(p) && EXW ? EXW : MARKS).addLayer(mk);
  }
}
function syncZoomClass() {
  // well names only once zoomed in, or they bury the map
  if (MAP) $('map').classList.toggle('zoomin', MAP.getZoom() >= 18);
}
function syncLabels() {
  if (!MAP || !LABELS) return;
  const on = MAP.getZoom() >= LABEL_ZOOM && tileMode !== 'cad'; // the CAD tiles already carry these labels
  if (on && !MAP.hasLayer(LABELS)) LABELS.addTo(MAP);
  if (!on && MAP.hasLayer(LABELS)) LABELS.remove();
}
async function ensureMap() {
  if (MAP) return;
  const box = $('map');
  box.classList.remove('hidden');
  MAP = L.map(box, { zoomControl: false, maxZoom: 21 });
  // A valid view must exist before any vector layer is added, or Leaflet's renderer has no bounds.
  const located = DATA.points.filter((q) => q.lat);
  const all = L.latLngBounds(located.map((q) => [q.lat, q.lon]));
  MAP.setView(all.getCenter(), 14);
  const view = (store('mapView') || '').split(',').map(Number);
  if (GPS) MAP.setView([GPS.lat, GPS.lon], 17);
  else if (view.length === 3 && view.every(Number.isFinite)) MAP.setView([view[0], view[1]], view[2]);
  else MAP.fitBounds(all, { padding: [30, 30] });
  tileMode = store('tiles') || 'sat';
  setBase();
  const trace = await loadTrace();
  if (trace) {
    TRACE_LINES = L.geoJSON(trace, {
      filter: (f) => f.geometry.type === 'LineString' && f.properties.kind !== 'cable',
      style: (f) => (f.properties.kind === 'new' ? { color: '#ff3b30', weight: 3, opacity: 0.6, dashArray: '6 5' } : { color: '#38bdf8', weight: 3, opacity: 0.55 }),
      interactive: false,
    });
    if (tileMode !== 'cad') TRACE_LINES.addTo(MAP);
    // wide invisible copy of the ducts so a finger can hit them; works over every base map
    L.geoJSON(trace, {
      filter: (f) => f.geometry.type === 'LineString' && f.properties.kind !== 'cable',
      style: { color: '#000', weight: 24, opacity: 0 },
      onEachFeature: (f, layer) => layer.on('click', (e) => { L.DomEvent.stop(e); cableInfo(f, e.latlng, trace); }),
    }).addTo(MAP);
    // the fibre cables themselves, routed through the ducts: main by core count, camera branches green
    const cables = trace.features.filter((f) => f.properties.kind === 'cable');
    const cstyle = (f) => (f.properties.role === 'branch' ? { color: '#16a34a', weight: 4, opacity: 1 }
      : { color: f.properties.core >= 48 ? '#f59e0b' : '#a855f7', weight: 7, opacity: 1 });
    L.geoJSON({ type: 'FeatureCollection', features: cables }, { style: (f) => ({ color: '#fff', weight: cstyle(f).weight + 4, opacity: 0.9 }), interactive: false }).addTo(MAP);
    L.geoJSON({ type: 'FeatureCollection', features: cables }, { style: cstyle, interactive: false }).addTo(MAP);
    L.geoJSON({ type: 'FeatureCollection', features: cables }, {
      style: { color: '#000', weight: 26, opacity: 0 },
      onEachFeature: (f, layer) => layer.on('click', (e) => { L.DomEvent.stop(e); cableTap(f, e.latlng); }),
    }).addTo(MAP);
    CABLE_TIPS = L.layerGroup(cables.filter((f) => f.properties.role === 'main').map((f) => {
      const c = f.geometry.coordinates[Math.floor(f.geometry.coordinates.length / 2)];
      return L.marker([c[1], c[0]], { interactive: false, keyboard: false,
        icon: L.divIcon({ className: `ctag c${f.properties.core}`, html: '', iconSize: null }) })
        .on('add', function () { this.getElement().textContent = f.properties.cable; });
    }));
    MAP.on('zoomend', () => { const on = MAP.getZoom() >= 15; if (on && !MAP.hasLayer(CABLE_TIPS)) CABLE_TIPS.addTo(MAP); if (!on) CABLE_TIPS.remove(); });
    if (MAP.getZoom() >= 15) CABLE_TIPS.addTo(MAP);
    LABELS = L.layerGroup(trace.features.filter((f) => f.properties.kind === 'label').map((f) =>
      L.marker([f.geometry.coordinates[1], f.geometry.coordinates[0]], {
        interactive: false, keyboard: false,
        icon: L.divIcon({ className: `dlabel ${/^\d/.test(f.properties.t) ? 'duct' : 'well'}`, html: '', iconSize: null }),
      }).on('add', function () { this.getElement().textContent = f.properties.t; })));
  }
  if (trace) {
    EXW = L.layerGroup();
    const showEx = () => { const on = MAP.getZoom() >= 15; if (on && !MAP.hasLayer(EXW)) EXW.addTo(MAP); if (!on && MAP.hasLayer(EXW)) EXW.remove(); };
    MAP.on('zoomend', showEx);
    showEx();
  }
  MARKS = L.layerGroup().addTo(MAP);
  drawMarkers();
  MAP.on('zoomend', () => { syncLabels(); syncZoomClass(); });
  syncZoomClass();
  syncLabels();
  MAP.on('dragstart', () => { follow = false; paintTools(); });
  MAP.on('click', closeInfo);
  MAP.on('moveend', () => { const c = MAP.getCenter(); store('mapView', `${c.lat.toFixed(6)},${c.lng.toFixed(6)},${MAP.getZoom()}`); });
  onMapGps();
}
function setBase() {
  if (BASE) BASE.remove();
  const cad = tileMode === 'cad';
  // CAD tiles are drawn from the DWG for zoom 16-19 along the route; 512 px images shown at 256 stay sharp on the phone
  BASE = L.tileLayer(TILES[tileMode][0], cad
    ? { maxZoom: 21, minNativeZoom: 16, maxNativeZoom: 19, attribution: TILES.cad[1] }
    : { maxZoom: 21, maxNativeZoom: 19, crossOrigin: true, attribution: TILES[tileMode][1] }).addTo(MAP);
  BASE.bringToBack();
  $('map').classList.toggle('cadbg', cad);
  // the CAD tiles already draw the route; the vector copy on top would only double it
  if (TRACE_LINES) { if (cad) TRACE_LINES.remove(); else if (!MAP.hasLayer(TRACE_LINES)) TRACE_LINES.addTo(MAP); }
  syncLabels();
}
function paintTools() {
  const t = $('mtiles');
  if (t) t.textContent = Object.fromEntries(TILE_NAMES)[tileMode];
  const me = $('mme');
  if (me) me.classList.toggle('on', follow);
}
function mapTools() {
  const tiles = el('button', { id: 'mtiles', type: 'button', className: 'mbtn tiles' });
  tiles.addEventListener('click', () => {
    const order = TILE_NAMES.map((t) => t[0]);
    tileMode = order[(order.indexOf(tileMode) + 1) % order.length];
    store('tiles', tileMode); setBase(); paintTools();
  });
  const me = el('button', { id: 'mme', type: 'button', className: 'mbtn me', textContent: '◎', ariaLabel: 'Намайг дага' });
  me.addEventListener('click', () => {
    follow = true; paintTools();
    if (GPS) MAP.setView([GPS.lat, GPS.lon], Math.max(MAP.getZoom(), 17)); else toast('GPS хүлээж байна…');
  });
  setTimeout(paintTools);
  return el('div', { className: 'mtools' }, tiles, me);
}
function focusPoint(p, sheetPx) {
  if (FOCUS) { FOCUS.remove(); FOCUS = null; }
  if (!MAP || !p || !p.lat) return;
  FOCUS = L.circleMarker([p.lat, p.lon], { radius: 22, color: '#facc15', weight: 4, fill: false, interactive: false }).addTo(MAP);
  follow = false;
  // centre the point in the strip of map left above the sheet
  const z = Math.max(MAP.getZoom(), 19);
  const pt = MAP.project([p.lat, p.lon], z).add([0, sheetPx / 2]);
  MAP.setView(MAP.unproject(pt, z), z, { animate: true });
}

function onMapGps() {
  if (!MAP || !GPS) return;
  const here = [GPS.lat, GPS.lon];
  if (!ME) {
    MEACC = L.circle(here, { radius: GPS.acc || 1, color: '#2563eb', weight: 1, fillOpacity: 0.12, interactive: false }).addTo(MAP);
    ME = L.circleMarker(here, { radius: 8, color: '#fff', weight: 3, fillColor: '#2563eb', fillOpacity: 1, interactive: false }).addTo(MAP);
  } else {
    ME.setLatLng(here);
    MEACC.setLatLng(here).setRadius(GPS.acc || 1);
  }
  if (follow) MAP.panTo(here, { animate: true });
  paintNear();
}
function paintNear() {
  const card = $('near');
  if (!card || !GPS) return;
  const todo = DATA.points.filter((p) => p.lat && !STATES[p.id] && p.kind !== 'ex').map((p) => ({ p, d: distTo(p) })).sort((a, b) => a.d - b.d || isPole(b.p) - isPole(a.p));
  if (!todo.length) { card.replaceChildren(el('b', { textContent: '✓ Бүх цэг шалгагдсан' })); card.className = 'near'; return; }
  const { p, d } = todo[0];
  const close = d <= NEAR_M;
  const arrow = el('span', { className: 'arrow', textContent: '↑' });
  arrow.style.transform = `rotate(${bearing(GPS.lat, GPS.lon, p.lat, p.lon)}deg)`;
  const also = todo.filter((x) => x.p !== p && x.d <= NEAR_M).map((x) => x.p.id);
  const open = el('button', { type: 'button', className: close ? 'ok' : 'go', textContent: close ? 'Шалгах' : 'Харах' });
  open.addEventListener('click', () => { location.hash = `#/p/${encodeURIComponent(p.id)}`; });
  card.replaceChildren(
    el('div', { className: 'ninfo' },
      el('small', { className: 'cap', textContent: close ? 'Ойрхон байна' : 'Хамгийн ойрын шалгаагүй' }),
      el('div', { className: 'nrow' }, el('b', { textContent: p.id }), el('span', { className: 'ndist' }, arrow, ` ${fmtDist(d)}`)),
      el('small', { textContent: `${KIND[p.kind]} · ${p.name}${also.length ? ` · бас ${also.join(', ')}` : ''}` })),
    open);
  card.className = close ? 'near close' : 'near';
  if (close && p.id !== lastNear && navigator.vibrate) navigator.vibrate([120, 60, 120]);
  lastNear = close ? p.id : '';
}

/* ---------- Tap on a cable: what runs here ---------- */
const mdist = (a, b) => distanceM(a.lat, a.lng, b.lat, b.lng);
function segDist(p, a, b) {
  // metres from p to segment a-b, on a local flat projection
  const k = Math.cos(p.lat * Math.PI / 180) * 111320, m = 110540;
  const ax = (a[1] - p.lng) * k, ay = (a[0] - p.lat) * m, bx = (b[1] - p.lng) * k, by = (b[0] - p.lat) * m;
  const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(ax + t * dx, ay + t * dy);
}
function ductText(t) {
  let m = t.match(/^(\d+)\s*\((\d+)\+(\d+)\)/);
  if (m) return `${m[1]} м суваг · ${m[2]} яндан${+m[3] ? ` + ${m[3]} нөөц` : ''}`;
  m = t.match(/^(\d+)\s*\((\d+)\)\s*(pvc|ган)?/i);
  if (m) return `${m[1]} м · ${m[2]} ${m[3] ? (m[3].toLowerCase() === 'pvc' ? 'PVC хоолой' : 'ган хоолой') : 'яндан'}`;
  m = t.match(/^(\d+)\s*\(([A-ZА-Я])\)/);
  if (m) return `${m[1]} м · (${m[2]})`;
  return '';
}
/* ---------- One info sheet for whatever was tapped: same order every time ----------
   1 icon + name + type · 2 the key line (from -> to, size) · 3 warning, folded · 4 related things as buttons · 5 small print */
const CABLE_CLS = (c) => (c.role === 'main' ? (c.core >= 48 ? 'c48' : 'c24') : 'cbr');
const cableTitle = (c) => (c.role === 'main' ? `${c.cable} · ${c.core} core` : `${c.cable} · core ${c.fibers}`);
const cableTo = (c) => (c.role === 'main' ? c.to.split(' (')[0] : (c.pole || c.to));
let HILITE = null;
function hilite(f) {
  if (HILITE) { HILITE.remove(); HILITE = null; }
  if (f && MAP) HILITE = L.geoJSON(f, { style: { color: '#facc15', weight: 16, opacity: 0.75 }, interactive: false }).addTo(MAP);
}
function closeInfo() {
  const s = $('info');
  if (s) s.remove();
  hilite(null);
  const n = $('near');
  if (n) n.classList.remove('hidden');
}
async function toHome() {
  if (location.hash.startsWith('#/p/') || location.hash === '#/list') {
    location.hash = '#/';
    await new Promise((r) => setTimeout(r, 450));
  }
}
/* Drag a sheet by its top: down far enough closes it, up makes it tall. The list inside still scrolls normally. */
function enableSwipe(sheet, onClose) {
  let y0 = null, dy = 0, fromTop = false;
  sheet.addEventListener('pointerdown', (e) => {
    const body = sheet.querySelector('.sbody');
    const inHead = e.target.closest('.grab, .ihead, .chips') || (body && body.scrollTop <= 0 && !e.target.closest('button, textarea, input, details, label'));
    if (!inHead || e.target.closest('.sx')) return;
    y0 = e.clientY; dy = 0; fromTop = true;
    sheet.style.transition = 'none';
  });
  sheet.addEventListener('pointermove', (e) => {
    if (y0 == null) return;
    dy = e.clientY - y0;
    if (Math.abs(dy) > 6 && fromTop) sheet.setPointerCapture(e.pointerId);
    if (dy > 0) sheet.style.transform = `translateY(${dy}px)`;
  });
  const end = () => {
    if (y0 == null) return;
    sheet.style.transition = '';
    sheet.style.transform = '';
    if (dy > 90) onClose();
    else if (dy < -50) sheet.classList.add('tall');
    y0 = null; fromTop = false;
  };
  sheet.addEventListener('pointerup', end);
  sheet.addEventListener('pointercancel', end);
}

function infoSheet(parts) {
  closeInfo();
  const x = el('button', { type: 'button', className: 'sx', textContent: '✕', ariaLabel: 'Хаах' });
  x.addEventListener('click', closeInfo);
  const sheet = el('div', { className: 'sheet info', id: 'info' }, el('div', { className: 'grab' }), x, el('div', { className: 'sbody' }, ...parts));
  sheet.querySelector('.grab').addEventListener('click', () => sheet.classList.toggle('tall'));
  enableSwipe(sheet, closeInfo);
  $('main').append(sheet);
  const n = $('near');
  if (n) n.classList.add('hidden');
}
const ihead = (cls, title, kind) => el('div', { className: 'ihead' }, el('i', { className: `ico ${cls}` }),
  el('div', {}, el('b', { textContent: title }), el('small', { textContent: kind })));
const ibig = (t) => el('p', { className: 'ibig', textContent: t });
const isub = (t) => el('p', { className: 'isub', textContent: t });
const iwarn = (t) => el('details', { className: 'warns' }, el('summary', { textContent: '⚠ Сануулга' }), el('p', { textContent: t }));
const isec = (title, items) => el('div', { className: 'isec' }, el('h4', { textContent: title }), el('div', { className: 'ichips' }, ...items));
const imeta = (...xs) => el('p', { className: 'imeta', textContent: xs.filter(Boolean).join(' · ') });
function wellChip(name) {
  const p = byId(name);
  const b = el('button', { type: 'button', className: `wchip ${p ? SHAPE[p.kind] || 'nij' : 'ext'} ${p ? STATES[p.id] || 'todo' : ''}`, textContent: name });
  if (p) b.addEventListener('click', () => { location.hash = `#/p/${encodeURIComponent(p.id)}`; });
  else {
    const ex = TRACE && TRACE.features.find((f) => f.properties.kind === 'exwell' && f.properties.name === name);
    if (ex) b.addEventListener('click', () => exWellInfo(ex)); else b.disabled = true;
  }
  return b;
}
function cableChip(f) {
  const c = f.properties;
  const b = el('button', { type: 'button', className: `cchip ${CABLE_CLS(c)}` }, el('i'),
    el('span', { textContent: `${c.role === 'main' ? 'Гол' : 'Салбар'} · ${c.cable} → ${cableTo(c)}` }));
  b.addEventListener('click', () => cableTap(f, null));
  return b;
}
const fromHere = (at) => (at && GPS ? `та эндээс ${fmtDist(Math.round(distanceM(GPS.lat, GPS.lon, at.lat, at.lng)))}` : '');

async function exWellInfo(f) {
  await toHome();
  const name = f.properties.name;
  const at = L.latLng(f.geometry.coordinates[1], f.geometry.coordinates[0]);
  const thru = TRACE.features.filter((q) => q.properties.kind === 'cable' && (q.properties.pass || []).includes(name));
  infoSheet([
    ihead('exwell', name, 'Одоо байгаа холбооны худаг'),
    thru.length ? isec(`Энэ худгаар явах кабель (${thru.length})`, thru.map(cableChip)) : isub('Манай шилэн кабель энэ худгаар явахгүй.'),
    imeta('Таг нээвэл кабелийн тоо, шошгыг үүнтэй тулга', f.properties.snapped ? '' : 'байрлал шошгоор ±10 м', fromHere(at)),
  ]);
  hilite(null);
  HILITE = L.circleMarker(at, { radius: 18, color: '#facc15', weight: 5, fill: false, interactive: false }).addTo(MAP);
  if (MAP.getZoom() < 17) MAP.setView(at, 17);
}

/* The wells a cable passes, top to bottom in the order you meet them, with metres from its start. */
function routeList(c) {
  const box = el('div', { className: 'route' }, el('h4', { textContent: `Замын дагуух худаг · ${c.pass.length}` }));
  const stops = c.pass.map((n, i) => [n, (c.pass_m || [])[i]]);
  if (c.pole && !c.pass.includes(c.pole)) stops.push([c.pole, c.total_m]);
  for (const [name, m] of stops) {
    const p = byId(name);
    const muft = p && (p.kind === 'exm' || p.kind === 'shm');
    const row = el('button', { type: 'button', className: `rrow ${p ? SHAPE[p.kind] || 'ex' : 'ex'} ${p ? STATES[p.id] || 'todo' : 'todo'}` },
      el('i'), el('span', { textContent: name + (muft ? ' · муфт' : '') }), el('small', { textContent: m != null ? `${m} м` : '' }));
    if (p) row.addEventListener('click', () => { location.hash = `#/p/${encodeURIComponent(p.id)}`; });
    else row.disabled = true;
    box.append(row);
  }
  return box;
}

async function cableTap(f, at) {
  await toHome();
  const c = f.properties;
  const main = c.role === 'main';
  const off = Math.abs(c.len - c.route_len) > Math.max(30, c.len * 0.25);
  const parts = [
    ihead(CABLE_CLS(c), cableTitle(c), main ? 'Гол шилэн кабель' : 'Камерын салбар кабель'),
    ibig(`${main ? c.frm.split(' (')[0] : c.frm.split(',')[0]} → ${main ? c.to : `${c.to}${c.pole ? ` (${c.pole})` : ''}`}`),
    isub(`Урт: хүснэгтэд ${c.len} м · трассаар ≈${c.route_len} м${off ? '  ⚠ зөрүүтэй' : ''}`),
  ];
  if (c.note) parts.push(iwarn(c.note));
  if (c.pass && c.pass.length) parts.push(routeList(c));
  parts.push(imeta(c.sheet, fromHere(at)));
  infoSheet(parts);
  hilite(f);
}

async function cableInfo(f, at, trace) {
  await toHome();
  const isNew = f.properties.kind === 'new';
  const label = trace.features.filter((q) => q.properties.kind === 'label' && /^\d/.test(q.properties.t))
    .map((q) => ({ t: q.properties.t, d: mdist(at, L.latLng(q.geometry.coordinates[1], q.geometry.coordinates[0])) }))
    .sort((a, b) => a.d - b.d)[0];
  const lab = label && label.d < 35 ? label.t : '';
  const near4 = (q) => {
    const co = q.geometry.coordinates;
    for (let i = 0; i < co.length - 1; i++) if (segDist(at, [co[i][1], co[i][0]], [co[i + 1][1], co[i + 1][0]]) < 4) return true;
    return false;
  };
  const thru = trace.features.filter((q) => q.properties.kind === 'cable' && near4(q));
  const parts = [
    ihead(isNew ? 'new' : 'duct', lab ? `Суваг ${lab}` : (isNew ? 'Шинэ суваг' : 'Суваг'), isNew ? 'Шинээр тавих суваг / салбар' : 'Одоо байгаа холбооны суваг'),
  ];
  if (lab && ductText(lab)) parts.push(ibig(ductText(lab)));
  parts.push(thru.length ? isec(`Энэ сувгаар явах кабель (${thru.length})`, thru.map(cableChip)) : isub('Энэ хэсгээр манай шилэн кабель явахгүй.'));
  parts.push(imeta(fromHere(at)));
  infoSheet(parts);
  hilite(f);
}

/* ---------- Views ---------- */
function layout(mode) {
  // home: map + floating card · sheet: map above, sheet below · page: full page over the map
  document.body.dataset.view = mode;
  // an older cached index.html has no map box; make one rather than stop on a blank screen
  if (!$('map')) document.body.insertBefore(el('div', { id: 'map', className: 'hidden' }), $('main'));
  $('map').classList.toggle('hidden', mode === 'page' || mode === 'login');
  if (MAP && mode !== 'page') setTimeout(() => MAP.invalidateSize(), 50);
  if (FOCUS && mode !== 'sheet') { FOCUS.remove(); FOCUS = null; }
}

async function renderHome() {
  layout('home');
  setHeader('Трасс', DATA.project, '☰', '#/list');
  const seq = ++renderSeq;
  await refreshStates();
  if (seq !== renderSeq) return;
  const legend = el('div', { className: 'mlegend' },
    el('span', {}, el('i', { className: 'lg pole' }), 'Шон'),
    el('span', {}, el('i', { className: 'lg sh' }), 'ШХ'),
    el('span', {}, el('i', { className: 'lg nij' }), 'Ниж'),
    el('span', {}, el('i', { className: 'lg ex' }), 'P-C худаг'),
    el('span', { className: 'lgst' }, el('i', { className: 'dot todo' }), 'шалгаагүй', el('i', { className: 'dot done' }), 'зөв', el('i', { className: 'dot bad' }), 'зөрүү'),
    el('span', { className: 'lgc' }, el('i', { className: 'ln c48' }), '48c', el('i', { className: 'ln c24' }), '24c', el('i', { className: 'ln cbr' }), 'салбар'),
    el('span', { className: 'lgc' }, el('i', { className: 'ln duct' }), 'суваг', el('i', { className: 'ln new' }), 'шинэ суваг'));
  // tap the legend to fold it to one small button; the choice is remembered
  legend.classList.toggle('min', store('legendMin') !== '0');
  legend.prepend(el('span', { className: 'lgmin', textContent: 'ⓘ Тайлбар' }));
  legend.addEventListener('click', () => { const m = !legend.classList.contains('min'); legend.classList.toggle('min', m); store('legendMin', m ? '1' : '0'); });
  const cnt = (kinds) => { const g = DATA.points.filter((q) => kinds.includes(q.kind)); return `${g.filter((q) => STATES[q.id]).length}/${g.length}`; };
  const prog = el('div', { className: 'mprog', textContent: `Шон ${cnt(['cctv', 'red', 'speed', 'tshon'])} · Худаг ${cnt(['nij', 'sh', 'shm'])}` });
  prog.addEventListener('click', () => { location.hash = '#/list'; });
  $('main').replaceChildren(mapTools(), legend, prog, el('div', { id: 'near', className: 'near' }, el('small', { className: 'cap', textContent: 'GPS хүлээж байна…' })));
  await ensureMap();
  drawMarkers();
  lastNear = '';
  paintNear();
}

async function renderList() {
  layout('page');
  setHeader('Бүх цэг', DATA.project, '🗺', '#/');
  window.scrollTo(0, 0);
  const seq = ++renderSeq;
  const drafts = await refreshStates();
  if (seq !== renderSeq) return;
  const count = (kinds) => {
    const g = DATA.points.filter((p) => kinds.includes(p.kind));
    return `${g.filter((p) => stateOf(p, drafts)[0]).length}/${g.length}`;
  };
  const m = $('main');
  m.replaceChildren(el('div', { className: 'progress' },
    el('div', {}, el('b', { textContent: count(['cctv', 'red', 'speed', 'tshon']) }), 'Шон'),
    el('div', {}, el('b', { textContent: count(['nij', 'sh', 'shm']) }), 'Худаг'),
    el('div', {}, el('b', { textContent: count(['ex', 'exm']) }), 'P-C'),
    el('div', {}, el('b', { textContent: count(['leg']) }), 'Трасс')));
  for (const stop of DATA.stops) {
    const pts = DATA.points.filter((p) => p.stop === stop.id);
    if (!pts.length) continue;
    const box = el('section', { className: 'stop' }, el('h2', { textContent: stop.name }));
    for (const p of pts) {
      const [cls, label] = stateOf(p, drafts);
      const d = distTo(p);
      const row = el('button', { className: 'row', type: 'button' },
        el('span', { className: `pip ${cls}` }),
        el('span', { className: 'main' }, el('b', { textContent: p.title }), el('small', { textContent: `${KIND[p.kind]} · ${p.name}` })),
        el('span', { className: 'rt' }, el('small', { className: `st ${cls}`, textContent: label }), d != null ? el('small', { textContent: fmtDist(d) }) : null));
      row.addEventListener('click', () => { location.hash = `#/p/${encodeURIComponent(p.id)}`; });
      box.append(row);
    }
    m.append(box);
  }
}

async function renderPoint(id) {
  const p = byId(id);
  if (!p) { location.hash = '#/list'; return; }
  layout(p.lat ? 'sheet' : 'page');
  setHeader(p.title, `${KIND[p.kind]} · ${p.name}`, '‹', '#/');
  const seq = ++renderSeq;
  const sv = SERVER.latest[id];
  const draft = (await getDraft(id)) || { point: id, checks: {}, note: sv ? sv.note : '', photos: [] };
  const drafts = await refreshStates();
  if (seq !== renderSeq) return;
  if (!Array.isArray(draft.photos)) draft.photos = Object.values(draft.photos || {});
  draft.flags = draft.flags || {};
  const persist = () => putDraft(draft);
  const [stCls, stLabel] = stateOf(p, drafts);

  const sheet = el('div', { className: 'sheet' });
  const body = el('div', { className: 'sbody' });
  sheet.append(el('div', { className: 'grab' }), body);

  // 1. Everything that is reference, not action, sits folded under «Дэлгэрэнгүй»
  const more = el('details', { className: 'more' }, el('summary', { textContent: 'Дэлгэрэнгүй ›' }));
  more.append(el('div', { className: 'chips' },
    el('span', { className: `chip-k ${p.kind}`, textContent: KIND[p.kind] }),
    stCls ? el('span', { className: `chip-s ${stCls}`, textContent: stLabel }) : null,
    el('span', { id: 'dist', className: 'chip-d hidden' }),
    p.well ? el('span', { className: 'chip-w', textContent: p.well }) : null));
  more.append(el('p', { className: 'expect', textContent: DATA.expect[p.kind] }));
  more.append(el('p', { className: 'pos', textContent: p.position }));
  // which fibre cables should be found here: in this well, or arriving at this pole
  const trace = await loadTrace();
  if (seq !== renderSeq) return;
  const here = (trace ? trace.features : []).filter((f) => f.properties.kind === 'cable'
    && (isPole(p) ? f.properties.pole === p.id : (f.properties.pass || []).includes(p.id)));
  const warns = [p.note, p.wellNote].filter(Boolean);
  if (warns.length) {
    more.querySelector('summary').textContent = `Дэлгэрэнгүй · ⚠ ${warns.length} сануулга ›`;
    more.append(el('details', { className: 'warns' },
      el('summary', { textContent: `⚠ ${warns.length} сануулга` }),
      ...warns.map((w) => el('p', { textContent: w }))));
  }
  if (here.length) {
    more.append(isec(isPole(p) ? 'Ирэх кабель' : `Энэ худгаар явах кабель (${here.length})`, here.map(cableChip)));
    if (!isPole(p)) more.append(el('p', { className: 'imeta', textContent: 'Таг нээвэл кабелийн тоо, шошгыг үүнтэй тулга.' }));
  }
  if (p.kind !== 'leg' && !isEx(p)) {
    // the plan around this point, drawn straight from the DWG (crisp, north up)
    const cropUrl = `/crops/${encodeURIComponent(p.id)}.jpg?v=${CROP_VER}`;
    const thumb = el('button', { type: 'button', className: 'cropthumb', ariaLabel: 'Ажлын зураг' },
      el('img', { src: cropUrl, alt: '', loading: 'lazy' }), el('span', { textContent: `📐 Ажлын зураг · ${p.drawing}` }));
    thumb.addEventListener('click', () => openCrop(p, cropUrl));
    more.append(thumb);
  }

  // 2. Photos: a camera tile then the shots taken
  const slots = DATA.slots[p.slots].map((s) => s[0]);
  const serverShots = Object.keys(SERVER.photos[id] || {}).length;
  const strip = el('div', { className: 'strip' });
  const count = el('small');
  const input = el('input', { type: 'file', accept: 'image/*', capture: 'environment', className: 'cam-in', ariaLabel: 'Зураг авах' });
  const cam = el('label', { className: 'camtile' }, el('span', { className: 'ico', textContent: '📷' }), count, input);
  // tell the Android app which point this photo is for, so its gallery copy lands in DCIM/Talbai/<point>/
  input.addEventListener('click', () => { try { if (window.TalbaiApp) window.TalbaiApp.setPoint(id); } catch (e) { /* plain browser */ } });
  const paintPhotos = () => {
    const n = Math.max(draft.photos.length, serverShots);
    count.textContent = n ? `${n} зураг` : 'Зураг авах';
    strip.replaceChildren(cam, ...draft.photos.filter((x) => x.thumb).map((x) => el('img', { src: x.thumb, alt: '' })));
  };
  input.addEventListener('change', async () => {
    const file = input.files[0];
    if (!file) return;
    const used = new Set([...draft.photos.map((x) => x.slot), ...Object.keys(SERVER.photos[id] || {})]);
    const slot = slots.find((s) => !used.has(s)) || slots[0];
    const pid = uid();
    await queuePut({ id: pid, kind: 'photo', t: Date.now(), point: id, slot, blob: file });
    draft.photos.push({ id: pid, slot, thumb: await thumbnail(file) });
    await persist();
    input.value = '';
    paintPhotos();
    toast('Зураг хадгалагдлаа');
    syncNow();
  });
  paintPhotos();
  body.append(strip);

  // 3. Note (the keyboard 🎤 dictates)
  const note = el('textarea', { id: 'note', value: draft.note || '', maxLength: 2000, rows: 2, placeholder: 'Тэмдэглэл · 🎤 гараас хэлж бичүүлж болно' });
  note.addEventListener('input', () => { draft.note = note.value; persist(); });
  body.append(note);

  // 4. All items at once, each with ✓ / ✗ / ? — no "all OK" shortcut; save waits until every row has an answer.
  const items = checksOf(p);
  const prev = (sv && sv.checks) || {};
  draft.answers = draft.answers || Object.fromEntries(items.filter(([k]) => prev[k]).map(([k]) => [k, prev[k]]));
  const ANS = [['Т', '✓', 'Тохирсон'], ['З', '✗', 'Зөрсөн'], ['Б', '?', 'Харж болохгүй']];
  const title = el('h4');
  const list = el('div', { className: 'clist' }, title);
  const rows = {};
  const save = el('button', { type: 'button', className: 'save' });
  const paint = () => {
    const done = items.filter(([k]) => draft.answers[k]).length;
    title.textContent = `Шалгах зүйл · ${done}/${items.length}`;
    for (const [k] of items) {
      rows[k].querySelectorAll('button').forEach((b) => b.classList.toggle('on', draft.answers[k] === b.dataset.v));
      rows[k].dataset.v = draft.answers[k] || '';
    }
    const bad = items.filter(([k]) => draft.answers[k] === 'З' || draft.answers[k] === 'Х').length;
    save.disabled = done < items.length;
    save.textContent = done < items.length ? `Хадгалах · ${items.length - done} үлдсэн` : bad ? `Хадгалах · ${bad} зөрүүтэй` : 'Хадгалах · бүгд тохирсон';
    save.classList.toggle('warnbtn', !!bad && done === items.length);
  };
  for (const [k, label] of items) {
    // the mark row says which mark the drawing asks for, so it can be checked on the spot
    const row = el('div', { className: 'crow2' }, el('span', {}, label, k === 'mark' && p.mark ? el('small', { className: 'want', textContent: `Зураг: ${p.mark}` }) : null));
    for (const [v, sym, name] of ANS) {
      const b = el('button', { type: 'button', className: `a a${v}`, textContent: sym, ariaLabel: name, title: name });
      b.dataset.v = v;
      b.addEventListener('click', () => {
        draft.answers[k] = draft.answers[k] === v ? '' : v;   // tap again to clear
        if (!draft.answers[k]) delete draft.answers[k];
        paint();
        persist();
      });
      row.append(b);
    }
    rows[k] = row;
    list.append(row);
  }
  const absent = el('button', { type: 'button', className: 'qlink none', textContent: isPole(p) ? 'Шон огт байхгүй' : p.kind === 'leg' ? 'Ажил хийгдээгүй' : 'Худаг огт байхгүй' });
  absent.addEventListener('click', () => {
    if (!confirm(`${p.title}: бүх зүйлийг «Хийгдээгүй» гэж тэмдэглэх үү?`)) return;
    items.forEach(([k]) => { draft.answers[k] = 'Х'; });
    paint();
    persist();
    toast('Байхгүйг нотлох зураг аваад «Хадгалах» дарна уу.');
  });
  list.append(el('div', { className: 'qfoot' }, el('small', { className: 'imeta', textContent: '✓ тохирсон · ✗ зөрсөн · ? харж болохгүй' }), absent));
  body.insertBefore(list, body.querySelector('.strip'));
  body.append(more);

  // 5. Save: enabled once every row has an answer
  sheet.append(el('div', { className: 'acts' }, save));
  $('main').replaceChildren(sheet);
  $('dist').dataset.id = id;
  showDist();
  paint();

  sheet.querySelector('.grab').addEventListener('click', () => sheet.classList.toggle('tall'));
  enableSwipe(sheet, () => { location.hash = '#/'; });
  save.addEventListener('click', async () => {
    const checks = Object.fromEntries(items.map(([k]) => [k, draft.answers[k]]));
    const vals = Object.values(checks);
    const anyBad = vals.some((v) => v === 'З');
    const allAbsent = vals.every((v) => v === 'Х');
    if (anyBad && !draft.note && !confirm('Зөрүүтэй зүйл байна. Юу зөрснийг тэмдэглэлд бичээгүй байна. Тэгсээр хадгалах уу?')) return;
    if (!draft.photos.length && !serverShots && !confirm(allAbsent ? 'Байхгүйг нотлох зураг аваагүй байна. Тэгсээр хадгалах уу?' : 'Зураг аваагүй байна. Тэгсээр хадгалах уу?')) return;
    save.disabled = true;
    const rec = {
      id: uid(), point: id, checks, inputs: {}, note: draft.note || '',
      gps: GPS, dist_m: distTo(p), client_time: new Date().toISOString(),
    };
    await queuePut({ id: rec.id, kind: 'record', t: Date.now(), point: id, body: rec });
    draft.saved = true;
    draft.checks = checks;
    await persist();
    toast(`${p.title}: ${allAbsent ? 'байхгүй' : anyBad ? 'зөрүүтэй' : 'тохирсон'} гэж хадгаллаа`);
    syncNow();
    // A pole's own well is right there, so open it; otherwise back to the map, which suggests what is near.
    const w = p.well && byId(p.well);
    const after = await refreshStates();
    location.hash = w && !stateOf(w, after)[0] ? `#/p/${encodeURIComponent(w.id)}` : '#/';
  });

  if (p.lat) {
    await ensureMap();
    drawMarkers();
    requestAnimationFrame(() => focusPoint(p, sheet.offsetHeight));
  }
}

function renderLogin() {
  layout('login');
  setHeader('Нэвтрэх', '', '');
  const input = el('input', { type: 'password', placeholder: 'Нэвтрэх код', autocomplete: 'off', ariaLabel: 'Нэвтрэх код' });
  const b = el('button', { className: 'ok wide', type: 'button', textContent: 'Нэвтрэх' });
  b.addEventListener('click', () => { localStorage.setItem('token', input.value.trim()); boot(); });
  $('main').replaceChildren(el('div', { className: 'card login' }, el('p', { textContent: 'Компьютерийн config.json дахь кодыг оруулна уу.' }), input, b));
}

async function render() {
  const h = location.hash;
  if (h.startsWith('#/p/')) return renderPoint(decodeURIComponent(h.slice(4)));
  if (h === '#/list') return renderList();
  return renderHome();
}

/* ---------- Boot ---------- */
async function loadPoints() {
  // Open at once from the copy on the phone; refresh it in the background (no waiting when there is no signal).
  const have = localStorage.getItem('points');
  if (have) {
    api('/api/points').then(async (r) => { if (r.ok) localStorage.setItem('points', await r.text()); }).catch(() => {});
    return JSON.parse(have);
  }
  try {
    const r = await api('/api/points');
    if (r.ok) {
      const text = await r.text();
      localStorage.setItem('points', text);
      return JSON.parse(text);
    }
  } catch (e) {
    if (e.auth) throw e;
  }
  const cached = localStorage.getItem('points');
  return cached ? JSON.parse(cached) : null; // offline start works once the phone has loaded the list one time
}
async function prefetchPlans() {
  // Pull every drawing page once so the crops still show with no signal (the service worker keeps them).
  // DWG crops (~18 MB in all) are pulled once on Wi-Fi so they open with no signal; on mobile data each loads when opened.
  if (LOCAL && !PWA) return; // Android: every drawing is inside the app already
  if (navigator.connection && navigator.connection.type === 'cellular') return;
  if (store('cropsFetched') !== CROP_VER) {
    try {
      for (const p of DATA.points.filter((q) => q.kind !== 'leg' && !isEx(q))) await fetch(`/crops/${encodeURIComponent(p.id)}.jpg?v=${CROP_VER}`);
      store('cropsFetched', CROP_VER);
    } catch (e) { return; /* offline: try again next start */ }
  }
  // CAD tiles (~22 MB) too, once per version, so the drawing shows with no signal
  if (store('cadFetched') === CROP_VER) return;
  try {
    const r = await fetch('/cadtiles.json');
    if (!r.ok) return;
    const list = await r.json();
    let i = 0;
    const worker = async () => { while (i < list.length) { const t = list[i++]; await fetch(`/cad/${t}.png`); } };
    await Promise.all([worker(), worker(), worker(), worker()]);   // 4 at a time
    store('cadFetched', CROP_VER);
    toast('Ажлын зураг (CAD) бүхэлдээ утсанд хадгалагдлаа');
  } catch (e) { /* offline: try again next start */ }
}
async function boot() {
  const q = new URLSearchParams(location.search);
  if (q.get('t')) {
    localStorage.setItem('token', q.get('t'));
    history.replaceState(null, '', location.pathname + location.hash); // keep the code out of history and screenshots
  }
  if (!token()) return renderLogin();
  try {
    DATA = await loadPoints();
  } catch (e) {
    if (e.auth) { localStorage.removeItem('token'); toast('Нэвтрэх код буруу байна'); return renderLogin(); }
  }
  if (!DATA) {
    $('main').replaceChildren(el('div', { className: 'card' }, el('p', { textContent: 'Анх нээхэд сүлжээ хэрэгтэй. Компьютер асаалттай эсэхийг шалгаад дахин нээнэ үү.' })));
    return;
  }
  // the server's status comes with the first sync (below); do not hold the first screen for it
  watchGps();
  await render();
  syncNow();
  prefetchPlans();
}

// Show script errors on screen: in the field there is no console to read.
window.addEventListener('error', (e) => toast(`Алдаа: ${e.message} (${(e.filename || '').split('/').pop()}:${e.lineno})`));
window.addEventListener('unhandledrejection', (e) => toast(`Алдаа: ${(e.reason && (e.reason.stack || e.reason.message)) || e.reason}`.slice(0, 300)));
$('back').addEventListener('click', () => { location.hash = $('back').dataset.target || '#/'; });
$('sync').addEventListener('click', async () => {
  if (LOCAL) {
    await syncNow();
    if ((await queueAll()).some((i) => !i.failed)) return toast('Хадгалж дуусаагүй байна, дахин дарна уу');
    if (!confirm(PWA ? 'Бүх бүртгэл, зургийг нэг файл болгож гаргах уу? (Save to Files эсвэл Telegram)' : 'Бүх бүртгэл, зургийг нэг файл болгож Download хавтсанд хадгалах уу?')) return;
    toast('Файл бэлдэж байна…');
    setTimeout(async () => {
      const r = JSON.parse(await window.TalbaiApp.exportData());
      if (r.error) toast(`Гаргаж чадсангүй: ${r.error}`);
      else if (PWA) alert(`Гаргалаа: ${r.file}\n\n${r.records} бүртгэл, ${r.photos} зураг.\nЭнэ файлыг компьютерт хуулна уу.`);
      else alert(`Хадгаллаа:\nDownload/${r.file}\n\n${r.records} бүртгэл, ${r.photos} зураг.\nЭнэ файлыг компьютерт хуулна уу.`);
    }, 50);
    return;
  }
  syncNow();
  if (lastError === 'сүлжээ') toast('Сүлжээ алга. Мэдээлэл утсанд хадгалагдсан, сүлжээ орохоор явна.');
});
window.addEventListener('hashchange', () => { if (DATA) { document.getElementById('zoom')?.remove(); render(); } });
window.addEventListener('resize', () => MAP && MAP.invalidateSize());
window.addEventListener('online', syncNow);
setInterval(syncNow, 20000);
setInterval(showDist, 5000);
if (LOCAL && !PWA) {
  // the app serves its own files; an old service worker would only get in the way
  if (navigator.serviceWorker) navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister())).catch(() => {});
} else if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js');
if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
boot();
