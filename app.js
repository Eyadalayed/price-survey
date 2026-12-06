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
  function qTx(mode, fn) {
    return dbp.then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction('queue', mode), st = tx.objectStore('queue'), out;
        var r = fn(st); if (r) r.onsuccess = function () { out = r.result; };
        tx.oncomplete = function () { res(out); }; tx.onerror = function () { rej(tx.error); };
      });
    });
  }
  var queue = {
    add: function (e) { return qTx('readwrite', function (s) { return s.put(e); }); },
    all: function () { return qTx('readonly', function (s) { return s.getAll(); }); },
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

  var syncing = false;
  function sync() {
    if (syncing || !API_OK || !navigator.onLine) return Promise.resolve();
    syncing = true;
    return queue.all().then(function (items) {
      items = items.filter(function (it) { return !it.rejected; });
      items.sort(function (a, b) { return a.capturedAt < b.capturedAt ? -1 : 1; });
      var sent = 0, refused = 0;
      return items.reduce(function (p, item) {
        return p.then(function () {
          return api({ action: 'submit', entry: item }).then(function (res) {
            if (res && res.ok) { sent++; return queue.del(item.id); }
            if (res && REJECT_MSG.hasOwnProperty(res.error)) {
              item.rejected = { error: res.error, at: new Date().toISOString() };
              return queue.add(item).then(function () { refused++; rejected.push(item); });
            }
            console.warn('submit failed, will retry', res);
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
    queue.all().then(function (items) {
      rejected = items.filter(function (it) { return it.rejected; });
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
    if (collector) { startLocation(); warmOcr(); warmNames(); }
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
  function toCanvas(img, maxSide) {
    var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height, s = Math.min(1, maxSide / Math.max(w, h));
    var c = document.createElement('canvas'); c.width = Math.round(w * s); c.height = Math.round(h * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c;
  }
  function jpeg(img) { return toCanvas(img, 1280).toDataURL('image/jpeg', 0.7); }

  // ---------- Current entry state ----------
  var PRICE_FIELDS = ['pricePiece', 'pricePack', 'priceCarton', 'priceBefore'];
  function freshState() {
    return { barcodePhoto: null, pricePhoto: null, barcodeSource: '', input: {}, target: 'pricePiece', ocrToken: null, osm: null,
             auto: {}, nameEdited: {}, geo: null, basis: 'piece', gtinBox: null, twoTags: false };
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

  // ---------- Barcode decoding (product photo or tag photo) ----------
  // onlyRetail: accept only EAN/UPC (used on price tags, which may also carry internal store barcodes)
  function decodeBarcode(img, onlyRetail) {
    var retail = ['ean_13', 'ean_8', 'upc_a', 'upc_e'];
    var nativeFormats = onlyRetail ? retail : retail.concat(['code_128', 'code_39', 'itf']);
    var native = ('BarcodeDetector' in window) ? (function () {
      try {
        var det = new window.BarcodeDetector({ formats: nativeFormats });
        return det.detect(img).then(function (r) { return r && r.length ? r[0].rawValue : null; }).catch(function () { return null; });
      } catch (e) { return Promise.resolve(null); }
    })() : Promise.resolve(null);

    return native.then(function (v) {
      if (v) return v;
      var Z = window.ZXing, F = Z.BarcodeFormat;
      var fm = [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E];
      if (!onlyRetail) fm = fm.concat([F.CODE_128, F.CODE_39, F.ITF]);
      var hints = new Map();
      hints.set(Z.DecodeHintType.TRY_HARDER, true);
      hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, fm);
      var reader = new Z.MultiFormatReader(); reader.setHints(hints);
      var sizes = [1400, 1000, 700];
      for (var i = 0; i < sizes.length; i++) {
        var c = toCanvas(img, sizes[i]);
        for (var rot = 0; rot < 2; rot++) {
          var cc = rot ? rotate90(c) : c;
          try {
            var r = reader.decode(new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.HTMLCanvasElementLuminanceSource(cc))));
            if (r) return r.getText();
          } catch (e) { /* not found at this size/rotation */ }
        }
      }
      return null;
    }).then(function (t) {
      if (t && onlyRetail && !validGtin(t)) return null;
      return t;
    });
  }
  function rotate90(c) {
    var r = document.createElement('canvas'); r.width = c.height; r.height = c.width;
    var x = r.getContext('2d'); x.translate(r.width, 0); x.rotate(Math.PI / 2); x.drawImage(c, 0, 0);
    return r;
  }

  function setBarcode(code, source) {
    $('barcodeVal').value = code; cur.barcodeSource = source;
    refreshBarcodeCard(); updateSave();
  }
  function refreshBarcodeCard() {
    var fromTag = cur.barcodeSource === 'tag';
    $('barcodeFromTag').innerHTML = fromTag ? '✔ تمت قراءة الباركود من ملصق السعر — صورة المنتج غير مطلوبة' : '';
    $('barcodeFromTag').className = 'msg' + (fromTag ? ' ok' : '');
    $('barcodeBtn').textContent = fromTag ? '📷 صوّر باركود المنتج (اختياري)' : '📷 صوّر باركود المنتج';
    $('barcodeBtn').classList.toggle('alt', fromTag);
  }

  $('barcodeBtn').addEventListener('click', function () { $('barcodeFile').click(); });
  $('barcodeFile').addEventListener('change', function () {
    var f = this.files && this.files[0]; this.value = '';
    if (!f) return;
    msg('barcodeMsg', '<span class="spin"></span> جارٍ قراءة الباركود…');
    refreshLocation();
    loadImage(f).then(function (o) {
      $('barcodeThumb').src = o.url; $('barcodeThumb').style.display = 'block';
      cur.barcodePhoto = jpeg(o.img);
      return decodeBarcode(o.img, false);
    }).then(function (code) {
      if (code) {
        setBarcode(code, 'photo');
        msg('barcodeMsg', '✔ تمت قراءة الباركود', 'ok');
      } else {
        if (cur.barcodeSource !== 'tag') { $('barcodeVal').value = ''; cur.barcodeSource = ''; }
        msg('barcodeMsg', 'لم تتم قراءة الباركود. أعد التصوير بوضوح أو اكتب الرقم.', 'warn');
      }
      refreshBarcodeCard(); updateSave();
    }).catch(function () { msg('barcodeMsg', 'تعذر فتح الصورة', 'err'); });
  });
  $('barcodeVal').addEventListener('input', function () {
    this.value = westernDigits(this.value).replace(/[^\dA-Za-z\-]/g, '');
    cur.barcodeSource = 'typed'; refreshBarcodeCard(); updateSave();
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
    var ok = Object.keys(votes).filter(function (g) { return votes[g].n >= 2 || (g.length === 13 && votes[g].conf >= 85); });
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
      return queue.all().then(function (items) {               // keep this phone's not-yet-uploaded examples
        var pending = [];
        items.forEach(function (it) { (it.layout || []).forEach(function (r) { pending.push(r); }); });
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
  var AR_STOP = ['السعر العادي', 'عرض خاص', 'شامل الضريبة', 'سعر ثماري', 'المخفض', 'الكمية', 'للحبة', 'امسح', 'للعروض', 'ساري',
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
    if (en[0]) { var nx = en.filter(function (e) { return e.i === en[0].i + 1 && e.words <= 5; })[0]; if (nx) bestEn += ' ' + nx.text; }
    return { en: bestEn.slice(0, 120), ar: ar[0] ? ar[0].text.slice(0, 120) : '' };
  }
  function readNames(img, token) {
    var w = warmNames();
    if (!w) return;
    $('nameHint').innerHTML = '<span class="spin"></span> جارٍ قراءة اسم المنتج…';
    w.then(function (worker) { return worker.recognize(toCanvas(img, 1600)); }).then(function (r) {
      if (cur.ocrToken !== token) return;
      var n = extractNames((r && r.data && r.data.lines) || []);
      if (n.en && !cur.nameEdited.en) { $('nameEn').value = n.en; $('nameEn').classList.add('fill'); }
      if (n.ar && !cur.nameEdited.ar) { $('nameAr').value = n.ar; $('nameAr').classList.add('fill'); }
      $('nameHint').textContent = (n.en || n.ar) ? 'تحقق من الاسم وصحّحه إذا لزم' : 'لم يُقرأ اسم — يمكن كتابته (اختياري)';
    }).catch(function () { if (cur.ocrToken === token) $('nameHint').textContent = ''; });
  }
  ['en', 'ar'].forEach(function (k) {
    var id = k === 'en' ? 'nameEn' : 'nameAr';
    $(id).addEventListener('input', function () { cur.nameEdited[k] = true; this.classList.remove('fill'); });
  });

  // ---------- Price fields ----------
  function setTarget(f) {
    cur.target = f;
    Array.prototype.forEach.call(document.querySelectorAll('#targets .tgt'), function (b) {
      b.classList.toggle('sel', b.getAttribute('data-f') === f);
    });
    if (f === 'priceBefore') $('offerBox').open = true;
  }
  Array.prototype.forEach.call(document.querySelectorAll('#targets .tgt'), function (b) {
    b.addEventListener('click', function () { setTarget(b.getAttribute('data-f')); });
  });
  function nextEmptyTarget() {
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

  $('priceBtn').addEventListener('click', function () { $('priceFile').click(); });
  $('priceFile').addEventListener('change', function () {
    var f = this.files && this.files[0]; this.value = '';
    if (!f) return;
    renderCands([]);
    msg('priceMsg', '<span class="spin"></span> جارٍ قراءة الملصق…'); msg('layoutMsg', '');
    cur.twoTags = false;
    if (cur.barcodeSource === 'tag') { $('barcodeVal').value = ''; cur.barcodeSource = ''; cur.gtinBox = null; refreshBarcodeCard(); }
    refreshLocation();
    var token = (cur.ocrToken = uuid());
    var shop = currentShop();
    loadImage(f).then(function (o) {
      $('priceThumb').src = o.url; $('priceThumb').style.display = 'block';
      cur.pricePhoto = jpeg(o.img);
      readNames(o.img, token);                                   // runs in parallel on its own reader

      var needBarcode = function () { return cur.barcodeSource !== 'photo' && cur.barcodeSource !== 'typed'; };
      // Barcode printed as bars on the tag (retail EAN/UPC only)
      var bars = needBarcode() ? decodeBarcode(o.img, true) : Promise.resolve(null);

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
              runs.push(parseWords((r && r.data && r.data.words) || [], cv.width, cv.height));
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
        var found = acceptedGtins(runs);
        if (res[0]) found = [res[0]].concat(found.filter(function (g) { return g !== res[0]; }));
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
    this.value = westernDigits(this.value).replace(/\D/g, '').slice(0, 3); onPriceChange();
  });
  $('offerUntil').addEventListener('change', onPriceChange);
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
    updateSave();
  }
  function priceProblem() {
    var any = ['pricePiece', 'pricePack', 'priceCarton'].some(function (f) { return pval(f) !== null; });
    if (!any) return 'أدخل سعراً واحداً على الأقل (حبة أو باكيت أو كرتون)';
    var bad = PRICE_FIELDS.filter(function (f) { return $(f).value && pval(f) === null; });
    if (bad.length) return 'صيغة سعر غير صحيحة';
    var q = $('offerQty').value;
    if (q && (parseInt(q, 10) < 2)) return 'كمية العرض يجب أن تكون 2 أو أكثر';
    if (q && pval('pricePiece') === null) return 'كمية العرض تحتاج سعر الحبة';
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
    if (bc.length < 4) return false;
    return cur.barcodeSource === 'tag' || !!cur.barcodePhoto;   // tag-read barcode needs no product photo
  }
  function updateSave() {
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

  $('saveBtn').addEventListener('click', function () {
    var fresh = loc && (Date.now() - loc.t) < 5 * 60 * 1000; // ignore locations older than 5 min
    var q = parseInt($('offerQty').value, 10);
    var entryId = uuid();
    var layoutRowsNew = layoutRowsForEntry(entryId, currentShop());
    var entry = {
      id: entryId,
      nameEn: $('nameEn').value.trim(),
      nameAr: $('nameAr').value.trim(),
      regularBasis: pval('priceBefore') !== null ? (q >= 2 ? cur.basis : 'piece') : '',
      membersOnly: $('membersOnly').checked,
      layout: layoutRowsNew,
      capturedAt: new Date().toISOString(),
      collector: collector,
      shop: currentShop(),
      osmId: cur.osm ? cur.osm.id : '',
      osmName: cur.osm ? cur.osm.name : '',
      barcode: $('barcodeVal').value.trim(),
      barcodeSource: cur.barcodeSource || 'typed',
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
    $('saveBtn').disabled = true;
    addLocalLayouts(layoutRowsNew);
    queue.add(entry).then(function () {
      toast('✔ تم الحفظ');
      resetForm();
      refreshQueuePill();
      sync();
    }).catch(function () { msg('saveMsg', 'تعذر الحفظ على الجهاز', 'err'); $('saveBtn').disabled = false; });
  });

  function resetForm() {
    var osm = cur.osm;                       // same shop visit: keep the chosen store
    cur = freshState(); cur.osm = osm;
    ['barcodeVal', 'offerQty', 'offerUntil', 'nameEn', 'nameAr'].concat(PRICE_FIELDS).forEach(function (id) { $(id).value = ''; $(id).classList.remove('fill'); $(id).classList.remove('auto'); });
    $('membersOnly').checked = false; setBasis('piece'); msg('layoutMsg', ''); $('nameHint').textContent = '';
    ['barcodeThumb', 'priceThumb'].forEach(function (id) { $(id).style.display = 'none'; $(id).removeAttribute('src'); });
    ['barcodeMsg', 'priceMsg', 'saveMsg'].forEach(function (id) { msg(id, ''); });
    $('offerBox').open = false; $('perPieceHint').textContent = '';
    setTarget('pricePiece'); renderCands([]); refreshBarcodeCard(); updateSave();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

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
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () {});
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
  window.addEventListener('online', function () { refreshNet(); sync(); loadShops(); loadLayouts(); osmLookup(); });
  window.addEventListener('offline', refreshNet);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) sync(); });
  setInterval(sync, 60000);

  refreshNet(); renderShops(); loadShops(); loadLayouts(); showView(); loadRejected(); refreshBarcodeCard(); sync();

  // exposed for automated tests only
  window.__ps = { extractNames: extractNames, predictFields: predictFields, fieldState: fieldState, parseWords: parseWords, rankCandidates: rankCandidates, validGtin: validGtin, normalize: normalize,
                  decodeBarcode: decodeBarcode, warmOcr: warmOcr, prepForOcr: prepForOcr, queue: queue };
})();
