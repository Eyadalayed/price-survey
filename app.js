/* Price Survey — client app
 * Flow: register -> shop (list or nearby OpenStreetMap suggestion) -> price-tag photo (OCR + barcode from tag)
 *       -> product barcode photo only if the tag had none -> piece/pack/carton + offer
 *       -> save to local queue (IndexedDB) -> upload to Apps Script when online.
 */
(function () {
  'use strict';

  var API = (window.APP_CONFIG && window.APP_CONFIG.API_URL) || '';
  var API_OK = /^https:\/\/script\.google\.com\/.+\/exec$/.test(API);

  // ---------- small helpers ----------
  var $ = function (id) { return document.getElementById(id); };
  var LS = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  };
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16);
    });
  }
  function toast(t) {
    var el = $('toast'); el.textContent = t; el.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(function () { el.classList.remove('show'); }, 2500);
  }
  function msg(id, text, cls) { var el = $(id); el.className = 'msg' + (cls ? ' ' + cls : ''); el.innerHTML = text || ''; }

  // Arabic-aware matching key (same rules as the server)
  function normalize(s) {
    return String(s)
      .replace(/[ً-ٰٟـ]/g, '')
      .replace(/[آأإٱ]/g, 'ا')
      .replace(/ة/g, 'ه')
      .replace(/[ىئ]/g, 'ي')
      .replace(/ؤ/g, 'و')
      .toLowerCase().replace(/\s+/g, ' ').trim();
  }
  // Convert Arabic-Indic / Persian digits and Arabic decimal mark to Western
  function westernDigits(s) {
    return String(s)
      .replace(/[٠-٩]/g, function (d) { return d.charCodeAt(0) - 0x0660; })
      .replace(/[۰-۹]/g, function (d) { return d.charCodeAt(0) - 0x06F0; })
      .replace(/[٫٬]/g, '.');
  }

  // ---------- API ----------
  function api(payload) {
    return fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // avoids CORS preflight
      body: JSON.stringify(payload),
      redirect: 'follow'
    }).then(function (r) { return r.json(); });
  }

  // ---------- IndexedDB queue ----------
  var dbp = new Promise(function (resolve, reject) {
    var req = indexedDB.open('price-survey', 1);
    req.onupgradeneeded = function () { req.result.createObjectStore('queue', { keyPath: 'id' }); };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error); };
  });
  function qTx(mode, fn, abortFails) {
    return dbp.then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction('queue', mode), st = tx.objectStore('queue'), out;
        var r = fn(st); if (r) r.onsuccess = function () { out = r.result; };
        tx.oncomplete = function () { res(out); }; tx.onerror = function () { rej(tx.error); };
        if (abortFails) tx.onabort = tx.onerror;   // quick mode: a write the phone aborts (e.g. storage full) fails too
      });
    });
  }
  var queue = {
    add: function (e) { return qTx('readwrite', function (s) { return s.put(e); }); },
    addQuick: function (e) { return qTx('readwrite', function (s) { return s.put(e); }, true); },   // never waits forever
    all: function () { return qTx('readonly', function (s) { return s.getAll(); }); },
    get: function (id) { return qTx('readonly', function (s) { return s.get(id); }); },
    // every entry in turn, one in memory at a time (a quick entry holds its full-size photo): fn keeps what it needs
    each: function (fn) { return qTx('readonly', function (s) { var r = s.openCursor(); r.onsuccess = function () { if (r.result) { fn(r.result.value); r.result.continue(); } }; }); },
    del: function (id) { return qTx('readwrite', function (s) { return s.delete(id); }); },
    count: function () { return qTx('readonly', function (s) { return s.count(); }); }
  };

  function refreshQueuePill() {
    queue.count().then(function (n) { $('queuePill').textContent = '⏳ ' + (n - rejected.length); });
  }
  function refreshNet() {
    var on = navigator.onLine;
    $('netPill').textContent = on ? 'متصل' : 'غير متصل';
    $('netPill').classList.toggle('off', !on);
  }

  // Validation errors returned by submit_ in Code.gs: resending the same entry can never succeed,
  // so the entry stops retrying and is shown to the collector. Any other failure is retried as before.
  var REJECT_MSG = {
    missing_id: 'رقم الإدخال مفقود',
    missing_collector: 'الاسم المسجل مفقود',
    missing_shop: 'المتجر غير محدد',
    missing_barcode: 'رقم الباركود مفقود',
    missing_price: 'لا يوجد سعر (حبة أو باكيت أو كرتون)',
    bad_offer_qty: 'كمية العرض يجب أن تكون 2 أو أكثر',
    offer_qty_needs_piece_price: 'كمية العرض تحتاج سعر الحبة',
    before_not_higher: 'السعر العادي للحبة يجب أن يكون أعلى من سعر العرض للحبة'
  };
  var rejected = [];   // queued entries the server refused; kept in memory so the ⏳ count needs no full read

  // Background Sync (Chrome): while the app is hidden, the service worker sends the waiting entries (sw.js 'sync'),
  // also after Chrome freezes the page. handed = set up, so this page starts no new send while hidden.
  var handed = false;
  function bgSync() {
    if (!navigator.serviceWorker || !navigator.serviceWorker.controller || !('SyncManager' in window)) return;
    navigator.serviceWorker.ready.then(function (r) { return r.sync.register('send'); })
      .then(function () { handed = true; }, function () { handed = false; });
  }
  // One sender per entry, this page or the service worker: an entry the other is sending is skipped here
  function oneSender(id, fn) {
    return navigator.locks ? navigator.locks.request('ps-send-' + id, { ifAvailable: true }, function (l) { return l ? fn() : null; }) : fn();
  }

  var syncing = false;
  function sync() {
    if (!document.hidden) handed = false;                    // shown: this page sends; hidden again: set up anew
    else if (API_OK) bgSync();
    if (syncing || !API_OK || !navigator.onLine) return Promise.resolve();
    syncing = true;
    var items = [];                                          // id and time only: each entry is read just before it is sent
    return queue.each(function (it) { if (!it.rejected) items.push({ id: it.id, capturedAt: it.capturedAt }); }).then(function () {
      items.sort(function (a, b) { return a.capturedAt < b.capturedAt ? -1 : 1; });
      var sent = 0, refused = 0;
      return items.reduce(function (p, ref) {
        return p.then(function () {
          if (document.hidden && handed) return;             // hidden: the service worker sends from here
          return oneSender(ref.id, function () {
            return queue.get(ref.id).then(function (item) {
              if (!item) return;                             // gone meanwhile (sent by the service worker or another open copy)
              return api({ action: 'submit', entry: item }).then(function (res) {
                if (res && res.ok) { sent++; return queue.del(item.id); }
                // a quick entry is refused only by a server not yet updated for quick mode: sent again later
                if (res && REJECT_MSG.hasOwnProperty(res.error) && item.mode !== 'quick') {
                  item.rejected = { error: res.error, at: new Date().toISOString() };
                  return queue.add(item).then(function () { refused++; rejected.push(item); });
                }
                console.warn('submit failed, will retry', res);
              });
            });
          });
        });
      }, Promise.resolve()).then(function () {
        if (sent) { toast('تم إرسال ' + sent + ' إدخال'); loadShops(); loadLayouts(); }
        if (refused) toast('⚠ رفض الخادم ' + refused + ' إدخال — راجع أعلى الصفحة');
      });
    }).catch(function (e) { console.warn('sync failed', e); })
      .then(function () { syncing = false; refreshQueuePill(); renderRejected(); });
  }

  function renderRejected() {
    var box = $('rejectedList'); box.innerHTML = '';
    $('rejectedBox').classList.toggle('hidden', !rejected.length);
    rejected.forEach(function (it) {
      var d = document.createElement('div'); d.className = 'rej';
      var prices = [['حبة', it.pricePiece], ['باكيت', it.pricePack], ['كرتون', it.priceCarton]]
        .filter(function (p) { return p[1] !== null && p[1] !== undefined; })
        .map(function (p) { return p[0] + ' ' + p[1]; }).join(' · ');
      var name = it.nameAr || it.nameEn;
      [it.shop + ' · ' + new Date(it.capturedAt).toLocaleString(),
       'الباركود: ' + it.barcode + (name ? ' · ' + name : ''),
       prices,
       'السبب: ' + REJECT_MSG[it.rejected.error]
      ].forEach(function (t) { if (t) { var l = document.createElement('div'); l.textContent = t; d.appendChild(l); } });
      var b = document.createElement('button'); b.className = 'btn alt'; b.textContent = 'حذف';
      b.onclick = function () {
        if (!confirm('حذف هذا الإدخال نهائياً؟')) return;
        queue.del(it.id).then(function () {
          rejected = rejected.filter(function (x) { return x.id !== it.id; });
          renderRejected(); refreshQueuePill();
        });
      };
      d.appendChild(b); box.appendChild(d);
    });
  }
  function loadRejected() {
    var found = [];                                          // only the refused entries are kept
    queue.each(function (it) { if (it.rejected) found.push(it); }).then(function () {
      rejected = found;
      renderRejected(); refreshQueuePill();
    });
  }

  // ---------- Registration ----------
  var deviceId = LS.get('deviceId', null) || (function () { var d = uuid(); LS.set('deviceId', d); return d; })();
  var collector = LS.get('collector', null);

  function showView() {
    $('regView').classList.toggle('hidden', !!collector);
    $('mainView').classList.toggle('hidden', !collector);
    $('whoLabel').textContent = collector ? ('👤 ' + collector) : '';
    if (collector) { startLocation(); if (READER === 'paddle') warmPaddle(); else { warmOcr(); warmNames(); } }
  }

  $('regBtn').addEventListener('click', function () {
    var name = $('regName').value.trim();
    if (!name) return msg('regMsg', 'اكتب اسمك أولاً', 'err');
    if (!navigator.onLine) return msg('regMsg', 'التسجيل يحتاج اتصالاً بالإنترنت', 'err');
    if (!API_OK) return msg('regMsg', 'رابط الخادم غير مضبوط', 'err');
    $('regBtn').disabled = true; msg('regMsg', '<span class="spin"></span> جارٍ التسجيل…');
    api({ action: 'register', name: name, deviceId: deviceId }).then(function (res) {
      if (!res.ok) throw new Error(res.error);
      collector = res.displayName; LS.set('collector', collector);
      msg('regMsg', '');
      toast('اسمك المسجل: ' + collector);
      showView();
    }).catch(function (e) {
      msg('regMsg', 'تعذر التسجيل، حاول مرة أخرى (' + e.message + ')', 'err');
    }).then(function () { $('regBtn').disabled = false; });
  });

  // ---------- Shops ----------
  var NEW = '__new__';
  function allShops() {
    var server = LS.get('shops', []), local = LS.get('localShops', []);
    var seen = {}, out = [];
    server.concat(local).forEach(function (s) { var k = normalize(s); if (!seen[k]) { seen[k] = 1; out.push(s); } });
    return out.sort(function (a, b) { return a.localeCompare(b, 'ar'); });
  }
  function renderShops() {
    var sel = $('shopSelect'), cur = LS.get('lastShop', '');
    sel.innerHTML = '';
    var ph = document.createElement('option'); ph.value = ''; ph.textContent = '— اختر المتجر —'; sel.appendChild(ph);
    allShops().forEach(function (s) {
      var o = document.createElement('option'); o.value = s; o.textContent = s; sel.appendChild(o);
    });
    var n = document.createElement('option'); n.value = NEW; n.textContent = '➕ إضافة متجر جديد'; sel.appendChild(n);
    if (cur && allShops().indexOf(cur) >= 0) sel.value = cur;
    updateSave();
  }
  function loadShops() {
    if (!API_OK || !navigator.onLine) return;
    fetch(API + '?action=shops').then(function (r) { return r.json(); }).then(function (res) {
      if (res && res.ok) {
        LS.set('shops', res.shops);
        // drop local shops that the server now has
        var keys = res.shops.map(normalize);
        LS.set('localShops', LS.get('localShops', []).filter(function (s) { return keys.indexOf(normalize(s)) < 0; }));
        renderShops();
      }
    }).catch(function () {});
  }
  $('shopSelect').addEventListener('change', function () {
    if (this.value === NEW) {
      $('newShopBox').classList.remove('hidden'); $('newShopName').value = ''; $('shopSugg').innerHTML = '';
      $('newShopName').focus();
    } else {
      $('newShopBox').classList.add('hidden');
      LS.set('lastShop', this.value);
    }
    updateSave();
  });
  // Similar-name suggestions while typing a new shop
  function similar(a, b) {
    if (!a || !b) return false;
    if (a === b || a.indexOf(b) >= 0 || b.indexOf(a) >= 0) return true;
    return lev(a, b) <= Math.max(1, Math.floor(Math.min(a.length, b.length) / 4));
  }
  function lev(a, b) {
    var m = [], i, j;
    for (i = 0; i <= b.length; i++) m[i] = [i];
    for (j = 0; j <= a.length; j++) m[0][j] = j;
    for (i = 1; i <= b.length; i++) for (j = 1; j <= a.length; j++)
      m[i][j] = b[i - 1] === a[j - 1] ? m[i - 1][j - 1] : Math.min(m[i - 1][j - 1] + 1, m[i][j - 1] + 1, m[i - 1][j] + 1);
    return m[b.length][a.length];
  }
  $('newShopName').addEventListener('input', function () {
    var k = normalize(this.value), box = $('shopSugg'); box.innerHTML = '';
    if (k.length < 2) return;
    var hits = allShops().filter(function (s) { return similar(k, normalize(s)); }).slice(0, 4);
    if (!hits.length) return;
    var t = document.createElement('div'); t.className = 'hint'; t.textContent = 'هل تقصد متجراً موجوداً؟'; box.appendChild(t);
    hits.forEach(function (s) {
      var b = document.createElement('button'); b.textContent = s;
      b.onclick = function () { chooseShop(s); };
      box.appendChild(b);
    });
  });
  function chooseShop(s) {
    LS.set('lastShop', s); renderShops(); $('shopSelect').value = s;
    $('newShopBox').classList.add('hidden'); updateSave();
  }
  $('newShopSave').addEventListener('click', function () {
    var v = $('newShopName').value.replace(/\s+/g, ' ').trim();
    if (!v) return;
    var exact = allShops().filter(function (s) { return normalize(s) === normalize(v); })[0];
    if (!exact) { var l = LS.get('localShops', []); l.push(v); LS.set('localShops', l); }
    chooseShop(exact || v);
    toast(exact ? 'المتجر موجود مسبقاً: ' + exact : 'تمت إضافة المتجر');
  });
  $('newShopCancel').addEventListener('click', function () {
    $('newShopBox').classList.add('hidden'); renderShops();
  });

  // ---------- Images ----------
  function loadImage(file) {
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () { res({ img: img, url: url }); };
      img.onerror = function () { rej(new Error('image')); };
      img.src = url;
    });
  }
  // Show a photo in a thumbnail (url = '' hides it). The previous photo's object URL is released: each one keeps the
  // whole photo in the browser's memory until it is revoked.
  function setThumb(id, url) {
    var el = $(id), old = el.getAttribute('src');
    if (old && old.indexOf('blob:') === 0) URL.revokeObjectURL(old);
    if (url) { el.src = url; el.style.display = 'block'; } else { el.style.display = 'none'; el.removeAttribute('src'); }
  }
  function toCanvas(img, maxSide) {
    var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height, s = Math.min(1, maxSide / Math.max(w, h));
    var c = document.createElement('canvas'); c.width = Math.round(w * s); c.height = Math.round(h * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c;
  }
  function jpeg(img) { return toCanvas(img, 1280).toDataURL('image/jpeg', 0.7); }
  // Straighten a tilted tag: try angles and keep the one where the edge points of the text fall into the sharpest rows
  // (projection profile). Returns degrees for canvas rotate() (0 = already level).
  var STRAIGHT = { side: 600, edge: 40, maxDeg: 15, step: 0.5, fine: 0.1, minDeg: 0.3,
                   minLines: 3 };   // fewer text lines than this after turning: read the photo as taken instead
  function tagAngle(img) {
    var c = toCanvas(img, STRAIGHT.side), W = c.width, H = c.height, d = c.getContext('2d').getImageData(0, 0, W, H).data;
    var lum = function (i) { return d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114; };
    var xs = [], ys = [];
    for (var y = 0; y < H; y++) for (var x = 1; x < W - 1; x++) if (Math.abs(lum(y * W + x + 1) - lum(y * W + x - 1)) > STRAIGHT.edge) { xs.push(x); ys.push(y); }
    if (!xs.length) return 0;
    function score(deg) {                                     // row of each point after canvas rotate(deg): x sin + y cos
      var a = deg * Math.PI / 180, s = Math.sin(a), co = Math.cos(a), bins = new Float64Array(H + 2 * W + 2), t = 0;
      for (var i = 0; i < xs.length; i++) bins[Math.round(xs[i] * s + ys[i] * co) + W + 1]++;
      for (var j = 0; j < bins.length; j++) t += bins[j] * bins[j];
      return t;
    }
    function best(from, to, step) { var b = 0, bs = -1; for (var g = from; g <= to + 1e-9; g += step) { var v = score(g); if (v > bs) { bs = v; b = g; } } return b; }
    var g = best(-STRAIGHT.maxDeg, STRAIGHT.maxDeg, STRAIGHT.step);
    g = Math.round(best(g - STRAIGHT.step, g + STRAIGHT.step, STRAIGHT.fine) * 10) / 10;
    return Math.abs(g) >= STRAIGHT.minDeg ? g : 0;
  }
  function turnCanvas(img, deg) {                           // the photo turned around its centre, same size (corners white)
    var W = img.naturalWidth || img.width, H = img.naturalHeight || img.height, c = document.createElement('canvas');
    c.width = W; c.height = H;
    var x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
    x.translate(W / 2, H / 2); x.rotate(deg * Math.PI / 180); x.translate(-W / 2, -H / 2); x.drawImage(img, 0, 0);
    return c;
  }

  // ---------- Current entry state ----------
  var PRICE_FIELDS = ['pricePiece', 'pricePack', 'priceCarton', 'priceBundle', 'priceBefore'];
  var SALE_FIELDS = ['pricePiece', 'pricePack', 'priceCarton', 'priceBundle'];   // the prices (not the regular price)
  function freshState() {
    return { barcodePhoto: null, pricePhoto: null, barcodeSource: '', input: {}, target: 'pricePiece', ocrToken: null, osm: null,
             auto: {}, nameEdited: {}, geo: null, basis: 'piece', gtinBox: null, twoTags: false, read: {}, unit: 'piece',
             skipped: {}, answered: {}, asking: '', unitChosen: false };
  }
  var cur = freshState();

  // ---------- Barcode validation ----------
  // EAN-13 / EAN-8 / UPC-A check digit. Store item codes (e.g. 2010059) fail this and are ignored.
  function validGtin(s) {
    if (!/^(\d{8}|\d{12}|\d{13})$/.test(s)) return false;
    var d = s.split('').map(Number), check = d.pop(), sum = 0;
    d.reverse().forEach(function (n, i) { sum += n * (i % 2 === 0 ? 3 : 1); });
    return (10 - (sum % 10)) % 10 === check;
  }
  // Product barcode: valid check digit and not a store-internal code
  // (EAN-13 starting with 2, or UPC-A number system 2 = in-store / weighed items)
  function productGtin(s) { return validGtin(s) && !/^(2\d{12}|0?2\d{11})$/.test(s); }
  // UPC-A (12 digits) and the same code as EAN-13 with a leading 0 are one product
  function uniqGtins(list) {
    var seen = {};
    return list.filter(function (g) { var k = g.padStart(14, '0'); if (seen[k]) return false; seen[k] = 1; return true; });
  }

  // ---------- Barcode decoding (product photo or tag photo) ----------
  // onlyRetail (price tags): accept only product barcodes (productGtin). Tags may also carry store codes and,
  // on some layouts, a Code 128 price code; those are skipped and the search goes on.
  function decodeBarcode(img, onlyRetail) {
    var retail = ['ean_13', 'ean_8', 'upc_a', 'upc_e'];
    var nativeFormats = onlyRetail ? retail.concat(['code_128']) : retail.concat(['code_128', 'code_39', 'itf']);
    var accept = function (t) { return !!t && (!onlyRetail || productGtin(t)); };
    var native = ('BarcodeDetector' in window) ? (function () {
      try {
        var det = new window.BarcodeDetector({ formats: nativeFormats });
        return det.detect(img).then(function (r) {
          var ok = (r || []).map(function (x) { return x.rawValue; }).filter(accept);
          return ok.length ? ok[0] : null;
        }).catch(function () { return null; });
      } catch (e) { return Promise.resolve(null); }
    })() : Promise.resolve(null);

    return native.then(function (v) {
      if (v) return v;
      var Z = window.ZXing, F = Z.BarcodeFormat;
      var fm = [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128];
      if (!onlyRetail) fm = fm.concat([F.CODE_39, F.ITF]);
      var hints = new Map();
      hints.set(Z.DecodeHintType.TRY_HARDER, true);
      hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, fm);
      var reader = new Z.MultiFormatReader();
      var sizes = [1400, 1000, 700];
      for (var i = 0; i < sizes.length; i++) {
        var c = toCanvas(img, sizes[i]);
        for (var rot = 0; rot < 2; rot++) {
          var cc = rot ? rotate90(c) : c;
          try {
            // hints must be passed to decode(): decode(bitmap) alone resets them to "all formats, normal effort"
            var r = reader.decode(new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.HTMLCanvasElementLuminanceSource(cc))), hints);
            if (r && accept(r.getText())) return r.getText();
          } catch (e) { /* not found at this size/rotation */ }
        }
      }
      return null;
    });
  }
  // All bar codes on a price-tag photo: [{text, format, y (0-1000 from top), from, b (box 0-1000), vertical}].
  // 'photo' = whole-photo read (product barcode candidate). 'box' = read inside a bar area found by findBars()
  // (position known; also the price bars of white "219" labels). 'found' = one of the two biggest bar areas that
  // could not be read: still a position anchor. vertical = a code printed sideways (bars run left-right).
  // Box and found codes may belong to a neighbouring label, so they fill the barcode only when the digits agree.
  function readTagBars(img) {
    var out = [], seen = {};
    return decodeBarcode(img, true).then(function (g) {
      if (g) out.push({ text: g, format: '', y: 500, from: 'photo', b: null });
      findBars(img).slice(0, BARS.maxBoxes).forEach(function (a, i) {
        var r = decodeBox(img, a.b, a.vertical), y = Math.round((a.b[1] + a.b[3]) / 2);
        if (r && !seen[r.text]) { seen[r.text] = 1; out.push({ text: r.text, format: r.format, y: y, from: 'box', b: a.b, vertical: a.vertical }); }
        else if (!r && i < 2) out.push({ text: '', format: '', y: y, from: 'found', b: a.b, vertical: a.vertical });
      });
      return out;
    }).catch(function () { return out; });
  }
  // Where bar codes are, without reading them: cells with many strong changes one way and few the other way
  // (bars), joined into areas. Upright codes have left-right changes; sideways codes up-down changes.
  // Returns [{b: box on the 0-1000 scale, vertical}], biggest first.
  var BARS = { side: 1000, cell: 10, gx: 22, ratio: 2.2, minCells: 10, minFill: 0.45, pad: 0.08, decodeW: 1400, maxBoxes: 6 };
  function findBars(img) {
    var c = toCanvas(img, BARS.side), W = c.width, H = c.height, d = c.getContext('2d').getImageData(0, 0, W, H).data;
    var g = new Float32Array(W * H); for (var i = 0; i < W * H; i++) g[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114;
    var C = BARS.cell, cw = Math.floor(W / C), ch = Math.floor(H / C), mark = new Uint8Array(cw * ch);   // 1 = upright bars, 2 = sideways
    for (var cy = 0; cy < ch; cy++) for (var cx = 0; cx < cw; cx++) {
      var sx = 0, sy = 0;
      for (var y = cy * C; y < cy * C + C; y++) for (var x = cx * C; x < cx * C + C; x++) {
        if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1) continue;
        sx += Math.abs(g[y * W + x + 1] - g[y * W + x - 1]); sy += Math.abs(g[(y + 1) * W + x] - g[(y - 1) * W + x]);
      }
      if (sx / (C * C) > BARS.gx && sx > BARS.ratio * sy) mark[cy * cw + cx] = 1;
      else if (sy / (C * C) > BARS.gx && sy > BARS.ratio * sx) mark[cy * cw + cx] = 2;
    }
    var fill = mark.slice();                                            // close one-cell gaps across the bars
    for (cy = 0; cy < ch; cy++) for (cx = 0; cx < cw; cx++) {
      var k0 = cy * cw + cx; if (mark[k0]) continue;
      if (cx > 0 && cx < cw - 1 && mark[k0 - 1] === 1 && mark[k0 + 1] === 1) fill[k0] = 1;
      else if (cy > 0 && cy < ch - 1 && mark[k0 - cw] === 2 && mark[k0 + cw] === 2) fill[k0] = 2;
    }
    var seen = new Uint8Array(cw * ch), out = [];
    for (var s = 0; s < cw * ch; s++) {
      if (!fill[s] || seen[s]) continue;
      var kind = fill[s], st = [s], n = 0, x0 = cw, y0 = ch, x1 = 0, y1 = 0; seen[s] = 1;
      while (st.length) {
        var k = st.pop(), kx = k % cw, ky = (k - kx) / cw; n++;
        x0 = Math.min(x0, kx); x1 = Math.max(x1, kx); y0 = Math.min(y0, ky); y1 = Math.max(y1, ky);
        [k - 1, k + 1, k - cw, k + cw].forEach(function (q) {
          if (q < 0 || q >= cw * ch || seen[q] || fill[q] !== kind || (Math.abs(q - k) === 1 && Math.floor(q / cw) !== ky)) return;
          seen[q] = 1; st.push(q);
        });
      }
      var bw = x1 - x0 + 1, bh = y1 - y0 + 1, along = kind === 1 ? bw : bh, across = kind === 1 ? bh : bw;
      if (n >= BARS.minCells && n / (bw * bh) >= BARS.minFill && along >= 3 && across >= 2 && along >= across)   // a code is longer than its bars are tall
        out.push({ n: n, vertical: kind === 2, b: [x0 * C / W * 1000, y0 * C / H * 1000, (x1 + 1) * C / W * 1000, (y1 + 1) * C / H * 1000].map(Math.round) });
    }
    return out.sort(function (a, b) { return b.n - a.n; }).map(function (o) { return { b: o.b, vertical: o.vertical }; });
  }
  // The tag's border: the label's background colour around the photo centre (the tag being surveyed is in the middle),
  // grown over the text inside it. With seed (a box, 0-1000): the colour block around that box instead (e.g. the yellow
  // price box around the price). Returns a box on the 0-1000 scale, or null.
  var BLOCK_EDGE = 20;                                         // 0-1000: a colour block reaching this close to the photo edge spilled over
  var BLOCK_HOLD = 20;                                         // 0-1000: how far a colour block's seed field may stick out of its sides
  var TAG = { side: 320, centre: 0.2, quant: 32, dist: 60, minLum: 60, close: 3, minArea: 0.04, blockMinArea: 0.002, edge: 25, edgeShare: 0.6, pad: 0.05 };   // edge: step in brightness; edgeShare: share of the rows a label edge covers; pad: margin kept beyond the sides (share of tag width)
  function tagBox(img, seed) {
    var c = toCanvas(img, TAG.side), W = c.width, H = c.height, d = c.getContext('2d').getImageData(0, 0, W, H).data;
    var sx0 = seed ? seed[0] / 1000 * W : W * (0.5 - TAG.centre), sx1 = seed ? seed[2] / 1000 * W : W * (0.5 + TAG.centre);
    var sy0 = seed ? seed[1] / 1000 * H : H * (0.5 - TAG.centre), sy1 = seed ? seed[3] / 1000 * H : H * (0.5 + TAG.centre);
    var cnt = {}, best = null;                                // label colour = most common colour in the centre (or the seed box)
    for (var y = Math.round(sy0); y < sy1; y++) for (var x = Math.round(sx0); x < sx1; x++) {
      var i = (y * W + x) * 4; if (d[i] + d[i + 1] + d[i + 2] < TAG.minLum * 3) continue;   // skip dark print
      var k = [d[i], d[i + 1], d[i + 2]].map(function (v) { return Math.floor(v / TAG.quant); }).join(',');
      cnt[k] = (cnt[k] || 0) + 1; if (!best || cnt[k] > cnt[best]) best = k;
    }
    if (!best) return null;
    var col = best.split(',').map(function (v) { return (+v + 0.5) * TAG.quant; }), m = new Uint8Array(W * H);
    for (var p = 0; p < W * H; p++) { var dr = d[p * 4] - col[0], dg = d[p * 4 + 1] - col[1], db = d[p * 4 + 2] - col[2]; if (Math.sqrt(dr * dr + dg * dg + db * db) < TAG.dist) m[p] = 1; }
    function grow(src, on) {                                   // dilate (on = 1) or erode (on = 0) by TAG.close pixels
      var out = new Uint8Array(W * H), r = TAG.close;
      for (var yy = 0; yy < H; yy++) for (var xx = 0; xx < W; xx++) {
        var v = on ? 0 : 1;
        for (var dy = -r; dy <= r && v !== on; dy++) for (var dx = -r; dx <= r; dx++) {
          var X = xx + dx, Y = yy + dy, s = X < 0 || Y < 0 || X >= W || Y >= H ? 0 : src[Y * W + X];
          if (s === on) { v = on; break; }
        }
        out[yy * W + xx] = v;
      }
      return out;
    }
    m = grow(grow(m, 1), 0);                                   // close the holes left by the print
    var start = -1, cx = (sx0 + sx1) / 2, cy = (sy0 + sy1) / 2, bd = Infinity;   // the masked pixel nearest the centre
    for (p = 0; p < W * H; p++) if (m[p]) { var px = p % W, py = (p - px) / W, dd = (px - cx) * (px - cx) + (py - cy) * (py - cy); if (dd < bd) { bd = dd; start = p; } }
    if (start < 0) return null;
    var st = [start], seen = new Uint8Array(W * H), x0 = W, y0 = H, x1 = 0, y1 = 0, n = 0; seen[start] = 1;
    while (st.length) {
      var q = st.pop(), qx = q % W, qy = (q - qx) / W; n++;
      if (qx < x0) x0 = qx; if (qx > x1) x1 = qx; if (qy < y0) y0 = qy; if (qy > y1) y1 = qy;
      if (qx > 0 && m[q - 1] && !seen[q - 1]) { seen[q - 1] = 1; st.push(q - 1); }
      if (qx < W - 1 && m[q + 1] && !seen[q + 1]) { seen[q + 1] = 1; st.push(q + 1); }
      if (qy > 0 && m[q - W] && !seen[q - W]) { seen[q - W] = 1; st.push(q - W); }
      if (qy < H - 1 && m[q + W] && !seen[q + W]) { seen[q + W] = 1; st.push(q + W); }
    }
    if (n < W * H * (seed ? TAG.blockMinArea : TAG.minArea)) return null;
    // Labels of the same colour side by side join up: cut at the nearest long up-down line (a label edge) each side of the centre
    var ok = function (xx) {
      var k = 0;
      for (var yy = y0; yy <= y1; yy++) { var a = (yy * W + xx) * 4, b = a + 4, g = Math.abs(d[a] + d[a + 1] + d[a + 2] - d[b] - d[b + 1] - d[b + 2]) / 3; if (g > TAG.edge) k++; }
      return k >= (y1 - y0 + 1) * TAG.edgeShare;
    };
    for (var xl = Math.floor(cx); xl > x0; xl--) if (ok(xl)) { x0 = xl; break; }
    for (var xr = Math.ceil(cx); xr < x1 - 1; xr++) if (ok(xr)) { x1 = xr; break; }
    return [x0 / W * 1000, y0 / H * 1000, (x1 + 1) / W * 1000, (y1 + 1) / H * 1000].map(Math.round);
  }
  // Read a bar code inside a found box only (full resolution, with a quiet zone around it; sideways codes turned upright)
  function decodeBox(img, b, vertical) {
    var Z = window.ZXing, F = Z.BarcodeFormat, hints = new Map();
    hints.set(Z.DecodeHintType.TRY_HARDER, true);
    hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128]);
    var W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
    var bw = (b[2] - b[0]) / 1000 * W, bh = (b[3] - b[1]) / 1000 * H;
    var x0 = Math.max(0, b[0] / 1000 * W - bw * BARS.pad), x1 = Math.min(W, b[2] / 1000 * W + bw * BARS.pad);
    var y0 = Math.max(0, b[1] / 1000 * H - bh * BARS.pad), y1 = Math.min(H, b[3] / 1000 * H + bh * BARS.pad);
    var s = Math.min(2, BARS.decodeW / Math.max(1, vertical ? y1 - y0 : x1 - x0));
    var c = document.createElement('canvas'); c.width = Math.max(1, Math.round((x1 - x0) * s)); c.height = Math.max(1, Math.round((y1 - y0) * s));
    var x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, x0, y0, x1 - x0, y1 - y0, 0, 0, c.width, c.height);
    try {
      var r = new Z.MultiFormatReader().decode(new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.HTMLCanvasElementLuminanceSource(vertical ? rotate90(c) : c))), hints);
      return { text: r.getText(), format: F[r.getBarcodeFormat()] };
    } catch (e) { return null; }
  }
  function rotate90(c) {
    var r = document.createElement('canvas'); r.width = c.height; r.height = c.width;
    var x = r.getContext('2d'); x.translate(r.width, 0); x.rotate(Math.PI / 2); x.drawImage(c, 0, 0);
    return r;
  }

  function setBarcode(code, source) {
    $('barcodeVal').value = code; cur.barcodeSource = source; if (code) cur.noBarcode = false;
    refreshBarcodeCard(); updateSave();
  }
  // One photo button. After the tag is read, the important items it did not give are asked for one by one in a pop-up:
  // a name (English or Arabic), the product barcode (a photo: camera, or the gallery for gallery photos), the unit, and
  // the price (with the regular price on promo layouts). Each can be filled or skipped; a skipped item is saved as
  // skipped (entry.skipped; a skipped barcode is barcodeSource 'none'). The barcode card keeps a button to ask again.
  var ASK_ORDER = ['name', 'barcode', 'unit', 'price'];
  function priceMissing() { return !SALE_FIELDS.some(function (f) { return pval(f) !== null; }); }
  function regularMissing() { return cur.unit !== 'all' && isPromoLayout(cur.read.layout && cur.read.layout.id) && pval('priceBefore') === null; }
  function askNeeded(k) {
    if (cur.skipped[k] || cur.answered[k]) return false;
    if (k === 'name') return !$('nameEn').value.trim() && !$('nameAr').value.trim();
    if (k === 'barcode') return !$('barcodeVal').value;          // a barcode photo that gave no number still needs one
    if (k === 'unit') return !cur.unitChosen;                    // the unit is not read (our model reads the price only)
    return priceMissing() || regularMissing();
  }
  function askNext() {
    if (cur.reading || !cur.pricePhoto) return;
    if (cur.twoTags) { cur.asking = ''; $('askModal').classList.add('hidden'); return; }   // nothing is asked until one tag is photographed
    var k = ASK_ORDER.filter(askNeeded)[0];
    cur.asking = k || '';
    if (!k) { $('askModal').classList.add('hidden'); refreshNoBarcode(); return; }
    var t = { name: 'لم يُقرأ اسم المنتج', barcode: 'لم يُقرأ باركود من الملصق', unit: 'ما وحدة هذا السعر؟', price: 'لم يُقرأ السعر كاملاً' }[k];
    var hint = { name: 'اكتب الاسم بالإنجليزي أو العربي (يكفي أحدهما)، أو تخطَّ.', barcode: 'اكتب رقم الباركود، أو صوّره، أو اختر «غير متاح الآن» ليُحفظ الملصق وبياناته بدونه.',
                 unit: 'اختر الوحدة، أو تخطَّ.', price: 'اكتب السعر كما على الملصق، أو تخطَّ.' }[k];
    $('askTitle').textContent = t; $('askHint').textContent = hint; msg('askMsg', '');
    $('askName').classList.toggle('hidden', k !== 'name'); $('askUnit').classList.toggle('hidden', k !== 'unit'); $('askPrice').classList.toggle('hidden', k !== 'price');
    $('askBarcode').classList.toggle('hidden', k !== 'barcode'); $('askPhoto').classList.toggle('hidden', k !== 'barcode');
    $('askOk').classList.toggle('hidden', k === 'unit');
    $('askOk').textContent = k === 'barcode' ? 'حفظ الرقم' : 'حفظ';
    if (k === 'barcode') $('askBarcodeVal').value = '';
    $('askSkip').textContent = k === 'barcode' ? 'غير متاح الآن' : 'تخطَّ';
    if (k === 'name') { $('askNameEn').value = ''; $('askNameAr').value = ''; }
    if (k === 'price') {
      var uf = cur.unit === 'all' ? 'pricePiece' : UNIT_FIELD[cur.unit];
      $('askPriceLabel').textContent = 'السعر (' + UNIT_NAME[cur.unit === 'all' ? 'piece' : cur.unit] + ')' + (regularMissing() ? ' — بعد الخصم' : '');
      $('askPriceVal').value = $(uf).value; $('askRegVal').value = $('priceBefore').value;
      $('askRegBox').classList.toggle('hidden', !regularMissing());
    }
    $('askModal').classList.remove('hidden');
  }
  function refreshNoBarcode() {             // the barcode card's button to be asked again
    var need = !!cur.pricePhoto && !cur.reading && !cur.twoTags && !$('barcodeVal').value;
    $('barcodeAskBtn').classList.toggle('hidden', !need || !!cur.noBarcode || cur.asking === 'barcode');
  }
  $('barcodeAskBtn').addEventListener('click', function () { delete cur.answered.barcode; delete cur.skipped.barcode; cur.noBarcode = false; askNext(); });
  function askDone(k) { cur.answered[k] = true; updateSave(); askNext(); }
  // an item the collector skipped and did not give later (a skipped unit ends when a unit is chosen or read)
  function stillEmpty(k) {
    if (k === 'name') return !$('nameEn').value.trim() && !$('nameAr').value.trim();
    if (k === 'barcode') return !$('barcodeVal').value.trim();
    if (k === 'price') return priceMissing();
    return true;
  }
  $('askOk').addEventListener('click', function () {
    var k = cur.asking;
    if (k === 'name') {
      var en = $('askNameEn').value.trim(), ar = $('askNameAr').value.trim();
      if (!en && !ar) return msg('askMsg', 'اكتب الاسم بالإنجليزي أو العربي، أو اضغط تخطَّ.', 'warn');
      if (en) { $('nameEn').value = en; cur.nameEdited.en = true; } if (ar) { $('nameAr').value = ar; cur.nameEdited.ar = true; }
    } else if (k === 'barcode') {                                // the number typed in the pop-up
      var bc = westernDigits($('askBarcodeVal').value).replace(/\D/g, '');
      if (bc.length < 8) return msg('askMsg', 'اكتب رقم الباركود كاملاً، أو صوّره، أو اختر «غير متاح الآن».', 'warn');
      setBarcode(bc, 'typed');
    } else if (k === 'price') {
      var p = westernDigits($('askPriceVal').value).replace(/,/g, '.').trim(), rg = westernDigits($('askRegVal').value).replace(/,/g, '.').trim();
      if (!validPrice(p) || (rg && !validPrice(rg))) return msg('askMsg', 'اكتب السعر بالأرقام (مثال 12.50)، أو اضغط تخطَّ.', 'warn');
      var uf = cur.unit === 'all' ? 'pricePiece' : UNIT_FIELD[cur.unit];
      // a value left as read keeps its 'auto' mark (the Price input column measures the reading)
      if ($(uf).value !== p) { $(uf).value = p; cur.input[uf] = 'typed'; $(uf).classList.add('fill'); $(uf).classList.remove('auto'); }
      if (rg && $('priceBefore').value !== rg) { $('priceBefore').value = rg; cur.input.priceBefore = 'typed'; $('priceBefore').classList.add('fill'); $('priceBefore').classList.remove('auto'); }
      onPriceChange();
    }
    askDone(k);
  });
  $('askPhoto').addEventListener('click', function () {        // a barcode photo; the next question waits behind the camera
    $('askModal').classList.add('hidden');
    if (cur.fromGallery) $('barcodeGalleryFile').click(); else openCamera('barcodeFile');
    askDone('barcode');
  });
  Array.prototype.forEach.call(document.querySelectorAll('#askUnit .tgt'), function (b) {
    b.addEventListener('click', function () { chooseUnit(b.getAttribute('data-unit')); askDone('unit'); });
  });
  $('askSkip').addEventListener('click', function () {
    var k = cur.asking; cur.skipped[k] = true;
    if (k === 'barcode') { cur.noBarcode = true; msg('barcodeMsg', ''); }   // an earlier "retake the barcode photo" no longer applies
    if (k === 'price' && priceMissing()) {      // no price: a quantity or regular price the reading filled has nothing to belong to
      if (cur.input.offerQty === 'auto') { $('offerQty').value = ''; delete cur.input.offerQty; }
      if (cur.input.priceBefore === 'auto') clearPrice('priceBefore');
      onPriceChange();
    }
    refreshBarcodeCard(); updateSave(); askNext();
  });
  function refreshBarcodeCard() {
    var fromTag = cur.barcodeSource === 'tag' && !!$('barcodeVal').value;
    var none = !$('barcodeVal').value && !!cur.noBarcode;
    $('barcodeFromTag').innerHTML = fromTag ? '✔ تمت قراءة الباركود من ملصق السعر' : none ? '✔ سيُحفظ بدون باركود: صورة الملصق وبياناته فقط' : '';
    $('barcodeFromTag').className = 'msg' + (fromTag || none ? ' ok' : '');
    refreshNoBarcode();
  }

  $('barcodeFile').addEventListener('change', function () {
    var f = this.files && this.files[0]; this.value = '';
    if (!f) return;
    msg('barcodeMsg', '<span class="spin"></span> جارٍ قراءة الباركود…');
    refreshLocation();
    loadImage(f).then(function (o) {
      setThumb('barcodeThumb', o.url);
      cur.barcodePhoto = jpeg(o.img);
      return decodeBarcode(o.img, false);
    }).then(function (code) {
      if (code) {
        setBarcode(code, 'photo');
        msg('barcodeMsg', '✔ تمت قراءة الباركود', 'ok');
      } else {
        if (cur.barcodeSource !== 'tag') { $('barcodeVal').value = ''; cur.barcodeSource = ''; }
        msg('barcodeMsg', 'لم تتم قراءة الباركود. أعد التصوير بوضوح أو اكتب الرقم.', 'warn');
        barcodeAskAgain('لم تتم قراءة الباركود من الصورة. أعد التصوير، أو اكتب الرقم، أو اختر «غير متاح الآن».');
      }
      refreshBarcodeCard(); updateSave();
    }).catch(function () {
      msg('barcodeMsg', 'تعذر فتح الصورة', 'err');
      barcodeAskAgain('تعذر فتح صورة الباركود. أعد التصوير، أو اكتب الرقم، أو اختر «غير متاح الآن».');
    });
  });
  // a barcode photo that gave no number: the barcode question comes back (in front of any question already open)
  function barcodeAskAgain(why) {
    if ($('barcodeVal').value) return;
    delete cur.answered.barcode; askNext();
    if (cur.asking === 'barcode') msg('askMsg', why, 'warn');
  }
  $('barcodeVal').addEventListener('input', function () {
    this.value = westernDigits(this.value).replace(/[^\dA-Za-z\-]/g, '');
    cur.barcodeSource = this.value ? 'typed' : ''; if (this.value) cur.noBarcode = false; refreshBarcodeCard(); updateSave();
    msg('barcodeMsg', this.value && !barcodeOk() ? 'اكتب رقم الباركود كاملاً (8 أرقام أو أكثر)، أو صوّره.' : '', 'warn');
  });

  // ---------- Price tag OCR ----------
  var ocrWorker = null;
  function warmOcr() {
    if (ocrWorker || !window.Tesseract) return ocrWorker;
    ocrWorker = Tesseract.createWorker('eng', 1, {
      workerPath: 'vendor/worker.min.js',
      corePath: 'vendor/tess-core',
      langPath: 'vendor/lang',
      workerBlobURL: false,
      cacheMethod: 'write'
    }).then(function (w) {
      return w.setParameters({
        tessedit_char_whitelist: '0123456789.,',
        tessedit_pageseg_mode: '11' // sparse text: find all numbers anywhere on the tag
      }).then(function () { return w; });
    }).catch(function (e) { console.warn('OCR init failed', e); ocrWorker = null; throw e; });
    return ocrWorker;
  }

  // One OCR pass -> { prices: { "9.99": {h, dec, ss} }, gtins: [...] }
  function parseWords(words, cw, ch) {
    var items = [], gtins = [], maxH = 0, lines = [];
    words.forEach(function (w) {
      var raw = String(w.text || '');
      var digits = raw.replace(/\D/g, '');
      if ((digits.length === 13 || digits.length === 12) && /^\d+$/.test(raw) && validGtin(digits)) gtins.push({ g: digits, conf: w.confidence || 0, n: cw ? { x0: w.bbox.x0 / cw * 1000, y0: w.bbox.y0 / ch * 1000, x1: w.bbox.x1 / cw * 1000, y1: w.bbox.y1 / ch * 1000 } : null });
      // Long digit runs without a decimal point = probably a (partly read) barcode number line
      if (digits.length >= 5 && raw.indexOf('.') < 0 && cw && ch)
        lines.push({ x0: w.bbox.x0 / cw, y0: w.bbox.y0 / ch, x1: w.bbox.x1 / cw, y1: w.bbox.y1 / ch });
      var t = raw.replace(/,/g, '.').replace(/\.+$/, '').replace(/^\.+/, '');
      var m = t.match(/^(\d{1,5})(\.\d+)?$/);
      if (!m) return;
      if (m[2] && m[2].length > 3) t = m[1] + m[2].slice(0, 3); // "7.955" (S of SAR read as 5) -> "7.95"
      var v = parseFloat(t);
      if (!(v > 0) || v > 99999) return;
      var h = w.bbox.y1 - w.bbox.y0;
      if (h > maxH) maxH = h;
      items.push({ v: v, h: h, b: w.bbox, dec: t.indexOf('.') >= 0, txt: m[1],
                   n: cw ? { x0: w.bbox.x0 / cw * 1000, y0: w.bbox.y0 / ch * 1000, x1: w.bbox.x1 / cw * 1000, y1: w.bbox.y1 / ch * 1000 } : null });
    });
    var out = {};
    function add(s, h, dec, ss, n) {
      var o = out[s] || (out[s] = { h: 0, dec: dec, ss: false, n: null });
      if (h >= o.h) { o.h = h; o.n = n || o.n; }
      o.ss = o.ss || !!ss;
    }
    items.forEach(function (a) {
      add(a.dec ? a.v.toFixed(2) : String(a.v), a.h, a.dec, false, a.n);
      // Small raised cents read as one number: "3299" -> also offer 32.99 (only for big print)
      if (!a.dec && (/^\d{3}$/.test(a.txt) && a.h >= maxH * 0.5 || /^\d{4}$/.test(a.txt) && a.h >= maxH * 0.3)) add((a.v / 100).toFixed(2), a.h, true, true, a.n);
    });
    // Big integer followed by separate small 2-digit cents to its right (12 ⁹⁵ -> 12.95)
    items.forEach(function (a) {
      if (a.dec || a.txt.length > 3) return;
      items.forEach(function (b) {
        if (b === a || b.dec || b.v >= 100 || b.txt.length !== 2) return;
        var right = b.b.x0 >= a.b.x1 - 4 && b.b.x0 - a.b.x1 < a.h * 1.6;
        var top = Math.abs(b.b.y0 - a.b.y0) < a.h * 0.5;            // raised cents  12⁹⁵
        var bottom = Math.abs(b.b.y1 - a.b.y1) < a.h * 0.35;        // low cents     15.₉₉ (Carrefour)
        if (right && (top || bottom) && b.h < a.h * 0.8) add((a.v + b.v / 100).toFixed(2), a.h, true, true, a.n);
      });
    });
    return { prices: out, gtins: gtins, maxH: maxH, lines: lines, items: items };
  }

  // Merge passes: prices with decimals first, then found in more passes, then bigger print.
  // Single-digit and 3+ digit whole numbers in small print are noise (weights, codes) and are dropped.
  // Big whole number + small 2-digit cents found in *different* reading passes (promo tags: "16." and "99")
  function crossCandidates(runs) {
    var all = [], maxN = 0, out = {};
    runs.forEach(function (r) { (r.items || []).forEach(function (it) { if (it.n) { all.push(it); maxN = Math.max(maxN, it.n.y1 - it.n.y0); } }); });
    all.forEach(function (a) {
      var ah = a.n.y1 - a.n.y0, aw = a.n.x1 - a.n.x0;
      if (a.dec || a.txt.length > 3 || ah < maxN * 0.6) return;
      all.forEach(function (b) {
        if (b === a || b.dec || b.txt.length !== 2) return;
        var bh = b.n.y1 - b.n.y0, bcx = (b.n.x0 + b.n.x1) / 2, bcy = (b.n.y0 + b.n.y1) / 2;
        if (bh >= ah * 0.8) return;
        if (bcx <= (a.n.x0 + a.n.x1) / 2 || b.n.x0 > a.n.x1 + aw * 0.6) return;   // to the right, close
        if (bcy < a.n.y0 || bcy > a.n.y1 + ah * 0.15) return;                       // within the big digits' height
        var s = (a.v + parseInt(b.txt, 10) / 100).toFixed(2);
        if (!out[s] || ah / maxN > out[s].h) out[s] = { h: ah / maxN, n: a.n };
      });
    });
    return out;
  }

  function rankCandidates(runs) {
    var agg = {};
    var cross = crossCandidates(runs);
    Object.keys(cross).forEach(function (s) { agg[s] = { n: 1, h: cross[s].h, dec: true, ss: true }; });
    runs.forEach(function (r) {
      var norm = r.maxH || 1;
      Object.keys(r.prices).forEach(function (s) {
        var p = r.prices[s], a = agg[s] || (agg[s] = { n: 0, h: 0, dec: p.dec, ss: false });
        a.n++; a.h = Math.max(a.h, p.h / norm); a.ss = a.ss || p.ss;
      });
    });
    var keys = Object.keys(agg).filter(function (s) {
      var a = agg[s], v = parseFloat(s);
      if (v >= 1000) return false;             // grocery prices above 999 SAR: collector types them
      if (a.dec) return true;
      if (v < 10) return a.h >= 0.6;           // "7 SR" printed large is kept, stray "1" is not
      if (v >= 100) return a.h >= 0.6;
      return a.h >= 0.35;
    });
    keys.sort(function (x, y) {
      var a = agg[x], b = agg[y];
      return ((b.dec ? 1 : 0) - (a.dec ? 1 : 0)) || ((a.ss ? 1 : 0) - (b.ss ? 1 : 0)) || (b.n - a.n) || (b.h - a.h);
    });
    return keys.slice(0, 8);
  }
  // A barcode read as text is trusted only if it was read in 2+ separate passes,
  // or read once as one unbroken 13-digit number with high confidence.
  function bestGtin(runs) { return acceptedGtins(runs)[0] || null; }
  function acceptedGtins(runs) {
    var votes = {};
    runs.forEach(function (r) {
      var seen = {};
      (r.gtins || []).forEach(function (x) {
        var g = typeof x === 'string' ? x : x.g, c = typeof x === 'string' ? 0 : x.conf;
        var v = votes[g] || (votes[g] = { n: 0, conf: 0 });
        if (!seen[g]) { v.n++; seen[g] = 1; }
        v.conf = Math.max(v.conf, c);
      });
    });
    var ok = Object.keys(votes).filter(function (g) { return productGtin(g) && (votes[g].n >= 2 || (g.length === 13 && votes[g].conf >= 85)); });
    ok.sort(function (a, b) { return (votes[b].n - votes[a].n) || (votes[b].conf - votes[a].conf); });
    return ok;
  }
  // Where on the photo a barcode number was read (for layout learning)
  function gtinBox(runs, g) {
    var best = null;
    runs.forEach(function (r) { (r.gtins || []).forEach(function (x) { if (x.g === g && x.n && (!best || x.conf > best.conf)) best = x; }); });
    return best ? best.n : null;
  }

  // Position of every candidate price on the photo (0-1000 scale) + size relative to the biggest number
  function candidateGeo(runs) {
    var maxN = 0, geo = {};
    runs.forEach(function (r) { (r.items || []).forEach(function (it) { if (it.n) maxN = Math.max(maxN, it.n.y1 - it.n.y0); }); });
    function put(s, n) {
      if (!n) return;
      var h = n.y1 - n.y0, g = geo[s];
      if (!g || h > g.h) geo[s] = { x0: n.x0, y0: n.y0, x1: n.x1, y1: n.y1, h: h };
    }
    runs.forEach(function (r) { Object.keys(r.prices || {}).forEach(function (s) { put(s, r.prices[s].n); }); });
    var cr = crossCandidates(runs);
    Object.keys(cr).forEach(function (s) { put(s, cr[s].n); });
    Object.keys(geo).forEach(function (s) {
      var g = geo[s]; g.cx = (g.x0 + g.x1) / 2; g.cy = (g.y0 + g.y1) / 2; g.rh = maxN ? g.h / maxN : 0;
    });
    return geo;
  }

  // Crop a box (0-1000 scale) from the full-resolution photo, enlarged so digits are ~targetH px tall
  function cropBox(img, b, padX, padY, targetH) {
    var W = img.naturalWidth, H = img.naturalHeight;
    var bx0 = b.x0 / 1000 * W, bx1 = b.x1 / 1000 * W, by0 = b.y0 / 1000 * H, by1 = b.y1 / 1000 * H;
    var h = by1 - by0, w = bx1 - bx0;
    var x0 = Math.max(0, bx0 - w * padX), x1 = Math.min(W, bx1 + w * padX);
    var y0 = Math.max(0, by0 - h * padY), y1 = Math.min(H, by1 + h * padY);
    var s = Math.max(1, Math.min(4, targetH / Math.max(h, 1)));
    var c = document.createElement('canvas'); c.width = Math.max(1, Math.round((x1 - x0) * s)); c.height = Math.max(1, Math.round((y1 - y0) * s));
    var x = c.getContext('2d'); x.imageSmoothingQuality = 'high';
    x.drawImage(img, x0, y0, x1 - x0, y1 - y0, 0, 0, c.width, c.height);
    var d = x.getImageData(0, 0, c.width, c.height), px = d.data;
    for (var i = 0; i < px.length; i += 4) {
      var g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      px[i] = px[i + 1] = px[i + 2] = Math.max(0, Math.min(255, (g - 128) * 1.6 + 128));
    }
    x.putImageData(d, 0, 0);
    return c;
  }
  // Learned barcode line: read just that area, twice (2 sizes) so the 2-read rule can accept it
  function readLearnedBarcode(worker, img, box) {
    var reads = [];
    return worker.setParameters({ tessedit_pageseg_mode: '6' }).then(function () {
      return [40, 56].reduce(function (p, th) {
        return p.then(function () {
          var c = cropBox(img, box, 0.15, 0.6, th);
          return worker.recognize(c).then(function (r) {
            var cr = parseWords((r && r.data && r.data.words) || [], 0, 0);
            var joined = gtinFromText((r && r.data && r.data.text) || '');
            if (joined) cr.gtins.push({ g: joined, conf: 0 });
            reads.push({ gtins: cr.gtins });
          });
        });
      }, Promise.resolve());
    }).then(function () { return worker.setParameters({ tessedit_pageseg_mode: '11' }); })
      .then(function () { return bestGtin(reads); }, function () { return null; });
  }

  // Second pass for barcode numbers printed on the tag: crop each long-digit line from the
  // full-resolution photo, enlarge it, and read it as a single line.
  function lineBoxes(runs) {
    var boxes = [];
    runs.forEach(function (r) {
      (r.lines || []).forEach(function (b) {
        var cy = (b.y0 + b.y1) / 2, same = boxes.filter(function (x) { return Math.abs((x.y0 + x.y1) / 2 - cy) < 0.015; })[0];
        if (same) { same.x0 = Math.min(same.x0, b.x0); same.x1 = Math.max(same.x1, b.x1); same.y0 = Math.min(same.y0, b.y0); same.y1 = Math.max(same.y1, b.y1); }
        else boxes.push({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 });
      });
    });
    return boxes.slice(0, 4);
  }
  // Strict: only whitespace-separated pure-digit tokens; 13 digits (EAN-13) when joined from pieces,
  // 12 or 13 when it is one token. Codes with letters/dashes (e.g. WL-343801-34) never qualify.
  function gtinFromText(text) {
    var toks = String(text).split(/\s+/).map(function (t) { return t.replace(/[Oo]/g, '0'); });
    for (var i = 0; i < toks.length; i++) {
      if (!/^\d+$/.test(toks[i])) continue;
      if ((toks[i].length === 13 || toks[i].length === 12) && validGtin(toks[i])) return toks[i];
      var joined = toks[i];
      for (var j = i + 1; j < toks.length && j < i + 3 && /^\d+$/.test(toks[j]); j++) {
        joined += toks[j];
        if (joined.length === 13 && validGtin(joined)) return joined;
        if (joined.length > 13) break;
      }
    }
    return null;
  }
  function readBarcodeLines(worker, img, runs) {
    var W = img.naturalWidth, H = img.naturalHeight, found = null;
    var full = prepForOcr(img, Math.min(2600, Math.max(W, H)));
    return worker.recognize(full).then(function (r) {
      var pw = parseWords((r && r.data && r.data.words) || [], full.width, full.height);
      var joined = gtinFromText(((r && r.data && r.data.text) || ''));
      if (joined) pw.gtins.push({ g: joined, conf: 0 });             // pieced together: counts only as a vote
      runs = runs.concat([pw]);
      found = bestGtin(runs);
    }).then(function () {
    var boxes = found ? [] : lineBoxes(runs);
    if (!boxes.length) return found;
    return worker.setParameters({ tessedit_pageseg_mode: '6' }).then(function () {
      return boxes.reduce(function (p, b) {
        return p.then(function () {
          if (found) return;
          var h = (b.y1 - b.y0) * H, w = (b.x1 - b.x0) * W;
          var x0 = Math.max(0, b.x0 * W - Math.max(w * 2.5, W * 0.25)), x1 = Math.min(W, b.x1 * W + Math.max(w * 2.5, W * 0.25));
          var y0 = Math.max(0, b.y0 * H - h * 0.8), y1 = Math.min(H, b.y1 * H + h * 0.8);
          var s = Math.max(1, Math.min(4, 48 / Math.max(h, 1)));       // aim for ~48 px tall digits
          var c = document.createElement('canvas'); c.width = Math.round((x1 - x0) * s); c.height = Math.round((y1 - y0) * s);
          var x = c.getContext('2d'); x.imageSmoothingQuality = 'high';
          x.drawImage(img, x0, y0, x1 - x0, y1 - y0, 0, 0, c.width, c.height);
          var d = x.getImageData(0, 0, c.width, c.height), px = d.data;
          for (var i = 0; i < px.length; i += 4) {
            var g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
            px[i] = px[i + 1] = px[i + 2] = Math.max(0, Math.min(255, (g - 128) * 1.6 + 128));
          }
          x.putImageData(d, 0, 0);
          return worker.recognize(c).then(function (r) {
            var t = (r && r.data && r.data.text) || '';
            var cr = parseWords((r && r.data && r.data.words) || [], c.width, c.height);
            var joined = gtinFromText(t);
            if (joined) cr.gtins.push({ g: joined, conf: 0 });
            runs = runs.concat([{ gtins: cr.gtins, prices: {}, items: [] }]);
            found = bestGtin(runs);
          });
        });
      }, Promise.resolve());
    }).then(function () {
      return worker.setParameters({ tessedit_pageseg_mode: '11' });
    }).then(function () { return found; }, function () {
      return worker.setParameters({ tessedit_pageseg_mode: '11' }).then(function () { return found; });
    });
    });
  }

  function prepForOcr(img, size) {
    var c = toCanvas(img, size || 1000), x = c.getContext('2d');
    var d = x.getImageData(0, 0, c.width, c.height), p = d.data;
    for (var i = 0; i < p.length; i += 4) {                 // grayscale + contrast
      var g = 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
      g = Math.max(0, Math.min(255, (g - 128) * 1.5 + 128));
      p[i] = p[i + 1] = p[i + 2] = g;
    }
    x.putImageData(d, 0, 0);
    return c;
  }

  // ---------- Layout learning (per shop, shared by all collectors through the Layouts tab) ----------
  // Each confirmed price field stores where its number sat on the photo. After 10 confirmed scans at a
  // shop, new tags there are auto-filled from the closest learned examples. 3 corrections among the
  // last 10 auto-fills switch that field off until 10 new confirmations arrive.
  var LAYOUT_FIELDS = ['pricePiece', 'pricePack', 'priceCarton', 'priceBefore'];
  var LAYOUT_MIN = 10;
  // Record-only for now: positions are learned from every confirmed scan, but nothing is pre-filled
  // until tag-anchored matching passes held-out tests. Set LAYOUT_AUTOFILL: true in config.js to enable.
  var LAYOUT_AUTOFILL = !!(window.APP_CONFIG && window.APP_CONFIG.LAYOUT_AUTOFILL);
  function layoutRows(shop) { return LS.get('layouts', []).filter(function (r) { return r.shop === shop; }); }
  function fieldState(shop, field) {
    var rows = layoutRows(shop).filter(function (r) { return r.field === field; })
      .sort(function (a, b) { return a.t < b.t ? -1 : a.t > b.t ? 1 : 0; });
    var ex = [], recent = [];
    rows.forEach(function (r) {
      if (r.outcome === 'confirmed' || r.outcome === 'corrected') { recent.push(r.outcome); if (recent.length > 10) recent.shift(); }
      if (r.cx !== null && r.cx !== undefined && r.cx !== '') ex.push(r);
      if (recent.filter(function (o) { return o === 'corrected'; }).length >= 3) { ex = []; recent = []; }
    });
    return { active: ex.length >= LAYOUT_MIN, examples: ex.slice(-60), count: ex.length };
  }
  function geoDist(g, e) {
    var dx = (g.cx - Number(e.cx)) / 120, dy = (g.cy - Number(e.cy)) / 120, dh = (g.rh - Number(e.rh)) / 0.25;
    return Math.sqrt(dx * dx + dy * dy + dh * dh);
  }
  function knn(examples, g) {
    var d = examples.map(function (e) { return geoDist(g, e); }).sort(function (a, b) { return a - b; });
    var k = d.slice(0, 3);
    return k.reduce(function (a, b) { return a + b; }, 0) / k.length;
  }
  function predictFields(shop, geo, shown) {
    var options = [], active = [];
    if (!shop) return { assign: {}, active: [] };
    // Only numbers shown as buttons; prefer prices with decimals (whole numbers only if no decimal is close)
    var keys = Object.keys(geo).filter(function (s) { return parseFloat(s) < 1000 && (!shown || shown.indexOf(s) >= 0); });
    LAYOUT_FIELDS.forEach(function (f) {
      var st = fieldState(shop, f);
      if (!st.active) return;
      active.push(f);
      var scored = keys.map(function (s) {
        var rank = shown ? shown.indexOf(s) : 0;                 // the reader's own ranking counts a little
        return { s: s, d: knn(st.examples, geo[s]) + (s.indexOf('.') < 0 ? 0.35 : 0) + 0.1 * Math.max(0, rank) };
      })
        .sort(function (a, b) { return a.d - b.d; });
      if (!scored.length) return;
      var b = scored[0], c = scored[1];
      if (b.d < 1.0 && (!c || c.d - b.d > 0.25)) options.push({ f: f, s: b.s, d: b.d });
    });
    var assign = {}, used = {};
    options.sort(function (a, b) { return a.d - b.d; }).forEach(function (o) {
      if (!used[o.s]) { assign[o.f] = o.s; used[o.s] = 1; }
    });
    return { assign: assign, active: active };
  }
  function applyPrediction(pred) {
    var n = 0;
    Object.keys(pred.assign).forEach(function (f) {
      if ($(f).value && cur.input[f] !== 'auto') return;          // never overwrite what the collector entered
      $(f).value = pred.assign[f]; cur.input[f] = 'auto'; cur.auto[f] = pred.assign[f];
      $(f).classList.add('fill'); $(f).classList.add('auto'); n++;
    });
    if (n) {
      if (cur.auto.priceBefore !== undefined) $('offerBox').open = true;
      msg('layoutMsg', '✨ عُبّئت الأسعار تلقائياً من نمط ملصقات هذا المتجر — تحقق منها قبل الحفظ', 'ok');
      setTarget(nextEmptyTarget()); onPriceChange();
    }
  }
  function learnedBarcodeBox(shop) {
    var st = fieldState(shop, 'barcodeLine');
    if (!st.active) return null;
    var ex = st.examples.slice(-10), med = function (k) {
      var v = ex.map(function (e) { return Number(e[k]); }).sort(function (a, b) { return a - b; });
      return v[Math.floor(v.length / 2)];
    };
    return { x0: med('x0'), y0: med('y0'), x1: med('x1'), y1: med('y1') };
  }
  function priceKey(v) { return v.indexOf('.') >= 0 ? parseFloat(v).toFixed(2) : String(parseInt(v, 10)); }
  function layoutRowsForEntry(entryId, shop) {
    var rows = [], geo = cur.geo || {}, now = new Date().toISOString();
    function row(field, g, outcome) {
      rows.push({ id: entryId + ':' + field, shop: shop, field: field, outcome: outcome, t: now, collector: collector,
        x0: g ? Math.round(g.x0) : null, y0: g ? Math.round(g.y0) : null, x1: g ? Math.round(g.x1) : null, y1: g ? Math.round(g.y1) : null,
        cx: g ? Math.round(g.cx) : null, cy: g ? Math.round(g.cy) : null, rh: g ? Math.round(g.rh * 100) / 100 : null });
    }
    LAYOUT_FIELDS.forEach(function (f) {
      var v = $(f).value, g = v && validPrice(v) ? geo[priceKey(v)] : null;
      var wasAuto = cur.auto[f] !== undefined, outcome = null;
      if (wasAuto) outcome = cur.auto[f] === v ? 'confirmed' : 'corrected';
      else if (v && g) outcome = 'manual';
      if (outcome) row(f, outcome === 'corrected' && !g ? null : g, outcome);
    });
    if (cur.barcodeSource === 'tag' && cur.gtinBox) {
      var b = cur.gtinBox;
      row('barcodeLine', { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, cx: (b.x0 + b.x1) / 2, cy: (b.y0 + b.y1) / 2, rh: 0 }, 'manual');
    }
    return rows;
  }
  function addLocalLayouts(rows) {
    var all = LS.get('layouts', []).concat(rows);
    if (all.length > 5000) all = all.slice(-5000);
    LS.set('layouts', all);
  }
  function loadLayouts() {
    if (!API_OK || !navigator.onLine) return;
    fetch(API + '?action=layouts').then(function (r) { return r.json(); }).then(function (res) {
      if (!res || !res.ok) return;
      var pending = [];                                        // keep this phone's not-yet-uploaded examples (one entry in memory at a time)
      return queue.each(function (it) { (it.layout || []).forEach(function (r) { pending.push(r); }); }).then(function () {
        var ids = {}; res.rows.forEach(function (r) { ids[r.id] = 1; });
        LS.set('layouts', res.rows.concat(pending.filter(function (r) { return !ids[r.id]; })));
      });
    }).catch(function () {});
  }

  // ---------- Product name (English + Arabic) from the tag ----------
  var nameWorker = null;
  function warmNames() {
    if (nameWorker || !window.Tesseract) return nameWorker;
    nameWorker = Tesseract.createWorker('eng+ara', 1, {
      workerPath: 'vendor/worker.min.js', corePath: 'vendor/tess-core', langPath: 'vendor/lang',
      workerBlobURL: false, cacheMethod: 'write'
    }).then(function (w) { return w.setParameters({ tessedit_pageseg_mode: '6' }).then(function () { return w; }); })
      .catch(function (e) { console.warn('name OCR init failed', e); nameWorker = null; throw e; });
    return nameWorker;
  }
  var EN_STOP = /^(PROMOTION|REGULAR|PRICE|SAR|SR|SKU|SKULINE|VAT|HAPPINESS|SCAN|FOR|OFFERS?|EACH|VALID|UP|TO|INCLUDE[SD]?|LOW|THEMARI|MORE|LESS|SAVERS|MARKET|HALA|EA|PAC|CAR|PC|PCS|PACK|QTY|DPT|ZONE|FMCG|HYPER|NON|FOOD|EXCLUSIVE|LOYALTY|MEMBERS|PROGRAM|THIS|IS|THE|UNITPRICE|PER|OFF|SPECIAL|OFFER|SDPT|DCODE|SF|GS|HBA|WH|W)$/;
  var AR_STOP = ['السعر العادي', 'عرض خاص', 'شامل الضري',   // 'شامل الضري': also the misread 'الضرية'
                 'سعر ثماري', 'المخفض', 'الكمية', 'للحبة', 'امسح', 'للعروض', 'ساري',
                 'برنامج', 'الولاء', 'سعادة', 'الأسعار', 'التوفير', 'بسعر أقل', 'السعر الأوفر', 'العروض معك', 'أسواق', 'عبوة'];
  function cleanMarks(t) { return String(t).replace(/[‎‏‪-‮]/g, '').replace(/\s+/g, ' ').trim(); }
  function extractNames(lines) {
    var en = [], ar = [];
    lines.forEach(function (l, i) {
      var t = cleanMarks(l.text), conf = l.confidence || 0;
      if (conf < 60 || !t) return;
      // English
      var et = t.replace(/[^A-Za-z0-9&.,'\/%+\-* ]/g, ' ').replace(/\s+/g, ' ').trim();
      var words = et.split(' ').filter(Boolean);
      var nameWords = words.filter(function (w) { return (w.match(/[A-Za-z]/g) || []).length >= 3 && !EN_STOP.test(w.toUpperCase().replace(/[^A-Z]/g, '')); });
      var letters = (et.match(/[A-Za-z]/g) || []).length, nonsp = et.replace(/ /g, '').length || 1;
      var upper = (et.match(/[A-Z]/g) || []).length;
      var label = /REGULAR\s*PRICE|HAPPINESS|SCAN\s*FOR|VALID\s*UP|PROMOTION|MORE\s*FOR\s*LESS|LOYALTY|EXCLUSIVE|VAT\s*INCL/i.test(et);
      if (!label && nameWords.length >= 2 && letters / nonsp >= 0.55 && conf >= 65) {
        var sc = (nameWords.length * 10 + letters) * conf / 100;
        if (/\d+(\.\d+)?\s?(G|GM|GMS|GR|KG|ML|L|LTR|PCS|CT|S)\b/i.test(et)) sc *= 2;   // tag names carry a size: 30G, 500ML, 5kg
        if (upper / (letters || 1) >= 0.8) sc *= 1.3;                                       // shelf tags print names in capitals
        en.push({ i: i, text: et.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9.)%]+$/g, ''), score: sc, words: words.length });
      }
      // Arabic
      var arL = (t.match(/[ء-ي]/g) || []).length, latL = (t.match(/[A-Za-z]/g) || []).length;
      if (arL >= 6 && arL / (arL + latL) >= 0.7 && !AR_STOP.some(function (p) { return t.indexOf(p) >= 0; })) {
        var at = t.replace(/[^ء-ي٠-٩۰-۹0-9.*x× ]/g, ' ').replace(/\s+/g, ' ').trim();
        var aw = at.split(' ').filter(function (w) { return (w.match(/[ء-ي]/g) || []).length >= 2; });
        var asc = arL * conf / 100;
        if (/(جرام|جم|غرام|غم|مل|لتر|كيلو|كجم|كغ|حبة)/.test(at) || /[0-9\u0660-\u0669]/.test(at)) asc *= 1.5;
        if (aw.length >= 2) ar.push({ i: i, text: at, score: asc });
      }
    });
    en.sort(function (a, b) { return b.score - a.score; });
    ar.sort(function (a, b) { return b.score - a.score; });
    var bestEn = en[0] ? en[0].text : '';
    // Name split over two lines (e.g. "AlArabi Vegetbl" / "Oil 1.5L 2s PO")
    var enIdx = en[0] ? [en[0].i] : [];
    if (en[0]) { var nx = en.filter(function (e) { return e.i === en[0].i + 1 && e.words <= 5; })[0]; if (nx) { bestEn += ' ' + nx.text; enIdx.push(nx.i); } }
    return { en: bestEn.slice(0, 120), ar: ar[0] ? fixArabicUnits(ar[0].text).slice(0, 120) : '', enIdx: enIdx, arIdx: ar[0] ? [ar[0].i] : [] };
  }
  // The reader often turns the gram sign غ after a number into £, € or ع ("500£" -> "500غ")
  // (right-to-left order can also put the sign before the number: "£450" -> "450غ")
  function fixArabicUnits(t) { return String(t).replace(/(\d)\s*[£€ع](?=\s|$)/g, '$1غ').replace(/(^|\s)[£€](\d+)/g, '$1$2غ'); }
  function readNames(img, token) {
    var w = warmNames();
    if (!w) return Promise.resolve();
    $('nameHint').innerHTML = '<span class="spin"></span> جارٍ قراءة اسم المنتج…';
    var cv = toCanvas(img, 1600);
    return w.then(function (worker) { return worker.recognize(cv); }).then(function (r) {
      if (cur.ocrToken !== token) return;
      var lines = (r && r.data && r.data.lines) || [];
      cur.read.text = lines.map(function (l) { return cleanMarks(l.text); }).join('\n');   // all tag text: layout cues
      // every text line with its box (0-1000 of the photo), for the review page
      var nb = function (b) { b = b || {}; return [b.x0 / cv.width * 1000, b.y0 / cv.height * 1000, b.x1 / cv.width * 1000, b.y1 / cv.height * 1000].map(Math.round); };
      cur.read.lines = lines.map(function (l) {
        return { t: cleanMarks(l.text), c: Math.round(l.confidence || 0), b: nb(l.bbox),
                 w: (l.words || []).map(function (w) { return { t: cleanMarks(w.text), b: nb(w.bbox) }; }) };
      });
      var n = extractNames(lines);
      cur.read.nameEn = n.en; cur.read.nameAr = n.ar; cur.read.nameIdx = { en: n.enIdx, ar: n.arIdx };
      if (n.en && !cur.nameEdited.en) { $('nameEn').value = n.en; $('nameEn').classList.add('fill'); }
      if (n.ar && !cur.nameEdited.ar) { $('nameAr').value = n.ar; $('nameAr').classList.add('fill'); }
      $('nameHint').textContent = (n.en || n.ar) ? 'تحقق من الاسم وصحّحه إذا لزم' : 'لم يُقرأ اسم — يمكن كتابته (اختياري)';
    }).catch(function () { if (cur.ocrToken === token) $('nameHint').textContent = ''; });
  }
  ['en', 'ar'].forEach(function (k) {
    var id = k === 'en' ? 'nameEn' : 'nameAr';
    $(id).addEventListener('input', function () { cur.nameEdited[k] = true; this.classList.remove('fill'); });
  });

  // ---------- Layout recognition (fingerprints in layouts.json) ----------
  var LAYOUTS = null;
  function fetchLayouts() { return fetch('layouts.json').then(function (r) { return r.json(); }).then(function (j) { LAYOUTS = j; }).catch(function () {}); }
  var layoutsP = fetchLayouts();   // quick mode waits for it, and fetches it again when it failed
  // Bar-code facts used by the layout groups: only codes that were read count (unread bar areas are often other print)
  function barFeatures(bars) {
    var price = function (b) { return /^\d{1,4}\.\d{2}$/.test(b.text); };
    var codes = bars.filter(function (b) { return b.text && b.from !== 'found'; });
    return { price_bars: codes.some(price),
             code128_gtin: codes.some(function (b) { return b.format === 'CODE_128' && productGtin(b.text); }),
             bars_h_code: codes.some(function (b) { return !b.vertical && !price(b); }),
             bars_v_code: codes.some(function (b) { return b.vertical; }),
             bars_none: !codes.length };
  }
  // Share of the photo's centre in each anchor colour of layouts.json (colours.classes: hue range in degrees, least
  // saturation and brightness), e.g. Themari's teal panel. Returns {class: share 0-1}.
  function colourShares(img) {
    var C = LAYOUTS && LAYOUTS.colours; if (!C) return {};
    var c = toCanvas(img, C.side), r = C.region, names = Object.keys(C.classes), out = {};
    var x0 = Math.round(c.width * r[0]), y0 = Math.round(c.height * r[1]);
    var w = Math.max(1, Math.round(c.width * (r[2] - r[0]))), h = Math.max(1, Math.round(c.height * (r[3] - r[1])));
    var d = c.getContext('2d').getImageData(x0, y0, w, h).data, n = w * h;
    names.forEach(function (k) { out[k] = 0; });
    for (var i = 0; i < n; i++) {
      var R = d[4 * i] / 255, G = d[4 * i + 1] / 255, B = d[4 * i + 2] / 255, mx = Math.max(R, G, B), mn = Math.min(R, G, B), hue = 0;
      if (mx > mn) hue = mx === R ? ((G - B) / (mx - mn)) % 6 : mx === G ? (B - R) / (mx - mn) + 2 : (R - G) / (mx - mn) + 4;
      hue = (hue * 60 + 360) % 360;
      var sat = mx ? (mx - mn) / mx : 0;
      for (var j = 0; j < names.length; j++) {
        var k = C.classes[names[j]];
        if (hue >= k.hue[0] && hue <= k.hue[1] && sat >= k.sat && mx >= k.val) { out[names[j]]++; break; }
      }
    }
    names.forEach(function (k) { out[k] = Math.round(out[k] / n * 1000) / 1000; });
    return out;
  }
  // text = all text read on the tag; bars = readTagBars() result; colours = colourShares(). A layout's cues = its own +
  // its bar group's cues. A cue is a text pattern (re), a bar feature, or anchor colours ({class: least share}, all met).
  // Returns {id ('' = unknown), best, score, second, secondScore, hit, group}
  function detectLayout(text, bars, colours) {
    if (!LAYOUTS) return null;
    var t = normalize(text), feats = barFeatures(bars), groups = LAYOUTS.groups || {};
    var colourHit = function (want) { return Object.keys(want).every(function (k) { return ((colours || {})[k] || 0) >= want[k]; }); };
    var scored = LAYOUTS.layouts.map(function (L) {
      var s = 0, hit = [];
      L.cues.concat((groups[L.group] || {}).cues || []).forEach(function (c) {
        if (c.feature ? feats[c.feature] : c.colours ? colourHit(c.colours) : new RegExp(c.re, 'i').test(t)) { s += c.w; hit.push(c.feature || c.re || c.label); }
      });
      return { id: L.id, group: L.group || '', score: s, hit: hit };
    }).sort(function (a, b) { return b.score - a.score; });
    var best = scored[0], second = scored[1] || { id: '', score: 0 };
    var ok = best.score >= LAYOUTS.minScore && best.score - second.score >= LAYOUTS.minMargin;
    return { id: ok ? best.id : '', best: best.id, score: best.score, second: second.id, secondScore: second.score, hit: best.hit, group: ok ? best.group : '' };
  }

  // ---------- Field reading by layout (rules in layouts.json: layouts[].fields) ----------
  // Each field lists rules tried in order until one gives a value:
  //   price_bars              a bar code whose value is a price (6.75)
  //   product_bars            a product barcode in Code 128 bars (the label's own bars, not a box's EAN)
  //   app_barcode             the barcode the app already confirmed (bars + printed digits, or digits read twice)
  //   after_word {word}       the number right of an anchor word on the same line (e.g. SAR), re-read from that zone
  //   line_above {anchor, script, minWords, re}
  //                           walking up from the anchor line, the first line that is mostly 'latin' / 'arabic',
  //                           has at least minWords words and (with re) matches re; anchor = regex, or "@field"
  //                           = the line that holds another field's value
  //   line_match {re, between}  the first line matching re; with between [a, b] only lines from anchor a down to anchor b
  // Text on a found line is re-read from that line's zone of the full-resolution photo (one line at a time).
  var ZONE_H = { digits: 64, text: 70 };   // height in px the zone is enlarged to before reading
  function readFields(img, layoutId, lines, bars, appGtin) {
    var L = LAYOUTS && LAYOUTS.layouts.filter(function (x) { return x.id === layoutId; })[0];
    if (!img || !L || !L.fields) return Promise.resolve(null);
    var out = {}, used = {};
    var ls = lines.map(function (l, i) { return { i: i, t: l.t, n: normalize(l.t), b: l.b, w: l.w || [] }; });
    function cy(b) { return (b[1] + b[3]) / 2; }
    function anchorLine(a) {
      if (a.charAt(0) !== '@') { var re = new RegExp(a, 'i'); return ls.filter(function (l) { return re.test(l.n); })[0] || null; }
      var f = a.slice(1);
      if (used[f] !== undefined) return ls[used[f]];
      var v = out[f] && String(out[f].value).replace(/\D/g, '');           // a line that carries the field's digits
      return v ? ls.filter(function (l) { return l.n.replace(/\D/g, '').indexOf(v) >= 0; })[0] || null : null;
    }
    function script(t) {
      var la = (t.match(/[A-Za-z]/g) || []).length, ar = (t.match(/[ء-ي]/g) || []).length;
      return { latin: la / ((la + ar) || 1), arabic: ar / ((la + ar) || 1), ar: ar,
               words: t.split(/\s+/).filter(function (w) { return (w.match(/[A-Za-z]/g) || []).length >= 3 || (w.match(/[ء-ي]/g) || []).length >= 2; }).length };
    }
    function linesAbove(al) {                       // nearest first, overlapping the anchor line left-to-right
      return ls.filter(function (l) {
        return l.i !== al.i && cy(l.b) < al.b[1] + (al.b[3] - al.b[1]) * 0.2 && l.b[2] > al.b[0] && l.b[0] < al.b[2];
      }).sort(function (a, b) { return cy(b.b) - cy(a.b); });
    }
    function fits(l, rule) {
      var s = script(l.t);
      if (rule.script === 'latin' && s.latin < 0.6) return false;
      if (rule.script === 'arabic' && (s.arabic < 0.5 || s.ar < 4)) return false;
      if (rule.minWords && s.words < rule.minWords) return false;
      return !rule.re || new RegExp(rule.re, 'i').test(l.n);
    }
    function reread(wp, box, psm, targetH, restorePsm) {
      if (!wp) return Promise.resolve('');
      return wp.then(function (w) {
        var c = cropBox(img, { x0: box[0], y0: box[1], x1: box[2], y1: box[3] }, 0.03, 0.25, targetH);
        return w.setParameters({ tessedit_pageseg_mode: psm }).then(function () { return w.recognize(c); }).then(function (r) {
          var t = cleanMarks((r && r.data && r.data.text) || '');
          return w.setParameters({ tessedit_pageseg_mode: restorePsm }).then(function () { return t; });
        });
      }).catch(function () { return ''; });
    }
    function keep(field, t) {                        // drop the other script's noise from a re-read name line
      if (field === 'nameEn') return t.replace(/[^A-Za-z0-9&.,'\/%+\-* ]/g, ' ').replace(/\s+/g, ' ').trim();
      if (field === 'nameAr') return fixArabicUnits(t).replace(/[^ء-ي٠-٩0-9.*x× ]/g, ' ').replace(/\s+/g, ' ').trim();
      return t.trim();
    }
    function apply(field, rule) {
      if (rule.from === 'price_bars' || rule.from === 'product_bars') {
        var hit = bars.filter(function (b) {
          return rule.from === 'price_bars' ? /^\d{1,4}\.\d{2}$/.test(b.text) : b.from === 'box' && b.format === 'CODE_128' && productGtin(b.text);
        })[0];
        return hit ? { value: hit.text, box: hit.b, from: rule.from === 'price_bars' ? 'price bars' : 'barcode bars' } : null;
      }
      if (rule.from === 'app_barcode') return appGtin ? { value: appGtin, box: null, from: 'confirmed barcode' } : null;
      if (rule.from === 'after_word') {
        var at = null;
        ls.forEach(function (l) { l.w.forEach(function (w) { if (!at && normalize(w.t) === rule.word) at = { l: l, w: w }; }); });
        if (!at) return null;
        var zone = [at.w.b[2], at.l.b[1], at.l.b[2], at.l.b[3]];
        return reread(ocrWorker, zone, '7', ZONE_H.digits, '11').then(function (t) {
          var m = westernDigits(t).replace(/,/g, '.').match(/\d{1,4}\.\d{2}/);
          return m ? { value: m[0], box: zone, from: 'number after ' + rule.word.toUpperCase(), line: at.l.i } : null;
        });
      }
      if (rule.from === 'line_above') {
        var al = anchorLine(rule.anchor), ln = al && linesAbove(al).filter(function (l) { return fits(l, rule); })[0];
        if (!ln) return null;
        return reread(nameWorker, ln.b, '7', ZONE_H.text, '6').then(function (t) {
          // keep the better of the zone re-read and the whole-photo line: the one with more letters of the field's script
          var letters = function (s) { return (s.match(field === 'nameAr' ? /[ء-ي]/g : /[A-Za-z]/g) || []).length; };
          var a = keep(field, t), b = keep(field, ln.t);
          t = (letters(a) >= letters(b) ? a : b).replace(/(\s+\S)+$/, '');   // a stray single character at the end is noise
          if (rule.re) { var m = t.match(new RegExp(rule.re, 'i')) || ln.t.match(new RegExp(rule.re, 'i')); if (!m) return null; t = m[0]; }
          return t ? { value: t.slice(0, 120), box: ln.b, from: 'line above ' + rule.anchor, line: ln.i } : null;
        });
      }
      if (rule.from === 'line_match') {
        var re = new RegExp(rule.re, 'i'), pool = ls;
        if (rule.between) {
          var a = anchorLine(rule.between[0]), z = anchorLine(rule.between[1]);
          if (!a || !z) return null;
          pool = ls.filter(function (l) { return cy(l.b) >= a.b[1] && cy(l.b) <= z.b[3]; });
        }
        var lm = pool.filter(function (l) { return re.test(fixArabicUnits(l.n)); })[0];
        return lm ? { value: fixArabicUnits(lm.n).match(re)[0], box: lm.b, from: 'matching line', line: lm.i } : null;
      }
      return null;
    }
    return Object.keys(L.fields).reduce(function (p, f) {
      return p.then(function () {
        return L.fields[f].reduce(function (q, rule) {
          return q.then(function (res) { return res || apply(f, rule); });
        }, Promise.resolve(null)).then(function (res) { if (res) { out[f] = res; if (res.line !== undefined) used[f] = res.line; } });
      });
    }, Promise.resolve()).then(function () { return out; });
  }

  // ---------- PaddleOCR reader (config.js READER: 'paddle') ----------
  // Two readers on the same photo: PP-OCRv6 small (English + digits) and the PP-OCRv5 Arabic model (Arabic lines).
  // Output has the same shape the layout rules use: lines [{t, c, b, w}], geo {"6.75": {..., rh}}, names.
  var READER = (window.APP_CONFIG && window.APP_CONFIG.READER) || 'tesseract';
  var PADDLE = { dir: 'vendor/paddle/', models: 'vendor/paddle/models/', maxSide: 2000, centsZoneH: 1.3, centsTargetH: 96,
                 numberDensity: 0.8,     // a digits-only line with fewer chars than 0.8 x (width / height) is likely Arabic read as its number
                 latinConf: 0.8 };       // below this confidence a row's Latin letters may be Arabic misread (its items are re-read)
  // Every read skips the reader's result cache: its key samples only part of the pixels (two crops of the same size can
  // share it), and a cached result is the same object, whose boxes the crop reads below shift to photo coordinates
  var NO_CACHE = { noCache: true };
  var paddleP = null;
  function warmPaddle() {
    if (paddleP) return paddleP;
    paddleP = import('./' + PADDLE.dir + 'paddle.bundle.mjs').then(function (m) {
      m.ort.env.wasm.wasmPaths = new URL(PADDLE.dir, location.href).href;
      m.ort.env.wasm.proxy = true;   // the models run in a background worker: the page stays responsive during a read
      var M = PADDLE.models, sess = { executionProviders: ['wasm'] };
      var main = new m.PaddleOcrService({ session: sess, model: { detection: M + 'PP-OCRv6_small_det.ort', recognition: M + 'PP-OCRv6_small_rec.ort', charactersDictionary: M + 'ppocrv6_dict.txt' } });
      var ar = new m.PaddleOcrService({ session: sess, model: { detection: M + 'PP-OCRv6_small_det.ort', recognition: M + 'arabic_PP-OCRv5_mobile_rec_infer.onnx', charactersDictionary: M + 'ppocrv5_arabic_dict.txt' } });
      return main.initialize().then(function () { return ar.initialize(); }).then(function () { return { main: main, ar: ar }; });
    }).catch(function (e) { console.warn('PaddleOCR init failed', e); paddleP = null; throw e; });
    return paddleP;
  }
  // The Arabic model returns Arabic in display order (left to right): put a line back in reading order
  var AR_CHARS = /[؀-ۿ]/;
  function toLogical(s) {
    return String(s).trim().split(/\s+/).map(function (tok) {
      return (tok.match(/[؀-ۿ]+|[^؀-ۿ]+/g) || []).reverse()
        .map(function (r) { return AR_CHARS.test(r) ? r.split('').reverse().join('') : r; }).join('');
    }).reverse().join(' ');
  }
  function paddleLines(res, W, H, arabic) {
    var nb = function (b) { return [b.x / W * 1000, b.y / H * 1000, (b.x + b.width) / W * 1000, (b.y + b.height) / H * 1000].map(Math.round); };
    return (res.lines || []).map(function (items) {
      var w = items.map(function (it) { return { t: arabic ? toLogical(it.text) : it.text, b: nb(it.box), c: it.confidence }; });
      if (arabic) w.reverse();
      var b = [Math.min.apply(null, w.map(function (x) { return x.b[0]; })), Math.min.apply(null, w.map(function (x) { return x.b[1]; })),
               Math.max.apply(null, w.map(function (x) { return x.b[2]; })), Math.max.apply(null, w.map(function (x) { return x.b[3]; }))];
      return { t: w.map(function (x) { return x.t; }).join(' '), c: Math.round(100 * w.reduce(function (a, x) { return a + x.c; }, 0) / w.length),
               b: b, w: w.map(function (x) { return { t: x.t, b: x.b }; }) };
    }).filter(function (l) { return arabic ? (l.t.match(/[ء-ي]/g) || []).length >= 3 : !!l.t.trim(); });
  }
  // Every price-like number with its print height, plus big whole number + small 2-digit cents to its right (84. 99)
  function paddleNumbers(lines, extra) {
    var items = []; lines.forEach(function (l) { l.w.forEach(function (x) { items.push(x); }); });
    var nums = (extra || []).slice();
    items.forEach(function (x) {
      var s = westernDigits(x.t).replace(/,/g, '.'), h = x.b[3] - x.b[1];
      // "15 .99" is 15.99 (a number on its own: not inside a longer number, date or second price)
      (s.match(/(?<!\d)\d{1,4} ?\. ?\d{2}(?![\d.])|\d{1,4}\.\d{1,2}(?!\d)|\d{1,4}(?![\d.])/g) || []).forEach(function (m) {
        m = m.replace(/ /g, '');
        var v = parseFloat(m); if (!(v > 0)) return;
        nums.push({ s: m.indexOf('.') >= 0 ? v.toFixed(2) : String(parseInt(m, 10)), b: x.b, h: h });
      });
    });
    items.forEach(function (a) {
      var ma = westernDigits(a.t).match(/(\d{1,3})\.?\s*$/); if (!ma) return;
      var ha = a.b[3] - a.b[1];
      items.forEach(function (c) {
        if (c === a || !/^\d{2}$/.test(westernDigits(c.t).trim())) return;
        var hc = c.b[3] - c.b[1], cyc = (c.b[1] + c.b[3]) / 2;
        if (c.b[0] >= a.b[2] - ha * 0.3 && c.b[0] - a.b[2] < ha * 1.5 && cyc > a.b[1] - ha * 0.2 && cyc < a.b[3] + ha * 0.2 && hc < ha * 0.8)
          nums.push({ s: (parseInt(ma[1], 10) + parseInt(westernDigits(c.t), 10) / 100).toFixed(2), b: [a.b[0], a.b[1], c.b[2], a.b[3]], h: ha });
      });
    });
    var maxH = Math.max.apply(null, [1].concat(nums.map(function (x) { return x.h; }))), geo = {};
    nums.forEach(function (x) {
      var rh = x.h / maxH + (x.cents ? 0.01 : 0);
      if (!geo[x.s] || rh > geo[x.s].rh) geo[x.s] = { x0: x.b[0], y0: x.b[1], x1: x.b[2], y1: x.b[3], rh: rh, h: x.h, cx: (x.b[0] + x.b[2]) / 2, cy: (x.b[1] + x.b[3]) / 2 };
    });
    return geo;
  }
  // Promo prices: the cents are printed much smaller beside the big number and get lost. For the biggest numbers,
  // read the zone just right of the whole part on its own, enlarged, and add "whole.cents" as a candidate.
  function readCents(P, canvas, lines) {
    var items = []; lines.forEach(function (l) { l.w.forEach(function (x) { items.push(x); }); });
    var dig = items.filter(function (w) {               // not a number with a unit after it ("68 L") nor cents alone (".99")
      var t = westernDigits(w.t); return /\d/.test(t) && !/\d\s*[A-Za-zء-ي]/.test(t) && !/^\s*[.,]/.test(t);
    });
    if (!dig.length) return Promise.resolve([]);
    var maxH = Math.max.apply(null, dig.map(function (w) { return w.b[3] - w.b[1]; }));
    var big = dig.filter(function (w) { return w.b[3] - w.b[1] >= maxH * 0.7; }).slice(0, 2);
    var W = canvas.naturalWidth || canvas.width, H = canvas.naturalHeight || canvas.height, found = [];   // canvas may be the full-resolution photo
    return big.reduce(function (p, w) {
      return p.then(function () {
        var t = westernDigits(w.t), runs = t.match(/\d{1,3}/g) || [];
        if (/\d ?[.,] ?\d{2}(?!\d)/.test(t)) return;                          // the cents were read with the price: nothing to add
        var nodot = t.trim().match(/^(\d{2})(\d{2})$/);                      // "2499": whole and cents both read, only the dot lost
        if (nodot) { found.push({ s: nodot[1] + '.' + nodot[2], b: w.b, h: w.b[3] - w.b[1], cents: true }); return; }
        var whole = runs.slice().sort(function (a, b) { return b.length - a.length; })[0]; if (!whole) return;
        var end = t.indexOf(whole) + whole.length;                         // where the whole part ends, by character share
        var bx0 = w.b[0] / 1000 * W, bx1 = w.b[2] / 1000 * W, by0 = w.b[1] / 1000 * H, by1 = w.b[3] / 1000 * H, h = by1 - by0;
        var x0 = bx0 + (bx1 - bx0) * end / Math.max(1, t.length) - h * 0.1, x1 = Math.min(W, x0 + h * PADDLE.centsZoneH);
        if (x1 - x0 < 4) return;
        var s = PADDLE.centsTargetH / Math.max(1, h * 0.6);
        var c = document.createElement('canvas'); c.width = Math.max(1, Math.round((x1 - x0) * s)); c.height = Math.max(1, Math.round(h * s));
        var x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
        x.drawImage(canvas, x0, by0, x1 - x0, h, 0, 0, c.width, c.height);
        return P.main.recognize(c, NO_CACHE).then(function (r) {
          var m = westernDigits((r && r.text) || '').replace(/\s+/g, '').match(/\d{2}/);
          if (m) found.push({ s: whole + '.' + m[0], b: [w.b[0], w.b[1], Math.round(x1 / W * 1000), w.b[3]], h: w.b[3] - w.b[1], cents: true });
        }).catch(function () {});
      });
    }, Promise.resolve()).then(function () { return found; });
  }
  function isPromoLayout(id) { var L = LAYOUTS && id ? LAYOUTS.layouts.filter(function (x) { return x.id === id; })[0] : null; return !!(L && L.promo); }   // layouts.json "promo": true
  // Arabic lines: the main model returns them (nearly) empty. Re-read just those line crops with the Arabic model,
  // instead of a second full-photo pass (config PADDLE_AR: 'lines' = crops only, 'full' = whole photo again).
  function arabicLines(P, c, r1, xr, tb) {
    if ((window.APP_CONFIG && window.APP_CONFIG.PADDLE_AR) === 'full') return P.ar.recognize(c, NO_CACHE).then(function (r2) { return paddleLines(r2, c.width, c.height, true); });
    var W = c.width, H = c.height, out = [];
    // Arabic read by the English model comes out as stray letters ("ölg", "k g") or only the number in it ("175"):
    // re-read every wide line with no real English word, except a full number line (barcode digits, a price)
    var empty = (r1.lines || []).filter(function (items) {
      var t = items.map(function (it) { return it.text; }).join(' '), wide = items.filter(function (it) { return it.box.width > it.box.height * 2; });
      if (!wide.length || /[A-Za-z]{4,}/.test(t)) return false;
      var chars = t.replace(/\s/g, '').length, ratio = wide.reduce(function (a, it) { return a + it.box.width / it.box.height; }, 0);
      return !(/^[\d\s.,]+$/.test(t) && chars >= ratio * PADDLE.numberDensity);
    });
    var crops = empty.map(function (items) { return { items: items }; });
    // A row with a 4-letter Latin run is skipped above, but in a low-confidence row that run can be Arabic the English
    // model turned into Latin junk ("yall", "luoa"): each wide item of such a row on the tag (centre inside the label
    // colour box) is read again on its own. Kept: its Arabic words, on lines inside that item (the crop margin can catch
    // the lines above and below it); its Latin words are left to the English reading.
    var onTag = function (it) {
      if (!tb) return true;
      var x = (it.box.x + it.box.width / 2) / W * 1000, y = (it.box.y + it.box.height / 2) / H * 1000, px = (tb[2] - tb[0]) * TAG.pad, py = (tb[3] - tb[1]) * TAG.pad;
      return x >= tb[0] - px && x <= tb[2] + px && y >= tb[1] - py && y <= tb[3] + py;
    };
    (r1.lines || []).forEach(function (items) {
      if (empty.indexOf(items) >= 0 || !/[A-Za-z]{4,}/.test(items.map(function (it) { return it.text; }).join(' '))) return;
      items.forEach(function (it) { if (it.confidence < PADDLE.latinConf && it.box.width > it.box.height * 2 && onTag(it)) crops.push({ items: [it], own: true }); });
    });
    return crops.reduce(function (p, cr) {
      var items = cr.items;
      return p.then(function () {
        var x0 = Math.min.apply(null, items.map(function (it) { return it.box.x; })), y0 = Math.min.apply(null, items.map(function (it) { return it.box.y; }));
        var x1 = Math.max.apply(null, items.map(function (it) { return it.box.x + it.box.width; })), y1 = Math.max.apply(null, items.map(function (it) { return it.box.y + it.box.height; }));
        var ph = (y1 - y0) * 0.3; x0 = Math.max(xr ? xr[0] : 0, x0 - ph); y0 = Math.max(0, y0 - ph); x1 = Math.min(xr ? xr[1] : W, x1 + ph); y1 = Math.min(H, y1 + ph);   // not past the tag's sides
        if (x1 - x0 < 4) return;
        var cc = document.createElement('canvas'); cc.width = Math.round(x1 - x0); cc.height = Math.round(y1 - y0);
        cc.getContext('2d').drawImage(c, x0, y0, x1 - x0, y1 - y0, 0, 0, cc.width, cc.height);
        return P.ar.recognize(cc, NO_CACHE).then(function (r) {               // boxes come back in crop coordinates: shift to the photo
          (r.lines || []).forEach(function (li) { li.forEach(function (it) { it.box = { x: it.box.x + x0, y: it.box.y + y0, width: it.box.width, height: it.box.height }; }); });
          var ls = paddleLines(r, W, H, true);
          if (cr.own) {
            var top = items[0].box.y / H * 1000, bot = (items[0].box.y + items[0].box.height) / H * 1000;
            ls = ls.filter(function (l) { var cy = (l.b[1] + l.b[3]) / 2; return cy >= top && cy <= bot; }).map(function (l) {
              var w = l.w.filter(function (x) { return !/[A-Za-z]/.test(x.t); });                // drop the Latin words
              return w.length ? { t: w.map(function (x) { return x.t; }).join(' '), c: l.c, w: w,
                                  b: [Math.min.apply(null, w.map(function (x) { return x.b[0]; })), l.b[1], Math.max.apply(null, w.map(function (x) { return x.b[2]; })), l.b[3]] } : null;
            }).filter(function (l) { return l && (l.t.match(/[ء-ي]/g) || []).length >= 3; });
          }
          out = out.concat(ls);
        }).catch(function () {});
      });
    }, Promise.resolve()).then(function () { return out; });
  }
  // Zones of the recognised layout that say "reread": read that part of the tag again on its own, with the reader for
  // its script (ar = Arabic model). Returns {zone name: {t, b}}.
  function readZones(P, c, layout, tb) {
    var L = layout && layout.id && LAYOUTS ? LAYOUTS.layouts.filter(function (x) { return x.id === layout.id; })[0] : null, out = {};
    if (!L || !tb) return Promise.resolve(out);
    var W = c.width, H = c.height, rules = [];
    Object.keys(L.fields).forEach(function (f) { L.fields[f].forEach(function (r) { if (r.from === 'zone' && r.reread && r.name) rules.push(r); }); });
    return rules.reduce(function (p, r) {
      return p.then(function () {
        var x0 = (tb[0] + (tb[2] - tb[0]) * r.box[0]) / 1000 * W, y0 = (tb[1] + (tb[3] - tb[1]) * r.box[1]) / 1000 * H;
        var x1 = (tb[0] + (tb[2] - tb[0]) * r.box[2]) / 1000 * W, y1 = (tb[1] + (tb[3] - tb[1]) * r.box[3]) / 1000 * H;
        x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(W, x1); y1 = Math.min(H, y1);
        if (x1 - x0 < 4 || y1 - y0 < 4) return;
        var cc = document.createElement('canvas'); cc.width = Math.round(x1 - x0); cc.height = Math.round(y1 - y0);
        cc.getContext('2d').drawImage(c, x0, y0, x1 - x0, y1 - y0, 0, 0, cc.width, cc.height);
        var ar = r.reread === 'ar';
        return (ar ? P.ar : P.main).recognize(cc, NO_CACHE).then(function (res) {
          (res.lines || []).forEach(function (li) { li.forEach(function (it) { it.box = { x: it.box.x + x0, y: it.box.y + y0, width: it.box.width, height: it.box.height }; }); });
          var ls = paddleLines(res, W, H, ar);
          if (!ls.length) return;
          out[r.name] = { t: ls.map(function (l) { return l.t; }).join(' '),
                          b: [Math.min.apply(null, ls.map(function (l) { return l.b[0]; })), Math.min.apply(null, ls.map(function (l) { return l.b[1]; })),
                              Math.max.apply(null, ls.map(function (l) { return l.b[2]; })), Math.max.apply(null, ls.map(function (l) { return l.b[3]; }))] };
        }).catch(function () {});
      });
    }, Promise.resolve()).then(function () { return out; });
  }
  // The layout's fields that the reading missed: read each one's block (zm = zone map, 0-1000) again on its own, with the
  // reader for its script, and take the value that fits the field. A block read without a value still gives the field
  // its place (box), so every field of the layout shows where it is on the tag.
  function readMissing(img, zm, fields) {
    var miss = [];
    zm.forEach(function (z) { z.fields.forEach(function (f) { if (!(fields[f] && fields[f].value) && !miss.some(function (m) { return m.f === f; })) miss.push({ f: f, z: z }); }); });
    if (!miss.length) return Promise.resolve({});
    return warmPaddle().then(function (P) {
      var c = toCanvas(img, PADDLE.maxSide), W = c.width, H = c.height, out = {};
      return miss.reduce(function (p, m) {
        return p.then(function () {
          var b = m.z.box, x0 = Math.max(0, b[0] / 1000 * W), y0 = Math.max(0, b[1] / 1000 * H), x1 = Math.min(W, b[2] / 1000 * W), y1 = Math.min(H, b[3] / 1000 * H);
          var place = { value: '', box: m.z.box.map(Math.round), from: 'its place in the layout: ' + m.z.name };
          out[m.f] = place;
          if (x1 - x0 < 4 || y1 - y0 < 4 || m.f === 'size' || m.f === 'qty') return;   // size comes from the names; a quantity needs its word
          if (m.f === 'bars') { var d = decodeBox(img, m.z.box, false); if (d && productGtin(d.text)) out.bars = { value: d.text, box: place.box, from: 'bars read in the ' + m.z.name + ' block' }; return; }
          var cc = document.createElement('canvas'); cc.width = Math.round(x1 - x0); cc.height = Math.round(y1 - y0);
          cc.getContext('2d').drawImage(c, x0, y0, x1 - x0, y1 - y0, 0, 0, cc.width, cc.height);
          var ar = m.f === 'nameAr';
          return (ar ? P.ar : P.main).recognize(cc, NO_CACHE).then(function (res) {
            (res.lines || []).forEach(function (li) { li.forEach(function (it) { it.box = { x: it.box.x + x0, y: it.box.y + y0, width: it.box.width, height: it.box.height }; }); });
            var ls = paddleLines(res, W, H, ar); if (!ls.length) return;
            var t = ls.map(function (l) { return westernDigits(l.t); }).join(' '), v = '';
            if (['price', 'regular', 'pack', 'carton'].indexOf(m.f) >= 0) {           // the biggest-printed number with cents
              var nums = []; ls.forEach(function (l) { (westernDigits(l.t).replace(/,/g, '.').match(/\d{1,4}\.\d{2}/g) || []).forEach(function (n) { nums.push({ n: n, h: l.b[3] - l.b[1] }); }); });
              nums.sort(function (a, bb) { return bb.h - a.h; }); v = nums[0] ? nums[0].n : '';
            } else if (m.f === 'qty') v = (t.match(/\b\d{1,2}\b/) || [''])[0];
            else if (m.f === 'date') v = (t.match(/\d{1,2}[.\-\/]\d{1,2}[.\-\/]\d{2,4}/) || [''])[0];
            else if (m.f === 'barcode') v = textGtins(ls)[0] || '';
            else v = ls.map(function (l) { return l.t; }).join(' ').trim();                // names, logo: the text
            if (v) out[m.f] = { value: v, box: [Math.min.apply(null, ls.map(function (l) { return l.b[0]; })), Math.min.apply(null, ls.map(function (l) { return l.b[1]; })),
                                                Math.max.apply(null, ls.map(function (l) { return l.b[2]; })), Math.max.apply(null, ls.map(function (l) { return l.b[3]; }))],
                                from: 're-read of the ' + m.z.name + ' block' };
          }).catch(function () {});
        });
      }, Promise.resolve()).then(function () { return out; });
    });
  }
  // The big price in the layout's price block (zone with "read": "price"), read on its own: the full-photo reading
  // loses the small cents beside big digits (16.99 read as 16 or 16.91). The whole part = the tallest marks of one
  // colour side by side (a riyal sign in another colour is left out); the cents = the smaller marks right after it.
  // Each part is read enlarged.
  var PRICE_BLOCK = { side: 500, minH: 6, tall: 0.8, maxWide: 1.6, gap: 0.6, colour: 80, textH: 64, margin: 0.4,
                      centsReach: 1.3, centsMin: 0.12, centsMax: 0.95 };
  // Marks (connected blobs) in a part of the photo. Ink = pixels far from the part's main colour (its background), so red
  // and black print both count. Boxes are in the small analysis image; sc = its scale to the photo.
  function inkBlobs(img, X0, Y0, X1, Y1) {
    var sc = Math.min(1, PRICE_BLOCK.side / Math.max(X1 - X0, Y1 - Y0)), aw = Math.max(1, Math.round((X1 - X0) * sc)), ah = Math.max(1, Math.round((Y1 - Y0) * sc));
    var c = document.createElement('canvas'); c.width = aw; c.height = ah; var cx = c.getContext('2d');
    cx.drawImage(img, X0, Y0, X1 - X0, Y1 - Y0, 0, 0, aw, ah);
    var d = cx.getImageData(0, 0, aw, ah).data, N = aw * ah, bins = {}, top = -1, i, j, t;
    var key = function (p) { return (d[4 * p] >> 5) * 64 + (d[4 * p + 1] >> 5) * 8 + (d[4 * p + 2] >> 5); };
    for (i = 0; i < N; i++) { var k = key(i); bins[k] = (bins[k] || 0) + 1; if (top < 0 || bins[k] > bins[top]) top = k; }
    var br = 0, bg = 0, bb = 0, bn = 0;
    for (i = 0; i < N; i++) if (key(i) === top) { br += d[4 * i]; bg += d[4 * i + 1]; bb += d[4 * i + 2]; bn++; }
    br /= bn; bg /= bn; bb /= bn;
    var D = new Uint8Array(N), hist = []; for (t = 0; t < 256; t++) hist.push(0);
    for (i = 0; i < N; i++) { D[i] = Math.min(255, Math.round(Math.hypot(d[4 * i] - br, d[4 * i + 1] - bg, d[4 * i + 2] - bb) / 1.73)); hist[D[i]]++; }
    var sum = 0, sB = 0, wB = 0, best = 0, thr = 128;                 // Otsu threshold on the distance from the background
    for (t = 0; t < 256; t++) sum += t * hist[t];
    for (t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue; var wF = N - wB; if (!wF) break; sB += t * hist[t];
      var v = wB * wF * Math.pow(sB / wB - (sum - sB) / wF, 2); if (v > best) { best = v; thr = t; }
    }
    var lab = new Int32Array(N), comps = [], st = [];
    for (i = 0; i < N; i++) lab[i] = D[i] > thr ? -1 : -2;            // -1 = ink not yet labelled, -2 = background
    for (i = 0; i < N; i++) {
      if (lab[i] !== -1) continue;
      var o = { x0: aw, y0: ah, x1: -1, y1: -1, n: 0, r: 0, g: 0, b: 0 }; lab[i] = comps.length; comps.push(o); st.push(i);
      while (st.length) {
        j = st.pop(); var x = j % aw, y = (j / aw) | 0; o.n++; o.r += d[4 * j]; o.g += d[4 * j + 1]; o.b += d[4 * j + 2];
        if (x < o.x0) o.x0 = x; if (x > o.x1) o.x1 = x; if (y < o.y0) o.y0 = y; if (y > o.y1) o.y1 = y;
        [x > 0 ? j - 1 : -1, x < aw - 1 ? j + 1 : -1, y > 0 ? j - aw : -1, y < ah - 1 ? j + aw : -1].forEach(function (q) {
          if (q >= 0 && lab[q] === -1) { lab[q] = lab[j]; st.push(q); }
        });
      }
    }
    comps.forEach(function (m) { m.h = m.y1 - m.y0 + 1; m.w = m.x1 - m.x0 + 1; m.edge = m.x0 <= 0 || m.y0 <= 0 || m.x1 >= aw - 1 || m.y1 >= ah - 1; m.r /= m.n; m.g /= m.n; m.b /= m.n; });
    return { comps: comps, sc: sc };
  }
  function readPriceBlock(img, zm) {
    var z = (zm || []).filter(function (q) { return q.read === 'price'; })[0];
    if (!z) return Promise.resolve(null);
    return warmPaddle().then(function (P) {
      var W = img.naturalWidth || img.width, H = img.naturalHeight || img.height, PB = PRICE_BLOCK;
      var X0 = Math.max(0, z.box[0] / 1000 * W), Y0 = Math.max(0, z.box[1] / 1000 * H), X1 = Math.min(W, z.box[2] / 1000 * W), Y1 = Math.min(H, z.box[3] / 1000 * H);
      if (X1 - X0 < 4 || Y1 - Y0 < 4) return null;
      var B = inkBlobs(img, X0, Y0, X1, Y1), cs = B.comps.filter(function (m) { return !m.edge && m.h >= PB.minH; });
      if (!cs.length) return null;
      var Hm = Math.max.apply(null, cs.map(function (m) { return m.h; }));
      var big = cs.filter(function (m) { return m.h >= PB.tall * Hm && m.w <= PB.maxWide * m.h; }).sort(function (a, b) { return b.x1 - a.x1; });
      if (!big.length) return null;
      var last = big[0], h = last.h, group = [last], left = last;      // the whole part: from its last digit leftwards
      var col = function (m) { return Math.hypot(m.r - last.r, m.g - last.g, m.b - last.b); };
      big.slice(1).forEach(function (m) {
        var ov = Math.min(m.y1, last.y1) - Math.max(m.y0, last.y0);
        if (m.x1 <= left.x0 + 0.15 * h && left.x0 - m.x1 <= PB.gap * h && col(m) < PB.colour && ov > 0.5 * Math.min(m.h, h)) { group.push(m); left = m; }
      });
      var cents = cs.filter(function (m) {                              // the cents: smaller marks right after the last digit
        var cy = (m.y0 + m.y1) / 2;
        return m !== last && m.x0 >= last.x1 - 0.05 * h && m.x0 <= last.x1 + PB.centsReach * h && m.h >= PB.centsMin * h && m.h <= PB.centsMax * h && cy >= last.y0 - 0.1 * h && cy <= last.y1 + 0.1 * h;
      });
      var bbox = function (a) { return [X0 + Math.min.apply(null, a.map(function (m) { return m.x0; })) / B.sc, Y0 + Math.min.apply(null, a.map(function (m) { return m.y0; })) / B.sc,
                                         X0 + (Math.max.apply(null, a.map(function (m) { return m.x1; })) + 1) / B.sc, Y0 + (Math.max.apply(null, a.map(function (m) { return m.y1; })) + 1) / B.sc]; };
      var read = function (b) {                                         // photo px box, enlarged to ~64 px text with a white margin
        var bh = b[3] - b[1], s = PB.textH / Math.max(1, bh), m = PB.margin * bh, c = document.createElement('canvas');
        c.width = Math.round((b[2] - b[0] + 2 * m) * s); c.height = Math.round((bh + 2 * m) * s);
        var x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
        x.drawImage(img, b[0] - m, b[1] - m, b[2] - b[0] + 2 * m, bh + 2 * m, 0, 0, c.width, c.height);
        return P.main.recognize(c, NO_CACHE).then(function (r) { return westernDigits((r && r.text) || '').replace(/\n/g, ' '); });
      };
      var wb = bbox(group), cb = cents.length ? bbox(cents) : null;
      var box = function (b) { return [b[0] / W * 1000, b[1] / H * 1000, b[2] / W * 1000, b[3] / H * 1000].map(Math.round); };
      return read(wb).then(function (wt) {
        var wm = wt.match(/(\d+)\s*\./), whole = wm ? wm[1] : (wt.match(/\d+/g) || []).join('');
        var full = wt.replace(/,/g, '.').match(/(\d{1,4})\s?\.\s?(\d{2})(?!\d)/);   // cents printed as big as the rest: read with it
        var fromFull = full ? { value: parseInt(full[1], 10) + '.' + full[2], box: box(wb), whole: full[1], read: wt } : null;
        if (!whole || !cb) return fromFull;
        return read(cb).then(function (ct) {                             // the small cents: their own read comes first
          var after = ct.split('.').pop(), c2 = (/\d{2}/.test(after) ? after : ct).replace(/[^\d]/g, '');   // the digits after the dot
          if (/^0\d{2}$/.test(c2)) c2 = c2.slice(1);                     // the big dot read as 0
          if (!/^\d{2}$/.test(c2)) return fromFull;
          return { value: parseInt(whole, 10) + '.' + c2, box: box([wb[0], Math.min(wb[1], cb[1]), cb[2], Math.max(wb[3], cb[3])]), whole: whole, read: wt + ' | ' + ct };
        });
      });
    }).catch(function () { return null; });
  }
  // tb = the tag border (0-1000) or null: text whose centre is beyond the tag's left or right side belongs to the next tag
  function paddleRead(img, bars, tb, colours) {
    return warmPaddle().then(function (P) {
      var c = toCanvas(img, PADDLE.maxSide), W = c.width, H = c.height;
      var xr = tb ? [Math.max(0, (tb[0] - (tb[2] - tb[0]) * TAG.pad) / 1000 * W), Math.min(W, (tb[2] + (tb[2] - tb[0]) * TAG.pad) / 1000 * W)] : null;
      return P.main.recognize(c, NO_CACHE).then(function (r1) {
        // all text is kept here (the layout's clue words may sit anywhere); text beyond the tag's sides is dropped later,
        // with the tag border the layout gives. Only the Arabic re-read crops stop at the label-colour sides.
        return arabicLines(P, c, r1, xr, tb).then(function (arLines) {
          var lines = paddleLines(r1, W, H, false).concat(arLines)
            .sort(function (a, b) { return (a.b[1] + a.b[3]) - (b.b[1] + b.b[3]); });
          var text = lines.map(function (l) { return l.t; }).join('\n');
          var layout = detectLayout(text, bars || [], colours);
          var cents = layout && isPromoLayout(layout.id) ? readCents(P, img, lines) : Promise.resolve([]);   // cents cut from full resolution
          return cents.then(function (extra) {
            return readZones(P, c, layout, tb).then(function (zones) {
            var geo = paddleNumbers(lines, extra);
            var names = extractNames(lines.map(function (l) { return { text: l.t, confidence: l.c }; }));
            var cands = Object.keys(geo).filter(function (s) { return s.indexOf('.') >= 0 && parseFloat(s) < 1000; })
              .sort(function (a, b) { return geo[b].rh - geo[a].rh; }).slice(0, 8);
            return { lines: lines, text: text, layout: layout, geo: geo, cands: cands, cents: extra.map(function (e) { return e.s; }),
                     nameEn: names.en, nameAr: names.ar, nameIdx: { en: names.enIdx, ar: names.arIdx }, zones: zones };
            });
          });
        });
      });
    });
  }
  // Barcode printed as digits: 12-13 digit product codes in the text (spaces inside a code allowed)
  // Where a barcode's digits are printed: the part of the line that holds them (by character share), 0-1000 box
  function digitsBox(lines, code) {
    if (!code) return null;
    var want = code.replace(/^0+/, '');
    for (var i = 0; i < lines.length; i++) {
      var t = westernDigits(lines[i].t), pos = [];
      for (var j = 0; j < t.length; j++) if (/\d/.test(t[j])) pos.push(j);
      var at = pos.map(function (p) { return t[p]; }).join('').indexOf(want);
      if (at < 0) continue;
      var b = lines[i].b, c0 = pos[at], c1 = pos[at + want.length - 1] + 1, w = (b[2] - b[0]) / Math.max(1, t.length);
      return { x0: Math.round(b[0] + w * c0), y0: b[1], x1: Math.round(b[0] + w * c1), y1: b[3] };
    }
    return null;
  }
  function textGtins(lines) {
    var out = [];
    lines.forEach(function (l) {             // digit groups split by spaces (628 1036 567109); a price beside the code is not joined in
      (westernDigits(l.t).match(/\d+(?:\s+\d+)*/g) || []).forEach(function (m) {
        var g = m.split(/\s+/);
        for (var i = 0; i < g.length; i++) for (var j = i, d = ''; j < g.length && d.length < 13; j++) { d += g[j]; if (d.length >= 12 && productGtin(d)) out.push(d); }
      });
    });
    return uniqGtins(out);
  }
  var FIELD_HELPERS = { normalize: normalize, productGtin: productGtin, fixArabicUnits: fixArabicUnits };
  // Fill the form from the layout fields: what the reader is sure of goes straight into the field (purple = auto)
  function fillFromFields(f) {
    if (!f) return;
    function put(id, v) { if (!v || $(id).value) return; $(id).value = v; $(id).classList.add('fill'); $(id).classList.add('auto'); cur.input[id] = 'auto'; cur.auto[id] = v; }
    // the unit read from the tag, unless the collector already entered prices; a tag that shows no unit keeps the unit
    // the collector chose
    var given = cur.read.unitFrom && cur.read.unitFrom !== 'none';
    var typed = PRICE_FIELDS.some(function (id) { return cur.input[id] === 'typed' || cur.input[id] === 'tapped'; });
    if (given) delete cur.skipped.unit;
    if (!typed && (given || !cur.unitChosen)) setUnit(cur.read.unit || 'piece');
    // the tag shows another unit than the one the collector's prices are in, and no unit was chosen: the unit is asked
    cur.unitDiffers = given && typed && !cur.unitChosen && cur.read.unit !== 'all' && cur.read.unit !== cur.unit;
    put(cur.unit === 'all' ? 'pricePiece' : UNIT_FIELD[cur.unit], f.price && f.price.value);
    if (cur.unit === 'all') { put('pricePack', f.pack && f.pack.value); put('priceCarton', f.carton && f.carton.value); }
    if (f.regular && f.price && parseFloat(f.regular.value) > parseFloat(f.price.value)) put('priceBefore', f.regular.value);
    if (f.qty && parseInt(f.qty.value, 10) >= 2 && !wholeUnit(cur.unit) && !$('offerQty').value) { $('offerQty').value = f.qty.value; cur.input.offerQty = 'auto'; $('offerBox').open = true; }
    // a field the reading only placed (empty value: its block on the tag was found, its text not read) fills nothing
    if (f.nameEn && f.nameEn.value && !cur.nameEdited.en) { $('nameEn').value = f.nameEn.value; $('nameEn').classList.add('fill'); }
    if (f.nameAr && f.nameAr.value && !cur.nameEdited.ar) { $('nameAr').value = f.nameAr.value; $('nameAr').classList.add('fill'); }
    var bc = (f.barcode && f.barcode.value) || (f.bars && f.bars.value && productGtin(f.bars.value) ? f.bars.value : '');
    if (bc && cur.barcodeSource !== 'photo' && cur.barcodeSource !== 'typed') setBarcode(bc, 'tag');
    onPriceChange();
  }

  // ---------- Price fields ----------
  // The price section: one price in its unit (piece, pack or carton) with the regular price in the same unit, or ('all',
  // the Sharq Al Madina tags) piece, pack and carton prices together, the regular price then per piece
  var UNIT_FIELD = { piece: 'pricePiece', pack: 'pricePack', bundle: 'priceBundle', carton: 'priceCarton' };
  var UNIT_BOX = { piece: 'boxPiece', pack: 'boxPack', bundle: 'boxBundle', carton: 'boxCarton' };
  var UNIT_NAME = { piece: 'الحبة', pack: 'الباكيت', bundle: 'الشدة', carton: 'الكرتون' };
  var ALL_THREE = ['piece', 'pack', 'carton'];                   // the all-three mode (Sharq Al Madina tags)
  function wholeUnit(u) { return u === 'pack' || u === 'bundle' || u === 'carton'; }   // a price for several pieces
  function clearPrice(id) { $(id).value = ''; $(id).classList.remove('fill'); $(id).classList.remove('auto'); delete cur.input[id]; delete cur.auto[id]; }
  function setUnit(u) {
    var wf = UNIT_FIELD[cur.unit], nf = UNIT_FIELD[u];
    if (cur.unit === 'all' && u !== 'all')                       // back to one price: nothing hidden may be saved
      Object.keys(UNIT_FIELD).forEach(function (k) { if (k !== u) clearPrice(UNIT_FIELD[k]); });
    if (u === 'all' && cur.unit !== 'all')                       // the all-three mode has no شدة box: its price may not stay hidden
      Object.keys(UNIT_FIELD).forEach(function (k) {
        if (ALL_THREE.indexOf(k) >= 0) return;
        if ($(UNIT_FIELD[k]).value) toast('مُسح سعر ' + UNIT_NAME[k] + ': لا مكان له مع الحبة والباكيت والكرتون');
        clearPrice(UNIT_FIELD[k]);
      });
    // the regular price is per piece in the all-three mode, in the price's unit otherwise: entering or leaving that mode
    // with another unit makes it a different price
    if ((cur.unit === 'all') !== (u === 'all') && (cur.unit === 'all' ? 'piece' : cur.unit) !== (u === 'all' ? 'piece' : u)) clearPrice('priceBefore');
    if (wholeUnit(u)) { $('offerQty').value = ''; delete cur.input.offerQty; }   // "2 for ..." needs a piece price
    $('qtyBox').classList.toggle('hidden', wholeUnit(u));
    if (wf && nf && wf !== nf && $(wf).value && !$(nf).value) {   // one-price mode: the price moves with its unit
      $(nf).value = $(wf).value; $(nf).className = $(wf).className; cur.input[nf] = cur.input[wf]; cur.auto[nf] = cur.auto[wf];
      $(wf).value = ''; $(wf).classList.remove('fill'); $(wf).classList.remove('auto'); delete cur.input[wf]; delete cur.auto[wf];
    }
    cur.unit = u;
    var all = u === 'all';
    Object.keys(UNIT_FIELD).forEach(function (k) {
      var show = all ? ALL_THREE.indexOf(k) >= 0 : k === u, tg = document.querySelector('#targets .tgt[data-f="' + UNIT_FIELD[k] + '"]');
      $(UNIT_BOX[k]).classList.toggle('hidden', !show); if (tg) tg.classList.toggle('hidden', !show);
    });
    $('priceGrid').classList.toggle('one', !all);
    $('unitBox').classList.toggle('hidden', all);
    $('allPricesBtn').textContent = all ? 'سعر واحد بوحدته' : '+ حبة وباكيت وكرتون معاً';
    $('beforeLabel').textContent = all ? 'سعر الحبة قبل العرض' : 'السعر العادي (قبل العرض) — لنفس الوحدة';
    Array.prototype.forEach.call(document.querySelectorAll('#unitChips .tgt'), function (b) { b.classList.toggle('sel', b.getAttribute('data-unit') === u); });
    if (!all && cur.target !== 'priceBefore') setTarget(nf);
    onPriceChange();
  }
  // the collector's own unit choice: it ends a skipped unit and stays when a later tag photo shows no unit
  function chooseUnit(u) { cur.unitChosen = true; delete cur.skipped.unit; setUnit(u); }
  Array.prototype.forEach.call(document.querySelectorAll('#unitChips .tgt'), function (b) {
    b.addEventListener('click', function () { chooseUnit(b.getAttribute('data-unit')); });
  });
  $('allPricesBtn').addEventListener('click', function () {
    if (cur.unit !== 'all') return chooseUnit('all');
    // back to one price: the first unit with a price keeps it (setUnit clears the others); that unit is the app's pick,
    // not the collector's, so a later tag photo with no unit still asks
    cur.unitChosen = false;
    setUnit(['piece', 'pack', 'carton'].filter(function (k) { return $(UNIT_FIELD[k]).value; })[0] || 'piece');
  });
  function setTarget(f) {
    cur.target = f;
    Array.prototype.forEach.call(document.querySelectorAll('#targets .tgt'), function (b) {
      b.classList.toggle('sel', b.getAttribute('data-f') === f);
    });
  }
  Array.prototype.forEach.call(document.querySelectorAll('#targets .tgt'), function (b) {
    b.addEventListener('click', function () { setTarget(b.getAttribute('data-f')); });
  });
  function nextEmptyTarget() {
    if (cur.unit !== 'all') return $(UNIT_FIELD[cur.unit]).value ? 'priceBefore' : UNIT_FIELD[cur.unit];
    var order = ['pricePiece', 'pricePack', 'priceCarton'];
    for (var i = 0; i < order.length; i++) if (!$(order[i]).value) return order[i];
    return cur.target;
  }
  function renderCands(list) {
    var box = $('priceCands'); box.innerHTML = '';
    list.forEach(function (v) {
      var b = document.createElement('button'); b.className = 'cand'; b.textContent = v;
      b.onclick = function () {
        var f = cur.target;
        $(f).value = v; cur.input[f] = 'tapped';
        $(f).classList.add('fill'); $(f).classList.remove('auto');
        if (f !== 'priceBefore') setTarget(nextEmptyTarget());
        onPriceChange();
      };
      box.appendChild(b);
    });
  }

  $('priceBtn').addEventListener('click', function () { if (quickMode) return quickPick('quickFile'); openCamera('priceFile'); });
  // Tag photos picked from the gallery (one or more): read one at a time; the collector checks the fields and saves, then
  // the next photo opens. Each goes through the same reading as a camera photo (fed to the priceFile input).
  var batch = { files: [], i: 0 }, galleryFeed = false;
  function showBatch() {
    var on = batch.files.length > 0;
    $('batchBox').classList.toggle('hidden', !on);
    if (on) $('batchLabel').textContent = '🖼️ صورة ' + batch.i + ' من ' + batch.files.length;
  }
  function nextFromBatch() {
    if (batch.i >= batch.files.length) { batch = { files: [], i: 0 }; showBatch(); toast('✔ انتهت صور المعرض'); return; }
    var f = batch.files[batch.i++], dt = new DataTransfer();
    showBatch(); dt.items.add(f);
    galleryFeed = true; $('priceFile').files = dt.files; $('priceFile').dispatchEvent(new Event('change'));
  }
  $('galleryBtn').addEventListener('click', function () { if (quickMode) return quickPick('galleryFile'); $('galleryFile').click(); });
  $('galleryFile').addEventListener('change', function () {
    var fs = Array.prototype.slice.call(this.files || []); this.value = '';
    if (!fs.length) return;
    if (quickMode) { quickAdd(fs, true); return; }             // quick mode: stored and read in the background
    if (formHasData() && !window.confirm('سيُمسح الإدخال الحالي غير المحفوظ. متابعة؟')) return;
    batch = { files: [], i: 0 }; clearForm();
    batch = { files: fs, i: 0 }; nextFromBatch();
  });
  $('batchSkip').addEventListener('click', function () { if (!savingEntry) resetForm(); });   // resetForm opens the next photo
  $('batchStop').addEventListener('click', function () { batch = { files: [], i: 0 }; showBatch(); });
  $('barcodeGalleryFile').addEventListener('change', function () {
    var f = this.files && this.files[0]; this.value = '';
    if (!f) return;
    var dt = new DataTransfer(); dt.items.add(f); $('barcodeFile').files = dt.files; $('barcodeFile').dispatchEvent(new Event('change'));
  });

  // Checked reading in both modes: the quick camera uses its own input (quickFile); test pages (review.html) feed photos here
  $('priceFile').addEventListener('change', function () {
    var f = this.files && this.files[0]; this.value = '';
    if (!f) return;
    // a gallery photo: taken earlier, so its own time is kept and the phone's location now is not saved with it
    cur.fromGallery = galleryFeed; cur.photoTime = f.lastModified; galleryFeed = false; cur.reading = true;
    PRICE_FIELDS.forEach(function (id) { if (cur.input[id] === 'auto') clearPrice(id); });
    if (cur.input.offerQty === 'auto') { $('offerQty').value = ''; delete cur.input.offerQty; }
    if (!cur.nameEdited.en) $('nameEn').value = ''; if (!cur.nameEdited.ar) $('nameAr').value = '';
    cur.skipped = {}; cur.answered = {}; cur.noBarcode = false; cur.unitDiffers = false;   // a new tag photo: what it misses is asked again
    refreshBarcodeCard();
    renderCands([]);
    msg('priceMsg', '<span class="spin"></span> جارٍ قراءة الملصق…'); msg('layoutMsg', '');
    cur.twoTags = false; cur.read = {};
    if (cur.barcodeSource === 'tag') { $('barcodeVal').value = ''; cur.barcodeSource = ''; cur.gtinBox = null; refreshBarcodeCard(); }
    refreshLocation();
    var token = (cur.ocrToken = uuid());
    if (READER === 'paddle') { paddlePhoto(f, token); return; }
    var shop = currentShop();
    var namesDone = Promise.resolve(), photoImg = null;
    loadImage(f).then(function (o) {
      photoImg = o.img;
      setThumb('priceThumb', o.url);
      cur.pricePhoto = jpeg(o.img);
      namesDone = readNames(o.img, token);                       // runs in parallel on its own reader

      var needBarcode = function () { return cur.barcodeSource !== 'photo' && cur.barcodeSource !== 'typed'; };
      // Every bar code printed on the tag (product barcode, and on some layouts a price code)
      var bars = needBarcode() ? readTagBars(o.img) : Promise.resolve([]);

      var w = warmOcr();
      if (!w) throw new Error('ocr');
      var runs = [], learned = false, lastPred = '';
      var ocr = w.then(function (worker) {
        // Two reading modes: 6 = text block (plain shelf tags behind shiny strips), 11 = scattered text
        // (big promo prices); several sizes for big vs small print. Stops early when a learned layout
        // has confidently filled every learned field.
        var passes = [{ size: 1000, psm: '6' }, { size: 1000, psm: '11' }, { size: 1600, psm: '6' }, { size: 1600, psm: '11' }, { size: 700, psm: '11' }];
        return passes.reduce(function (p, pass) {
          return p.then(function () {
            if (cur.ocrToken !== token || learned) return;
            var cv = prepForOcr(o.img, pass.size);
            return worker.setParameters({ tessedit_pageseg_mode: pass.psm }).then(function () { return worker.recognize(cv); }).then(function (r) {
              var pw = parseWords((r && r.data && r.data.words) || [], cv.width, cv.height);
              pw.joined = gtinFromText((r && r.data && r.data.text) || '');   // digit groups "6 294011 617430": confirms bars only
              runs.push(pw);
              if (cur.ocrToken !== token) return;
              var shown = rankCandidates(runs);
              renderCands(shown);
              cur.geo = candidateGeo(runs);
              var pred = predictFields(shop, cur.geo, shown);
              if (LAYOUT_AUTOFILL && pred.active.length) {
                applyPrediction(pred);
                // Stop early only when every learned field is filled and two passes in a row agree
                var key = JSON.stringify(pred.assign);
                if (pred.active.every(function (fl) { return pred.assign[fl] !== undefined; }) && key === lastPred) learned = true;
                lastPred = key;
              }
            });
          });
        }, Promise.resolve()).then(function () { return worker.setParameters({ tessedit_pageseg_mode: '11' }); });
      });
      return Promise.all([bars, ocr]).then(function (res) {
        if (cur.ocrToken !== token) return null;
        cur.read.bars = res[0];
        // A bar code read from the whole photo counts only when the same number was also read as printed digits.
        // In testing, unconfirmed bar reads included neighbouring labels, product boxes and false 8-digit codes.
        var textSeen = [];
        runs.forEach(function (r) {
          (r.gtins || []).forEach(function (x) { textSeen.push(typeof x === 'string' ? x : x.g); });
          if (r.joined) textSeen.push(r.joined);
        });
        var barG = uniqGtins(res[0].filter(function (b) { return (b.from === 'photo' || b.from === 'box') && productGtin(b.text); }).map(function (b) { return b.text; }))
          .filter(function (g) { return textSeen.some(function (s) { return s.padStart(14, '0') === g.padStart(14, '0'); }); });
        var found = barG.length ? barG : uniqGtins(acceptedGtins(runs));
        cur.read.gtinFrom = barG.length ? 'bars+text' : (found.length ? 'text' : '');
        if (found.length || !needBarcode()) return { found: found, gtin: found[0] || null };
        msg('priceMsg', '<span class="spin"></span> تمت قراءة الأسعار — جارٍ البحث عن الباركود في الملصق…');
        var box = LAYOUT_AUTOFILL ? learnedBarcodeBox(shop) : null;
        return w.then(function (worker) {
          return (box ? readLearnedBarcode(worker, o.img, box) : Promise.resolve(null)).then(function (g) {
            if (g) { cur.gtinBox = box; return g; }
            return readBarcodeLines(worker, o.img, runs);
          });
        }).then(function (g) { return { found: g ? [g] : [], gtin: g }; });
      }).then(function (b) {
        if (!b) return null;
        if (b.gtin && !cur.gtinBox) cur.gtinBox = gtinBox(runs, b.gtin);
        return { list: rankCandidates(runs), gtin: b.gtin, found: b.found };
      });
    }).then(function (r) {
      if (!r) return;
      return namesDone.then(function () { return r; });
    }).then(function (r) {
      if (!r || cur.ocrToken !== token) return;
      cur.read.cands = r.list; cur.read.gtin = r.gtin || '';
      cur.read.geo = cur.geo; cur.read.gtinBox = cur.gtinBox;    // positions (0-1000 of the photo) for the review page
      cur.read.layout = detectLayout(cur.read.text || '', cur.read.bars || []);
      msg('priceMsg', '<span class="spin"></span> جارٍ قراءة حقول الملصق…');
      return readFields(photoImg, cur.read.layout && cur.read.layout.id, cur.read.lines || [], cur.read.bars || [], r.gtin || '')
        .then(function (fields) { cur.read.fields = fields; return r; }, function () { return r; });
    }).then(function (r) {
      if (!r || cur.ocrToken !== token) return;
      window.__ps.lastRead = cur.read;                            // for the test harness
      renderCands(r.list);
      if (r.found && r.found.length >= 2) {
        // Two different product barcodes on one photo = probably two tags: ask for a retake
        cur.twoTags = true;
        msg('priceMsg', '⚠ يبدو أن الصورة تحتوي على ملصقين لمنتجين مختلفين. أعد تصوير ملصق المنتج المطلوب فقط.', 'err');
        updateSave();
        return;
      }
      if (r.gtin && cur.barcodeSource !== 'photo' && cur.barcodeSource !== 'typed') setBarcode(r.gtin, 'tag');
      if (r.list.length) msg('priceMsg', 'تمت القراءة. تحقق من الأسعار بالأسفل.', 'ok');
      else msg('priceMsg', 'لم يتم العثور على أرقام. اكتب الأسعار يدوياً.', 'warn');
      updateSave();
    }).catch(function () {
      msg('priceMsg', 'تعذرت القراءة التلقائية. اكتب الأسعار يدوياً.', 'warn'); updateSave();
    });
  });

  // ---------- Our model (tag parts: price, regular, barcode, name) ----------
  // The file config MODEL (vendor/model/model.json) names the model and how it is used. It runs in the PaddleOCR
  // bundle's onnxruntime, in the same background worker.
  var modelP = null;
  function warmModel() {
    if (modelP) return modelP;
    var url = new URL((window.APP_CONFIG || {}).MODEL, location.href);
    var get = function (u, as) { return fetch(u).then(function (r) { if (!r.ok) throw new Error(u + ' ' + r.status); return r[as](); }); };
    modelP = warmPaddle().then(function () {
      return Promise.all([import('./' + PADDLE.dir + 'paddle.bundle.mjs'), get(url.href, 'json')]);
    }).then(function (a) {
      return get(new URL(a[1].file, url).href, 'arrayBuffer').then(function (buf) {
        return a[0].ort.InferenceSession.create(new Uint8Array(buf), { executionProviders: ['wasm'] });
      }).then(function (sess) { return { ort: a[0].ort, sess: sess, cfg: a[1] }; });
    }).catch(function (e) { console.warn('model init failed', e); modelP = null; throw e; });
    return modelP;
  }
  // Every number on the tag with its box (0-1000), as in the measurement (training/runs/code/numfind.py): each one kept,
  // and a big whole number + small 2-digit cents to its right joined, with the box around both
  function modelNumbers(lines) {
    var items = []; lines.forEach(function (l) { (l.w || []).forEach(function (x) { items.push(x); }); });
    var nums = [];
    items.forEach(function (x) {
      (westernDigits(x.t).replace(/,/g, '.').match(/(?<!\d)\d{1,4} ?\. ?\d{2}(?![\d.])|\d{1,4}\.\d{1,2}(?!\d)|\d{1,4}(?![\d.])/g) || []).forEach(function (m) {
        m = m.replace(/ /g, ''); var v = parseFloat(m); if (!(v > 0)) return;
        nums.push({ s: m.indexOf('.') >= 0 ? v.toFixed(2) : String(parseInt(m, 10)), h: x.b[3] - x.b[1], b: x.b });
      });
    });
    items.forEach(function (a) {
      var ma = westernDigits(a.t).match(/(\d{1,3})\.?\s*$/); if (!ma) return;
      var ha = a.b[3] - a.b[1];
      items.forEach(function (c) {
        if (c === a || !/^\d{2}$/.test(westernDigits(c.t).trim())) return;
        var hc = c.b[3] - c.b[1], cyc = (c.b[1] + c.b[3]) / 2;
        if (c.b[0] >= a.b[2] - ha * 0.3 && c.b[0] - a.b[2] < ha * 1.5 && cyc > a.b[1] - ha * 0.2 && cyc < a.b[3] + ha * 0.2 && hc < ha * 0.8)
          nums.push({ s: (parseInt(ma[1], 10) + parseInt(westernDigits(c.t), 10) / 100).toFixed(2), h: ha,
                      b: [Math.min(a.b[0], c.b[0]), Math.min(a.b[1], c.b[1]), Math.max(a.b[2], c.b[2]), Math.max(a.b[3], c.b[3])] });
      });
    });
    return nums;
  }
  // Our model on the tag in frame (the photo as read; tb = the app's tag box or null): the crop it saw, the top box of
  // each part with its score (0-1000 of the frame, as the text lines), and the price = the tallest decimal number whose
  // box covers at least model.json "cover" of the price box. A tag box with a side under model.json "minTagSide" is not
  // a tag (a strip): the whole photo is read, as when there is no tag box
  function modelRead(frame, tb, lines) {
    var t0 = Date.now();
    return warmModel().then(function (M) {
      var C = M.cfg, W = frame.naturalWidth || frame.width, H = frame.naturalHeight || frame.height, crop = [0, 0, W, H];
      if (tb && Math.min(tb[2] - tb[0], tb[3] - tb[1]) < C.minTagSide) tb = null;
      if (tb) {
        var x0 = tb[0] / 1000 * W, y0 = tb[1] / 1000 * H, x1 = tb[2] / 1000 * W, y1 = tb[3] / 1000 * H, tw = x1 - x0, th = y1 - y0;
        crop = [Math.floor(Math.max(0, x0 - C.margin * tw)), Math.floor(Math.max(0, y0 - C.margin * th)),
                Math.floor(Math.min(W, x1 + C.margin * tw) + 0.999), Math.floor(Math.min(H, y1 + C.margin * th) + 0.999)];
      }
      var cw = crop[2] - crop[0], ch = crop[3] - crop[1], s = C.cropSide / Math.max(cw, ch);
      var a = document.createElement('canvas'); a.width = Math.round(cw * s); a.height = Math.round(ch * s);
      var ax = a.getContext('2d'); ax.imageSmoothingQuality = 'high';
      ax.drawImage(frame, crop[0], crop[1], cw, ch, 0, 0, a.width, a.height);
      var N = C.input, r = Math.min(N / a.height, N / a.width);        // letterbox at the top-left, as in training
      var b = document.createElement('canvas'); b.width = b.height = N;
      var bx = b.getContext('2d'); bx.fillStyle = 'rgb(' + C.pad + ',' + C.pad + ',' + C.pad + ')'; bx.fillRect(0, 0, N, N);
      bx.drawImage(a, 0, 0, Math.floor(a.width * r), Math.floor(a.height * r));
      var px = bx.getImageData(0, 0, N, N).data, x = new Float32Array(3 * N * N);
      for (var i = 0; i < N * N; i++) { x[i] = px[i * 4 + 2]; x[N * N + i] = px[i * 4 + 1]; x[2 * N * N + i] = px[i * 4]; }   // B, G, R planes, 0-255
      var feed = {}; feed[M.sess.inputNames[0]] = new M.ort.Tensor('float32', x, [1, 3, N, N]);
      return M.sess.run(feed).then(function (out) {
        // rows: cx, cy, w, h (input px), objectness, part scores; a row's part is its best score; top row per part
        var o = out[M.sess.outputNames[0]], d = o.data, K = o.dims[2], nc = C.classes.length, top = {};
        for (var j = 0; j < o.dims[1]; j++) {
          var p = j * K, c = 0;
          for (var k = 1; k < nc; k++) if (d[p + 5 + k] > d[p + 5 + c]) c = k;
          var sc = d[p + 4] * d[p + 5 + c], part = C.classes[c];
          if (sc >= C.conf && (!top[part] || sc > top[part].s)) top[part] = { s: sc, p: p };
        }
        var fx = function (v, o0, L) { return ((v / r) / s + o0) / L * 1000; };   // input px -> 0-1000 of the frame
        var box = function (p) { return [fx(d[p] - d[p + 2] / 2, crop[0], W), fx(d[p + 1] - d[p + 3] / 2, crop[1], H), fx(d[p] + d[p + 2] / 2, crop[0], W), fx(d[p + 1] + d[p + 3] / 2, crop[1], H)]; };
        var r1 = function (v) { return Math.round(v * 10) / 10; }, boxes = {};
        Object.keys(top).forEach(function (k) { boxes[k] = { b: box(top[k].p).map(r1), s: Math.round(top[k].s * 1e4) / 1e4 }; });
        var pb = top.price ? box(top.price.p) : null, pick = null;
        if (pb) modelNumbers(lines).forEach(function (n) {
          var iw = Math.min(n.b[2], pb[2]) - Math.max(n.b[0], pb[0]), ih = Math.min(n.b[3], pb[3]) - Math.max(n.b[1], pb[1]);
          var inBox = iw > 0 && ih > 0 && iw * ih >= C.cover * (pb[2] - pb[0]) * (pb[3] - pb[1]);
          if (inBox && n.s.indexOf('.') >= 0 && parseFloat(n.s) < C.numberMax && (!pick || n.h > pick.h)) pick = n;
        });
        return { v: C.version, ms: Date.now() - t0, crop: [crop[0] / W, crop[1] / H, crop[2] / W, crop[3] / H].map(function (v) { return r1(v * 1000); }),
                 wholePhoto: !tb, boxes: boxes, price: pick ? pick.s : '',
                 how: !pb ? 'no price box' : pick ? 'tallest number covering the price box' : 'no number in the price box' };
      });
    });
  }

  // Where each part of an entry comes from, kept in App read (src)
  var READ_SRC = { price: 'model', name: 'general reading', barcode: 'general reading', unit: 'not read', regular: 'not read',
                   fields: 'layout rules, kept for comparison only' };

  // The tag reading itself, the same in both modes (PaddleOCR): straighten, bars, text, layout, fields, unit. Fills rd
  // (the read record) and returns {pr, found}; null when alive() turns false (a newer photo replaced this one)
  function paddleTag(img, rd, alive) {
    var level = null;                                              // the photo turned level, kept for the layout's colour blocks
    var readAt = function (deg) {                                  // read the tag turned by deg; boxes are in this frame
      var src = deg ? turnCanvas(img, deg) : img;
      rd.angle = deg; level = src;
      rd.tagBox = tagBox(src);                                     // the tag's border (label colour around the centre)
      rd.colours = colourShares(src);                              // anchor colours (e.g. Themari's teal panel) for the layout
      // the bars are read even when the barcode is already typed or photographed: they also place the tag's border and
      // layout (the barcode found is used only when the collector has not given one)
      return readTagBars(src).then(function (b) {
        if (!alive()) return null;
        rd.bars = b;
        return paddleRead(src, b, rd.tagBox, rd.colours);
      });
    };
    var deg = tagAngle(img);
    return readAt(deg).then(function (pr) {
      // a wrong straightening angle (set by the goods behind the tag) can leave almost nothing readable: read as taken
      if (!deg || !pr || pr.lines.length >= STRAIGHT.minLines || !alive()) return pr;
      return readAt(0);
    }).then(function (pr) {
      if (!pr || !alive()) return null;
      rd.lines = pr.lines; rd.text = pr.text; rd.layout = pr.layout; rd.geo = pr.geo; rd.cents = pr.cents; rd.zones = pr.zones;
      rd.nameEn = pr.nameEn; rd.nameAr = pr.nameAr; rd.nameIdx = pr.nameIdx; rd.cands = pr.cands; rd.reader = 'paddle';
      // Barcode: bars from the whole photo count when the same number is printed as digits; else the printed digits
      var tg = textGtins(pr.lines);
      var barG = uniqGtins((rd.bars || []).filter(function (x) { return (x.from === 'photo' || x.from === 'box') && productGtin(x.text); }).map(function (x) { return x.text; }))
        .filter(function (g) { return tg.some(function (s) { return s.padStart(14, '0') === g.padStart(14, '0'); }); });
      var found = barG.length ? barG : tg;
      rd.gtin = found[0] || ''; rd.gtinFrom = barG.length ? 'bars+text' : (found.length ? 'text' : '');
      rd.gtinBox = digitsBox(pr.lines, rd.gtin);
      var L = LAYOUTS && pr.layout && pr.layout.id ? LAYOUTS.layouts.filter(function (x) { return x.id === pr.layout.id; })[0] : null;
      var rin = { lines: pr.lines, geo: pr.geo, bars: rd.bars || [], gtin: rd.gtin, gtinBox: rd.gtinBox, tagBox: rd.tagBox, zones: pr.zones,
                  nameEn: pr.nameEn, nameAr: pr.nameAr, nameIdx: pr.nameIdx };
      rd.fields = L && window.PSFields ? window.PSFields.extract(L, rin, FIELD_HELPERS) : null;
      // The layout's colour blocks (e.g. Hala's yellow price box), grown from a field inside them: they fix the tag's sides
      rd.blocks = {};
      ((L && L.blocks) || []).forEach(function (bl) {
        var f = rd.fields && rd.fields[bl.seed], b = f && f.box && level ? tagBox(level, f.box) : null;
        var s = b && f.box, holds = s && b[0] <= s[0] + BLOCK_HOLD && b[2] >= s[2] - BLOCK_HOLD;
        // kept when it spans the field it grew from left to right (up-down the field's box can take in the next line)
        // and did not spill to the photo edge
        if (holds && b[0] > BLOCK_EDGE && b[1] > BLOCK_EDGE && b[2] < 1000 - BLOCK_EDGE && b[3] < 1000 - BLOCK_EDGE) rd.blocks[bl.seed] = b;
      });
      rd.tagBorder = window.PSFields ? window.PSFields.border(rd.tagBox, rd.fields, L, rd.blocks) : rd.tagBox;   // border to show
      // The layout's zones placed in that border: read the fields again, each from its own zone; the anchors found
      // (bar codes, logo / store sign, prices) that sit in their own zone confirm the zone map
      var zm = L && window.PSFields && level ? window.PSFields.zoneMap(L, rd.tagBorder, (level.naturalWidth || level.width) / (level.naturalHeight || level.height), LAYOUTS.wideRatio) : null;
      if (zm) {
        // Second reading of the fields: only the text inside the tag border's sides (the rest belongs to the next tag),
        // and each field from its own block when the anchors confirm the block layout
        var bw = rd.tagBorder[2] - rd.tagBorder[0], sx0 = rd.tagBorder[0] - bw * TAG.pad, sx1 = rd.tagBorder[2] + bw * TAG.pad;
        var inSides = function (b) { var x = (b[0] + b[2]) / 2; return x >= sx0 && x <= sx1; };
        var lines2 = pr.lines.map(function (l) { var w = (l.w || []).filter(function (x) { return inSides(x.b); }); return w.length === (l.w || []).length ? l : w.length ? { t: w.map(function (x) { return x.t; }).join(' '), c: l.c, w: w,
          b: [Math.min.apply(null, w.map(function (x) { return x.b[0]; })), l.b[1], Math.max.apply(null, w.map(function (x) { return x.b[2]; })), l.b[3]] } : null; }).filter(Boolean);
        var geo2 = {}; Object.keys(pr.geo).forEach(function (k) { var g = pr.geo[k]; if (inSides([g.x0, g.y0, g.x1, g.y1])) geo2[k] = g; });
        var nm2 = extractNames(lines2.map(function (l) { return { text: l.t, confidence: l.c }; }));
        var rin2 = Object.assign({}, rin, { lines: lines2, geo: geo2, nameEn: nm2.en, nameAr: nm2.ar, nameIdx: { en: nm2.enIdx, ar: nm2.arIdx } });
        var first = window.PSFields.confirmZones(zm, rd.fields), strict = window.PSFields.zonesTrusted(first);
        rd.fields = window.PSFields.extract(L, Object.assign({}, rin2, { zoneMap: zm, zoneStrict: strict }), FIELD_HELPERS);
        rd.zoneMap = zm; rd.zoneCheck = first; rd.zoneCheck.strict = strict;
      }
      // The big price read again from its own block (layouts whose price zone says "read": "price"). A promo price is
      // below the struck regular price: a riyal sign read as a leading digit is dropped; a regular price that was
      // paired with the old (wrong) price is chosen again: the biggest-printed price above the new one
      return (zm ? readPriceBlock(level, zm) : Promise.resolve(null)).then(function (pb) {
        rd.priceBlock = pb;
        if (pb && rd.fields && alive()) {
          var reg = rd.fields.regular && parseFloat(rd.fields.regular.value), cents = pb.value.split('.')[1];
          if (reg && parseFloat(pb.value) >= reg && pb.whole.length >= 3) pb.value = parseInt(pb.whole.slice(1), 10) + '.' + cents;
          var v = parseFloat(pb.value);
          rd.fields.price = { value: pb.value, box: pb.box, from: 'price block read on its own' };
          if (reg && v >= reg) {
            var up = Object.keys(geo2).filter(function (k) { return k.indexOf('.') >= 0 && parseFloat(k) > v && v >= parseFloat(k) * 0.3; })
              .sort(function (a, b) { return geo2[b].rh - geo2[a].rh; })[0];
            if (up) rd.fields.regular = { value: up, box: [geo2[up].x0, geo2[up].y0, geo2[up].x1, geo2[up].y1], from: 'struck regular price (above the block price)' };
            else delete rd.fields.regular;
          }
        }
        // Every field of the layout gets its place: a field the reading missed is read again inside its own block
        return zm ? readMissing(level, zm, rd.fields || {}) : {};
      }).then(function (extra) {
        if (!alive()) return null;
        Object.keys(extra).forEach(function (f) { rd.fields = rd.fields || {}; rd.fields[f] = extra[f]; });
        var pu = !L || !window.PSFields ? { unit: 'piece', from: 'none' } : L.prices === 'all' ? { unit: 'all', from: 'layout' } : window.PSFields.priceUnit(L, rd, LAYOUTS.units, FIELD_HELPERS);
        rd.unit = pu.unit; rd.unitFrom = pu.from;
        // Our model on the same tag (a model that fails to run leaves its error in the read; the rest is kept)
        return modelRead(level, rd.tagBox, pr.lines).catch(function (e) { console.warn('model read failed', e); return { error: String(e && e.message || e) }; });
      }).then(function (m) {
        if (!m || !alive()) return null;
        rd.model = m;
        return { pr: pr, found: found };
      });
    });
  }

  // Price-tag photo with the PaddleOCR reader (checked mode): read the tag (paddleTag), then fill the form
  function paddlePhoto(file, token) {
    $('nameHint').innerHTML = '<span class="spin"></span> جارٍ قراءة الملصق…';
    var alive = function () { return cur.ocrToken === token; };   // false once a newer photo replaced this one
    loadImage(file).then(function (o) {
      if (!alive()) return null;
      setThumb('priceThumb', o.url);
      cur.pricePhoto = jpeg(o.img);
      return paddleTag(o.img, cur.read, alive);
    }).then(function (r) {
      if (!r || !alive()) return;
      var rd = cur.read, pr = r.pr, found = r.found;
      window.__ps.lastRead = rd;                                   // for the test harness
      renderCands(pr.cands);
      if (found.length >= 2) {
        cur.twoTags = true;
        msg('priceMsg', '⚠ يبدو أن الصورة تحتوي على ملصقين لمنتجين مختلفين. أعد تصوير ملصق المنتج المطلوب فقط.', 'err');
      } else {
        // our model reads the price; name and barcode come from the general reading (READ_SRC), not the layout rules
        if (pr.nameEn && !cur.nameEdited.en) { $('nameEn').value = pr.nameEn; $('nameEn').classList.add('fill'); }
        if (pr.nameAr && !cur.nameEdited.ar) { $('nameAr').value = pr.nameAr; $('nameAr').classList.add('fill'); }
        if (rd.gtin && cur.barcodeSource !== 'photo' && cur.barcodeSource !== 'typed') setBarcode(rd.gtin, 'tag');
        var mp = rd.model && rd.model.price, pf = cur.unit === 'all' ? 'pricePiece' : UNIT_FIELD[cur.unit];
        if (mp && !$(pf).value) { $(pf).value = mp; $(pf).classList.add('fill'); $(pf).classList.add('auto'); cur.input[pf] = 'auto'; cur.auto[pf] = mp; onPriceChange(); }
        if (!(rd.layout && rd.layout.id)) {                       // no layout for this tag: keep the full photo (for layouts and for teaching our model)
          rd.layoutUnknown = true;
          var fr = new FileReader(); fr.onload = function () { if (cur.ocrToken === token) cur.pricePhoto = fr.result; }; fr.readAsDataURL(file);
        }
        msg('priceMsg', mp ? 'قرأ نموذجنا السعر — تحقق منه ومن باقي الحقول قبل الحفظ.' : 'لم يجد نموذجنا السعر في هذه الصورة — اكتب الأسعار يدوياً.', mp ? 'ok' : 'warn');
      }
      $('nameHint').textContent = ($('nameEn').value || $('nameAr').value) ? 'تحقق من الاسم وصحّحه إذا لزم' : 'لم يُقرأ اسم — يمكن كتابته (اختياري)';
      cur.reading = false; askNext();
      updateSave();
    }).catch(function (e) {
      console.warn('paddle read failed', e);
      if (cur.ocrToken !== token) return;
      $('nameHint').textContent = ''; cur.reading = false; askNext();
      msg('priceMsg', cur.pricePhoto ? 'تعذرت القراءة التلقائية. اكتب الأسعار يدوياً.'
        : 'تعذر فتح هذه الصورة. ' + (batchOn() || batch.files.length ? 'تخطَّها إلى الصورة التالية.' : 'صوّر الملصق مرة أخرى.'), 'warn'); updateSave();
    });
  }

  PRICE_FIELDS.forEach(function (f) {
    $(f).addEventListener('input', function () {
      this.value = westernDigits(this.value).replace(/,/g, '.').replace(/[^\d.]/g, '');
      cur.input[f] = this.value ? 'typed' : undefined;
      this.classList.toggle('fill', !!this.value); this.classList.remove('auto');
      onPriceChange();
    });
    $(f).addEventListener('focus', function () { setTarget(f); });
  });
  $('offerQty').addEventListener('input', function () {
    this.value = westernDigits(this.value).replace(/\D/g, '').slice(0, 3);
    if (this.value) cur.input.offerQty = 'typed'; else delete cur.input.offerQty;
    onPriceChange();
  });
  $('offerUntil').addEventListener('change', onPriceChange);
  $('membersOnly').addEventListener('change', onPriceChange);
  function setBasis(b) {
    cur.basis = b;
    Array.prototype.forEach.call(document.querySelectorAll('#basisBox .tgt'), function (x) { x.classList.toggle('sel', x.getAttribute('data-basis') === b); });
    onPriceChange();
  }
  Array.prototype.forEach.call(document.querySelectorAll('#basisBox .tgt'), function (x) {
    x.addEventListener('click', function () { setBasis(x.getAttribute('data-basis')); });
  });

  function pval(id) { var v = $(id).value; return validPrice(v) ? parseFloat(v) : null; }
  function perPiece() {
    var p = pval('pricePiece'); if (p === null) return null;
    var q = parseInt($('offerQty').value, 10);
    return Math.round((p / (q >= 2 ? q : 1)) * 100) / 100;
  }
  // Regular price per piece: Carrefour prints it for the whole bundle (33.00 for 2), Othaim for one piece
  function regPerPiece() {
    var b = pval('priceBefore'); if (b === null) return null;
    var q = parseInt($('offerQty').value, 10);
    return Math.round((b / (cur.basis === 'bundle' && q >= 2 ? q : 1)) * 100) / 100;
  }
  function onPriceChange() {
    var q = parseInt($('offerQty').value, 10), pp = perPiece(), rp = regPerPiece(), hint = '';
    $('basisBox').classList.toggle('hidden', !(q >= 2));
    if (q >= 2 && pp !== null) hint = 'سعر الحبة الفعلي: ' + pp.toFixed(2) + ' ريال';
    if (q >= 2 && rp !== null) hint += ' · السعر العادي للحبة: ' + rp.toFixed(2);
    $('perPieceHint').textContent = hint;
    // promo or not, from the regular price against the price (per piece, also for "2 for ..." offers)
    var unitMode = wholeUnit(cur.unit), price = unitMode ? pval(UNIT_FIELD[cur.unit]) : pp, reg = unitMode ? pval('priceBefore') : rp;
    var promo = reg !== null && price !== null && reg > price, any = SALE_FIELDS.some(function (f) { return pval(f) !== null; });
    var multi = !unitMode && q >= 2 && pval('pricePiece') !== null, members = $('membersOnly').checked ? ' · لأعضاء برنامج الولاء' : '';
    msg('promoMsg', promo ? '🏷️ عرض — سعر ' + UNIT_NAME[unitMode ? cur.unit : 'piece'] + ' ' + price.toFixed(2) + ' بدلاً من ' + reg.toFixed(2) + ' (خصم ' + Math.round((1 - price / reg) * 100) + '%)' + members
                  : multi ? '🏷️ عرض — ' + q + ' حبة بـ ' + pval('pricePiece').toFixed(2) + ' (سعر الحبة ' + pp.toFixed(2) + ')' + members
                  : any && !$('priceBefore').value ? (members ? '🏷️ سعر لأعضاء برنامج الولاء' : 'سعر عادي — لا يوجد عرض') : '', promo || multi || members ? 'ok' : '');
    updateSave();
  }
  function priceProblem() {
    var any = SALE_FIELDS.some(function (f) { return pval(f) !== null; });
    // a skipped price lifts only this check: a quantity or regular price still needs its price (as on the server)
    if (!any && !cur.skipped.price) return 'أدخل سعراً واحداً على الأقل (حبة أو باكيت أو شدة أو كرتون)';
    var bad = PRICE_FIELDS.filter(function (f) { return $(f).value && pval(f) === null; });
    if (bad.length) return 'صيغة سعر غير صحيحة';
    var q = $('offerQty').value;
    if (q && (parseInt(q, 10) < 2)) return 'كمية العرض يجب أن تكون 2 أو أكثر';
    if (q && pval('pricePiece') === null) return 'كمية العرض تحتاج سعر الحبة';
    if (wholeUnit(cur.unit)) {                                 // a pack, bundle or carton price: its regular price is for the same unit
      var up = pval(UNIT_FIELD[cur.unit]), rb = pval('priceBefore');
      if (rb !== null && up === null) return 'السعر العادي يحتاج سعر ' + UNIT_NAME[cur.unit];
      if (rb !== null && rb <= up) return 'السعر العادي يجب أن يكون أعلى من سعر العرض';
      return '';
    }
    var b = regPerPiece(), pp = perPiece();
    if (b !== null && pp !== null && b <= pp) return 'السعر العادي للحبة يجب أن يكون أعلى من سعر العرض للحبة';
    if (b !== null && pp === null) return 'سعر ما قبل الخصم يحتاج سعر الحبة';
    return '';
  }

  // ---------- Nearby stores from OpenStreetMap (suggestions only) ----------
  var OVERPASS = 'https://overpass-api.de/api/interpreter';
  var osmLast = null, osmBusy = false;
  function distM(a, b, c, d) {
    var R = 6371000, r = Math.PI / 180, x = (d - b) * r * Math.cos((a + c) / 2 * r), y = (c - a) * r;
    return Math.sqrt(x * x + y * y) * R;
  }
  function osmLookup() {
    if (!loc || !navigator.onLine || osmBusy) return;
    if (osmLast && distM(osmLast.lat, osmLast.lng, loc.lat, loc.lng) < 80) return; // once per shop visit
    osmBusy = true;
    var here = { lat: loc.lat, lng: loc.lng };
    var q = '[out:json][timeout:10];(node(around:150,' + here.lat + ',' + here.lng + ')[shop][name];' +
            'way(around:150,' + here.lat + ',' + here.lng + ')[shop][name];);out center tags 25;';
    fetch(OVERPASS, { method: 'POST', body: 'data=' + encodeURIComponent(q),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        osmLast = here;
        var list = (j.elements || []).map(function (e) {
          var t = e.tags || {}, la = e.lat || (e.center && e.center.lat), lo = e.lon || (e.center && e.center.lon);
          return { id: e.type + '/' + e.id, name: t['name:ar'] || t.name || t.brand, names: [t['name:ar'], t.name, t['name:en'], t.brand, t['brand:ar']].filter(Boolean),
                   d: (la && lo) ? distM(here.lat, here.lng, la, lo) : 9999 };
        }).filter(function (s) { return s.name; }).sort(function (a, b) { return a.d - b.d; }).slice(0, 6);
        renderOsm(list);
      }).catch(function () { /* no suggestions: dropdown still works */ })
      .then(function () { osmBusy = false; });
  }
  function renderOsm(list) {
    var box = $('osmChips'); box.innerHTML = '';
    $('osmBox').classList.toggle('hidden', !list.length);
    list.forEach(function (s) {
      var b = document.createElement('button'); b.className = 'osm';
      b.textContent = s.name + ' · ' + Math.round(s.d) + ' م';
      b.onclick = function () { pickOsm(s); };
      box.appendChild(b);
    });
  }
  function pickOsm(s) {
    // Match to an existing shop by any of its names (Arabic/English/brand), else add it
    var keys = s.names.map(normalize);
    var match = allShops().filter(function (x) { return keys.indexOf(normalize(x)) >= 0; })[0];
    var name = match || s.name;
    if (!match) { var l = LS.get('localShops', []); l.push(name); LS.set('localShops', l); }
    chooseShop(name);
    cur.osm = { id: s.id, name: s.name };
    $('osmPicked').textContent = '📍 ' + s.name + ' (' + Math.round(s.d) + ' م)';
  }
  $('shopSelect').addEventListener('change', function () { cur.osm = null; $('osmPicked').textContent = ''; });

  // ---------- Location (optional) ----------
  var loc = null, locWatch = null;
  function setLocLabel() {
    if (loc) $('locLabel').textContent = '📍 الموقع محدد (دقة ' + Math.round(loc.accuracy) + ' م)';
    else $('locLabel').textContent = '📍 الموقع غير متاح — سيُحفظ الإدخال بدون موقع';
  }
  function gotPos(p) {
    loc = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, t: Date.now() };
    setLocLabel(); osmLookup();
  }
  function startLocation() {
    if (!('geolocation' in navigator) || locWatch !== null) { setLocLabel(); return; }
    locWatch = navigator.geolocation.watchPosition(gotPos, function () { setLocLabel(); },
      { enableHighAccuracy: true, maximumAge: 30000, timeout: 20000 });
  }
  function refreshLocation() {
    if (!('geolocation' in navigator)) return;
    navigator.geolocation.getCurrentPosition(gotPos, function () {}, { enableHighAccuracy: true, maximumAge: 15000, timeout: 15000 });
  }

  // ---------- Save ----------
  function currentShop() { var v = $('shopSelect').value; return v && v !== NEW ? v : ''; }
  function validPrice(v) { return /^\d{1,5}(\.\d{1,3})?$/.test(v) && parseFloat(v) > 0; }
  function barcodeOk() {
    var bc = $('barcodeVal').value.trim();
    if (!bc && cur.noBarcode) return true;                   // "not available now": saved with the tag photo and its data
    // typed with no barcode photo: the full number, as in the pop-up; read from the tag, or typed beside a photo: 4 or more
    if (cur.barcodeSource === 'typed' && !cur.barcodePhoto) return /^\d{8,}$/.test(bc);
    return bc.length >= 4;
  }
  function updateSave() {
    refreshNoBarcode();
    var prob = cur.twoTags ? 'أعد تصوير ملصق واحد فقط قبل الحفظ' : priceProblem();
    var ok = currentShop() && cur.pricePhoto && barcodeOk() && !prob;
    $('saveBtn').disabled = !ok;
    msg('saveMsg', cur.pricePhoto && prob ? prob : '', 'warn');
    $('cardShop').classList.toggle('done', !!currentShop());
    $('cardPrice').classList.toggle('done', !!cur.pricePhoto);
    $('cardBarcode').classList.toggle('done', barcodeOk());
    $('cardPrices').classList.toggle('done', !prob);
  }

  function priceInputSummary() {
    var vals = PRICE_FIELDS.filter(function (f) { return $(f).value; }).map(function (f) { return cur.input[f] || 'typed'; });
    if (!vals.length) return '';
    if (vals.every(function (v) { return v === 'tapped'; })) return 'tapped';
    if (vals.every(function (v) { return v === 'typed'; })) return 'typed';
    if (vals.every(function (v) { return v === 'auto'; })) return 'auto';
    return 'mixed';
  }

  function freshLoc(fromGallery) { return loc && (Date.now() - loc.t) < 5 * 60 * 1000 && !fromGallery; }   // ignore locations older than 5 min, and for gallery photos
  $('saveBtn').addEventListener('click', function () {
    var fresh = freshLoc(cur.fromGallery);
    var q = parseInt($('offerQty').value, 10);
    var entryId = uuid();
    var layoutRowsNew = layoutRowsForEntry(entryId, currentShop());
    var entry = {
      id: entryId,
      mode: 'checked',
      nameEn: $('nameEn').value.trim(),
      nameAr: $('nameAr').value.trim(),
      regularBasis: pval('priceBefore') !== null ? (q >= 2 ? cur.basis : 'piece') : '',
      membersOnly: $('membersOnly').checked,
      layout: layoutRowsNew,
      layoutId: cur.read.layout ? cur.read.layout.id : '',
      priceUnit: cur.skipped.unit ? 'skipped' : cur.unit,
      priceBundle: pval('priceBundle'),
      skipped: ASK_ORDER.filter(function (k) { return cur.skipped[k] && stillEmpty(k); }).join(','),   // given later: not skipped
      appRead: JSON.stringify({ v: 2, camMiss: takeCamMiss(), reader: cur.read.model ? 'model' : (cur.read.reader || ''), model: cur.read.model || null, src: cur.read.model ? READ_SRC : null, angle: cur.read.angle || 0, unit: cur.read.unit || '', gallery: !!cur.fromGallery, layoutUnknown: !!cur.read.layoutUnknown, layout: cur.read.layout || null, fields: cur.read.fields || null, bars: cur.read.bars || [], gtin: cur.read.gtin || '',
                                gtinFrom: cur.read.gtinFrom || '', cands: cur.read.cands || [], nameEn: cur.read.nameEn || '',
                                nameAr: cur.read.nameAr || '', text: String(cur.read.text || '').slice(0, 4000) }),
      capturedAt: (cur.fromGallery && cur.photoTime ? new Date(cur.photoTime) : new Date()).toISOString(),   // a gallery photo: when it was taken
      collector: collector,
      shop: currentShop(),
      osmId: cur.osm ? cur.osm.id : '',
      osmName: cur.osm ? cur.osm.name : '',
      barcode: $('barcodeVal').value.trim(),
      barcodeSource: !$('barcodeVal').value.trim() && cur.noBarcode ? 'none' : (cur.barcodeSource || 'typed'),
      pricePiece: pval('pricePiece'),
      pricePack: pval('pricePack'),
      priceCarton: pval('priceCarton'),
      offerQty: q >= 2 ? q : null,
      priceBefore: pval('priceBefore'),
      offerUntil: $('offerUntil').value || '',
      priceInput: priceInputSummary(),
      lat: fresh ? loc.lat : null,
      lng: fresh ? loc.lng : null,
      accuracy: fresh ? loc.accuracy : null,
      barcodePhoto: cur.barcodePhoto,
      pricePhoto: cur.pricePhoto
    };
    $('saveBtn').disabled = true; savingEntry = true;
    addLocalLayouts(layoutRowsNew);
    queue.add(entry).then(function () {
      savingEntry = false;
      toast('✔ تم الحفظ');
      resetForm();
      refreshQueuePill();
      sync();
    }).catch(function () { savingEntry = false; msg('saveMsg', 'تعذر الحفظ على الجهاز', 'err'); $('saveBtn').disabled = false; });
  });
  var savingEntry = false;

  function batchOn() { return batch.files.length > 0 && batch.i < batch.files.length; }   // gallery photos still to open
  function resetForm() {
    if (reloadPending && !batchOn() && !quickWaiting()) { location.reload(); return; }   // a new app version is waiting (see Boot)
    clearForm();
    if (batch.files.length) nextFromBatch();               // gallery photos: open the next one
  }
  function formHasData() {
    return !!(cur.pricePhoto || cur.barcodePhoto || $('barcodeVal').value || PRICE_FIELDS.some(function (id) { return $(id).value; }));
  }
  function clearForm() {
    $('askModal').classList.add('hidden');
    var osm = cur.osm;                       // same shop visit: keep the chosen store
    cur = freshState(); cur.osm = osm;
    ['barcodeVal', 'offerQty', 'offerUntil', 'nameEn', 'nameAr'].concat(PRICE_FIELDS).forEach(function (id) { $(id).value = ''; $(id).classList.remove('fill'); $(id).classList.remove('auto'); });
    $('membersOnly').checked = false; setBasis('piece'); msg('layoutMsg', ''); $('nameHint').textContent = '';
    ['barcodeThumb', 'priceThumb'].forEach(function (id) { setThumb(id, ''); });
    ['barcodeMsg', 'priceMsg', 'saveMsg'].forEach(function (id) { msg(id, ''); });
    $('offerBox').open = false; $('perPieceHint').textContent = '';
    setUnit('piece'); setTarget('pricePiece'); renderCands([]); refreshBarcodeCard(); updateSave();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ---------- Quick mode ----------
  // The collector only takes photos. Each photo is stored on the phone first (its own database), then read in the
  // background one at a time, oldest first, with the same reader as the checked mode (paddleTag), and put in the upload
  // queue exactly as read: no questions, no checks, no Layouts rows. The stored photo is deleted only after its entry is
  // in the queue; a photo read again after the app was closed keeps its entry id, so it is saved once.
  var QUICK_UI = READER === 'paddle' && !!$('quickBox');           // the page has the quick-mode parts (index.html v5.3+)
  var quickMode = QUICK_UI && !!LS.get('quickMode', !!(window.APP_CONFIG || {}).QUICK_MODE_DEFAULT);
  var quick = { busy: false, again: false, count: 0, saved: 0, now: null, paused: false,   // count: photos stored, the one being read included
                adding: 0, fails: 0, stopped: false, timer: null, pick: null };      // adding: store writes under way; fails: failed passes in a row
  var photoDb = new Promise(function (resolve, reject) {
    var req = indexedDB.open('price-survey-photos', 1);
    req.onupgradeneeded = function () { req.result.createObjectStore('photos', { keyPath: 'id' }).createIndex('order', ['added', 'n']); };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error); };
  });
  function pTx(mode, fn) {
    return photoDb.then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction('photos', mode), out;
        fn(tx.objectStore('photos'), function (v) { out = v; });
        tx.oncomplete = function () { res(out); }; tx.onerror = tx.onabort = function () { rej(tx.error); };   // abort: e.g. the phone is full
      });
    });
  }
  var photoStore = {
    addAll: function (items) { return pTx('readwrite', function (s) { items.forEach(function (it) { s.add(it); }); }); },   // all or none
    oldest: function () { return pTx('readonly', function (s, set) { var r = s.index('order').openCursor(); r.onsuccess = function () { set(r.result ? r.result.value : null); }; }); },
    del: function (id) { return pTx('readwrite', function (s) { s.delete(id); }); },
    count: function () { return pTx('readonly', function (s, set) { var r = s.count(); r.onsuccess = function () { set(r.result); }; }); }
  };
  function quickWaiting() { return quick.busy || quick.count > 0 || quick.adding > 0; }
  // Camera or gallery button in quick mode: a shop is needed first, so no photo taken is refused afterwards
  function quickPick(id) {
    if (!currentShop()) { msg('quickMsg', 'اختر المتجر أولاً، ثم صوّر.', 'err'); toast('اختر المتجر أولاً'); return; }
    quick.pick = { shop: currentShop(), osm: cur.osm };   // kept: the shop list can be rebuilt while the camera is open (loadShops)
    msg('quickMsg', '');
    if (id === 'quickFile') { refreshLocation(); openCamera(id); } else $(id).click();
  }
  // New photos: stored at once with the shop, collector, time and place of the shot (gallery: the photo's own time, no place)
  function quickAdd(files, fromGallery) {
    var p = currentShop() ? { shop: currentShop(), osm: cur.osm } : quick.pick || {};   // empty list: the shop when the camera opened
    var shop = p.shop, now = Date.now(), fresh = freshLoc(fromGallery);
    if (!files.length) return Promise.resolve();
    if (!shop) { msg('quickMsg', 'اختر المتجر أولاً، ثم صوّر.', 'err'); return Promise.resolve(); }
    var items = files.map(function (f, i) {
      return { id: uuid(), file: f, shop: shop, collector: collector, osmId: p.osm ? p.osm.id : '', osmName: p.osm ? p.osm.name : '',
               capturedAt: new Date(fromGallery && f.lastModified ? f.lastModified : now).toISOString(),
               lat: fresh ? loc.lat : null, lng: fresh ? loc.lng : null, accuracy: fresh ? loc.accuracy : null,
               fromGallery: !!fromGallery, added: now, n: i };
    });
    quick.adding++;                                       // a version reload waits for this write (quickWaiting)
    return photoStore.addAll(items).then(function () {
      quick.adding--; quick.count += items.length; msg('quickMsg', '');
      toast('✔ استُلمت: ' + items.length + ' 📷 — تُقرأ في الخلفية');
      renderQuick(); quickLoop();
    }, function (e) {
      quick.adding--;
      console.warn('photo store failed', e);
      msg('quickMsg', 'تعذر حفظ الصورة على الجهاز. صوّرها مرة أخرى.', 'err');
    });
  }
  // The reader is ready: layouts.json (fetched again if it failed), fields.js, PaddleOCR and our model. If not, the photos stay stored
  function quickReady() {
    return layoutsP.then(function () { if (!LAYOUTS) layoutsP = fetchLayouts(); return layoutsP; }).then(function () {
      if (!LAYOUTS || !window.PSFields) throw new Error('layouts.json or fields.js not loaded');
      return warmModel();
    });
  }
  // One stored photo at a time, oldest first. A new photo only joins the store: it never stops or changes the read under way.
  function quickLoop() {
    if (quick.busy) { quick.again = true; return; }       // looked again when this pass ends (a photo stored just now)
    quick.busy = true; quick.again = false; quick.stopped = false; clearTimeout(quick.timer);
    var it = null;
    Promise.all([photoStore.oldest(), photoStore.count()]).then(function (r) {
      it = r[0]; quick.count = r[1];
      if (!it) return null;
      quick.now = it; quick.paused = false; keepAwake(true); renderQuick();
      // the layouts and the reader are ready first: a reader that cannot start keeps the photos for later
      return quickReady().then(function () { return quickRead(it); }, function (e) { quick.paused = true; throw e; });
    }).then(function (entry) {
      if (!entry) return;
      return queue.addQuick(entry).then(function () { return photoStore.del(it.id); }).then(function () {
        quick.saved++; quick.count = Math.max(0, quick.count - 1); refreshQueuePill(); sync();
        if (quick.fails) { quick.fails = 0; msg('quickMsg', ''); }   // saved after a failed pass: its message goes
      });
    }).then(function () {
      quick.busy = false; quick.now = null;
      if (it || quick.again) quickLoop(); else quickIdle();
    }).catch(function (e) {
      // tried again after a pause (config QUICK_RETRY_MS), up to QUICK_RETRY_MAX failed passes in a row; then when the app is opened again
      var C = window.APP_CONFIG || {}, retry = ++quick.fails <= (C.QUICK_RETRY_MAX || 0);
      console.warn('quick mode stopped', e);
      quick.busy = false; quick.now = null; quick.stopped = !retry; if (!retry) keepAwake(false);   // screen kept on for the retry
      if (retry) quick.timer = setTimeout(quickLoop, C.QUICK_RETRY_MS);
      msg('quickMsg', (quick.paused ? 'تعذر تشغيل قارئ الملصقات.' : 'تعذر الحفظ على الجهاز.') + ' الصور محفوظة على الجهاز، وستُعاد المحاولة ' +
        (retry ? 'بعد قليل.' : 'عند العودة إلى التطبيق.'), 'err');
      renderQuick();
    });
  }
  function quickIdle() {                                  // nothing waits: the screen may sleep; a waiting new version starts now
    keepAwake(false); renderQuick();
    if (reloadPending && canReload()) location.reload();
  }
  // A stored photo's own bytes as a data URL, full size as taken (null when the phone cannot read them)
  function fileData(file) {
    return new Promise(function (res) {
      var fr = new FileReader();
      fr.onload = function () { res(fr.result); }; fr.onerror = function () { res(null); };
      fr.readAsDataURL(file);
    });
  }
  // Read one stored photo and build its entry. Nothing is refused: a photo that fails to open or to read is saved too.
  // The photo sent is the original file (fileData), also when the app could not open it; photo_failed = not opened or no bytes
  function quickRead(it) {
    var rd = {}, flags = [], url = null;
    return loadImage(it.file).then(function (o) {
      url = o.url;
      return Promise.resolve().then(function () {
        return paddleTag(o.img, rd, function () { return true; });           // a quick read is never replaced
      }).then(function (r) { if (r && r.found.length >= 2) flags.push('two_tags'); },
              function (e) { console.warn('quick read failed', e); rd.error = String(e && e.message || e); flags.push('read_failed'); });
    }, function () { flags.push('photo_failed'); }).then(function () {
      if (url) URL.revokeObjectURL(url);
      return fileData(it.file);                           // after the read, so the reader and this copy are not in memory together
    }).then(function (photo) {
      if (!photo && flags.indexOf('photo_failed') < 0) flags.push('photo_failed');
      return quickEntry(it, rd, photo, flags);
    });
  }
  // The entry exactly as read, with none of the form's checks. The price is our model's (Price piece: the unit is not
  // read); names and barcode come from the general reading (READ_SRC); nothing comes from the layout rules (their
  // reading stays in App read, fields). notRead = what the app did not read, then what went wrong.
  function quickEntry(it, rd, photo, flags) {
    var md = rd.model || {};
    var e = { id: it.id, mode: 'quick', collector: it.collector, shop: it.shop, osmId: it.osmId, osmName: it.osmName,
              capturedAt: it.capturedAt, lat: it.lat, lng: it.lng, accuracy: it.accuracy, fromGallery: it.fromGallery,
              nameEn: rd.nameEn || '', nameAr: rd.nameAr || '', barcode: rd.gtin || '',
              pricePiece: md.price ? parseFloat(md.price) : null, pricePack: null, priceCarton: null, priceBundle: null,
              priceBefore: null, offerQty: null, offerUntil: '', membersOnly: '', regularBasis: '',   // not read: blank
              priceUnit: '', priceInput: 'auto', skipped: '', layout: [], layoutId: rd.layout ? rd.layout.id : '',
              barcodePhoto: null, pricePhoto: photo,
              appVersion: window.APP_VERSION, reader: 'model' };     // reader: 'model' = our model finds the price on the PaddleOCR text
    e.barcodeSource = e.barcode ? 'tag' : '';
    var nr = [];
    if (!e.nameEn && !e.nameAr) nr.push('name');
    if (!e.barcode) nr.push('barcode');
    nr.push('unit');
    if (e.pricePiece === null) nr.push('price');
    if (md.error) flags.push('model_failed');
    e.notRead = nr.concat(flags).join(',');
    e.appRead = quickAppRead(rd, it);
    return e;
  }
  // App read of a quick entry: the checked mode's App read plus the mode, where the unit came from, and the text lines
  // with their boxes (0-1000 in the photo turned by angle, the same frame as the field boxes). When it is longer than the
  // server keeps (config APP_READ_MAX), parts are dropped in this order, lines first, so the cell always holds valid JSON.
  function quickAppRead(rd, it) {
    var o = { v: 2, mode: 'quick', camMiss: takeCamMiss(), reader: 'model', model: rd.model || null, src: READ_SRC,
              angle: rd.angle || 0, unit: rd.unit || '', unitFrom: rd.unitFrom || '', gallery: !!it.fromGallery,
              layoutUnknown: !(rd.layout && rd.layout.id), layout: rd.layout || null, fields: rd.fields || null, bars: rd.bars || [],
              gtin: rd.gtin || '', gtinFrom: rd.gtinFrom || '', cands: rd.cands || [], nameEn: rd.nameEn || '', nameAr: rd.nameAr || '',
              text: String(rd.text || '').slice(0, 4000), error: rd.error || '',
              lines: (rd.lines || []).map(function (l) { return { t: l.t, b: l.b }; }) };
    var s = JSON.stringify(o), max = (window.APP_CONFIG || {}).APP_READ_MAX, drop = ['lines', 'text', 'cands', 'bars', 'layout', 'fields'];
    while (max && s.length > max && drop.length) { var k = drop.shift(); delete o[k]; o[k + 'Dropped'] = true; s = JSON.stringify(o); }
    if (max && s.length > max) s = JSON.stringify({ v: 2, mode: 'quick', tooLong: s.length });   // not seen (largest 2,599)
    return s;
  }
  // Keep the screen on while photos wait. The phone lets go of it whenever the app is hidden (each camera shot): asked again.
  var wake = null, wakeAsking = false;
  function keepAwake(on) {
    if (!('wakeLock' in navigator)) return;
    if (!on) { if (wake) wake.release().catch(function () {}); wake = null; return; }
    if (wake || wakeAsking || document.hidden) return;
    wakeAsking = true;
    navigator.wakeLock.request('screen').then(function (w) {
      wakeAsking = false;
      if (!quickWaiting()) { w.release().catch(function () {}); return; }
      wake = w; w.addEventListener('release', function () { if (wake === w) wake = null; });
    }).catch(function () { wakeAsking = false; });
  }
  document.addEventListener('visibilitychange', function () {
    // only while photos wait: an empty pass here could reload into a new version just as the camera hands back its photo
    if (document.hidden || !quickWaiting()) return;
    keepAwake(true);
    quickLoop();                                          // also restarts a loop that stopped on an error
  });
  function renderQuick() {
    if (!QUICK_UI) return;
    var lines = [], wait = Math.max(0, quick.count - (quick.now ? 1 : 0));
    $('modeQuick').disabled = $('modeChecked').disabled = quickWaiting();
    if (quick.now) lines.push('<span class="spin"></span> جارٍ قراءة الصورة (صُوّرت ' + new Date(quick.now.capturedAt).toLocaleTimeString() + ')');
    lines.push('⏳ بانتظار القراءة: ' + wait);
    lines.push('✔ قُرئت وحُفظت للإرسال: ' + quick.saved);
    if (quickWaiting() && !quick.stopped) lines.push('أبقِ التطبيق مفتوحاً حتى تنتهي القراءة.');   // stopped: tried again when the app is opened
    $('quickStatus').innerHTML = lines.join('<br>');
    $('modeHint').textContent = quickWaiting() ? 'لا يمكن تغيير الوضع حتى تنتهي قراءة الصور.'
      : quickMode ? 'صوّر الملصقات فقط: يقرؤها التطبيق ويحفظها بدون أسئلة.' : 'تتحقق من كل ملصق ثم تحفظه.';
  }
  function applyMode() {
    if (!QUICK_UI) return;
    document.body.classList.toggle('quick', quickMode);   // index.html hides the checked-mode form, Save and questions
    $('modeBox').classList.remove('hidden'); $('quickBox').classList.toggle('hidden', !quickMode);
    $('modeQuick').classList.toggle('sel', quickMode); $('modeChecked').classList.toggle('sel', !quickMode);
    renderQuick();
  }
  function setMode(q) {
    if (q === quickMode || quickWaiting()) return;
    if (q && (formHasData() || batchOn()) && !window.confirm('سيُمسح الإدخال الحالي غير المحفوظ. متابعة؟')) return;
    if (q) { batch = { files: [], i: 0 }; showBatch(); clearForm(); }
    quickMode = q; LS.set('quickMode', q); applyMode();
  }
  if (QUICK_UI) {
    $('modeQuick').addEventListener('click', function () { setMode(true); });
    $('modeChecked').addEventListener('click', function () { setMode(false); });
    $('quickFile').addEventListener('change', function () {
      var fs = Array.prototype.slice.call(this.files || []); this.value = '';
      quickAdd(fs, false);
    });
  }

  // ---------- Camera: a photo that does not come back ----------
  // The camera buttons open the phone's camera app. Sometimes no photo comes back to the app (the user's phone,
  // 2026-12-09: OK pressed in the camera, the app stayed silent). When the app is back on screen and no photo arrived
  // within config CAMERA_WAIT_MS, or the phone says the camera closed with no photo ('cancel', or an empty pick), the
  // collector is told to take it again and the miss is kept (LS camMiss: time, camera, how); the next entry's App read
  // carries the misses kept so far. A photo that arrives after the message marks that miss late.
  var camWait = null, camLast = null;
  var CAM_MSG = { quickFile: 'quickMsg', priceFile: 'priceMsg', barcodeFile: 'barcodeMsg' };   // camera input -> its message
  function openCamera(id) { camWait = { id: id }; camLast = null; $(id).click(); }
  function camMiss(w, how) {
    if (camWait !== w) return;                            // the photo came, or this wait was replaced
    camWait = null; camLast = w;
    var m = LS.get('camMiss', []); m.push({ t: new Date().toISOString(), cam: w.id, how: how }); LS.set('camMiss', m);
    msg(CAM_MSG[w.id], 'لم تصل الصورة من الكاميرا — صوّرها مرة أخرى.', 'err'); toast('لم تصل الصورة — صوّرها مرة أخرى');
  }
  Object.keys(CAM_MSG).forEach(function (id) {
    // capture: runs before the input's own handler empties it
    $(id).addEventListener('change', function () {
      var got = !!(this.files && this.files.length);
      if (camWait && camWait.id === id) { if (got) camWait = null; else camMiss(camWait, 'empty'); }
      else if (got && camLast && camLast.id === id) {
        var m = LS.get('camMiss', []); if (m.length) { m[m.length - 1].late = true; LS.set('camMiss', m); }
        camLast = null;
      }
    }, true);
    $(id).addEventListener('cancel', function () { if (camWait && camWait.id === id) camMiss(camWait, 'cancel'); });
  });
  document.addEventListener('visibilitychange', function () {
    var w = camWait;
    if (w && !document.hidden) setTimeout(function () { camMiss(w, 'none'); }, (window.APP_CONFIG || {}).CAMERA_WAIT_MS);
  });
  // The misses kept so far, for an entry's App read (undefined = none); the next entry carries them, so they are cleared
  function takeCamMiss() { var m = LS.get('camMiss', []); if (!m.length) return undefined; LS.set('camMiss', []); return m; }

  // ---------- Install prompts ----------
  var isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (isIOS && !standalone && !LS.get('iosBannerSeen', false)) $('iosBanner').classList.remove('hidden');
  $('iosBannerClose').addEventListener('click', function () { $('iosBanner').classList.add('hidden'); LS.set('iosBannerSeen', true); });
  var deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault(); deferredPrompt = e; $('installBanner').classList.remove('hidden');
  });
  $('installBtn').addEventListener('click', function () {
    if (!deferredPrompt) return;
    deferredPrompt.prompt(); deferredPrompt = null; $('installBanner').classList.add('hidden');
  });

  // ---------- Boot ----------
  if (!API_OK) $('configBanner').classList.remove('hidden');
  // config.js OFFLINE_CACHE: false = no service worker (the local test copy, so every read uses the newest code)
  $('verPill').textContent = 'v' + (window.APP_VERSION || '?');
  setUnit('piece');                                        // the price section starts with one piece price
  // updateViaCache 'none': the update check reads sw.js and version.js from the server, not the browser's HTTP cache
  if ('serviceWorker' in navigator && (window.APP_CONFIG || {}).OFFLINE_CACHE !== false) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(function () {});
  // A new version took over while an older one was running: switch to it now if no entry is under way, else when the
  // form is next cleared after a save
  var reloadPending = false;
  // no entry under way, no quick photo waiting, and in quick mode not while hidden (the camera may be open: its photo
  // would be lost); quick mode then switches when its photos are done (quickIdle)
  function canReload() { return !cur.barcodePhoto && !cur.pricePhoto && !$('barcodeVal').value && !batchOn() && !quickWaiting() && !(quickMode && document.hidden); }
  if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (canReload()) location.reload(); else reloadPending = true;
    });
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
  window.addEventListener('online', function () { refreshNet(); sync(); loadShops(); loadLayouts(); osmLookup(); });
  window.addEventListener('offline', refreshNet);
  document.addEventListener('visibilitychange', function () { sync(); });   // shown: send now; hidden: the service worker sends (bgSync)
  setInterval(sync, 60000);

  refreshNet(); renderShops(); loadShops(); loadLayouts(); showView(); loadRejected(); refreshBarcodeCard(); sync();
  applyMode(); quickLoop();                                 // quick photos left when the app was closed are read now

  // exposed for automated tests only
  window.__ps = { tagAngle: tagAngle, turnCanvas: turnCanvas, findBars: findBars, decodeBox: decodeBox, tagBox: tagBox, readTagBars: readTagBars,detectLayout: detectLayout, productGtin: productGtin, extractNames: extractNames, predictFields: predictFields, fieldState: fieldState, parseWords: parseWords, rankCandidates: rankCandidates, validGtin: validGtin, normalize: normalize,
                  decodeBarcode: decodeBarcode, warmOcr: warmOcr, prepForOcr: prepForOcr, queue: queue, warmPaddle: warmPaddle, toCanvas: toCanvas, readPriceBlock: readPriceBlock,
                  quick: function () { return { mode: quickMode, count: quick.count, busy: quick.busy, saved: quick.saved, reading: quick.now ? quick.now.id : '' }; },
                  photoStore: photoStore, quickAdd: quickAdd, quickLoop: quickLoop };
})();
