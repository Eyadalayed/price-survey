/* Price Survey: read tag fields by layout rules (layouts.json -> layouts[].fields).
 * Pure function, shared by the app (browser) and the offline test (Node):
 *   PSFields.extract(layout, read, helpers) -> { field: { value, box, from, reread? } }
 * read: what the app's readers found -> lines [{t, b, w:[{t, b}]}] (text lines + words, boxes 0-1000 of the photo),
 *       geo {"6.50": {x0,y0,x1,y1,rh}} (numbers from the price reader; rh = print height vs the biggest number),
 *       bars [{text, format, from, b}], gtin (confirmed barcode), nameEn, nameAr, nameIdx {en:[i], ar:[i]}.
 * helpers: { normalize(s), productGtin(s), fixArabicUnits(s) }.
 * Rule types (tried in order per field, first value wins):
 *   price_bars {confirm}      a bar code whose value is a price; confirm: only if that number was also read as text
 *   product_bars {formats}    a product barcode decoded from bars of the given formats (default CODE_128) inside a found bar area (position known)
 *   app_barcode               the barcode the app already confirmed
 *   after_word {words}        the number right of an anchor word on the same line (SAR, SR)
 *   under_word {words, int}   the nearest number below an anchor word (EA / PAC / CAR, Regular Price); int = whole number
 *   above_word {words, int}   the nearest number above an anchor word (SR on Hala, PC / PACK for the quantity)
 *   largest {min}             the number printed biggest (decimals preferred) = main price
 *   other_price {field, gt}   the next-biggest decimal number that is not that field's value; gt: must be greater (regular)
 *   same_as {field}           copy another field (regular = price on tags without an offer)
 *   name_en / name_ar         the app's English / Arabic name lines (re-read from their zone in the app)
 *   size_from {fields, re}    a size like 500G / 18*950ml / 175 جم found in those fields' values (or any line)
 *   line_match {re, group, between}  text of the first line matching re (group = capture group to keep)
 *   sign_lines {re}           logo / store sign: all lines matching re, one box around them
 *   in_zone {script}          the words of one script inside the zone that holds this field (needs the placed zone map)
 *   zone {box, number, cents, script, name, label}  a part of the tag (shares of the tag border): its biggest number, or its words
 *   line_above {anchor, script, minWords, re}  walking up from the anchor line, the first line that fits
 */
