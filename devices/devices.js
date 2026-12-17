/* The household devices page (/devices/, HomeOS #203; dashboard plan 2026-12-17).
   Sign-in: its own session for the homeos-devices Supabase project (TD_CONFIG.devicesStore { url, anonKey, schema }): Google only,
   through /auth/v1/authorize?provider=google, the tokens kept in localStorage td.devices.auth and refreshed before they expire.
   A Google account that is not in allowed_people (rpc is_person = false) sees "No access for <email>".
   Data: every view reads the store; devicesStore unset -> devices/example/example.json under the banner "Example data".
   Tabs: Devices, Statistics, Automations (view only). Control (R7) only on a device's page: a confirm, an insert into device_commands,
   then its status is polled. Text from the store reaches the page only through textContent. */
(function () {
  'use strict';
  var DD = window.DevicesData, W = window, doc = document;
  var AUTH_KEY = 'td.devices.auth', BY_KEY = 'td.devices.by';
  var TZ = 'Europe/Lisbon';
  var CFG = null, session = null, data = null, now = Date.now(), mode = null;
  var store = function (s) { try { return s(); } catch (e) { return null; } };
  var ls = { get: function (k) { return store(function () { return localStorage.getItem(k); }); }, set: function (k, v) { store(function () { localStorage.setItem(k, v); }); }, del: function (k) { store(function () { localStorage.removeItem(k); }); } };
  var main = doc.getElementById('main');

  // ---------- sign-in: Google to homeos-devices ----------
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
  function jwtClaims(t) { try { var p = String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); return JSON.parse(decodeURIComponent(escape(atob(p)))); } catch (e) { return {}; } }
  function keep(j) {
    session = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
    session.email = jwtClaims(j.access_token).email || '';
    ls.set(AUTH_KEY, JSON.stringify(session));
    return session;
  }
  // the redirect back from Google: #access_token=…&refresh_token=…&expires_in=… (or #error_description=…)
  function takeRedirect() {
    var h = location.hash.replace(/^#/, '');
    if (!/(^|&)(access_token|error_description)=/.test(h)) return null;
    var p = {}; h.split('&').forEach(function (kv) { var i = kv.indexOf('='); if (i > 0) p[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1).replace(/\+/g, ' ')); });
    history.replaceState(null, '', location.pathname + location.search);
    if (p.error_description) throw new Error('Google sign-in failed: ' + p.error_description);
    return p.access_token && p.refresh_token ? keep(p) : null;
  }
  function refresh(force) {
    if (!session) { try { session = JSON.parse(ls.get(AUTH_KEY) || 'null'); } catch (e) { session = null; } }
    if (!session || !session.refresh_token) return Promise.resolve(null);
    if (!force && session.expires_at - Date.now() > 60000) return Promise.resolve(session);
    var lock = store(function () { return navigator.locks; });
    var run = function () {
      return fetch(mode.url + '/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: { apikey: mode.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: session.refresh_token }) })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
        .then(function (x) { if (!x.ok || !x.j.access_token) { ls.del(AUTH_KEY); session = null; return null; } return keep(x.j); });
    };
    return lock ? lock.request('td.devices.refresh', run) : run();
  }
  function signIn() {
    var back = location.origin + location.pathname;
    location.assign(mode.url + '/auth/v1/authorize?provider=google&redirect_to=' + encodeURIComponent(back));
  }
  function signOut() { ls.del(AUTH_KEY); session = null; location.reload(); }
  function api(path, opt, retried) {
    opt = opt || {};
    return refresh(false).then(function (s) {
      if (!s) throw new Error('not signed in');
      var h = { apikey: mode.key, Authorization: 'Bearer ' + s.access_token, 'Accept-Profile': mode.schema, 'x-homeos-via': 'app:devices' };
      if (opt.body) { h['Content-Type'] = 'application/json'; h['Content-Profile'] = mode.schema; h.Prefer = 'return=representation'; }
      return fetch(mode.url + '/rest/v1/' + path, { method: opt.method || 'GET', headers: h, body: opt.body ? JSON.stringify(opt.body) : undefined });
    }).then(function (r) {
      if (r.status === 401 && !retried) return refresh(true).then(function () { return api(path, opt, true); });
      if (!r.ok) return r.text().then(function (t) { var m = ''; try { m = JSON.parse(t).message || ''; } catch (e) {} throw new Error('the store answered HTTP ' + r.status + (m ? ': ' + m : '')); });
      return r.status === 204 ? null : r.json();
    });
  }
  function get(path) { return api(path); }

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
  function hhmm(t) { var p = parts(t); return p.hour + ':' + p.minute; }
  function when(t) { var p = parts(t), q = parts(now); return (p.year + p.month + p.day === q.year + q.month + q.day ? 'today' : stamp(t).slice(0, 10)) + ' at ' + hhmm(t); }
  function ago(t) {
    var m = Math.round((now - t) / 60000);
    if (m < 2) return 'just now'; if (m < 60) return m + ' min ago';
    var h = Math.round(m / 60); if (h < 48) return h + ' h ago';
    return Math.round(h / 24) + ' days ago';
  }
  function setHash(h) { if (location.hash !== h) location.hash = h; else route(); }
  function hashParams() { var o = {}; location.hash.replace(/^#/, '').split('&').forEach(function (kv) { var p = kv.split('='); if (p[0]) o[decodeURIComponent(p[0])] = decodeURIComponent(p[1] || ''); }); return o; }
  function rowsOf(list, id, metric) { return (list || []).filter(function (r) { return r.device_id === id && r.metric === metric; }); }
  function segBtns(label, items, cur, onPick) {
    var g = el('div', 'seg'); g.setAttribute('role', 'group'); g.setAttribute('aria-label', label);
    items.forEach(function (it) { var b = el('button', null, it[1]); b.type = 'button'; b.setAttribute('aria-pressed', String(it[0] === cur)); b.onclick = function () { onPick(it[0]); }; g.appendChild(b); });
    return g;
  }
  function select(label, items, cur, onPick) {
    var w = el('label', 'pick'); w.appendChild(el('span', null, label));
    var s = el('select'); items.forEach(function (it) { var o = el('option', null, it[1]); o.value = it[0]; if (String(it[0]) === String(cur)) o.selected = true; s.appendChild(o); });
    s.onchange = function () { onPick(s.value); }; w.appendChild(s); return w;
  }
  var OFF_ICON = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="6.2"/><path d="M4 12 12 4"/></svg>';
  function devById(id) { return data.devices.filter(function (x) { return String(x.id) === String(id); })[0]; }
  function targetMetric(id) { var ms = DD.metricsOf(data.readings, data.readings_hourly, id); return DD.TARGET_METRICS.filter(function (m) { return ms.indexOf(m) >= 0; })[0] || null; }

  // ---------- Devices tab ----------
  function overview(by) {
    var groups = DD.group(data.devices, by);
    doc.title = 'Home devices';
    main.textContent = '';
    var bar = el('div', 'toolbar');
    bar.appendChild(segBtns('Group devices by', [['room', 'Room'], ['type', 'Type']], by, function (b) { ls.set(BY_KEY, b); setHash('#by=' + b); }));
    main.appendChild(bar);
    if (!groups.length) { main.appendChild(el('p', 'state', 'No devices in the store yet. They appear after the collector\'s first run.')); return; }
    groups.forEach(function (g) {
      var sec = el('section', 'group'), h = el('h2', null, g.label + ' (' + g.devices.length + ')');
      var hid = 'g-' + by + '-' + g.key.replace(/[^\w-]/g, ''); h.id = hid; sec.setAttribute('aria-labelledby', hid);
      sec.appendChild(h);
      var grid = el('div', 'grid');
      g.devices.forEach(function (d) { grid.appendChild(card(d, by)); });
      sec.appendChild(grid); main.appendChild(sec);
    });
  }
  // the metric a card's 24 h sparkline shows
  function sparkMetric(id) {
    var ms = DD.metricsOf(data.readings, [], id);
    return ['temperature_c', 'power_w', 'humidity_pct', 'co2_ppm'].filter(function (m) { return ms.indexOf(m) >= 0; })[0] || null;
  }
  function spark(d, m) {
    var s = DD.series(rowsOf(data.readings, d.id, m), [], d, m, 'day', now);
    if (s.empty) return null;
    var vals = []; s.segments.forEach(function (sg) { sg.forEach(function (p) { vals.push(p.v); }); });
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals), Wd = 240, Ht = 36;
    var x = function (t) { return (t - s.from) / (s.to - s.from) * Wd; }, y = function (v) { return Ht - 3 - (v - lo) / ((hi - lo) || 1) * (Ht - 6); };
    var svg = sv('svg', { class: 'spark', viewBox: '0 0 ' + Wd + ' ' + Ht, preserveAspectRatio: 'none', role: 'img', 'aria-label': DD.metricInfo(m).label + ', last 24 hours, from ' + DD.format(m, lo) + ' to ' + DD.format(m, hi) });
    s.segments.forEach(function (sg) { if (sg.length > 1) svg.appendChild(sv('polyline', { points: sg.map(function (p) { return x(p.t).toFixed(1) + ',' + y(p.v).toFixed(1); }).join(' '), 'vector-effect': 'non-scaling-stroke' })); });
    var w = el('div', 'sparkwrap'); w.appendChild(svg); w.appendChild(el('span', null, '24 h · ' + DD.format(m, lo) + ' – ' + DD.format(m, hi)));
    return w;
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
    var last = DD.latest(data.readings, d.id), vals = el('div', 'vals'), tm = targetMetric(d.id);
    if (DD.isHeater(d) && last.temperature_c) {
      var hv = el('div', 'val heat'); hv.appendChild(el('b', null, 'now ' + DD.format('temperature_c', last.temperature_c.value)));
      hv.appendChild(el('span', null, tm && last[tm] ? 'target ' + DD.format(tm, last[tm].value) : 'no target reported')); vals.appendChild(hv);
    }
    DD.metricsOf(data.readings, [], d.id).forEach(function (m) {
      if (!last[m] || DD.TARGET_METRICS.indexOf(m) >= 0 || (DD.isHeater(d) && m === 'temperature_c')) return;
      var v = el('div', 'val'); v.appendChild(el('b', null, DD.format(m, last[m].value))); v.appendChild(el('span', null, DD.metricInfo(m).label)); vals.appendChild(v);
    });
    a.appendChild(vals);
    var sm = sparkMetric(d.id), sp = sm && spark(d, sm); if (sp) a.appendChild(sp);
    a.appendChild(el('div', 'seen', 'Last seen ' + (seen ? ago(seen) + ' · ' + stamp(seen) : 'never')));
    return a;
  }

  // ---------- device view ----------
  var RANGE_ITEMS = [['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year'], ['all', 'All time']];
  function runsFor(d) {
    var names = {}; (data.rules || []).forEach(function (r) { if (DD.ruleTouches(r, d)) names[r.name] = true; });
    return (data.runs || []).filter(function (x) { return names[x.rule]; });
  }
  function deviceView(id, range) {
    var d = devById(id);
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
    var rg = segBtns('Time range', RANGE_ITEMS, range, function (r) { setHash('#device=' + encodeURIComponent(d.id) + '&range=' + r); });
    rg.classList.add('ranges'); head.appendChild(rg); main.appendChild(head);

    if (DD.isHeater(d) || DD.isPlug(d)) main.appendChild(controlPanel(d));

    var charts = el('div', 'charts'), last = DD.latest(data.readings, d.id), tm = targetMetric(d.id);
    var marks = runsFor(d).map(function (x) { return { t: Date.parse(x.started_at), ok: x.ok, text: stamp(Date.parse(x.started_at)) + ' · automation "' + x.rule + '" ' + (x.ok === true ? 'done' : x.ok === false ? 'failed' : 'running') }; });
    DD.metricsOf(data.readings, data.readings_hourly, d.id).forEach(function (m) {
      if (m === tm && DD.isHeater(d)) return;   // drawn as the target line on the temperature chart
      var s = DD.series(rowsOf(data.readings, d.id, m), rowsOf(data.readings_hourly, d.id, m), d, m, range, now);
      var tgt = (m === 'temperature_c' && tm) ? DD.series(rowsOf(data.readings, d.id, tm), rowsOf(data.readings_hourly, d.id, tm), d, tm, range, now) : null;
      if (tgt) { tgt.from = s.from; }
      charts.appendChild(chart(m, s, range, off ? null : last[m], { target: tgt, runs: marks }));
    });
    main.appendChild(charts);
    main.appendChild(deviceAutomations(d));
  }
  function deviceAutomations(d) {
    var sec = el('section', 'block'), h = el('h2', null, 'Automations for this device'); h.id = 'dev-auto'; sec.setAttribute('aria-labelledby', 'dev-auto'); sec.appendChild(h);
    var rules = (data.rules || []).filter(function (r) { return DD.ruleTouches(r, d); });
    if (!rules.length) { sec.appendChild(el('p', 'state', 'No automation on the voice server touches this device.')); return sec; }
    var ul = el('ul', 'rules');
    rules.forEach(function (r) {
      var li = el('li'), nx = DD.nextRun(r, now);
      li.appendChild(el('b', null, r.name));
      li.appendChild(el('span', null, r.at + ' ' + r.days + (r.enabled === false ? ' · switched off' : nx ? ' · next ' + when(nx) : '')));
      li.appendChild(el('span', 'acts', (r.actions || []).filter(function (a) { return DD.ruleTouches({ devices: [a.device] }, d) || !a.device; }).map(DD.actionText).join('; ')));
      ul.appendChild(li);
    });
    sec.appendChild(ul);
    var l = el('a', null, 'All automations'); l.href = '#tab=automations'; sec.appendChild(l);
    return sec;
  }

  // ---------- control (R7): device page only ----------
  function controlPanel(d) {
    var box = el('section', 'control'), h = el('h2', null, 'Control'); h.id = 'ctl'; box.setAttribute('aria-labelledby', 'ctl'); box.appendChild(h);
    if (mode.mode !== 'store') { box.appendChild(el('p', 'state', 'Control works when the page reads the household store; this is example data.')); return box; }
    var hb = DD.heartbeatState(data.heartbeat, Date.now());
    if (!hb.online) box.appendChild(el('p', 'warn', 'Agent offline since ' + (hb.seen ? stamp(hb.seen) : 'it was never seen') + ' - commands wait and expire after 2 min.'));
    var nx = DD.nextRuleFor(data.rules, d, Date.now());
    if (nx) box.appendChild(el('p', 'note', 'The next automation for this device: ' + nx.rule.name + ' at ' + when(nx.at) + ' may change this.'));
    var row = el('div', 'ctlrow'), status = el('p', 'cmdstatus'); status.setAttribute('role', 'status');
    var last = DD.latest(data.readings, d.id);
    if (DD.isPlug(d)) {
      var isOn = last.on ? last.on.value >= 0.5 : null;
      row.appendChild(el('span', 'cur', 'Now ' + (isOn == null ? 'unknown' : isOn ? 'on' : 'off')));
      [[true, 'Switch on'], [false, 'Switch off']].forEach(function (x) {
        var b = el('button', 'act', x[1]); b.type = 'button';
        b.onclick = function () { send(d, 'switch', x[0], x[1].toLowerCase() + ' ' + d.name, status, box); };
        row.appendChild(b);
      });
    } else {
      var tm = targetMetric(d.id), cur = tm && last[tm] ? last[tm].value : 20;
      var ms = select('Mode', DD.MODES.map(function (m) { return [m, m.charAt(0).toUpperCase() + m.slice(1)]; }), 'comfort', function () {});
      var mb = el('button', 'act', 'Set mode'); mb.type = 'button';
      mb.onclick = function () { var v = ms.querySelector('select').value; send(d, 'set_mode', v, 'set ' + d.name + ' to ' + v, status, box); };
      var tw = el('label', 'pick'); tw.appendChild(el('span', null, 'Target °C'));
      var ti = el('input'); ti.type = 'number'; ti.min = '5'; ti.max = '35'; ti.step = '0.5'; ti.value = String(Math.round(cur * 2) / 2); ti.inputMode = 'decimal'; tw.appendChild(ti);
      var tb = el('button', 'act', 'Set target'); tb.type = 'button';
      tb.onclick = function () { var v = Number(ti.value); send(d, 'set_temp', v, 'set ' + d.name + ' target to ' + v + ' °C', status, box); };
      row.appendChild(ms); row.appendChild(mb); row.appendChild(tw); row.appendChild(tb);
    }
    box.appendChild(row); box.appendChild(status);
    return box;
  }
  var STATUS_TEXT = { pending: 'Waiting for the agent…', running: 'The agent is carrying it out…', done: 'Done.', failed: 'Failed', expired: 'Expired: the agent did not take it within 2 min.', refused: 'Refused by the agent' };
  function send(d, action, value, words, status, box) {
    var bad = DD.validateCommand(d, action, value);
    if (bad) { status.textContent = 'Not sent: ' + bad + '.'; status.className = 'cmdstatus bad'; return; }
    if (!W.confirm('Send this command: ' + words + '?')) return;
    var btns = box.querySelectorAll('button'); [].forEach.call(btns, function (b) { b.disabled = true; });
    var done = function () { [].forEach.call(btns, function (b) { b.disabled = false; }); };
    status.className = 'cmdstatus'; status.textContent = 'Sending…';
    api('device_commands', { method: 'POST', body: { device_id: d.id, action: action, value: value } }).then(function (rows) {
      var c = rows && rows[0]; if (!c) throw new Error('the store returned no command');
      var t0 = Date.now();
      (function poll(c) {
        status.textContent = STATUS_TEXT[c.status] + (c.error ? ': ' + c.error : '');
        status.className = 'cmdstatus ' + (c.status === 'done' ? 'good' : DD.commandFinal(c.status) ? 'bad' : '');
        if (DD.commandFinal(c.status)) { done(); return; }
        if (Date.now() - t0 > 150000) { status.textContent = 'Still ' + c.status + ' after 2.5 min; check again later.'; done(); return; }
        setTimeout(function () {
          get('device_commands?select=id,status,error,finished_at&id=eq.' + c.id).then(function (r) { poll((r && r[0]) || c); }).catch(function (e) { status.textContent = String(e.message || e); done(); });
        }, 2000);
      })(c);
    }).catch(function (e) { status.className = 'cmdstatus bad'; status.textContent = 'Not sent: ' + String(e.message || e); done(); });
  }

  // ---------- charts ----------
  function tickFmt(t, range) { var p = parts(t); return range === 'day' ? p.hour + ':' + p.minute : range === 'year' || range === 'all' ? ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][+p.month - 1] + (range === 'all' ? ' ' + p.year.slice(2) : '') : p.day + '/' + p.month; }
  function niceTicks(lo, hi, n) {
    if (lo === hi) { lo -= 1; hi += 1; }
    var span = hi - lo, step = Math.pow(10, Math.floor(Math.log10(span / n))), err = span / n / step;
    step *= err >= 7.5 ? 10 : err >= 3 ? 5 : err >= 1.5 ? 2 : 1;
    var a = Math.floor(lo / step) * step, b = Math.ceil(hi / step) * step, out = [];
    for (var v = a; v <= b + step / 2; v += step) out.push(+v.toFixed(6));
    return out;
  }
  function frame(svg, s, range, lo, hi, info, Wd, Ht, L, R, T, B) {
    var pw = Wd - L - R, ph = Ht - T - B, ticks = niceTicks(lo, hi, 4); lo = ticks[0]; hi = ticks[ticks.length - 1];
    var x = function (t) { return L + (t - s.from) / ((s.to - s.from) || 1) * pw; }, y = function (v) { return T + ph - (v - lo) / (hi - lo || 1) * ph; };
    var g = sv('g', { class: 'grid' }), ax = sv('g', { class: 'axis' });
    ticks.forEach(function (v) {
      g.appendChild(sv('line', { x1: L, x2: Wd - R, y1: y(v), y2: y(v) }));
      var t = sv('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }); t.textContent = info && info.bool ? Math.round(v * 100) + '%' : String(v); ax.appendChild(t);
    });
    var nT = range === 'day' ? 6 : range === 'week' ? 7 : range === 'month' ? 5 : 6;
    for (var i = 0; i <= nT; i++) {
      var tt = s.from + (s.to - s.from) * i / nT, tx = sv('text', { x: x(tt), y: Ht - 6, 'text-anchor': i === 0 ? 'start' : i === nT ? 'end' : 'middle' });
      tx.textContent = tickFmt(tt, range); ax.appendChild(tx);
    }
    svg.appendChild(g); svg.appendChild(ax);
    return { x: x, y: y, pw: pw, ph: ph };
  }
  function chart(metric, s, range, cur, opt) {
    opt = opt || {};
    var info = DD.metricInfo(metric), box = el('section', 'chart'), name = s.kind === 'bars' ? (range === 'day' ? 'Energy per hour' : 'Energy per day') : info.label;
    var hid = 'c-' + metric; box.setAttribute('aria-labelledby', hid);
    var h = el('h3', null, name + (s.unit ? ' (' + s.unit + ')' : info.bool ? ' (share of time)' : '')); h.id = hid; box.appendChild(h);
    box.appendChild(el('div', 'now', cur ? 'Now ' + DD.format(metric, cur.value) : 'No current value'));
    var Wd = 560, Ht = 200, L = 44, R = 10, T = 10, B = 24;
    var svg = sv('svg', { viewBox: '0 0 ' + Wd + ' ' + Ht, role: 'img', 'aria-label': name + ', ' + range + '. The table below lists the values.' });
    var vals = [], tgt = opt.target && !opt.target.empty ? opt.target : null;
    if (s.kind === 'bars') s.bars.forEach(function (b) { vals.push(b.v); });
    else s.segments.forEach(function (sg) { sg.forEach(function (p) { vals.push(p.v); if (p.min != null) { vals.push(p.min, p.max); } }); });
    if (tgt) tgt.segments.forEach(function (sg) { sg.forEach(function (p) { vals.push(p.v); }); });
    if (info.bool) vals = [0, 1];
    var lo = s.kind === 'bars' || info.bool ? 0 : Math.min.apply(null, vals.length ? vals : [0]), hi = Math.max.apply(null, vals.length ? vals : [1]);
    var f = frame(svg, s, range, lo, hi, info, Wd, Ht, L, R, T, B), x = f.x, y = f.y, ph = f.ph, pw = f.pw;
    var marks = [], legend = [];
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
      if (hasBand && !info.bool) legend.push('<span><i class="l-line"></i>Average</span><span><i class="l-band"></i>Lowest to highest</span>');
      s.segments.forEach(function (sg) {
        if (hasBand && !info.bool && sg.length > 1) {
          var up = sg.map(function (p) { return x(p.t).toFixed(1) + ',' + y(p.max).toFixed(1); }), dn = sg.slice().reverse().map(function (p) { return x(p.t).toFixed(1) + ',' + y(p.min).toFixed(1); });
          svg.appendChild(sv('polygon', { class: 'band', points: up.concat(dn).join(' ') }));
        }
        if (sg.length === 1) svg.appendChild(sv('circle', { class: 'dot', cx: x(sg[0].t), cy: y(sg[0].v), r: 3 }));
        else svg.appendChild(sv('polyline', { class: 'line', points: sg.map(function (p) { return x(p.t).toFixed(1) + ',' + y(p.v).toFixed(1); }).join(' ') }));
        sg.forEach(function (p) { marks.push({ t: p.t, v: p.v, text: stamp(p.t) + ' · ' + (info.bool ? Math.round(p.v * 100) + '% on' : DD.format(metric, p.v)) + (p.min != null && !info.bool ? ' (' + DD.format(metric, p.min) + ' – ' + DD.format(metric, p.max) + ')' : '') }); });
      });
      if (tgt) {
        legend.push('<span><i class="l-target"></i>Target</span>');
        tgt.segments.forEach(function (sg) {
          var pts = sg.filter(function (p) { return p.t >= s.from; });
          if (pts.length > 1) svg.appendChild(sv('polyline', { class: 'target', points: pts.map(function (p) { return x(p.t).toFixed(1) + ',' + y(p.v).toFixed(1); }).join(' ') }));
          pts.forEach(function (p) { marks.push({ t: p.t, v: p.v, text: stamp(p.t) + ' · target ' + DD.format('temperature_c', p.v) }); });
        });
      }
      for (var k = 1; k < s.segments.length; k++) {   // a gap: a break in the line, labelled once
        var a0 = s.segments[k - 1][s.segments[k - 1].length - 1].t, a1 = s.segments[k][0].t;
        if (x(a1) - x(a0) > 22) { var gt = sv('text', { class: 'gapmark', x: (x(a0) + x(a1)) / 2, y: T + 12, 'text-anchor': 'middle' }); gt.textContent = 'no data'; svg.appendChild(gt); }
      }
    }
    var runs = (opt.runs || []).filter(function (m) { return m.t >= s.from && m.t <= s.to; });
    if (runs.length) {
      legend.push('<span><i class="l-run"></i>Automation run</span>');
      runs.forEach(function (m) { svg.appendChild(sv('path', { class: 'run' + (m.ok === false ? ' failed' : ''), d: 'M' + x(m.t).toFixed(1) + ' ' + (T + ph) + 'l-4 6h8z' })); marks.push({ t: m.t, v: null, text: m.text }); });
    }
    if (legend.length) { var lg = el('div', 'legend'); lg.innerHTML = legend.join(''); box.appendChild(lg); }
    hover(svg, marks, x, T, ph);
    box.appendChild(svg);
    box.appendChild(table(marks, name));
    return box;
  }

  var tip = doc.getElementById('tip');
  function hover(svg, marks, x, T, ph) {
    if (!marks.length) return;
    var cross = sv('line', { class: 'cross', y1: T, y2: T + ph, visibility: 'hidden' }); svg.appendChild(cross);
    var vbw = Number(svg.getAttribute('viewBox').split(' ')[2]);
    function at(ev) {
      var r = svg.getBoundingClientRect(), vx = (ev.clientX - r.left) / r.width * vbw, best = null, bd = Infinity;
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
      marks.slice().sort(function (a, b) { return b.t - a.t; }).forEach(function (m) { var tr = el('tr'), i = m.text.indexOf(' · '); tr.appendChild(el('td', null, m.text.slice(0, i))); tr.appendChild(el('td', null, m.text.slice(i + 3))); tb.appendChild(tr); });
    });
    t.appendChild(tb); wrap.appendChild(t); det.appendChild(wrap);
    return det;
  }

  // ---------- Statistics tab ----------
  function statistics(p) {
    doc.title = 'Statistics · Home devices';
    main.textContent = '';
    var by = p.sby === 'room' ? 'room' : 'type', range = DD.RANGES[p.range] && p.range !== 'day' ? p.range : 'week';
    var devs = data.devices.filter(function (d) { return d.active !== false; });
    var keys = {}; devs.forEach(function (d) { keys[by === 'type' ? (d.type || 'other') : (d.room || '')] = true; });
    var keyList = Object.keys(keys).sort();
    if (!keyList.length) { main.appendChild(el('p', 'state', 'No devices in the store yet.')); return; }
    var key = keys[p.key] ? p.key : keyList[0];
    var inGroup = devs.filter(function (d) { return (by === 'type' ? (d.type || 'other') : (d.room || '')) === key; });
    var metrics = {}; inGroup.forEach(function (d) { DD.metricsOf(data.readings, data.readings_hourly, d.id).forEach(function (m) { if (DD.TARGET_METRICS.indexOf(m) < 0) metrics[m] = true; }); });
    var mList = Object.keys(metrics), metric = metrics[p.metric] ? p.metric : (mList.indexOf('temperature_c') >= 0 ? 'temperature_c' : mList[0]);
    var go = function (o) { var q = { tab: 'stats', sby: by, key: key, metric: metric, range: range }; for (var k in o) q[k] = o[k]; setHash('#' + Object.keys(q).map(function (k) { return k + '=' + encodeURIComponent(q[k]); }).join('&')); };

    var bar = el('div', 'toolbar');
    bar.appendChild(segBtns('Compare by', [['type', 'Type'], ['room', 'Room']], by, function (b) { go({ sby: b, key: '', metric: '' }); }));
    bar.appendChild(select(by === 'type' ? 'Type' : 'Room', keyList.map(function (k) { return [k, by === 'type' ? DD.typeLabel(k) : DD.roomLabel(k)]; }), key, function (v) { go({ key: v, metric: '' }); }));
    if (mList.length) bar.appendChild(select('Value', mList.map(function (m) { return [m, DD.metricInfo(m).label]; }), metric, function (v) { go({ metric: v }); }));
    bar.appendChild(segBtns('Time range', RANGE_ITEMS.slice(1), range, function (r) { go({ range: r }); }));
    main.appendChild(bar);
    if (!metric) { main.appendChild(el('p', 'state', 'These devices have no readings yet.')); return; }

    // one line per room (by type) or per device (by room)
    var lines = {};
    inGroup.forEach(function (d) {
      var lk = by === 'type' ? DD.roomLabel(d.room) : d.name;
      var s = DD.series(rowsOf(data.readings, d.id, metric), rowsOf(data.readings_hourly, d.id, metric), d, metric, range, now);
      (lines[lk] = lines[lk] || []).push(s);
    });
    main.appendChild(multiChart(metric, range, Object.keys(lines).sort().map(function (k) { return { label: k, series: lines[k] }; }), by === 'type' ? 'one line per room' : 'one line per device'));

    // heat map: hour x day for a thermostat or any device with a temperature
    var temps = inGroup.filter(function (d) { return DD.metricsOf(data.readings, data.readings_hourly, d.id).indexOf('temperature_c') >= 0; });
    if (temps.length) {
      var hd = devById(p.hm) && temps.indexOf(devById(p.hm)) >= 0 ? devById(p.hm) : (temps.filter(DD.isHeater)[0] || temps[0]);
      main.appendChild(heatBlock(hd, temps, function (id) { go({ hm: id }); }));
    }
  }
  // the lines of a multi-line chart: buckets of each series averaged per label
  function multiChart(metric, range, groups, how) {
    var info = DD.metricInfo(metric), box = el('section', 'chart wide'), hid = 'mc-' + metric; box.setAttribute('aria-labelledby', hid);
    var h = el('h3', null, info.label + (info.unit ? ' (' + info.unit + ')' : '') + ', ' + how); h.id = hid; box.appendChild(h);
    var from = Infinity, to = now, lines = [];
    groups.forEach(function (g, i) {
      var b = {}; g.series.forEach(function (s) {
        from = Math.min(from, s.from);
        if (s.kind === 'bars') s.bars.forEach(function (p) { var x = b[p.t] = b[p.t] || { s: 0, n: 0 }; x.s += p.v; x.n++; });
        else s.segments.forEach(function (sg) { sg.forEach(function (p) { var x = b[p.t] = b[p.t] || { s: 0, n: 0 }; x.s += p.v; x.n++; }); });
      });
      var pts = Object.keys(b).map(function (t) { return { t: Number(t), v: b[t].s / b[t].n }; }).sort(function (a, c) { return a.t - c.t; });
      var step = g.series[0] ? g.series[0].step : DD.RANGES[range].bucket;
      lines.push({ label: g.label, cls: 's' + (i % 6 + 1), segs: info.counter ? [pts] : DD.segments(pts, step, 1.5), bars: info.counter });
    });
    if (from === Infinity) from = now - DD.RANGES.week.ms;
    var s = { from: from, to: to }, vals = []; lines.forEach(function (l) { l.segs.forEach(function (sg) { sg.forEach(function (p) { vals.push(p.v); }); }); });
    var Wd = 900, Ht = 280, L = 48, R = 12, T = 12, B = 24;
    var svg = sv('svg', { viewBox: '0 0 ' + Wd + ' ' + Ht, role: 'img', 'aria-label': h.textContent + '. The table below lists the values.' });
    var lo = info.counter || info.bool ? 0 : Math.min.apply(null, vals.length ? vals : [0]), hi = Math.max.apply(null, vals.length ? vals : [1]);
    var f = frame(svg, s, range, lo, hi, info, Wd, Ht, L, R, T, B), marks = [];
    if (!vals.length) { var e = sv('text', { class: 'empty', x: L + f.pw / 2, y: T + f.ph / 2, 'text-anchor': 'middle' }); e.textContent = 'No data in this range'; svg.appendChild(e); }
    var lg = el('div', 'legend');
    lines.forEach(function (l) {
      var li = el('span'), sw = el('i', 'l-series ' + l.cls); li.appendChild(sw); li.appendChild(doc.createTextNode(l.label)); lg.appendChild(li);
      l.segs.forEach(function (sg) {
        if (sg.length === 1) svg.appendChild(sv('circle', { class: 'dot ' + l.cls, cx: f.x(sg[0].t), cy: f.y(sg[0].v), r: 3 }));
        else if (sg.length) svg.appendChild(sv('polyline', { class: 'mline ' + l.cls, points: sg.map(function (p) { return f.x(p.t).toFixed(1) + ',' + f.y(p.v).toFixed(1); }).join(' ') }));
        sg.forEach(function (p) { marks.push({ t: p.t, v: p.v, text: stamp(p.t) + ' · ' + l.label + ' ' + (info.counter ? p.v.toFixed(2) + ' kWh' : DD.format(metric, p.v)) }); });
      });
    });
    box.appendChild(lg);
    hover(svg, marks, f.x, T, f.ph);
    box.appendChild(svg); box.appendChild(table(marks, h.textContent));
    return box;
  }
  function heatBlock(d, temps, pick) {
    var box = el('section', 'chart wide'), hid = 'hm'; box.setAttribute('aria-labelledby', hid);
    var h = el('h3', null, 'Temperature by hour, last 30 days'); h.id = hid; box.appendChild(h);
    if (temps.length > 1) box.appendChild(select('Device', temps.map(function (x) { return [x.id, x.name]; }), d.id, pick));
    else box.appendChild(el('div', 'now', d.name));
    var hm = DD.heatmap(rowsOf(data.readings_hourly, d.id, 'temperature_c'), rowsOf(data.readings, d.id, 'temperature_c'), 30, now);
    if (hm.min === Infinity) { box.appendChild(el('p', 'state', 'No hourly temperatures yet.')); return box; }
    var cw = 26, chh = 13, L = 46, T = 4, Wd = L + 24 * cw, Ht = T + hm.days.length * chh + 20;
    var svg = sv('svg', { class: 'heat', viewBox: '0 0 ' + Wd + ' ' + Ht, role: 'img', 'aria-label': 'Heat map of ' + d.name + ' temperature, from ' + DD.format('temperature_c', hm.min) + ' to ' + DD.format('temperature_c', hm.max) + '. The table below lists the values.' });
    var marks = [];
    hm.days.forEach(function (ds, r) {
      var lab = sv('text', { class: 'axt', x: L - 6, y: T + r * chh + 10, 'text-anchor': 'end' }); lab.textContent = stamp(ds + 12 * 3600000).slice(5, 10).replace('-', '/'); if (r % 3 === 0 || r === hm.days.length - 1) svg.appendChild(lab);
      for (var hh = 0; hh < 24; hh++) {
        var v = hm.cells[ds + '|' + hh];
        if (v == null) { svg.appendChild(sv('rect', { class: 'hcell none', x: L + hh * cw + 1, y: T + r * chh + 1, width: cw - 2, height: chh - 2, rx: 2 })); continue; }
        var k = (v - hm.min) / ((hm.max - hm.min) || 1), step = Math.min(6, Math.floor(k * 7));
        svg.appendChild(sv('rect', { class: 'hcell h' + step, x: L + hh * cw + 1, y: T + r * chh + 1, width: cw - 2, height: chh - 2, rx: 2 }));
        marks.push({ text: stamp(ds + 12 * 3600000).slice(0, 10) + ' ' + (hh < 10 ? '0' : '') + hh + ':00 · ' + DD.format('temperature_c', v) });
      }
    });
    for (var hx = 0; hx < 24; hx += 3) { var t = sv('text', { class: 'axt', x: L + hx * cw + cw / 2, y: Ht - 4, 'text-anchor': 'middle' }); t.textContent = (hx < 10 ? '0' : '') + hx + ':00'; svg.appendChild(t); }
    var lg = el('div', 'legend scale'); lg.appendChild(el('span', null, DD.format('temperature_c', hm.min)));
    for (var i = 0; i < 7; i++) lg.appendChild(el('i', 'hcellkey h' + i));
    lg.appendChild(el('span', null, DD.format('temperature_c', hm.max)));
    box.appendChild(lg); box.appendChild(svg);
    box.appendChild(table(marks.map(function (m, i) { return { t: -i, text: m.text }; }), h.textContent));
    return box;
  }

  // ---------- Automations tab (view only) ----------
  function automations() {
    doc.title = 'Automations · Home devices';
    main.textContent = '';
    var ban = el('p', 'viewonly', 'View only. Schedules are changed on the voice server (config.toml).'); main.appendChild(ban);
    var rules = data.rules || [], runs = data.runs || [];
    // today's timeline
    var sec = el('section', 'block'), h = el('h2', null, 'Today'); h.id = 'today'; sec.setAttribute('aria-labelledby', 'today'); sec.appendChild(h);
    var tl = DD.todayTimeline(rules, runs, now);
    if (!rules.length) sec.appendChild(el('p', 'state', 'No automations in the store yet. The voice server writes its rules there when it starts.'));
    else if (!tl.length) sec.appendChild(el('p', 'state', 'No automation runs today.'));
    else {
      var rail = el('div', 'rail'); rail.setAttribute('aria-hidden', 'true');
      var start = DD.atLocal(now, 0, 0);
      var pos = function (t) { return Math.max(0, Math.min(100, (t - start) / 864000)) + '%'; };
      for (var hx = 0; hx <= 24; hx += 6) { var tk = el('span', 'tick', (hx < 10 ? '0' : '') + hx + ':00'); tk.style.left = (hx / 24 * 100) + '%'; rail.appendChild(tk); }
      var nw = el('span', 'nowline'); nw.style.left = pos(now); rail.appendChild(nw);
      tl.forEach(function (it) { var m = el('span', 'pin ' + it.state.replace(' ', '-')); m.style.left = pos(it.at); m.title = hhmm(it.at) + ' ' + it.rule.name + ' - ' + it.state; rail.appendChild(m); });
      sec.appendChild(rail);
      var ol = el('ol', 'timeline');
      tl.forEach(function (it) {
        var li = el('li', 'st-' + it.state.replace(' ', '-'));
        li.appendChild(el('time', null, hhmm(it.at)));
        li.appendChild(el('b', null, it.rule.name));
        li.appendChild(el('span', 'state-tag', it.state === 'not reported' ? 'run not reported' : it.state));
        li.appendChild(el('span', 'acts', (it.rule.actions || []).map(DD.actionText).join('; ')));
        if (it.run && it.run.error) li.appendChild(el('span', 'err', it.run.error));
        ol.appendChild(li);
      });
      sec.appendChild(ol);
      if (!runs.length) sec.appendChild(el('p', 'note', 'Runs not reported yet: the voice server has not written any run to the store.'));
    }
    main.appendChild(sec);
    // all rules
    var all = el('section', 'block'), h2 = el('h2', null, 'All automations (' + rules.length + ')'); h2.id = 'allrules'; all.setAttribute('aria-labelledby', 'allrules'); all.appendChild(h2);
    if (rules.length) {
      var wrap = el('div', 'tablewrap tall'), t = el('table', 'rulestable'), thr = el('tr');
      ['Name', 'Time', 'Days', 'Devices', 'What it does', 'Last run'].forEach(function (c) { thr.appendChild(el('th', null, c)); });
      var th = el('thead'); th.appendChild(thr); t.appendChild(th);
      var tb = el('tbody');
      rules.slice().sort(function (a, b) { return String(a.at).localeCompare(String(b.at)); }).forEach(function (r) {
        var tr = el('tr' + '', r.enabled === false ? 'disabled' : null);
        tr.appendChild(el('td', null, r.name + (r.enabled === false ? ' (switched off)' : '')));
        tr.appendChild(el('td', null, r.at)); tr.appendChild(el('td', null, r.days));
        var dt = el('td');
        data.devices.filter(function (d) { return DD.ruleTouches(r, d); }).forEach(function (d, i) { if (i) dt.appendChild(doc.createTextNode(', ')); var a = el('a', null, d.name); a.href = '#device=' + encodeURIComponent(d.id); dt.appendChild(a); });
        if (!dt.childNodes.length) dt.textContent = (r.devices || []).join(', ') || '–';
        tr.appendChild(dt);
        tr.appendChild(el('td', null, (r.actions || []).map(DD.actionText).join('; ')));
        var lr = null; runs.forEach(function (x) { if (x.rule === r.name && (!lr || Date.parse(x.started_at) > Date.parse(lr.started_at))) lr = x; });
        tr.appendChild(el('td', null, lr ? stamp(Date.parse(lr.started_at)) + ' ' + (lr.ok === true ? 'done' : lr.ok === false ? 'failed' : 'running') : 'not reported yet'));
        tb.appendChild(tr);
      });
      t.appendChild(tb); wrap.appendChild(t); all.appendChild(wrap);
    }
    main.appendChild(all);
  }

  // ---------- routing ----------
  var tabs = doc.getElementById('tabs');
  function by() { var p = hashParams(); return p.by === 'type' || p.by === 'room' ? p.by : (ls.get(BY_KEY) === 'type' ? 'type' : 'room'); }
  function route() {
    if (!data) return;
    var p = hashParams(), tab = p.device ? 'devices' : p.tab === 'stats' || p.tab === 'automations' ? p.tab : 'devices';
    tip.hidden = true;
    [].forEach.call(tabs.querySelectorAll('a'), function (a) { if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    if (p.device) deviceView(p.device, DD.RANGES[p.range] ? p.range : 'day');
    else if (tab === 'stats') statistics(p);
    else if (tab === 'automations') automations();
    else overview(by());
    W.scrollTo(0, 0);
  }
  W.addEventListener('hashchange', route);

  function banner(text, small) {
    var b = doc.getElementById('banner'); b.textContent = text;
    if (small) { b.appendChild(doc.createTextNode(' ')); b.appendChild(el('small', null, small)); }
    b.hidden = false;
  }
  function fail(msg) { main.textContent = ''; main.appendChild(el('p', 'state', msg)); }
  function who(s) {
    var w = doc.getElementById('who'); w.textContent = '';
    w.appendChild(el('span', null, s.email || 'Signed in'));
    var b = el('button', 'link', 'Sign out'); b.type = 'button'; b.onclick = signOut; w.appendChild(b); w.hidden = false;
  }
  function signInScreen(msg) {
    main.textContent = '';
    var box = el('section', 'gate'), h = el('h2', null, 'Sign in to see the household devices'); box.appendChild(h);
    box.appendChild(el('p', null, msg || 'Only Google accounts of the household have access.'));
    var b = el('button', 'google', 'Sign in with Google'); b.type = 'button'; b.onclick = signIn; box.appendChild(b);
    main.appendChild(box);
  }

  loadConfig().then(function (c) {
    CFG = c; mode = DD.storeMode(CFG);
    if (mode.mode !== 'store') {
      return fetch('example/example.json', { cache: 'no-cache' }).then(function (r) { if (!r.ok) throw new Error('the example data could not be loaded'); return r.json(); }).then(function (x) {
        var d = DD.expandExample(x); now = DD.exampleNow(d); d.rules = d.rules || []; d.runs = d.runs || []; d.heartbeat = [];
        banner('Example data - not your devices.', 'Made-up values shown as of ' + stamp(now) + '; ' + mode.reason + '.');
        return d;
      });
    }
    takeRedirect();
    return refresh(false).then(function (s) {
      if (!s) { signInScreen(); return null; }
      who(s);
      return api('rpc/is_person', { method: 'POST', body: {} }).then(function (ok) {
        if (ok !== true) { signInScreen('No access for ' + (s.email || 'this account') + '. Sign out and choose a household Google account.'); return null; }
        now = Date.now();
        return DD.loadStore(get, new Date(now).toISOString());
      });
    });
  }).then(function (d) { if (d) { data = d; tabs.hidden = false; route(); } }).catch(function (e) { fail(String(e && e.message || e)); });
})();
