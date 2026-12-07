// Service worker: caches the app and its libraries so it opens and reads barcodes/prices offline.
// Raise APP_VERSION in version.js whenever you change any file, so phones pick up the update.
importScripts('version.js');                          // self.APP_VERSION: one place for the app and this cache
var VERSION = 'ps-v' + self.APP_VERSION;
// The earlier reader's worker, core and language files (about 12 MB) are not stored here: with READER 'paddle' the app
// never loads them. With READER 'tesseract' they are fetched when first needed (online only).
var ASSETS = [
  './', 'index.html', 'version.js', 'app.js', 'config.js', 'manifest.webmanifest',
  'layouts.json', 'icons/icon-192.png', 'icons/icon-512.png',
  'vendor/zxing.min.js', 'vendor/tesseract.min.js',
  'fields.js', 'vendor/paddle/paddle.bundle.mjs', 'vendor/paddle/ort-wasm-simd-threaded.mjs', 'vendor/paddle/ort-wasm-simd-threaded.wasm',
  'vendor/paddle/models/PP-OCRv6_small_det.ort', 'vendor/paddle/models/PP-OCRv6_small_rec.ort', 'vendor/paddle/models/ppocrv6_dict.txt',
  'vendor/paddle/models/arabic_PP-OCRv5_mobile_rec_infer.onnx', 'vendor/paddle/models/ppocrv5_arabic_dict.txt'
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