(function (root) {
  'use strict';
  function extract(L, read, H) {
    if (!L || !L.fields || !read) return null;
    var out = {}, used = {};
    var lines = (read.lines || []).map(function (l, i) { return { i: i, t: l.t || '', n: H.normalize(l.t || ''), b: l.b, w: l.w || [] }; });
    var words = [];
    lines.forEach(function (l) { l.w.forEach(function (w) { words.push({ t: w.t, n: H.normalize(w.t).replace(/[^a-z0-9ء-ي]/g, ''), b: w.b, line: l.i }); }); });
    var nums = numbers(read, words);
    // A barcode value must be a product code with a valid check digit. A UPC-A printed without its leading 0 (11 digits)
    // counts only when no bar code read on the tag says otherwise: a misread longer code can pass the check by chance.
    var barsRead = (read.bars || []).filter(function (b) { return (b.from === 'box' || b.from === 'strip') && H.productGtin(b.text); });
    function barcodeOk(v) {
      if (H.productGtin(v)) return true;
      if (!/^\d{11}$/.test(v) || !H.productGtin('0' + v)) return false;
      return barsRead.every(function (b) { return b.text.replace(/^0+/, '') === v.replace(/^0+/, ''); });
    }
    function cy(b) { return (b[1] + b[3]) / 2; }
    function cx(b) { return (b[0] + b[2]) / 2; }
    function findWords(list) { return words.filter(function (w) { return list.indexOf(w.n) >= 0; }); }
    function lineOf(f) {
      if (used[f] !== undefined) return lines[used[f]];
      var v = out[f] && String(out[f].value).replace(/\D/g, '');
      return v ? lines.filter(function (l) { return l.n.replace(/\D/g, '').indexOf(v) >= 0; })[0] || null : null;
    }
    function anchorLine(a) {
      if (a.charAt(0) === '@') return lineOf(a.slice(1));
      var re = new RegExp(a, 'i'); return lines.filter(function (l) { return re.test(l.n); })[0] || null;
    }
    function script(t) {
      var la = (t.match(/[A-Za-z]/g) || []).length, ar = (t.match(/[ء-ي]/g) || []).length;
      return { latin: la / ((la + ar) || 1), arabic: ar / ((la + ar) || 1), ar: ar,
               words: t.split(/\s+/).filter(function (w) { return (w.match(/[A-Za-z]/g) || []).length >= 3 || (w.match(/[ء-ي]/g) || []).length >= 2; }).length };
    }
    function pick(list, rule) { return list.filter(function (n) { return rule.int ? !n.dec : n.dec; }); }   // prices need decimals
    function asPrice(n, from) { return n ? { value: n.s, box: n.b, from: from } : null; }

    var R = {
      price_bars: function (rule) {
        var hit = (read.bars || []).filter(function (b) { return /^\d{1,4}\.\d{2}$/.test(b.text); });
        if (rule.confirm) hit = hit.filter(function (b) { return nums.some(function (n) { return n.s === b.text; }); });
        return hit[0] ? { value: hit[0].text, box: hit[0].b, from: 'price bars' + (rule.confirm ? ' + text' : '') } : null;
      },
      product_bars: function (rule) {
        var fm = rule.formats || ['CODE_128'];
        var hit = (read.bars || []).filter(function (b) { return (b.from === 'box' || b.from === 'strip') && fm.indexOf(b.format) >= 0 && H.productGtin(b.text); })[0];
        return hit ? { value: hit.text, box: hit.b, from: 'barcode bars' } : null;
      },
      app_barcode: function () { return read.gtin ? { value: read.gtin, box: read.gtinBox ? [read.gtinBox.x0, read.gtinBox.y0, read.gtinBox.x1, read.gtinBox.y1] : null, from: 'confirmed barcode' } : null; },
      after_word: function (rule) {
        var best = null;
        findWords(rule.words).forEach(function (w) {
          var h = w.b[3] - w.b[1];
          nums.forEach(function (n) {
            if ((rule.int ? n.dec : !n.dec) || n.b[0] < w.b[2] - h || Math.abs(cy(n.b) - cy(w.b)) > h * 1.2) return;
            var d = n.b[0] - w.b[2]; if (!best || d < best.d) best = { n: n, d: d };
          });
        });
        return best ? asPrice(best.n, 'number after ' + rule.words[0].toUpperCase()) : null;
      },
      under_word: function (rule) { return near(rule, 1); },
      above_word: function (rule) { return near(rule, -1); },
      largest: function (rule) {
        var c = nums.filter(function (n) { return n.v >= (rule.min || 0.1) && n.v < 1000; });
        var dec = c.filter(function (n) { return n.dec; });
        c = (dec.length ? dec : c).sort(function (a, b) { return b.rh - a.rh; });
        if (rule.prefer === 'lowest' && c.length) {          // among the big numbers, the one lowest on the tag (e.g. a yellow price box)
          var top = c[0].rh;
          c = c.filter(function (n) { return n.rh >= top * 0.5; }).sort(function (a, b) { return cy(b.b) - cy(a.b); });
        }
        return asPrice(c[0], rule.prefer === 'lowest' ? 'lowest big number' : 'biggest number');
      },
      // Promo tags: the price and the struck regular price together: price < regular (but not far below), price printed
      // bigger. dropLead: also try each number without its first digit (the riyal sign ⃁ is often read as a digit: 484.99)
      promo_pair: function (rule) {
        var c = nums.filter(function (n) { return n.dec && n.v >= 0.5 && n.v < 1000; });
        if (rule.dropLead) c = c.concat(c.filter(function (n) { return /^\d{3,}\./.test(n.s); }).map(function (n) {
          var s = n.s.slice(1); return { s: s, v: parseFloat(s), dec: true, b: n.b, rh: n.rh, derived: true };
        }));
        var best = null;
        c.forEach(function (p) {
          c.forEach(function (r) {
            if (r === p || r.s === p.s || !(r.v > p.v) || p.v < r.v * 0.3) return;
            var s = p.rh * 2 + r.rh + (p.rh >= r.rh ? 0.5 : 0) - (p.derived ? 0.3 : 0) - (r.derived ? 0.3 : 0);
            if (!best || s > best.s) best = { p: p, r: r, s: s };
          });
        });
        if (!best) return R.largest(rule);
        out._regular = asPrice(best.r, 'struck regular price (paired with price)');
        return asPrice(best.p, 'big price below the regular price');
      },
      pair_regular: function () { return out._regular || null; },
      line_price: function (rule) {                          // "SR 19.95" read as text on one line
        var re = new RegExp(rule.re, 'i');
        for (var i = 0; i < lines.length; i++) { var m = lines[i].n.replace(/,/g, '.').match(re); if (m) return { value: parseFloat(m[1]).toFixed(2), box: lines[i].b, from: 'price on the "' + rule.label + '" line' }; }
        return null;
      },
      other_price: function (rule) {
        var main = out[rule.field]; if (!main) return null;
        var mv = parseFloat(main.value);
        var c = nums.filter(function (n) { return n.dec && n.s !== main.value && (!rule.gt || n.v > mv) && n.v < mv * 10; })
          .sort(function (a, b) { return b.rh - a.rh; });
        return asPrice(c[0], 'second price');
      },
      same_as: function (rule) { return out[rule.field] ? { value: out[rule.field].value, box: out[rule.field].box, from: 'same as ' + rule.field } : null; },
      name_en: function () { return nameField(read.nameEn, (read.nameIdx || {}).en); },
      name_ar: function () { return nameField(read.nameAr, (read.nameIdx || {}).ar); },
      size_from: function (rule) {
        var re = new RegExp(rule.re, 'i'), src = (rule.fields || []).map(function (f) { return out[f] && out[f].value; }).filter(Boolean)
          .concat(lines.map(function (l) { return l.t; }));
        for (var i = 0; i < src.length; i++) { var m = H.fixArabicUnits(src[i]).match(re); if (m) return { value: m[0].trim(), box: null, from: 'size in ' + (i < (rule.fields || []).length ? rule.fields[i] : 'a line') }; }
        return null;
      },
      // A zone of the tag, given as shares of the tag border (taught from the reviewer's boxes). number: the biggest number
      // in it (cents: a whole number of 3+ digits lost its dot, 125 -> 1.25); else the words in it of one script, in reading
      // order, or the zone's own re-read (read.zones[name]) when the app read it again with the right reader.
      zone: function (rule, f, abs) {
        var t = abs || read.tagBox; if (!t) return null;
        var z = [t[0] + (t[2] - t[0]) * rule.box[0], t[1] + (t[3] - t[1]) * rule.box[1], t[0] + (t[2] - t[0]) * rule.box[2], t[1] + (t[3] - t[1]) * rule.box[3]];
        var inZ = function (b) { return cx(b) >= z[0] && cx(b) <= z[2] && cy(b) >= z[1] && cy(b) <= z[3]; };
        var from = rule.label + ' zone of the tag';
        if (rule.number) {
          var c = nums.filter(function (n) { return inZ(n.b); }).sort(function (a, b) { return b.rh - a.rh; })[0];
          if (!c) return null;
          return { value: !c.dec && rule.cents && /^\d{3,4}$/.test(c.s) ? c.s.slice(0, -2) + '.' + c.s.slice(-2) : c.s, box: c.b, from: 'number in the ' + from };
        }
        var rr = rule.name && read.zones && read.zones[rule.name];
        if (rr && rr.t) return { value: rr.t, box: rr.b, from: 're-read of the ' + from };
        var ws = words.filter(function (w) {
          if (!inZ(w.b)) return false;
          var ar = (w.t.match(/[ء-ي]/g) || []).length, la = (w.t.match(/[A-Za-z0-9]/g) || []).length;
          return rule.script === 'arabic' ? ar >= 2 : la >= 2 && !ar;
        }).sort(function (a, b) { return Math.abs(cy(a.b) - cy(b.b)) > (a.b[3] - a.b[1]) / 2 ? cy(a.b) - cy(b.b) : (rule.script === 'arabic' ? b.b[0] - a.b[0] : a.b[0] - b.b[0]); });
        if (!ws.length) return null;
        var bs = ws.map(function (w) { return w.b; });
        return { value: ws.map(function (w) { return w.t.trim(); }).join(' '), from: from,
                 box: [Math.min.apply(null, bs.map(function (b) { return b[0]; })), Math.min.apply(null, bs.map(function (b) { return b[1]; })),
                       Math.max.apply(null, bs.map(function (b) { return b[2]; })), Math.max.apply(null, bs.map(function (b) { return b[3]; }))] };
      },
      // The words of one script inside the zone that holds this field (the zone map placed in the tag border), in reading order
      // strict: only when the zone map is confirmed by the anchors; minWords: at least this many real words (3+ letters)
      in_zone: function (rule, f) {
        if (rule.strict && !read.zoneStrict) return null;
        var zs = (read.zoneMap || []).filter(function (z) { return z.fields.indexOf(f) >= 0; }); if (!zs.length) return null;
        var res = R.zone({ box: [0, 0, 1, 1], script: rule.script, label: zs[0].name }, null, zs[0].box);
        if (res && rule.minWords && String(res.value).split(/\s+/).filter(function (w) { return /[A-Za-zء-ي]{3,}/.test(w); }).length < rule.minWords) return null;
        return res;
      },
      sign_lines: function (rule) {                         // logo / store sign: every line it covers (often 2: Arabic + English), one box
        var re = new RegExp(rule.re, 'i'), hit = lines.filter(function (l) { return re.test(l.n); });
        if (!hit.length) return null;
        var bs = hit.map(function (l) { return l.b; });
        return { value: hit.map(function (l) { return l.t.trim(); }).join(' / '), from: 'logo / store sign',
                 box: [Math.min.apply(null, bs.map(function (b) { return b[0]; })), Math.min.apply(null, bs.map(function (b) { return b[1]; })),
                       Math.max.apply(null, bs.map(function (b) { return b[2]; })), Math.max.apply(null, bs.map(function (b) { return b[3]; }))] };
      },
      line_match: function (rule) {
        var re = new RegExp(rule.re, 'i'), pool = lines;
        if (rule.between) {
          var a = anchorLine(rule.between[0]), z = anchorLine(rule.between[1]); if (!a || !z) return null;
          pool = lines.filter(function (l) { return cy(l.b) >= a.b[1] && cy(l.b) <= z.b[3]; });
        }
        for (var i = 0; i < pool.length; i++) {
          var m = H.fixArabicUnits(pool[i].n).match(re);
          if (m) return { value: (m[rule.group || 0] || m[0]).trim(), box: pool[i].b, from: 'matching line', line: pool[i].i };
        }
        return null;
      },
      line_above: function (rule) {
        var al = anchorLine(rule.anchor); if (!al) return null;
        var c = lines.filter(function (l) { return l.i !== al.i && cy(l.b) < al.b[1] + (al.b[3] - al.b[1]) * 0.2 && l.b[2] > al.b[0] && l.b[0] < al.b[2]; })
          .sort(function (a, b) { return cy(b.b) - cy(a.b); })
          .filter(function (l) {
            var s = script(l.t);
            if (rule.script === 'latin' && s.latin < 0.6) return false;
            if (rule.script === 'arabic' && (s.arabic < 0.5 || s.ar < 4)) return false;
            if (rule.minWords && s.words < rule.minWords) return false;
            return !rule.re || new RegExp(rule.re, 'i').test(l.n);
          });
        if (!c[0]) return null;
        return { value: c[0].t, box: c[0].b, from: 'line above ' + rule.anchor, line: c[0].i, reread: 'text' };
      }
    };
    function atEdge(b) { return b[0] <= EDGE || b[2] >= 1000 - EDGE; }   // touches the left or right photo edge
    function inTag(b) {                                                  // centre inside the tag border (border not found = yes)
      var t = read.tagBox; if (!t) return true;
      var px = (t[2] - t[0]) * TAG_PAD, py = (t[3] - t[1]) * TAG_PAD, x = (b[0] + b[2]) / 2, y = (b[1] + b[3]) / 2;
      return x >= t[0] - px && x <= t[2] + px && y >= t[1] - py && y <= t[3] + py;
    }
    function near(rule, dir) {        // nearest number below (dir 1) or above (dir -1) an anchor word, overlapping it left-right
      var best = null;
      findWords(rule.words).forEach(function (w) {
        var wl = w.b[2] - w.b[0], h = w.b[3] - w.b[1];
        pick(nums, rule).forEach(function (n) {
          var dy = dir > 0 ? n.b[1] - w.b[1] : w.b[3] - n.b[3];
          var ov = Math.min(n.b[2], w.b[2] + wl) - Math.max(n.b[0], w.b[0] - wl);
          if (dy < h * 0.3 || ov <= 0 || dy > h * 8) return;
          var direct = Math.min(n.b[2], w.b[2]) > Math.max(n.b[0], w.b[0]);   // straight under the word, not beside it (next tag)
          var inside = !atEdge(w.b) && !atEdge(n.b) && inTag(w.b) && inTag(n.b);   // not cut by the photo edge, inside the tag border
          var rank = (inside ? 2 : 0) + (direct ? 1 : 0), bestRank = best ? best.rank : -1;
          // inside the photo first, straight under next; then nearest; at about the same distance prefer the bigger print,
          // then the shorter number (102.94 vs 2.94)
          if (rank > bestRank || (rank === bestRank && (dy < best.d - h * 0.5 || (Math.abs(dy - best.d) <= h * 0.5 && (n.rh > best.n.rh || (n.rh === best.n.rh && n.s.length < best.n.s.length))))))
            best = { n: n, d: rank > bestRank ? dy : Math.min(dy, best.d), rank: rank };
        });
      });
      return best ? asPrice(best.n, 'number ' + (dir > 0 ? 'under ' : 'above ') + rule.words[0].toUpperCase()) : null;
    }
    function nameField(v, idx) {
      if (!v) return null;
      var bs = (idx || []).map(function (i) { return read.lines[i] && read.lines[i].b; }).filter(Boolean);
      var box = bs.length ? [Math.min.apply(null, bs.map(function (b) { return b[0]; })), Math.min.apply(null, bs.map(function (b) { return b[1]; })),
                             Math.max.apply(null, bs.map(function (b) { return b[2]; })), Math.max.apply(null, bs.map(function (b) { return b[3]; }))] : null;
      return { value: v, box: box, from: 'name lines', reread: box ? 'text' : undefined };
    }
    // With the tag's zones placed (read.zoneMap) and confirmed by the anchors (read.zoneStrict), a field is taken only
    // from its own zone; when no rule finds it there, the first finding is kept (the zone map may be off) and marked.
    var zmap = read.zoneStrict ? read.zoneMap : null;
    Object.keys(L.fields).forEach(function (f) {
      var first = null;
      for (var i = 0; i < L.fields[f].length; i++) {
        var rule = L.fields[f][i], fn = R[rule.from], res = fn ? fn(rule, f) : null;
        if (!res) continue;
        if (f === 'barcode' && !barcodeOk(String(res.value))) continue;
        if (zmap && res.box && inZones(zmap, f, res.box) === false) { if (!first) first = res; continue; }
        out[f] = res; if (res.line !== undefined) used[f] = res.line; break;
      }
      if (!out[f] && first) { first.from += ' (outside its zone)'; out[f] = first; if (first.line !== undefined) used[f] = first.line; }
    });
    delete out._regular;                                     // internal: the pair's regular price is given out by pair_regular
    return out;
  }

  // Every number read on the tag: from the price reader (geo, with print size) and from the text lines' words
  var TAG_PAD = 0.05;                                   // the tag border is found roughly: allow this share of its size around it
  var EDGE = 3;                                         // 0-1000 scale: a box this close to the left/right photo edge is cut off
  var DATE_RE = /\d{1,2}[.\-\/]\d{1,2}[.\-\/]\d{2,4}/g;
  function numbers(read, words) {
    var out = [], seen = {};
    var dates = (read.lines || []).map(function (l) { return { b: l.b, d: (String(l.t || '').match(DATE_RE) || []).join(' ') }; }).filter(function (l) { return l.d; });
    Object.keys(read.geo || {}).forEach(function (s) {
      var g = read.geo[s], v = parseFloat(s);
      if (!(v > 0)) return;
      if (dates.some(function (l) { return l.d.indexOf(s) >= 0 && g.cx >= l.b[0] && g.cx <= l.b[2] && g.cy >= l.b[1] && g.cy <= l.b[3]; })) return;   // part of a date (08.12.2026), not a price
      seen[s] = 1; out.push({ s: s, v: v, dec: s.indexOf('.') >= 0, b: [g.x0, g.y0, g.x1, g.y1], rh: g.rh || 0 });
    });
    words.forEach(function (w) {
      var m = String(w.t).replace(/,/g, '.').match(/^(\d{1,4})\.(\d{2})$/);
      if (!m || seen[m[0]]) return;
      seen[m[0]] = 1; out.push({ s: m[0], v: parseFloat(m[0]), dec: true, b: w.b, rh: 0 });
    });
    return out;
  }

  // The tag border to show and keep: the label-colour box, except on a side where it ran to the photo edge (the colour
  // spilled onto the shelf or the next label) or where the fields found on the tag reach past it: there, the fields + a margin.
  var BORDER = { pad: 40, edge: 20, spread: 0.02,       // 0-1000 scale; spread: fields must differ this much in position
                 anchors: ['bars', 'barcode', 'date'] };   // fields that may move a colour left/right side outwards (not the price:
                                                         // big price digits get boxes far wider than the print)
  // From the layout's structure (L.structure: field -> [centre x, centre y, width, height] as shares of the tag): each found
  // field says where the tag's edges are. Per axis: centre = start + share x size, fitted over the fields; one field: its size.
  function structureBorder(L, fields) {
    var ks = Object.keys(L.structure || {}).filter(function (k) { return fields[k] && fields[k].box; });
    if (!ks.length) return null;
    function axis(ci, si, lo, hi) {
      var pts = ks.map(function (k) { var b = fields[k].box, s = L.structure[k]; return { s: s[ci], c: (b[lo] + b[hi]) / 2, size: (b[hi] - b[lo]) / s[si] }; });
      var ms = 0, mc = 0, vs = 0, cov = 0, size;
      pts.forEach(function (p) { ms += p.s / pts.length; mc += p.c / pts.length; });
      pts.forEach(function (p) { vs += (p.s - ms) * (p.s - ms); cov += (p.s - ms) * (p.c - mc); });
      if (pts.length >= 2 && vs > BORDER.spread) size = cov / vs;
      else size = pts.map(function (p) { return p.size; }).sort(function (a, b) { return a - b; })[Math.floor(pts.length / 2)];
      return [mc - ms * size, mc - ms * size + size];
    }
    var x = axis(0, 2, 0, 2), y = axis(1, 3, 1, 3);
    return [x[0], y[0], x[1], y[1]].map(function (v) { return Math.round(Math.max(0, Math.min(1000, v))); });
  }
  // From the layout's colour blocks (L.blocks: [{seed, box: block's place as shares of the tag}]) found on the photo:
  // each block says where all four sides are; several blocks: the middle value per side.
  function blockBorder(L, blocks) {
    var est = (L.blocks || []).filter(function (bl) { return blocks && blocks[bl.seed]; }).map(function (bl) {
      var b = blocks[bl.seed], s = bl.box, tw = (b[2] - b[0]) / (s[2] - s[0]), th = (b[3] - b[1]) / (s[3] - s[1]);
      return [b[0] - s[0] * tw, b[1] - s[1] * th, b[0] - s[0] * tw + tw, b[1] - s[1] * th + th];
    });
    if (!est.length) return null;
    return [0, 1, 2, 3].map(function (i) { var v = est.map(function (e) { return e[i]; }).sort(function (a, b) { return a - b; }); return Math.round(Math.max(0, Math.min(1000, v[Math.floor(v.length / 2)]))); });
  }
  function border(colour, fields, L, blocks) {
    if (L && L.blocks) { var bb = blockBorder(L, blocks); if (bb) return bb; }
    if (L && L.border === 'structure') { var sb = structureBorder(L, fields || {}); if (sb) return sb; }
    var union = function (ks) {
      var bs = ks.map(function (k) { return fields[k] && fields[k].box; }).filter(function (b) { return b && b.length === 4; });
      return bs.length ? [Math.min.apply(null, bs.map(function (b) { return b[0]; })), Math.min.apply(null, bs.map(function (b) { return b[1]; })),
                          Math.max.apply(null, bs.map(function (b) { return b[2]; })), Math.max.apply(null, bs.map(function (b) { return b[3]; }))] : null;
    };
    var u = union(Object.keys(fields || {}));
    if (!u) return colour || null;
    var p = BORDER.pad, e = BORDER.edge, c = colour;
    if (!c) return [Math.max(0, u[0] - p), Math.max(0, u[1] - p), Math.min(1000, u[2] + p), Math.min(1000, u[3] + p)];
    // A colour side at the photo edge spilled over: all fields set it. The top and bottom move out for any field found
    // beyond them (names often sit above the label colour); the left and right only for BORDER.anchors (bar codes, the
    // barcode digits, the date): other text beside the tag is usually the next tag or pack.
    var a = union(BORDER.anchors.filter(function (k) { return fields[k]; }));
    return [c[0] <= e ? Math.max(0, u[0] - p) : a && a[0] < c[0] ? Math.max(0, a[0] - p) : c[0],
            c[1] <= e || u[1] < c[1] ? Math.max(0, u[1] - p) : c[1],
            c[2] >= 1000 - e ? Math.min(1000, u[2] + p) : a && a[2] > c[2] ? Math.min(1000, a[2] + p) : c[2],
            c[3] >= 1000 - e || u[3] > c[3] ? Math.min(1000, u[3] + p) : c[3]].map(Math.round);
  }

  // ---- Zones: a layout = its visual zones (L.zones, or {wide, tall} sets), each zone holds known fields ----
  var ZONE = { pad: 0.05, confirm: 0.6, minAnchors: 2 };  // pad: share of the tag a field's centre may sit outside its zone;
                                                         // confirm: share of the anchors in their zones before zones are strict
  // The layout's zones placed in a tag border (0-1000). aspect = photo width / height (the wide or tall set is chosen by the
  // tag's real shape).
  function zoneMap(L, b, aspect, wideRatio) {
    if (!L || !L.zones || !b) return null;
    var set = L.zones;
    if (!Array.isArray(set)) { var ratio = (b[2] - b[0]) / Math.max(1, b[3] - b[1]) * (aspect || 1); set = ratio > (wideRatio || 2) ? set.wide : set.tall; }
    if (!set) return null;
    var w = b[2] - b[0], h = b[3] - b[1];
    return set.map(function (z) { return { name: z.name, fields: z.fields || [], box: [b[0] + z.box[0] * w, b[1] + z.box[1] * h, b[0] + z.box[2] * w, b[1] + z.box[3] * h],
                                           pad: [ZONE.pad * w, ZONE.pad * h], read: z.read }; });
  }
  // true = the box's centre is in one of the zones that hold field f; false = it is not; null = no zone holds f
  function inZones(zm, f, box) {
    var zs = zm.filter(function (z) { return z.fields.indexOf(f) >= 0; }); if (!zs.length) return null;
    var x = (box[0] + box[2]) / 2, y = (box[1] + box[3]) / 2;
    return zs.some(function (z) { return x >= z.box[0] - z.pad[0] && x <= z.box[2] + z.pad[0] && y >= z.box[1] - z.pad[1] && y <= z.box[3] + z.pad[1]; });
  }
  // Anchors that confirm a zone map: the fields found (bar codes, logo / store sign, prices...) that sit in their own zone
  function confirmZones(zm, fields) {
    var ok = 0, of = 0, list = [];
    Object.keys(fields || {}).forEach(function (f) { var v = fields[f]; if (!v || !v.box) return; var r = inZones(zm, f, v.box); if (r === null) return; of++; if (r) ok++; list.push({ field: f, ok: r }); });
    return { ok: ok, of: of, list: list };
  }
  // Candidate borders (colour blocks, structure, colour fixed by the fields): keep the one whose zone map puts the most
  // anchors in their own zones (ties: that order). Returns {box, from, zones, confirm}.
  function chooseBorder(L, colour, fields, blocks, aspect, wideRatio) {
    var c = [];
    if (L && L.blocks) { var bb = blockBorder(L, blocks); if (bb) c.push({ box: bb, from: 'colour blocks' }); }
    if (L && L.structure) { var sb = structureBorder(L, fields || {}); if (sb) c.push({ box: sb, from: 'layout structure' }); }
    var cb = border(colour, fields); if (cb) c.push({ box: cb, from: 'label colour + fields' });
    var best = null;
    c.forEach(function (k) { k.zones = zoneMap(L, k.box, aspect, wideRatio); k.confirm = k.zones ? confirmZones(k.zones, fields) : { ok: 0, of: 0, list: [] }; if (!best || k.confirm.ok > best.confirm.ok) best = k; });
    return best;
  }

  // Zones are trusted (strict) when enough anchors found without zones sit in their own zone
  function zonesTrusted(c) { return !!c && c.of >= ZONE.minAnchors && c.ok / c.of >= ZONE.confirm; }

  // The unit the tag's price is for: piece, pack, bundle or carton. A layout with "unit": "read" takes the unit word
  // (units: {unit: [words]}, e.g. "each", "Pack", "Case", "للكرتون") on the tag that is nearest the price; another layout
  // uses its "unit" if it names one. Returns {unit, from: 'tag' | 'layout' | 'none'} ('none': piece, not known).
  // read = {lines, fields, tagBorder}. Only a short label counts (at most UNIT_LABEL_WORDS words, the unit word standing
  // alone): a unit word inside a name or small print ("56PCS", "see on pack") is not the price's unit.
  var UNIT_LABEL_WORDS = 2;
  function labelWords(t, H) {
    var parts = H.normalize(t).split(' ').filter(function (p) { return /[a-zء-ي]/.test(p); });   // '/', '-', '6' are not words
    return parts.length > UNIT_LABEL_WORDS ? [] : parts.map(function (p) { return p.replace(/^[^a-z0-9ء-ي]+|[^a-z0-9ء-ي]+$/g, ''); });
  }
  function priceUnit(L, read, units, H) {
    var fixed = L && L.unit && L.unit !== 'read' && units && Array.isArray(units[L.unit]) ? { unit: L.unit, from: 'layout' } : { unit: 'piece', from: 'none' };
    if (!L || L.unit !== 'read' || !units) return fixed;
    var p = read.fields && read.fields.price && read.fields.price.box, b = read.tagBorder, best = null;
    var lists = {};
    Object.keys(units).forEach(function (u) { if (Array.isArray(units[u])) lists[u] = units[u].map(function (w) { return H.normalize(w); }); });
    (read.lines || []).forEach(function (l) {
      (l.w || []).forEach(function (w) {
        var x = (w.b[0] + w.b[2]) / 2, y = (w.b[1] + w.b[3]) / 2;
        if (b && (x < b[0] - (b[2] - b[0]) * TAG_PAD || x > b[2] + (b[2] - b[0]) * TAG_PAD || y < b[1] - (b[3] - b[1]) * TAG_PAD || y > b[3] + (b[3] - b[1]) * TAG_PAD)) return;
        var toks = labelWords(w.t, H);
        Object.keys(lists).forEach(function (u) {
          if (!toks.some(function (t) { return lists[u].indexOf(t) >= 0; })) return;
          var d = p ? Math.hypot(x - (p[0] + p[2]) / 2, y - (p[1] + p[3]) / 2) : 0;
          if (!best || d < best.d) best = { u: u, d: d };
        });
      });
    });
    return best ? { unit: best.u, from: 'tag' } : fixed;
  }

  var api = { extract: extract, border: border, zoneMap: zoneMap, confirmZones: confirmZones, chooseBorder: chooseBorder, zonesTrusted: zonesTrusted, priceUnit: priceUnit };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.PSFields = api;
})(typeof window !== 'undefined' ? window : this);
