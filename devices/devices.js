/* The household devices page (/devices/, HomeOS #203). Read only: no device control.
   Sign-in: the board's session (td.auth, Web Lock td.refresh, BroadcastChannel td.auth), as harness/harness-remote.js; signed out on a
   hosted origin it goes to /signin?next=/devices/ and renders nothing. Data: TD_CONFIG.devicesStore set (and in the app's Supabase
   project) -> the store's tables with the person's token; unset -> devices/example/example.json under the banner "Example data".
   Text from the store reaches the page only through textContent. Network: TD_CONFIG.supabaseUrl and this origin only. */
(function () {
  'use strict';
  var DD = window.DevicesData, W = window, doc = document;
  var AUTH_KEY = 'td.auth', HANDOVER_KEY = 'td.request.auth', STAY_KEY = 'td.signin.stay', BY_KEY = 'td.devices.by';
  var TZ = 'Europe/Lisbon';
  var CFG = null, session = null, data = null, now = Date.now(), mode = null;
  var store = function (s) { try { return s(); } catch (e) { return null; } };
  var ls = { get: function (k) { return store(function () { return localStorage.getItem(k); }); }, set: function (k, v) { store(function () { localStorage.setItem(k, v); }); } };
  var ss = { get: function (k) { return store(function () { return sessionStorage.getItem(k); }); }, set: function (k, v) { store(function () { sessionStorage.setItem(k, v); }); }, del: function (k) { store(function () { sessionStorage.removeItem(k); }); } };
  var bc = store(function () { return new BroadcastChannel('td.auth'); });
  var hosted = /^https:/.test(location.origin) && !/^https:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(location.origin);
  var main = doc.getElementById('main');

  // ---------- sign-in (as harness-remote.js) ----------
  function loadConfig() {
    if (W.TD_CONFIG) return Promise.resolve(W.TD_CONFIG);
    return new Promise(function (resolve, reject) {
      var sc = doc.createElement('script');
      sc.src = '/config/tasksdashboard.config.js';
      sc.onload = function () { W.TD_CONFIG ? resolve(W.TD_CONFIG) : reject(new Error('the app config has no values')); };
      sc.onerror = function () { reject(new Error('the app config could not be loaded')); };
      doc.head.appendChild(sc);
    });
  }
  function readRefresh() {
    var hand = ss.get(HANDOVER_KEY);
    if (hand) {
      ss.del(HANDOVER_KEY);
      try { var h = JSON.parse(hand); if (h && h.refresh_token) { var sess = ls.get(STAY_KEY) === '0'; (sess ? ss : ls).set(AUTH_KEY, JSON.stringify({ refresh_token: h.refresh_token, uid: null })); return { kind: sess ? 'session' : 'local', token: h.refresh_token }; } } catch (e) {}
    }
    var pairs = [['local', ls], ['session', ss]];
    for (var i = 0; i < pairs.length; i++) { try { var v = JSON.parse(pairs[i][1].get(AUTH_KEY) || 'null'); if (v && typeof v.refresh_token === 'string') return { kind: pairs[i][0], token: v.refresh_token }; } catch (e) {} }
    return null;
  }
  function withLock(fn) { var l = store(function () { return navigator.locks; }); return l ? l.request('td.refresh', fn) : fn(); }
  function refresh(force) {
    return withLock(function () {
      if (!force && session && session.expires_at - Date.now() > 60000) return session;
      var st = readRefresh();
      if (!st) return null;
      return fetch(CFG.supabaseUrl + '/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: { apikey: CFG.publishableKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: st.token }) })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
        .then(function (x) {
          if (!x.ok || !x.j.access_token) return null;
          session = { access_token: x.j.access_token, refresh_token: x.j.refresh_token, expires_at: Date.now() + (x.j.expires_in || 3600) * 1000, user: x.j.user };
          (st.kind === 'session' ? ss : ls).set(AUTH_KEY, JSON.stringify({ refresh_token: session.refresh_token, uid: session.user && session.user.id }));
          if (bc) bc.postMessage({ type: 'session', session: session });
          return session;
        });
    });
  }
  if (bc) bc.onmessage = function (e) { var m = (e && e.data) || {}; if (m.type === 'session' && m.session && (!session || (m.session.user && session.user && m.session.user.id === session.user.id))) session = m.session; };
  function get(path, retried) {
    return refresh(false).then(function (s) {
      if (!s) throw new Error('not signed in');
      return fetch(mode.url + '/rest/v1/' + path, { headers: { apikey: mode.key, Authorization: 'Bearer ' + s.access_token, 'Accept-Profile': mode.schema, 'x-homeos-via': 'app:devices' } });
    }).then(function (r) {
      if (r.status === 401 && !retried) return refresh(true).then(function () { return get(path, true); });
      if (!r.ok) throw new Error('the store answered HTTP ' + r.status);
      return r.json();
    });
  }

  // ---------- helpers ----------
  function el(tag, cls, text) { var e = doc.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  var SVGNS = 'http://www.w3.org/2000/svg';
  function sv(tag, attrs) { var e = doc.createElementNS(SVGNS, tag); for (var k in attrs) e.setAttribute(k, attrs[k]); return e; }
  function parts(t) {
    var o = {}; new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(t)).forEach(function (p) { o[p.type] = p.value; });
    return o;
  }
  function stamp(t) { var p = parts(t); return p.year + '-' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute; }
  function ago(t) {
    var m = Math.round((now - t) / 60000);
    if (m < 2) return 'just now'; if (m < 60) return m + ' min ago';
    var h = Math.round(m / 60); if (h < 48) return h + ' h ago';
    return Math.round(h / 24) + ' days ago';
  }
  function setHash(h) { if (location.hash !== h) location.hash = h; else route(); }
  function hashParams() { var o = {}; location.hash.replace(/^#/, '').split('&').forEach(function (kv) { var p = kv.split('='); if (p[0]) o[decodeURIComponent(p[0])] = decodeURIComponent(p[1] || ''); }); return o; }
  function rowsOf(list, id, metric) { return list.filter(function (r) { return r.device_id === id && r.metric === metric; }); }
  var OFF_ICON = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="6.2"/><path d="M4 12 12 4"/></svg>';

  // ---------- overview ----------
  function overview(by) {
    var groups = DD.group(data.devices, by);
    doc.title = 'Home devices';
    main.textContent = '';
    if (!groups.length) { main.appendChild(el('p', 'state', 'No devices in the store yet.')); return; }
    groups.forEach(function (g) {
      var sec = el('section', 'group'), h = el('h2', null, g.label + ' · ' + g.devices.length);
      var hid = 'g-' + by + '-' + g.key.replace(/[^\w-]/g, ''); h.id = hid; sec.setAttribute('aria-labelledby', hid);
      sec.appendChild(h);
      var grid = el('div', 'grid');
      g.devices.forEach(function (d) { grid.appendChild(card(d, by)); });
      sec.appendChild(grid); main.appendChild(sec);
    });
  }
  function card(d, by) {
    var off = DD.isOffline(d, now), a = el('a', 'card' + (off ? ' off' : ''));
    a.href = '#device=' + encodeURIComponent(d.id);
    a.appendChild(el('h3', null, d.name));
    a.appendChild(el('div', 'sub', by === 'type' ? DD.roomLabel(d.room) : DD.typeLabel(d.type)));
    var seen = d.last_seen_at ? Date.parse(d.last_seen_at) : null;
    if (off) {
      var o = el('div', 'offline'); o.innerHTML = OFF_ICON; o.appendChild(doc.createTextNode('Offline · last seen ' + (seen ? stamp(seen) : 'never')));
      a.appendChild(o);
      a.setAttribute('aria-label', d.name + ', offline, last seen ' + (seen ? stamp(seen) : 'never'));
      return a;
    }
    var last = DD.latest(data.readings, d.id), vals = el('div', 'vals');
    DD.metricsOf(data.readings, [], d.id).forEach(function (m) {
      if (!last[m]) return;
      var v = el('div', 'val'); v.appendChild(el('b', null, DD.format(m, last[m].value))); v.appendChild(el('span', null, DD.metricInfo(m).label)); vals.appendChild(v);
    });
    a.appendChild(vals);
    a.appendChild(el('div', 'seen', 'Last seen ' + (seen ? ago(seen) + ' · ' + stamp(seen) : 'never')));
    return a;
  }

  // ---------- device view ----------
  function deviceView(id, range) {
    var d = data.devices.filter(function (x) { return String(x.id) === String(id); })[0];
    main.textContent = '';
    var back = el('a', 'back', '← All devices'); back.href = '#'; main.appendChild(back);
    if (!d) { main.appendChild(el('p', 'state', 'This device is not in the store.')); return; }
    doc.title = d.name + ' · Home devices';
    var off = DD.isOffline(d, now), seen = d.last_seen_at ? Date.parse(d.last_seen_at) : null;
    var head = el('div', 'dhead'), hb = el('div');
    hb.appendChild(el('h2', null, d.name));
    var sub = el('div', 'sub', DD.roomLabel(d.room) + ' · ' + DD.typeLabel(d.type) + ' · ');
    sub.appendChild(doc.createTextNode(off ? 'Offline · last seen ' + (seen ? stamp(seen) : 'never') : 'last seen ' + (seen ? ago(seen) : 'never')));
    hb.appendChild(sub); head.appendChild(hb);
    var rg = el('div', 'ranges'); rg.setAttribute('role', 'group'); rg.setAttribute('aria-label', 'Time range');
    [['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year']].forEach(function (r) {
      var b = el('button', null, r[1]); b.type = 'button'; b.setAttribute('aria-pressed', String(r[0] === range));
      b.onclick = function () { setHash('#device=' + encodeURIComponent(d.id) + '&range=' + r[0]); };
      rg.appendChild(b);
    });
    head.appendChild(rg); main.appendChild(head);
    var charts = el('div', 'charts'), last = DD.latest(data.readings, d.id);
    DD.metricsOf(data.readings, data.readings_hourly, d.id).forEach(function (m) {
      var s = DD.series(rowsOf(data.readings, d.id, m), rowsOf(data.readings_hourly, d.id, m), d, m, range, now);
      charts.appendChild(chart(m, s, range, off ? null : last[m]));
    });
    main.appendChild(charts);
  }

  function tickFmt(t, range) { var p = parts(t); return range === 'day' ? p.hour + ':' + p.minute : range === 'year' ? ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][+p.month - 1] : p.day + '/' + p.month; }
  function niceTicks(lo, hi, n) {
    if (lo === hi) { lo -= 1; hi += 1; }
    var span = hi - lo, step = Math.pow(10, Math.floor(Math.log10(span / n))), err = span / n / step;
    step *= err >= 7.5 ? 10 : err >= 3 ? 5 : err >= 1.5 ? 2 : 1;
    var a = Math.floor(lo / step) * step, b = Math.ceil(hi / step) * step, out = [];
    for (var v = a; v <= b + step / 2; v += step) out.push(+v.toFixed(6));
    return out;
  }

  function chart(metric, s, range, cur) {
    var info = DD.metricInfo(metric), box = el('section', 'chart'), name = s.kind === 'bars' ? (range === 'day' ? 'Energy per hour' : 'Energy per day') : info.label;
    var hid = 'c-' + metric; box.setAttribute('aria-labelledby', hid);
    var h = el('h3', null, name + (s.unit ? ' (' + s.unit + ')' : info.bool ? ' (share of time)' : '')); h.id = hid; box.appendChild(h);
    box.appendChild(el('div', 'now', cur ? 'Now ' + DD.format(metric, cur.value) : 'No current value'));
    var Wd = 560, Ht = 200, L = 44, R = 10, T = 10, B = 24, pw = Wd - L - R, ph = Ht - T - B;
    var svg = sv('svg', { viewBox: '0 0 ' + Wd + ' ' + Ht, role: 'img', 'aria-label': name + ', ' + range + '. The table below lists the values.' });
    var x = function (t) { return L + (t - s.from) / (s.to - s.from) * pw; };
    var vals = [];
    if (s.kind === 'bars') s.bars.forEach(function (b) { vals.push(b.v); });
    else s.segments.forEach(function (sg) { sg.forEach(function (p) { vals.push(p.v); if (p.min != null) { vals.push(p.min, p.max); } }); });
    if (info.bool) vals = [0, 1];
    var lo = s.kind === 'bars' || info.bool ? 0 : Math.min.apply(null, vals.length ? vals : [0]), hi = Math.max.apply(null, vals.length ? vals : [1]);
    var ticks = niceTicks(lo, hi, 4); lo = ticks[0]; hi = ticks[ticks.length - 1];
    var y = function (v) { return T + ph - (v - lo) / (hi - lo || 1) * ph; };
    var g = sv('g', { class: 'grid' }), ax = sv('g', { class: 'axis' });
    ticks.forEach(function (v) {
      g.appendChild(sv('line', { x1: L, x2: Wd - R, y1: y(v), y2: y(v) }));
      var t = sv('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }); t.textContent = info.bool ? Math.round(v * 100) + '%' : String(v); ax.appendChild(t);
    });
    var nT = range === 'day' ? 6 : range === 'week' ? 7 : range === 'month' ? 5 : 6;
    for (var i = 0; i <= nT; i++) {
      var tt = s.from + (s.to - s.from) * i / nT, tx = sv('text', { x: x(tt), y: Ht - 6, 'text-anchor': i === 0 ? 'start' : i === nT ? 'end' : 'middle' });
      tx.textContent = tickFmt(tt, range); ax.appendChild(tx);
    }
    svg.appendChild(g); svg.appendChild(ax);
    var marks = [];
    if (s.empty) {
      var e = sv('text', { class: 'empty', x: L + pw / 2, y: T + ph / 2, 'text-anchor': 'middle' }); e.textContent = 'No data in this range'; svg.appendChild(e);
    } else if (s.kind === 'bars') {
      var bw = Math.max(1, x(s.from + s.step) - x(s.from) - 2);
      s.bars.forEach(function (b) {
        var bx = x(b.t) + 1, by = y(b.v), r = sv('rect', { class: 'bar', x: Math.max(L, bx), y: by, width: bw, height: Math.max(0, y(0) - by), rx: Math.min(2, bw / 2) });
        svg.appendChild(r); marks.push({ t: b.t + s.step / 2, v: b.v, text: (range === 'day' ? stamp(b.t) : stamp(b.t).slice(0, 10)) + ' · ' + b.v.toFixed(2) + ' kWh' });
      });
    } else {
      var hasBand = s.segments.some(function (sg) { return sg.some(function (p) { return p.min != null && p.max !== p.min; }); });
      if (hasBand && !info.bool) {
        var lg = el('div', 'legend'); lg.innerHTML = '<span><i class="l-line"></i>Average</span><span><i class="l-band"></i>Lowest to highest</span>'; box.insertBefore(lg, box.children[2] || null);
      }
      s.segments.forEach(function (sg) {
        if (hasBand && !info.bool && sg.length > 1) {
          var up = sg.map(function (p) { return x(p.t).toFixed(1) + ',' + y(p.max).toFixed(1); }), dn = sg.slice().reverse().map(function (p) { return x(p.t).toFixed(1) + ',' + y(p.min).toFixed(1); });
          svg.appendChild(sv('polygon', { class: 'band', points: up.concat(dn).join(' ') }));
        }
        if (sg.length === 1) svg.appendChild(sv('circle', { class: 'dot', cx: x(sg[0].t), cy: y(sg[0].v), r: 3 }));
        else svg.appendChild(sv('polyline', { class: 'line', points: sg.map(function (p) { return x(p.t).toFixed(1) + ',' + y(p.v).toFixed(1); }).join(' ') }));
        sg.forEach(function (p) { marks.push({ t: p.t, v: p.v, text: stamp(p.t) + ' · ' + (info.bool ? Math.round(p.v * 100) + '% on' : DD.format(metric, p.v)) + (p.min != null && !info.bool ? ' (' + DD.format(metric, p.min) + ' – ' + DD.format(metric, p.max) + ')' : '') }); });
      });
      for (var k = 1; k < s.segments.length; k++) {   // a gap: a break in the line, labelled once
        var a0 = s.segments[k - 1][s.segments[k - 1].length - 1].t, a1 = s.segments[k][0].t;
        if (x(a1) - x(a0) > 22) { var gt = sv('text', { class: 'gapmark', x: (x(a0) + x(a1)) / 2, y: T + 12, 'text-anchor': 'middle' }); gt.textContent = 'no data'; svg.appendChild(gt); }
      }
    }
    hover(svg, marks, x, y, T, ph);
    box.appendChild(svg);
    box.appendChild(table(marks, name));
    return box;
  }

  var tip = doc.getElementById('tip');
  function hover(svg, marks, x, y, T, ph) {
    if (!marks.length) return;
    var cross = sv('line', { class: 'cross', y1: T, y2: T + ph, visibility: 'hidden' }); svg.appendChild(cross);
    function at(ev) {
      var r = svg.getBoundingClientRect(), vx = (ev.clientX - r.left) / r.width * 560, best = null, bd = Infinity;
      marks.forEach(function (m) { var dd = Math.abs(x(m.t) - vx); if (dd < bd) { bd = dd; best = m; } });
      if (!best || bd > 30) { leave(); return; }
      cross.setAttribute('x1', x(best.t)); cross.setAttribute('x2', x(best.t)); cross.setAttribute('visibility', 'visible');
      tip.textContent = best.text; tip.hidden = false;
      var tx = Math.min(ev.clientX + 12, W.innerWidth - tip.offsetWidth - 8); tip.style.left = Math.max(8, tx) + 'px'; tip.style.top = (ev.clientY - 40) + 'px';
    }
    function leave() { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; }
    svg.addEventListener('pointermove', at); svg.addEventListener('pointerleave', leave);
  }
  function table(marks, name) {
    var det = el('details'), sum = el('summary', null, 'Show as table (' + marks.length + ' rows)'), wrap = el('div', 'tablewrap'), t = el('table'), cap = el('caption', 'vh', name);
    det.appendChild(sum); t.appendChild(cap);
    var hr = el('tr'); hr.appendChild(el('th', null, 'Time')); hr.appendChild(el('th', null, 'Value')); var th = el('thead'); th.appendChild(hr); t.appendChild(th);
    var tb = el('tbody');
    det.addEventListener('toggle', function () {
      if (!det.open || tb.childNodes.length) return;
      marks.slice().reverse().forEach(function (m) { var tr = el('tr'), i = m.text.indexOf(' · '); tr.appendChild(el('td', null, m.text.slice(0, i))); tr.appendChild(el('td', null, m.text.slice(i + 3))); tb.appendChild(tr); });
    });
    t.appendChild(tb); wrap.appendChild(t); det.appendChild(wrap);
    return det;
  }

  // ---------- routing ----------
  var seg = doc.getElementById('groupby');
  function by() { var p = hashParams(); return p.by === 'type' || p.by === 'room' ? p.by : (ls.get(BY_KEY) === 'type' ? 'type' : 'room'); }
  function route() {
    if (!data) return;
    var p = hashParams();
    tip.hidden = true;
    if (p.device) { seg.hidden = true; deviceView(p.device, DD.RANGES[p.range] ? p.range : 'day'); }
    else { seg.hidden = false; var b = by(); [].forEach.call(seg.querySelectorAll('button'), function (x) { x.setAttribute('aria-pressed', String(x.dataset.by === b)); }); overview(b); }
    W.scrollTo(0, 0);
  }
  [].forEach.call(seg.querySelectorAll('button'), function (b) {
    b.onclick = function () { ls.set(BY_KEY, b.dataset.by); setHash('#by=' + b.dataset.by); };
  });
  W.addEventListener('hashchange', route);

  function banner(text, small) {
    var b = doc.getElementById('banner'); b.textContent = text;
    if (small) { b.appendChild(doc.createTextNode(' ')); b.appendChild(el('small', null, small)); }
    b.hidden = false;
  }
  function fail(msg) { main.textContent = ''; main.appendChild(el('p', 'state', msg)); }

  loadConfig().then(function (c) { CFG = c; return refresh(false); }).then(function (s) {
    if (!s) {
      if (hosted) { location.replace('/signin?next=/devices/'); return new Promise(function () {}); }
      throw new Error('Not signed in. Sign in on the board (/board/) in this browser, then reload this page.');
    }
    mode = DD.storeMode(CFG);
    if (mode.mode === 'store') { now = Date.now(); return DD.loadStore(function (p) { return get(p); }, new Date(now).toISOString()); }
    return fetch('example/example.json', { cache: 'no-cache' }).then(function (r) { if (!r.ok) throw new Error('the example data could not be loaded'); return r.json(); }).then(function (x) {
      var d = DD.expandExample(x); now = DD.exampleNow(d);
      banner('Example data - not your devices.', 'Made-up values shown as of ' + stamp(now) + '; ' + mode.reason + '.');
      return d;
    });
  }).then(function (d) { data = d; route(); }).catch(function (e) { fail(String(e && e.message || e)); });
})();
