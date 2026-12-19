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
  var CFG = null, session = null, data = null, now = Date.now(), mode = null, prefs = {}, prefsKey = DD.prefsKey(null);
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
    bar.appendChild(segBtns('Group devices by', [['room', 'Room'], ['type', 'Type']], by, function (b) { ls.set(BY_KEY, b); remember({ by: b }); setHash('#by=' + b); }));
    main.appendChild(bar);
    // HomeOS W3-10: stale data says so, with the PC that last reported
    if (mode.mode === 'store') { var hb0 = DD.heartbeatState(data.heartbeat, Date.now()); if (!hb0.online) main.appendChild(el('p', 'warn', hb0.seen ? 'Collector not reporting since ' + stamp(hb0.seen) + (hb0.host ? ' (' + hb0.host + ')' : '') + '.' : 'Collector not reporting: it was never seen.')); }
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
    var back = el('a', 'back', '← All devices'); back.href = '#tab=devices'; main.appendChild(back);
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
    var metricsHere = DD.metricsOf(data.readings, data.readings_hourly, d.id);
    metricsHere.forEach(function (m) {
      if (m === tm && DD.isHeater(d)) return;   // drawn as the target line on the temperature chart
      var s = DD.series(rowsOf(data.readings, d.id, m), rowsOf(data.readings_hourly, d.id, m), d, m, range, now);
      var tgt = (m === 'temperature_c' && tm) ? DD.series(rowsOf(data.readings, d.id, tm), rowsOf(data.readings_hourly, d.id, tm), d, tm, range, now) : null;
      if (tgt) { tgt.from = s.from; }
      if (m === 'energy_kwh' && DD.tooFew(DD.flatPoints(s), m)) estimateEnergy(d, s, range);
      charts.appendChild(chart(m, s, range, off ? null : last[m], { target: tgt, runs: marks, since: firstSeen(d.id, m) }));
    });
    if (DD.isPlug(d) && metricsHere.indexOf('energy_kwh') < 0 && metricsHere.indexOf('power_w') >= 0) {
      var es = { kind: 'bars', step: range === 'day' ? 3600000 : 86400000, bars: [], segments: [], from: 0, to: now, unit: 'kWh' };
      es.from = DD.series(rowsOf(data.readings, d.id, 'power_w'), rowsOf(data.readings_hourly, d.id, 'power_w'), d, 'power_w', range, now).from;
      estimateEnergy(d, es, range);
      charts.appendChild(chart('energy_kwh', es, range, null, { runs: marks, since: firstSeen(d.id, 'power_w') }));
    }
    main.appendChild(charts);
    main.appendChild(deviceAutomations(d));
  }
  // the first time a value of a device was stored (raw or hourly), for "Collecting since"
  function firstSeen(id, m) {
    var t = null;
    rowsOf(data.readings, id, m).forEach(function (r) { var x = Date.parse(r.measured_at); if (t == null || x < t) t = x; });
    rowsOf(data.readings_hourly, id, m).forEach(function (r) { var x = Date.parse(r.hour); if (t == null || x < t) t = x; });
    return t;
  }
  // a socket whose energy counter has too little history: kWh from its power readings (marked "estimated from power")
  function estimateEnergy(d, s, range) {
    var size = range === 'day' ? 3600000 : 86400000;
    var bars = DD.energyFromPower(rowsOf(data.readings, d.id, 'power_w'), rowsOf(data.readings_hourly, d.id, 'power_w'), size, s.from, now);
    if (!DD.tooFew(bars, 'energy_kwh')) { s.bars = bars; s.step = size; s.empty = false; s.estimated = true; }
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
    if (!isFinite(lo) || !isFinite(hi)) { lo = 0; hi = 1; }
    if (hi - lo < 1e-6 * Math.max(1, Math.abs(lo), Math.abs(hi))) { var mid = (lo + hi) / 2, pad = Math.max(1, Math.abs(mid) * 0.05); lo = mid - pad; hi = mid + pad; }
    var span = hi - lo, step = Math.pow(10, Math.floor(Math.log10(span / n))), err = span / n / step;
    step *= err >= 7.5 ? 10 : err >= 3 ? 5 : err >= 1.5 ? 2 : 1;
    var a = Math.floor(lo / step) * step, b = Math.ceil(hi / step) * step, out = [];
    for (var v = a, i = 0; v <= b + step / 2 && i < 60; v += step, i++) out.push(+v.toFixed(6));
    return out;
  }
  // a chart's drawing width: its normal width, or the screen's on a phone, so 11 px text stays 11 px
  function plotW(def) { var w = (main && main.clientWidth) || def; return Math.round(Math.min(def, Math.max(300, w - 34))); }
  var clipN = 0;
  function frame(svg, s, range, lo, hi, info, Wd, Ht, L, R, T, B, metric) {
    var pw = Wd - L - R, ph = Ht - T - B, ys = metric ? DD.yScale(metric, lo, hi) : null, ticks = ys ? ys.ticks : niceTicks(lo, hi, 4), every = ys ? ys.labelEvery : 1;
    lo = ticks[0]; hi = ticks[ticks.length - 1];
    var x = function (t) { return L + (t - s.from) / ((s.to - s.from) || 1) * pw; }, y = function (v) { return T + ph - (v - lo) / (hi - lo || 1) * ph; };
    var g = sv('g', { class: 'grid' }), ax = sv('g', { class: 'axis' });
    ticks.forEach(function (v, i) {
      g.appendChild(sv('line', { x1: L, x2: Wd - R, y1: y(v), y2: y(v), class: i % every ? 'minor' : '' }));
      if (i % every) return;
      var t = sv('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }); t.textContent = info && info.bool ? Math.round(v * 100) + '%' : String(v); ax.appendChild(t);
    });
    DD.timeTicks(s.from, s.to, Math.max(4, Math.floor(pw / 90))).forEach(function (k) {
      var px = x(k.t); if (px < L - 1 || px > Wd - R + 1) return;
      g.appendChild(sv('line', { x1: px, x2: px, y1: T, y2: T + ph, class: 'vgrid' }));
      var tx = sv('text', { x: Math.min(Math.max(px, L + 14), Wd - R - 14), y: Ht - 6, 'text-anchor': 'middle' }); tx.textContent = k.label; ax.appendChild(tx);
    });
    svg.appendChild(g); svg.appendChild(ax);
    var id = 'clip' + (++clipN), cp = sv('clipPath', { id: id }); cp.appendChild(sv('rect', { x: L, y: T - 2, width: pw, height: ph + 4 }));
    var defs = sv('defs', {}); defs.appendChild(cp); svg.appendChild(defs);
    var plot = sv('g', { 'clip-path': 'url(#' + id + ')' }); svg.appendChild(plot);
    return { x: x, y: y, pw: pw, ph: ph, plot: plot };
  }
  function chart(metric, s, range, cur, opt) {
    opt = opt || {};
    var info = DD.metricInfo(metric), box = el('section', 'chart');
    var name = s.kind === 'bars' ? (range === 'day' ? 'Energy per hour' : 'Energy per day') + (s.estimated ? ', estimated from power' : '') : info.label;
    var hid = 'c-' + metric; box.setAttribute('aria-labelledby', hid);
    var h = el('h3', null, s.kind === 'bars' ? name + ' (kWh)' : info.bool ? info.label + ' (share of time)' : DD.heading(metric)); h.id = hid; box.appendChild(h);
    box.appendChild(el('div', 'now', cur ? 'Now ' + DD.format(metric, cur.value) : 'No current value'));
    var Wd = plotW(560), Ht = 200, L = 44, R = 10, T = 10, B = 24;
    var svg = sv('svg', { viewBox: '0 0 ' + Wd + ' ' + Ht, role: 'img', 'aria-label': name + ', ' + range + '. The table below lists the values.' });
    var vals = [], tgt = opt.target && !opt.target.empty ? opt.target : null;
    if (s.kind === 'bars') s.bars.forEach(function (b) { vals.push(b.v); });
    else s.segments.forEach(function (sg) { sg.forEach(function (p) { vals.push(p.v); if (p.min != null) { vals.push(p.min, p.max); } }); });
    if (tgt) tgt.segments.forEach(function (sg) { sg.forEach(function (p) { vals.push(p.v); }); });
    if (info.bool) vals = [0, 1];
    var lo = s.kind === 'bars' || info.bool ? 0 : Math.min.apply(null, vals.length ? vals : [0]), hi = Math.max.apply(null, vals.length ? vals : [1]);
    var f = frame(svg, s, range, lo, hi, info, Wd, Ht, L, R, T, B, metric), x = f.x, y = f.y, ph = f.ph, pw = f.pw, P = f.plot;
    var marks = [], legend = [], few = DD.tooFew(DD.flatPoints(s), s.kind === 'bars' ? 'energy_kwh' : metric);
    if (few) {
      var e = sv('text', { class: 'empty', x: L + pw / 2, y: T + ph / 2 - 8, 'text-anchor': 'middle' });
      e.textContent = opt.since ? 'Collecting since ' + stamp(opt.since).slice(0, 10) + ';' : 'No data in this range yet;';
      var e2 = sv('text', { class: 'empty', x: L + pw / 2, y: T + ph / 2 + 12, 'text-anchor': 'middle' }); e2.textContent = 'data appears once the agent runs.';
      svg.appendChild(e); svg.appendChild(e2);
      if (s.kind === 'bars') s.bars.forEach(function (b) { marks.push({ t: b.t, v: b.v, text: stamp(b.t) + ' · ' + b.v.toFixed(2) + ' kWh' }); });
      else s.segments.forEach(function (sg) { sg.forEach(function (p) { svg.appendChild(sv('circle', { class: 'dot', cx: x(p.t), cy: y(p.v), r: 3 })); marks.push({ t: p.t, v: p.v, text: stamp(p.t) + ' · ' + DD.format(metric, p.v) }); }); });
    } else if (s.kind === 'bars') {
      var bw = Math.max(1, x(s.from + s.step) - x(s.from) - 2);
      s.bars.forEach(function (b) {
        var bx = x(b.t) + 1, by = y(b.v), r = sv('rect', { class: 'bar', x: Math.max(L, bx), y: by, width: bw, height: Math.max(0, y(0) - by), rx: Math.min(2, bw / 2) });
        P.appendChild(r); marks.push({ t: b.t + s.step / 2, v: b.v, text: (range === 'day' ? stamp(b.t) : stamp(b.t).slice(0, 10)) + ' · ' + b.v.toFixed(2) + ' kWh' });
      });
    } else {
      var hasBand = s.segments.some(function (sg) { return sg.some(function (p) { return p.min != null && p.max !== p.min; }); });
      if (hasBand && !info.bool) legend.push('<span><i class="l-line"></i>Average</span><span><i class="l-band"></i>Lowest to highest</span>');
      s.segments.forEach(function (sg) {
        if (hasBand && !info.bool && sg.length > 1) {
          var up = sg.map(function (p) { return x(p.t).toFixed(1) + ',' + y(p.max).toFixed(1); }), dn = sg.slice().reverse().map(function (p) { return x(p.t).toFixed(1) + ',' + y(p.min).toFixed(1); });
          P.appendChild(sv('polygon', { class: 'band', points: up.concat(dn).join(' ') }));
        }
        if (sg.length === 1) P.appendChild(sv('circle', { class: 'dot', cx: x(sg[0].t), cy: y(sg[0].v), r: 3 }));
        else P.appendChild(sv('polyline', { class: 'line', points: sg.map(function (p) { return x(p.t).toFixed(1) + ',' + y(p.v).toFixed(1); }).join(' ') }));
        sg.forEach(function (p) { marks.push({ t: p.t, v: p.v, text: stamp(p.t) + ' · ' + (info.bool ? Math.round(p.v * 100) + '% on' : DD.format(metric, p.v)) + (p.min != null && !info.bool ? ' (' + DD.format(metric, p.min) + ' – ' + DD.format(metric, p.max) + ')' : '') }); });
      });
      if (tgt) {
        legend.push('<span><i class="l-target"></i>Target</span>');
        tgt.segments.forEach(function (sg) {
          var pts = sg.filter(function (p) { return p.t >= s.from; });
          if (pts.length > 1) P.appendChild(sv('polyline', { class: 'target', points: pts.map(function (p) { return x(p.t).toFixed(1) + ',' + y(p.v).toFixed(1); }).join(' ') }));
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
      tip.classList.remove('multi'); tip.textContent = best.text; tip.hidden = false;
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

  // ---------- Statistics tab: a chart builder (one line per device by default; devices-stats 2026-12-19) ----------
  var AGG_LABEL = { avg: 'Average', min: 'Lowest', max: 'Highest', sum: 'Sum' };
  var BUCKET_LABEL = { auto: 'Auto', hour: 'Hour', day: 'Day', week: 'Week', month: 'Month' };
  var LINES_LABEL = { device: 'Each device', room: 'Average per room', type: 'Average per type', none: 'One average' };
  var SRANGES = [['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year'], ['all', 'All time'], ['custom', 'Custom']];
  function chip(label, on, onClick, cls) {
    var b = el('button', 'chip' + (cls ? ' ' + cls : ''), label); b.type = 'button'; b.setAttribute('aria-pressed', String(!!on)); b.onclick = onClick; return b;
  }
  function field(label, node) { var w = el('div', 'field'); var l = el('span', 'flabel', label); w.appendChild(l); w.appendChild(node); return w; }
  function statistics() {
    doc.title = 'Statistics · Home devices';
    main.textContent = '';
    var sel = DD.cleanSelection(prefs.builder, data);
    var save = function (patch, keepPreset) {
      var b = prefs.builder = Object.assign({}, sel, patch);
      if (!keepPreset) b.preset = 'custom';
      savePrefs(); statistics();
    };
    var devs = data.devices.filter(function (d) { return d.active !== false; });
    var avail = DD.availableMetrics(data), rooms = DD.hasRooms(devs);

    // presets
    var pre = el('div', 'presets'); pre.setAttribute('role', 'group'); pre.setAttribute('aria-label', 'Presets');
    Object.keys(DD.PRESETS).forEach(function (k) {
      pre.appendChild(chip(DD.PRESETS[k].label, sel.preset === k, function () { prefs.builder = DD.builderDefaults(data, k); prefs.builder.range = sel.range; prefs.builder.from = sel.from; prefs.builder.to = sel.to; savePrefs(); statistics(); }, 'preset'));
    });
    main.appendChild(pre);

    var panel = el('section', 'builder'); panel.setAttribute('aria-label', 'Choose what to show');
    // metrics
    var mrow = el('div', 'chips');
    avail.filter(function (m) { return !DD.metricInfo(m).bool; }).forEach(function (m) {
      var on = sel.metrics.indexOf(m) >= 0;
      mrow.appendChild(chip(DD.metricInfo(m).label, on, function () {
        var ms = on ? sel.metrics.filter(function (x) { return x !== m; }) : sel.metrics.concat([m]);
        if (ms.length) save({ metrics: ms });
      }));
    });
    panel.appendChild(field('Values', mrow));
    // devices: one by one, by type, or by room when rooms exist; a device chip shows its line colour
    var drow = el('div', 'chips');
    var picks = (rooms ? [['room', 'Room']] : []).concat([['type', 'Type'], ['device', 'Device']]);
    var pickSeg = segBtns('Choose devices by', picks, sel.pick, function (v) { save({ pick: v }, true); });
    var relevant = devs.filter(function (d) { return sel.metrics.some(function (m) { return DD.hasMetric(data, d.id, m); }); });
    var groups = {};
    relevant.forEach(function (d) {
      var k = sel.pick === 'room' ? DD.roomLabel(d.room) : sel.pick === 'type' ? DD.typeLabel(d.type) : d.name;
      (groups[k] = groups[k] || []).push(d.id);
    });
    Object.keys(groups).sort().forEach(function (k) {
      var ids = groups[k], n = ids.filter(function (id) { return sel.devices.indexOf(id) >= 0; }).length, on = n === ids.length;
      var c = chip(k + (sel.pick !== 'device' && ids.length > 1 ? ' (' + ids.length + ')' : ''), on, function () {
        var next = sel.devices.filter(function (id) { return ids.indexOf(id) < 0; });
        if (!on) next = next.concat(ids);
        save({ devices: next });
      }, n && !on ? 'partial' : '');
      if (sel.pick === 'device' && sel.compare === 'device') { var sw = el('i', 'swatch s' + DD.deviceColour(data.devices, ids[0])); sw.setAttribute('aria-hidden', 'true'); c.insertBefore(sw, c.firstChild); }
      drow.appendChild(c);
    });
    var all = el('button', 'link', 'All'); all.type = 'button'; all.onclick = function () { save({ devices: relevant.map(function (d) { return d.id; }) }); };
    var none = el('button', 'link', 'None'); none.type = 'button'; none.onclick = function () { save({ devices: [] }); };
    var dwrap = el('div', 'devpick'); dwrap.appendChild(pickSeg); dwrap.appendChild(drow); dwrap.appendChild(all); dwrap.appendChild(none);
    panel.appendChild(field('Devices', dwrap));
    // what a line is, aggregation, bucket, range
    var row = el('div', 'toolbar');
    var lineOpts = ['device'].concat(rooms ? ['room'] : [], ['type', 'none']).map(function (k) { return [k, LINES_LABEL[k]]; });
    row.appendChild(select('Lines', lineOpts, sel.compare, function (v) { save({ compare: v }); }));
    row.appendChild(select('Aggregate', DD.AGGS.map(function (a) { return [a, AGG_LABEL[a]]; }), sel.agg, function (v) { save({ agg: v }); }));
    row.appendChild(select('Per', DD.BUCKETS.map(function (b) { return [b, BUCKET_LABEL[b]]; }), sel.bucket, function (v) { save({ bucket: v }); }));
    row.appendChild(segBtns('Time range', SRANGES, sel.range, function (r) { save({ range: r }, true); }));
    if (sel.range === 'custom') {
      ['from', 'to'].forEach(function (k) {
        var w = el('label', 'pick'); w.appendChild(el('span', null, k === 'from' ? 'From' : 'To'));
        var i = el('input'); i.type = 'date'; i.value = sel[k] || ''; i.onchange = function () { var o = {}; o[k] = i.value || null; save(o, true); }; w.appendChild(i); row.appendChild(w);
      });
    }
    panel.appendChild(row);
    if (!rooms) panel.appendChild(el('p', 'hint', 'No device has a room yet, so lines per room are off. Rooms are set in the collector\'s config.json (devices page doc).'));
    main.appendChild(panel);

    if (!sel.devices.length) { main.appendChild(el('p', 'state', 'No devices chosen. Pick a type or a device above.')); return; }
    var res = DD.aggregate(data, sel, now);
    main.appendChild(el('p', 'note', stamp(res.from).slice(0, 10) + ' to ' + stamp(res.to).slice(0, 10) + ' · ' + LINES_LABEL[res.compare].toLowerCase() + ' · ' + AGG_LABEL[sel.agg].toLowerCase() + ' per ' + res.bucket + (sel.metrics.indexOf('energy_kwh') >= 0 ? ' · energy is always summed' : '')));

    // one chart per value, each followed by its table of numbers per line
    var charts = DD.chartsByMetric(res);
    if (!charts.length) main.appendChild(el('p', 'state', 'The chosen devices have no data for these values yet.'));
    charts.forEach(function (c) { main.appendChild(builderChart(c, res)); });

    // the typical day: one line per device (or per room when lines are per room)
    if (sel.metrics.indexOf('temperature_c') >= 0) {
      var temps = devs.filter(function (d) { return sel.devices.indexOf(d.id) >= 0 && DD.hasMetric(data, d.id, 'temperature_c'); });
      if (temps.length) main.appendChild(profileBlock(temps, res.compare === 'room' ? 'type' : 'room'));
    }
  }
  function lineName(l) { return l.label + (l.target ? ' · target' : ''); }
  // the numbers of one chart, one row per line: now, average, lowest, highest, change against the previous period
  function summaryTable(c, res) {
    var wrap = el('div', 'tablewrap sumwrap'), t = el('table', 'sumtable'), thr = el('tr');
    var total = c.metrics[0] === 'energy_kwh';
    (total ? ['', 'Total in the period', 'Previous period', 'Change'] : ['', 'Now', 'Average', 'Lowest', 'Highest', 'Change']).forEach(function (h, i) { var th = el('th', null, h || 'Line'); if (!h) th.className = 'vh-th'; thr.appendChild(th); });
    var th = el('thead'); th.appendChild(thr); t.appendChild(th);
    var tb = el('tbody'), info = DD.metricInfo(c.metrics[0]);
    var fmt = function (m, v) { return v == null ? '–' : total ? v.toFixed(2) + ' kWh' : DD.format(m, v); };
    var delta = function (m, x) {
      if (x.change == null) return x.n ? 'no earlier data' : 'no data';
      var i = DD.metricInfo(m), a = Math.abs(x.change);
      if (a < Math.pow(10, -i.digits) / 2) return 'same';
      return (x.change > 0 ? '▲ ' : '▼ ') + (total ? a.toFixed(2) + ' kWh' : a.toFixed(i.digits) + (i.unit ? ' ' + i.unit : ''));
    };
    var rowsOfChart = [];
    c.metrics.forEach(function (m) { res.summary.filter(function (s) { return s.metric === m; }).forEach(function (s) { s.rows.forEach(function (r) { rowsOfChart.push({ m: m, r: r, target: DD.TARGET_METRICS.indexOf(m) >= 0 }); }); }); });
    rowsOfChart.sort(function (a, b) { return a.r.group.localeCompare(b.r.group) || a.target - b.target; });
    rowsOfChart.forEach(function (x) {
      var tr = el('tr'), name = el('td', 'who'), sw = el('i', (x.target ? 'l-dash ' : 'l-series ') + 's' + x.r.colour); sw.setAttribute('aria-hidden', 'true');
      name.appendChild(sw); name.appendChild(doc.createTextNode(x.r.group + (x.target ? ' · target' : ''))); tr.appendChild(name);
      (total ? [fmt(x.m, x.r.avg), fmt(x.m, x.r.prev), delta(x.m, x.r)] : [fmt(x.m, x.r.current), fmt(x.m, x.r.avg), fmt(x.m, x.r.min), fmt(x.m, x.r.max), delta(x.m, x.r)]).forEach(function (v) { tr.appendChild(el('td', null, v)); });
      tb.appendChild(tr);
    });
    if (total && rowsOfChart.length > 1) {
      var s = res.summary.filter(function (q) { return q.metric === 'energy_kwh'; })[0], tr = el('tr', 'totalrow');
      tr.appendChild(el('td', 'who', 'All chosen'));
      [fmt('energy_kwh', s.all.avg), fmt('energy_kwh', s.all.prev), delta('energy_kwh', s.all)].forEach(function (v) { tr.appendChild(el('td', null, v)); });
      tb.appendChild(tr);
    }
    t.appendChild(tb);
    var cap = el('caption', 'vh', info.label + ' per line'); t.insertBefore(cap, t.firstChild);
    wrap.appendChild(t);
    return wrap;
  }
  function builderChart(c, res) {
    var metric = c.metrics[0], info = DD.metricInfo(metric), box = el('section', 'chart wide'), hid = 'bc-' + metric; box.setAttribute('aria-labelledby', hid);
    var title = DD.heading(metric) + (c.metrics.length > 1 ? ' and target' : '');
    var h = el('h3', null, title); h.id = hid; box.appendChild(h);
    var s = { from: res.from, to: res.to }, vals = [], bars = metric === 'energy_kwh';
    c.lines.forEach(function (l) { l.segments.forEach(function (sg) { sg.forEach(function (p) { vals.push(p.v); }); }); });
    var Wd = plotW(900), Ht = Wd < 600 ? 240 : 300, L = 52, R = 12, T = 12, B = 24;
    var svg = sv('svg', { viewBox: '0 0 ' + Wd + ' ' + Ht, role: 'img', 'aria-label': title + ', ' + c.lines.length + ' lines. The table below lists the numbers per line.' });
    var lo = bars || info.bool ? 0 : Math.min.apply(null, vals.length ? vals : [0]), hi = Math.max.apply(null, vals.length ? vals : [1]);
    var f = frame(svg, s, 'all', lo, hi, info, Wd, Ht, L, R, T, B, metric), marks = [], lg = el('div', 'legend toggles');
    // spans where no chosen device has data: a grey band, so a stopped collector reads differently from one silent device
    if (!bars) DD.noDataSpans(c.lines, res.step, res.from, res.to).forEach(function (g) {
      var x0 = f.x(g.from), x1 = f.x(g.to);
      f.plot.insertBefore(sv('rect', { class: 'nodata', x: x0, y: T, width: Math.max(0, x1 - x0), height: f.ph }), f.plot.firstChild);
      if (x1 - x0 > 40) { var gt = sv('text', { class: 'gapmark', x: (x0 + x1) / 2, y: T + 14, 'text-anchor': 'middle' }); gt.textContent = 'no data'; svg.appendChild(gt); }
    });
    if (DD.tooFew(vals, metric)) {
      var first = null; c.lines.forEach(function (l) { l.segments.forEach(function (sg) { sg.forEach(function (p) { if (first == null || p.t < first) first = p.t; }); }); });
      var e = sv('text', { class: 'empty', x: L + f.pw / 2, y: T + f.ph / 2 - 8, 'text-anchor': 'middle' }); e.textContent = first ? 'Collecting since ' + stamp(first).slice(0, 10) + ';' : 'No data in this range yet;';
      var e2 = sv('text', { class: 'empty', x: L + f.pw / 2, y: T + f.ph / 2 + 12, 'text-anchor': 'middle' }); e2.textContent = 'data appears once the agent runs.';
      svg.appendChild(e); svg.appendChild(e2);
    }
    var nb = c.lines.length, bw = bars ? Math.max(2, (f.x(res.from + c.lines[0].step) - f.x(res.from)) * 0.8 / nb) : 0, layers = [];
    c.lines.forEach(function (l, i) {
      var cls = 's' + l.colour, g = sv('g', { class: 'serie' });
      l.segments.forEach(function (sg) {
        if (bars && DD.tooFew(vals, metric)) return;
        if (bars) sg.forEach(function (p) { var bx = f.x(p.t) - nb * bw / 2 + i * bw, by = f.y(p.v); g.appendChild(sv('rect', { class: 'sbar ' + cls, x: bx, y: by, width: Math.max(1, bw - 1), height: Math.max(0, f.y(0) - by) })); });
        else if (sg.length === 1) g.appendChild(sv('circle', { class: 'dot ' + cls, cx: f.x(sg[0].t), cy: f.y(sg[0].v), r: 3 }));
        else g.appendChild(sv('polyline', { class: 'mline ' + cls + (l.target ? ' dashed' : ''), points: sg.map(function (p) { return f.x(p.t).toFixed(1) + ',' + f.y(p.v).toFixed(1); }).join(' ') }));
        sg.forEach(function (p) { marks.push({ t: p.t, v: p.v, line: l, text: stamp(p.t) + ' · ' + lineName(l) + ' ' + (bars ? p.v.toFixed(2) + ' kWh' : DD.format(l.metric, p.v)) }); });
      });
      f.plot.appendChild(g); layers.push(g);
      // a legend entry is a button: it hides or shows its line (not remembered)
      var b = el('button', 'lgbtn'); b.type = 'button'; b.setAttribute('aria-pressed', 'true');
      b.appendChild(el('i', (l.target ? 'l-dash ' : 'l-series ') + cls)); b.appendChild(doc.createTextNode(lineName(l)));
      b.onclick = function () { var on = b.getAttribute('aria-pressed') !== 'true'; b.setAttribute('aria-pressed', String(on)); g.style.display = on ? '' : 'none'; l.hidden = !on; };
      lg.appendChild(b);
    });
    box.appendChild(lg);
    if (c.lines.filter(function (l) { return !l.target; }).length > DD.COLOURS) box.appendChild(el('p', 'hint', 'More than ' + DD.COLOURS + ' lines: colours repeat. Pick fewer devices to tell them apart.'));
    hoverAll(svg, c.lines, res.step, f.x, T, f.ph, bars);
    box.appendChild(svg);
    box.appendChild(summaryTable(c, res));
    box.appendChild(table(marks, title));
    return box;
  }
  // the hover of a builder chart: a guide line and every visible line's value at that time, highest first, in the line's colour
  function hoverAll(svg, lines, step, x, T, ph, bars) {
    var cross = sv('line', { class: 'cross', y1: T, y2: T + ph, visibility: 'hidden' }); svg.appendChild(cross);
    var vbw = Number(svg.getAttribute('viewBox').split(' ')[2]), times = [];
    lines.forEach(function (l) { l.segments.forEach(function (sg) { sg.forEach(function (p) { times.push(p.t); }); }); });
    if (!times.length) return;
    function at(ev) {
      var r = svg.getBoundingClientRect(), vx = (ev.clientX - r.left) / r.width * vbw, best = null, bd = Infinity;
      times.forEach(function (t) { var dd = Math.abs(x(t) - vx); if (dd < bd) { bd = dd; best = t; } });
      if (best == null || bd > 30) { leave(); return; }
      var vals = DD.valuesAt(lines.filter(function (l) { return !l.hidden; }), best, step);
      if (!vals.length) { leave(); return; }
      cross.setAttribute('x1', x(best)); cross.setAttribute('x2', x(best)); cross.setAttribute('visibility', 'visible');
      tip.textContent = ''; tip.classList.add('multi');
      tip.appendChild(el('b', null, stamp(best)));
      vals.forEach(function (v) {
        var rw = el('div'), sw = el('i', (v.line.target ? 'l-dash ' : 'l-series ') + 's' + v.line.colour); rw.appendChild(sw);
        rw.appendChild(doc.createTextNode(lineName(v.line) + '  ' + (bars ? v.v.toFixed(2) + ' kWh' : DD.format(v.line.metric, v.v)))); tip.appendChild(rw);
      });
      tip.hidden = false;
      var tx = Math.min(ev.clientX + 14, W.innerWidth - tip.offsetWidth - 8); tip.style.left = Math.max(8, tx) + 'px';
      tip.style.top = Math.max(8, Math.min(ev.clientY - 20, W.innerHeight - tip.offsetHeight - 8)) + 'px';
    }
    function leave() { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; tip.classList.remove('multi'); }
    svg.addEventListener('pointermove', at); svg.addEventListener('pointerleave', leave);
  }

  /* a typical day: the average temperature at each hour of the day (Lisbon), one line per room (by type) or device (by room),
     with the heaters' average target as a dashed line; days that have data only, named above the chart */
  function profileBlock(temps, by) {
    var box = el('section', 'chart wide'), hid = 'prof'; box.setAttribute('aria-labelledby', hid);
    var h = el('h3', null, 'A typical day: average temperature at each hour'); h.id = hid; box.appendChild(h);
    var groups = {}, tgt = {};
    temps.forEach(function (d) {
      var k = by === 'type' ? DD.roomLabel(d.room) : d.name, g = groups[k] = groups[k] || { raw: [], hourly: [] };
      g.raw = g.raw.concat(rowsOf(data.readings, d.id, 'temperature_c')); g.hourly = g.hourly.concat(rowsOf(data.readings_hourly, d.id, 'temperature_c'));
      var tm = targetMetric(d.id);
      if (tm) { var tg = tgt.Target = tgt.Target || { raw: [], hourly: [] }; tg.raw = tg.raw.concat(rowsOf(data.readings, d.id, tm)); tg.hourly = tg.hourly.concat(rowsOf(data.readings_hourly, d.id, tm)); }
    });
    var prof = DD.dayProfile(groups), tp = DD.dayProfile(tgt).Target, labels = Object.keys(prof).sort();
    var days = 0, first = null, last = null;
    labels.forEach(function (k) { var p = prof[k]; days = Math.max(days, p.days); if (p.first != null && (first == null || p.first < first)) first = p.first; if (p.last != null && (last == null || p.last > last)) last = p.last; });
    if (!days) { box.appendChild(el('p', 'state', 'No hourly temperatures yet; the profile appears once the agent has run for a few hours.')); return box; }
    box.appendChild(el('div', 'now', 'From ' + days + ' day' + (days > 1 ? 's' : '') + ' with data, ' + stamp(first).slice(0, 10) + ' to ' + stamp(last).slice(0, 10) + '. Read it as: at this hour, the room is usually this warm.'));
    var Wd = plotW(900), Ht = Wd < 600 ? 240 : 280, L = 48, R = 12, T = 12, B = 24, pw = Wd - L - R, ph = Ht - T - B;
    var vals = []; labels.forEach(function (k) { prof[k].hours.forEach(function (v) { if (v != null) vals.push(v); }); }); if (tp) tp.hours.forEach(function (v) { if (v != null) vals.push(v); });
    var ys = DD.yScale('temperature_c', Math.min.apply(null, vals), Math.max.apply(null, vals)), lo = ys.lo, hi = ys.hi;
    var x = function (hh) { return L + hh / 23 * pw; }, y = function (v) { return T + ph - (v - lo) / (hi - lo) * ph; };
    var svg = sv('svg', { viewBox: '0 0 ' + Wd + ' ' + Ht, role: 'img', 'aria-label': h.textContent + '. The table below lists the values.' });
    var g = sv('g', { class: 'grid' }), ax = sv('g', { class: 'axis' });
    ys.ticks.forEach(function (v, i) {
      g.appendChild(sv('line', { x1: L, x2: Wd - R, y1: y(v), y2: y(v), class: i % ys.labelEvery ? 'minor' : '' }));
      if (i % ys.labelEvery) return; var t = sv('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }); t.textContent = String(v); ax.appendChild(t);
    });
    for (var hx = 0; hx < 24; hx += Wd < 600 ? 6 : 3) { g.appendChild(sv('line', { x1: x(hx), x2: x(hx), y1: T, y2: T + ph, class: 'vgrid' })); var tt = sv('text', { x: x(hx), y: Ht - 6, 'text-anchor': hx ? 'middle' : 'start' }); tt.textContent = (hx < 10 ? '0' : '') + hx + ':00'; ax.appendChild(tt); }
    svg.appendChild(g); svg.appendChild(ax);
    var marks = [], lg = el('div', 'legend');
    function draw(hours, cls, name) {
      var seg = [], segs = [];
      hours.forEach(function (v, hh) { if (v == null) { if (seg.length) segs.push(seg); seg = []; } else seg.push({ hh: hh, v: v }); });
      if (seg.length) segs.push(seg);
      segs.forEach(function (sg) {
        if (sg.length === 1) svg.appendChild(sv('circle', { class: 'dot ' + cls, cx: x(sg[0].hh), cy: y(sg[0].v), r: 3 }));
        else svg.appendChild(sv('polyline', { class: cls === 'target' ? 'target' : 'mline ' + cls, points: sg.map(function (p) { return x(p.hh).toFixed(1) + ',' + y(p.v).toFixed(1); }).join(' ') }));
        sg.forEach(function (p) { marks.push({ t: p.hh, v: p.v, text: (p.hh < 10 ? '0' : '') + p.hh + ':00 · ' + name + ' ' + DD.format('temperature_c', p.v) }); });
      });
    }
    labels.forEach(function (k, i) {
      var dv = by === 'room' ? temps.filter(function (d) { return d.name === k; })[0] : null;
      var cls = 's' + (dv ? DD.deviceColour(data.devices, dv.id) : i % DD.COLOURS + 1); draw(prof[k].hours, cls, k);
      var li = el('span'); li.appendChild(el('i', 'l-series ' + cls)); li.appendChild(doc.createTextNode(k)); lg.appendChild(li);
    });
    if (tp && tp.days) { draw(tp.hours, 'target', 'Target'); var lt = el('span'); lt.appendChild(el('i', 'l-target')); lt.appendChild(doc.createTextNode('Heater target (average)')); lg.appendChild(lt); }
    box.appendChild(lg);
    hover(svg, marks, x, T, ph);
    box.appendChild(svg);
    box.appendChild(table(marks.map(function (m) { return { t: -m.t, text: m.text }; }), h.textContent));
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

  // ---------- remembered choices (per person: td.devices.prefs.<email>) ----------
  function loadPrefs(email) { prefsKey = DD.prefsKey(email); try { prefs = JSON.parse(ls.get(prefsKey) || '{}') || {}; } catch (e) { prefs = {}; } }
  function savePrefs() { ls.set(prefsKey, JSON.stringify(prefs)); boardSoon(); }

  // ---------- the choices in the database (HomeOS wave 5 #4) ----------
  /* The person's TasksDashboardDB preferences row app 'devices', written by key through db/054 rpc/merge_preferences with the
     board's session (td.auth on this origin, refreshed under the board's Web Lock td.refresh and told to its other tabs on the
     BroadcastChannel td.auth). No board session (never signed in on /board/ in this browser) or no db/054: localStorage only. */
  var boardS = null, boardSent = null, boardTimer = 0, sstore = { get: function (k) { return store(function () { return sessionStorage.getItem(k); }); }, set: function (k, v) { store(function () { sessionStorage.setItem(k, v); }); } };
  function boardRefresh() {
    if (!CFG || !CFG.supabaseUrl) return Promise.resolve(null);
    if (boardS && boardS.expires_at - Date.now() > 60000) return Promise.resolve(boardS);
    var run = function () {
      var kind = null, tok = null;
      [['local', ls], ['session', sstore]].some(function (p) { try { var v = JSON.parse(p[1].get('td.auth') || 'null'); if (v && typeof v.refresh_token === 'string') { kind = p[0]; tok = v.refresh_token; return true; } } catch (e) {} return false; });
      if (!tok) return null;
      return fetch(CFG.supabaseUrl + '/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: { apikey: CFG.publishableKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: tok }) })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
        .then(function (x) {
          if (!x.ok || !x.j.access_token) return null;
          boardS = { access_token: x.j.access_token, refresh_token: x.j.refresh_token, expires_at: Date.now() + (x.j.expires_in || 3600) * 1000, user: x.j.user };
          (kind === 'session' ? sstore : ls).set('td.auth', JSON.stringify({ refresh_token: boardS.refresh_token, uid: boardS.user && boardS.user.id }));
          store(function () { var bc = new BroadcastChannel('td.auth'); bc.postMessage({ type: 'session', session: boardS }); bc.close(); });
          return boardS;
        });
    };
    var lock = store(function () { return navigator.locks; });
    return Promise.resolve(lock ? lock.request('td.refresh', run) : run()).catch(function () { return null; });
  }
  function board(path, body) {
    return boardRefresh().then(function (s) {
      if (!s) return null;
      return fetch(CFG.supabaseUrl + '/rest/v1/' + path, { method: body === undefined ? 'GET' : 'POST', headers: { apikey: CFG.publishableKey, Authorization: 'Bearer ' + s.access_token, 'Content-Type': 'application/json', 'x-homeos-via': 'app:devices' }, body: body === undefined ? undefined : JSON.stringify(body) })
        .then(function (r) { return r.ok ? r.json().catch(function () { return null; }) : null; });
    }).catch(function () { return null; });
  }
  function boardSoon() { clearTimeout(boardTimer); boardTimer = setTimeout(boardPush, 1000); }
  function boardPush() {
    if (boardSent === undefined) return;   // the row could not be read: write nothing over it
    var d = DD.prefsPatch(boardSent, prefs), snap = JSON.parse(JSON.stringify(prefs));
    if (d.empty) return;
    board('rpc/merge_preferences', { p_app: 'devices', p_patch: d.patch, p_remove: d.remove }).then(function (r) { if (r) boardSent = snap; });
  }
  // the row wins over this browser's cache; keys only this browser has go up
  function boardPull() {
    boardSent = undefined;
    return board('preferences?select=prefs&app=eq.devices').then(function (rows) {
      if (!rows) return;   // no board session or not readable
      var row = rows[0] && rows[0].prefs && typeof rows[0].prefs === 'object' ? rows[0].prefs : null;
      boardSent = row ? JSON.parse(JSON.stringify(row)) : null;
      if (row) { prefs = Object.assign({}, prefs, row); ls.set(prefsKey, JSON.stringify(prefs)); if (data) route(); }
      boardPush();
    });
  }
  function remember(p) { prefs = DD.mergePrefs(prefs, p); savePrefs(); }

  // ---------- routing ----------
  var tabs = doc.getElementById('tabs');
  function by() { return prefs.by === 'type' ? 'type' : prefs.by === 'room' ? 'room' : (ls.get(BY_KEY) === 'type' ? 'type' : 'room'); }
  function route() {
    if (!data) return;
    var p = hashParams();
    if (p.device) { if (p.range) remember({ range: p.range }); }
    else if (location.hash.replace(/^#/, '')) remember(Object.assign({ tab: p.tab || 'devices' }, p));
    var tab = p.device ? 'devices' : prefs.tab === 'stats' || prefs.tab === 'automations' ? prefs.tab : 'devices';
    tip.hidden = true;
    [].forEach.call(tabs.querySelectorAll('a'), function (a) { if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    if (p.device) deviceView(p.device, DD.RANGES[p.range] ? p.range : DD.RANGES[prefs.range] ? prefs.range : 'day');
    else if (tab === 'stats') statistics();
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
    loadPrefs(s.email);
    boardPull();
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
        var d = DD.expandExample(x); now = DD.exampleNow(d); loadPrefs(null); d.rules = d.rules || []; d.runs = d.runs || []; d.heartbeat = [];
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
