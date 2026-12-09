// Service worker: caches the app and its libraries so it opens and reads barcodes/prices offline.
// Raise APP_VERSION in version.js whenever you change any file, so phones pick up the update.
var window = self;                                    // config.js sets window.APP_CONFIG (the API link, for the sends below)
importScripts('version.js', 'config.js');             // self.APP_VERSION: one place for the app and this cache
var VERSION = 'ps-v' + self.APP_VERSION;
// The earlier reader's worker, core and language files (about 12 MB) are not stored here: with READER 'paddle' the app
// never loads them. With READER 'tesseract' they are fetched when first needed (online only).
var ASSETS = [
  './', 'index.html', 'version.js', 'app.js', 'config.js', 'manifest.webmanifest',
  'layouts.json', 'icons/icon-192.png', 'icons/icon-512.png',
  'vendor/zxing.min.js', 'vendor/tesseract.min.js',
  'fields.js', 'vendor/paddle/paddle.bundle.mjs', 'vendor/paddle/ort-wasm-simd-threaded.mjs', 'vendor/paddle/ort-wasm-simd-threaded.wasm',
  'vendor/paddle/models/PP-OCRv6_small_det.ort', 'vendor/paddle/models/PP-OCRv6_small_rec.ort', 'vendor/paddle/models/ppocrv6_dict.txt',
  'vendor/paddle/models/arabic_PP-OCRv5_mobile_rec_infer.onnx', 'vendor/paddle/models/ppocrv5_arabic_dict.txt',
  'vendor/model/model.json', 'vendor/model/tag-parts-all91-2026-12-08.onnx'   // our model (config MODEL; file named in model.json)
];

self.addEventListener('install', function (e) {
  // cache: 'reload' = fetch from the server, not the browser's HTTP cache, so a new VERSION stores the published files
  e.waitUntil(caches.open(VERSION).then(function (c) {
    return c.addAll(ASSETS.map(function (u) { return new Request(u, { cache: 'reload' }); }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
  var url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // API calls go straight to the network

  // config.js and the page: network first (so URL changes apply), cache as fallback
  if (/\/(config\.js|index\.html)?$/.test(url.pathname)) {
    e.respondWith(fetch(e.request).then(function (r) {
      var copy = r.clone(); caches.open(VERSION).then(function (c) { c.put(e.request, copy); });
      return r;
    }).catch(function () { return caches.match(e.request, { ignoreSearch: true }); }));
    return;
  }
  // Everything else: cache first
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(function (hit) {
    return hit || fetch(e.request);
  }));
});

// Background Sync: the page registers 'send' when it is hidden (app.js bgSync); Chrome fires it when online, also after
// the page is frozen. The waiting entries are sent as the page sends them (app.js sync): oldest first, one per request,
// removed only on ok. A refused entry stays for the page, which shows it. The sends stop when the app is on screen again.
// A send that fails (no network) fails the event: Chrome tries again later. Chrome ends an event after a few minutes
// while this worker may go on sending, so after each entry sent the tag is registered again (the next event starts when
// this one ends), and an event that comes while the sends go on waits for them: one send at a time.
var sending = null;
self.addEventListener('sync', function (e) {
  if (e.tag !== 'send') return;
  if (!sending) sending = sendQueue().finally(function () { sending = null; });
  e.waitUntil(sending);
});
function sendQueue() {
  return openQueue().then(function (db) {
    return waitingEntries(db).then(function (items) {
      items.sort(function (a, b) { return a.capturedAt < b.capturedAt ? -1 : 1; });
      return items.reduce(function (p, ref) {
        return p.then(function (stop) {
          if (stop) return true;
          return pageShown().then(function (shown) {
            if (shown) return true;                       // the app is on screen: it sends the rest
            return oneSender(ref.id, function () {
              return qTx(db, 'readonly', function (s) { return s.get(ref.id); }).then(function (item) {
                if (!item) return;                        // sent meanwhile by the page
                return post({ action: 'submit', entry: item }).then(function (res) {
                  if (!res || !res.ok) return;
                  self.registration.sync.register('send').catch(function () {});   // refused with no open app: Chrome's retries only
                  return qTx(db, 'readwrite', function (s) { return s.delete(item.id); });
                });
              });
            });
          });
        });
      }, Promise.resolve(false));
    });
  });
}
function pageShown() {                                 // the app only: other sites on the same host do not count
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    return list.some(function (c) { return c.visibilityState === 'visible' && c.url.indexOf(self.registration.scope) === 0; });
  });
}
// One sender per entry, the page or this worker: an entry the page is sending is skipped (same lock name as app.js)
function oneSender(id, fn) {
  return navigator.locks ? navigator.locks.request('ps-send-' + id, { ifAvailable: true }, function (l) { return l ? fn() : null; }) : fn();
}
function post(payload) {                                // as app.js api()
  return fetch(self.APP_CONFIG.API_URL, {
    method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(payload), redirect: 'follow'
  }).then(function (r) { return r.json(); });
}
// The app's queue (app.js dbp, same name, version and store)
function openQueue() {
  return new Promise(function (res, rej) {
    var req = indexedDB.open('price-survey', 1);
    req.onupgradeneeded = function () { req.result.createObjectStore('queue', { keyPath: 'id' }); };
    req.onsuccess = function () { res(req.result); }; req.onerror = function () { rej(req.error); };
  });
}
function qTx(db, mode, fn) {
  return new Promise(function (res, rej) {
    var tx = db.transaction('queue', mode), r = fn(tx.objectStore('queue')), out;
    r.onsuccess = function () { out = r.result; };
    tx.oncomplete = function () { res(out); }; tx.onerror = function () { rej(tx.error); };
  });
}
// id and time of each entry not refused: one entry in memory at a time (a quick entry holds its full-size photo)
function waitingEntries(db) {
  return new Promise(function (res, rej) {
    var out = [], tx = db.transaction('queue', 'readonly'), r = tx.objectStore('queue').openCursor();
    r.onsuccess = function () { var c = r.result; if (!c) return; if (!c.value.rejected) out.push({ id: c.value.id, capturedAt: c.value.capturedAt }); c.continue(); };
    tx.oncomplete = function () { res(out); }; tx.onerror = function () { rej(tx.error); };
  });
}
