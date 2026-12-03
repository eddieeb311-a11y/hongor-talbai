'use strict';
const CACHE = 'hongor-v3';
const TILES = 'hongor-tiles-v1';
const TILE_HOSTS = ['server.arcgisonline.com', 'tile.openstreetmap.org'];
const SHELL = ['./', 'app.js', 'style.css', 'leaflet.js', 'leaflet.css', 'trace.geojson', 'local.js', 'points.json', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png'];
const ROOT = new URL('./', self.location).pathname;   // GitHub Pages: /<repo>/

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  // keep the old shell cache too: it still holds CAD tiles and crops fetched earlier
  e.waitUntil(self.clients.claim());
});

// With Tailscale up but no signal, requests do not fail — they hang. Never wait on the network forever.
const withTimeout = (p, ms) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('timeout')), ms);
  p.then((v) => { clearTimeout(t); res(v); }, (err) => { clearTimeout(t); rej(err); });
});
const anyCacheMatch = async (key) => {
  for (const name of await caches.keys()) {
    const hit = await (await caches.open(name)).match(key);
    if (hit) return hit;
  }
  return undefined;
};

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (TILE_HOSTS.includes(url.hostname)) {
    // Map tiles: cache first, so streets seen once still show with no signal.
    e.respondWith(caches.open(TILES).then((c) => c.match(e.request).then((hit) => hit || withTimeout(fetch(e.request), 8000).then((r) => {
      if (r.ok) c.put(e.request, r.clone());
      return r;
    }).catch(() => Response.error()))));
    return;
  }
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  // CAD tiles and DWG crops never change within a version: cache first
  if (url.pathname.startsWith(ROOT + 'cad/') || url.pathname.startsWith(ROOT + 'crops/')) {
    const key = url.pathname + url.search;
    e.respondWith((async () => {
      const hit = (await anyCacheMatch(key)) || (await anyCacheMatch(url.pathname));
      if (hit) return hit;
      try {
        const r = await withTimeout(fetch(e.request), 10000);
        if (r.ok) (await caches.open(CACHE)).put(key, r.clone());
        return r;
      } catch (err) { return Response.error(); }
    })());
    return;
  }
  // App shell: network first so a fixed app reaches the phone at once, but give up after 3 s and use the copy
  const key = e.request.mode === 'navigate' ? ROOT : url.pathname;
  e.respondWith((async () => {
    const cached = await anyCacheMatch(key);
    try {
      const r = await withTimeout(fetch(e.request), cached ? 3000 : 15000);
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); }
      return r;
    } catch (err) {
      return cached || Response.error();
    }
  })());
});
