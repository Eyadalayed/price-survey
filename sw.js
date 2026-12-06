// Service worker: caches the app and its libraries so it opens and reads barcodes/prices offline.
// Bump VERSION whenever you change any file, so phones pick up the update.
var VERSION = 'ps-v4.1';
var ASSETS = [
  './', 'index.html', 'app.js', 'config.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png',
  'vendor/zxing.min.js', 'vendor/tesseract.min.js', 'vendor/worker.min.js',
  'vendor/tess-core/tesseract-core-lstm.wasm.js', 'vendor/tess-core/tesseract-core-simd-lstm.wasm.js',
  'vendor/lang/eng.traineddata.gz', 'vendor/lang/ara.traineddata.gz'
];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(VERSION).then(function (c) { return c.addAll(ASSETS); }).then(function () { return self.skipWaiting(); }));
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
