'use strict';
/* iPhone (PWA) хадгалалт: Android аппын LocalStore.java-гийн оронд, хөтчийн IndexedDB дээр.
   Ижил API (window.TalbaiApp), ижил events.jsonl + талбай/<цэг>/<файл> бүтэцтэй zip гаргана,
   тиймээс компьютер дээр merge_export.py өөрчлөлтгүй уншина. Сервер огт хэрэггүй. */
(() => {
  const ID = /^[A-Za-z0-9-]{8,64}$/;
  const SLOT = /^[\p{L}\p{N}_-]{1,40}$/u;
  let points = null, pointsText = null, dbp = null;

  const now = () => {
    const d = new Date(), p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const err = (e) => JSON.stringify({ error: e });

  function db() {
    if (!dbp) dbp = new Promise((res, rej) => {
      const r = indexedDB.open('talbai_local', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('events', { keyPath: 'id' });   // бүртгэл, зургийн мэдээлэл
        r.result.createObjectStore('files', { keyPath: 'path' });  // зургийн эх файл (Blob)
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function run(stores, mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction(stores, mode);
      const out = fn(t);
      t.oncomplete = () => res(out && 'result' in out ? out.result : out);
      t.onerror = t.onabort = () => rej(t.error);
    });
  }
  const allEvents = async () => (await run(['events'], 'readonly', (t) => t.objectStore('events').getAll()))
    .sort((a, b) => a.seq - b.seq);
  const hasEvent = async (id) => !!(await run(['events'], 'readonly', (t) => t.objectStore('events').get(id)));

  async function loadPoints() {
    if (points) return;
    const r = await fetch('/points.json');
    pointsText = await r.text();
    points = {};
    for (const p of JSON.parse(pointsText).points) points[p.id] = p;
  }

  async function saveRecord(body) {
    await loadPoints();
    let r;
    try { r = JSON.parse(body); } catch (e) { return err('record'); }
    if (!ID.test(r.id || '')) return err('id');
    const p = points[r.point];
    if (!p) return err('point');
    if (await hasEvent(r.id)) return '{"ok":true,"new":false}';
    const ev = {
      id: r.id, type: 'record', point: p.id, stop: p.stop, checks: r.checks || {}, inputs: r.inputs || {},
      note: r.note || '', gps: r.gps ?? null, dist_m: r.dist_m ?? null,
      client_time: String(r.client_time || '').slice(0, 40), server_time: now(), seq: Date.now(),
    };
    await run(['events'], 'readwrite', (t) => t.objectStore('events').put(ev));
    return '{"ok":true,"new":true}';
  }

  async function savePhoto(id, pointId, slot, mime, blob) {
    await loadPoints();
    if (!ID.test(id || '')) return err('id');
    const p = points[pointId];
    if (!p) return err('point');
    if (!SLOT.test(slot || '')) return err('slot');
    const ext = mime === 'image/png' ? '.png' : mime === 'image/heic' ? '.heic' : mime === 'image/webp' ? '.webp' : '.jpg';
    const name = `${p.id}_${slot}_${id.slice(0, 12)}${ext}`;
    if (await hasEvent(id)) return JSON.stringify({ ok: true, new: false, file: name });
    if (!blob || !blob.size) return err('empty');
    const path = `талбай/${p.id}/${name}`;
    // iOS зургийн EXIF GPS-ийг хасдаг тул зураг авах агшны байрлалыг тусад нь хадгална
    const gps = window.__talbaiGps || null;
    const ev = { id, type: 'photo', point: p.id, slot, file: path, size: blob.size, gps, server_time: now(), seq: Date.now() };
    await run(['events', 'files'], 'readwrite', (t) => {
      t.objectStore('files').put({ path, blob });
      t.objectStore('events').put(ev);
    });
    return JSON.stringify({ ok: true, new: true, file: name });
  }

  async function status() {
    const latest = {}, photos = {};
    for (const ev of await allEvents()) {
      if (ev.type === 'record') {
        latest[ev.point] = { checks: ev.checks, inputs: ev.inputs, note: ev.note, server_time: ev.server_time, dist_m: ev.dist_m };
      } else {
        (photos[ev.point] = photos[ev.point] || {})[ev.slot] = true;
      }
    }
    return JSON.stringify({ latest, photos, csv_stale: false });
  }

  /* ---- zip (STORE, шахалтгүй: зураг аль хэдийн шахагдсан) ---- */
  const CRC = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  const crc32 = (u8) => { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  function makeZip(entries) {   // entries: [{name, data: Uint8Array}]
    const enc = new TextEncoder(), parts = [], central = [];
    let off = 0;
    for (const e of entries) {
      const nm = enc.encode(e.name), crc = crc32(e.data), sz = e.data.length;
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); // UTF-8 нэр
      h.setUint32(14, crc, true); h.setUint32(18, sz, true); h.setUint32(22, sz, true); h.setUint16(26, nm.length, true);
      parts.push(h, nm, e.data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
      c.setUint32(16, crc, true); c.setUint32(20, sz, true); c.setUint32(24, sz, true); c.setUint16(28, nm.length, true);
      c.setUint32(42, off, true);
      central.push(c, nm);
      off += 30 + nm.length + sz;
    }
    const csize = central.reduce((s, x) => s + x.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
    end.setUint32(12, csize, true); end.setUint32(16, off, true);
    return new Blob([...parts, ...central, end], { type: 'application/zip' });
  }

  async function exportData() {
    const evs = await allEvents();
    const enc = new TextEncoder();
    const lines = evs.map(({ seq, ...e }) => JSON.stringify(e)).join('\n') + (evs.length ? '\n' : '');
    const entries = [{ name: 'events.jsonl', data: enc.encode(lines) }];
    const files = await run(['files'], 'readonly', (t) => t.objectStore('files').getAll());
    for (const f of files) entries.push({ name: f.path, data: new Uint8Array(await f.blob.arrayBuffer()) });
    const d = new Date(), p = (n) => String(n).padStart(2, '0');
    const name = `talbai_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.zip`;
    const zip = new File([makeZip(entries)], name, { type: 'application/zip' });
    const recs = evs.filter((e) => e.type === 'record').length;
    const done = () => JSON.stringify({ file: name, records: recs, photos: evs.length - recs, captures: 0, size: zip.size });
    // iPhone: Share sheet → «Save to Files» / Telegram. Чадахгүй бол татаж авах холбоос.
    if (navigator.canShare && navigator.canShare({ files: [zip] })) {
      try { await navigator.share({ files: [zip], title: name }); return done(); }
      catch (e) { if (e.name === 'AbortError') return err('Цуцалсан'); /* товчноос хол болсон: доорх холбоосоор */ }
    }
    {
      const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(zip), download: name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    return done();
  }

  window.TalbaiApp = {
    pwa: true,
    local: () => true,
    setPoint: () => {},
    points: async () => { await loadPoints(); return pointsText; },
    status, saveRecord, savePhoto, exportData,
  };
  // Байршлыг үргэлж шинэчилж байна: зураг хадгалах агшинд хамгийн сүүлийнхийг бичнэ
  if (navigator.geolocation) navigator.geolocation.watchPosition((p) => {
    window.__talbaiGps = { lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.round(p.coords.accuracy), t: now() };
  }, () => {}, { enableHighAccuracy: true, maximumAge: 10000 });
})();
