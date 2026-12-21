/* The Eisenhower Harness page on the web (/harness/, HomeOS task #45 plan v4). The other four files of this folder are byte-equal copies
   of HomeOS-TasksBoardHarness/viewer/ (tools/copy-viewer-to-app.js there); this file is the only app-only one. It sets
   window.HarnessTransport before harness.js runs, so the page asks TasksDashboardDB instead of a local server:
     getJson   /api/runs, /api/runs/<ts>, /api/runs/<ts>/feed/<name>, /api/budget  -> selects on harness_heads / harness_parts (db/031);
               /api/config and /api/limits (db/041, 2026-11-13): the person's own harness row (rpc/harness_prefs_read), the board's lists,
               budgets read now with their sign-in, and what a PC last published (harness_configs, household only);
               it never waits for a PC or a run head
     postJson  /api/action  -> rpc/harness_request, then the command's state until the PC that owns the run reports it;
               /api/limits -> rpc/harness_prefs_write on the person's own row (PT409 stale: read again, retried once); each PC syncs it
     events    polls the head's seq every 5 s while the page is visible (60 s hidden) and calls the page's change / runs handlers
     can       greys what the web cannot carry out now (decisions 2 and 5): "Not available on the web page" with the reason
   Clock (HomeOS W3-2): every age (silent, offline, Live, the buttons) is measured on the database's clock: rpc/harness_now gives an offset
   (db/050 or later; until then this browser's clock), so a browser clock that is minutes wrong changes no button. A page whose own reads
   have failed for longer than SILENT_MS refuses every button ("the page's data is from <time>"). Each tick shows "data from <time>" and
   "last push failed <time>: <error>" from the device row (harness_beat of W3-2). A run is read only at its head's seq: parts newer
   than the head read are a push in between, so the head is read again first.
   Sign-in: the board's session (td.auth, Web Lock td.refresh, BroadcastChannel td.auth); signed out on a hosted origin it goes to
   /signin?next=/harness/. Network: only TD_CONFIG.supabaseUrl. Text from the database reaches the page only through harness.js,
   which renders agent text with textContent or its escaping helpers. */
(function () {
  'use strict';
  var AUTH_KEY = 'td.auth', HANDOVER_KEY = 'td.request.auth', STAY_KEY = 'td.signin.stay';   // #207: eis.web.device no longer picks the default
  var SILENT_MS = 3 * 60000, OFFLINE_MS = 30 * 60000, POLL_MS = 5000, POLL_HIDDEN_MS = 60000, WAIT_MS = 150000;
  var EMPTY = {
    board_history: [], day: { done: [], not_taken: [], waiting: [], cost: 0, no_price: [] }, escalations: [], links: [], wakes: [], master_decisions: [], mother_decisions: {},
    planned: {}, stopped_at: null, prices: {}, ts: null, at: null, approval: null, start: null, inputs: null, usage_start: null, usage: [], stop: null, decisions: [], live: false,
    sessions: [], tasks: [], board: null, day_report: null, tokens_md: null
  };
  var LIST_ARRAYS = ['sessions', 'tasks', 'escalations', 'wakes', 'board_history'];

  // ---------- pure: the same merge as HomeOS-TasksBoardHarness/lib/run-snapshot.js (test/harness-remote.test.js keeps them equal) ----------
  function merge(parts) {
    var hh = parts.household || null, out = {}, k;
    if (hh) for (k in hh) out[k] = hh[k];
    else for (k in EMPTY) out[k] = JSON.parse(JSON.stringify(EMPTY[k]));
    var lists = Object.keys(parts).filter(function (x) { return x.indexOf('list:') === 0; }).map(function (x) { return parts[x]; });
    var join = function (home, extra) { return (home || []).concat(extra).sort(function (a, b) { return a._i - b._i; }).map(function (x) { return x.e; }); };
    LIST_ARRAYS.forEach(function (key) {
      var extra = [].concat.apply([], lists.map(function (l) { return l[key] || []; }));
      if (hh && Object.prototype.hasOwnProperty.call(hh, key) && !Array.isArray(hh[key]) && !extra.length) { out[key] = hh[key]; return; }
      out[key] = join(hh && Array.isArray(hh[key]) ? hh[key] : [], extra);
    });
    var items = join(hh && hh.board ? hh.board.items : [], [].concat.apply([], lists.map(function (l) { return l.board_items || []; })));
    if (hh && hh.board) out.board = Object.assign({}, hh.board, { items: items });
    else if (items.length) out.board = { items: items, lists: [], counts: {}, suspects: [], at: null, file: null };
    var md = Object.assign({}, (hh && hh.mother_decisions) || {});
    lists.forEach(function (l) { Object.assign(md, l.mother_decisions || {}); });
    out.mother_decisions = md;
    return out;
  }
  function mergeFeed(name, chunks) {
    var sorted = chunks.slice().sort(function (a, b) { return a.k - b.k; }), last = sorted[sorted.length - 1];
    return { name: name, entries: [].concat.apply([], sorted.map(function (c) { return c.entries || []; })), last_index: last ? last.last_index : -1,
      dropped: sorted.reduce(function (n, c) { return n + (c.dropped || 0); }, 0) };
  }
  // session name -> list id, from the list parts a reader could select (the head's own index is not readable, db/031)
  function sessionLists(rows) {
    var out = {};
    rows.forEach(function (r) { if (r.part.indexOf('list:') === 0) ((r.body && r.body.sessions) || []).forEach(function (x) { if (x && x.e && x.e.name) out[x.e.name] = r.part.slice(5); }); });
    return out;
  }
  // the limits a whole-form Save changes, one command per scope (decision 2): [{ scope_list, payload, base_hash }]
  function limitScopes(view, form) {
    var out = [], same = function (a, b) { return JSON.stringify(a) === JSON.stringify(b); };
    if (form && form.scope === 'machine') {   // Workload "mothers at once" (db/036): always one command, the local page's POST body as { machine }
      var n = form.payload && form.payload.max_mothers;
      return [{ scope: 'machine', scope_list: null, payload: { machine: { max_mothers: n } }, base_hash: form.base_hash || (view.base_hash || {}).machine }];
    }
    var pick = function (r) { return { enabled: r.enabled, max_sessions: r.max_sessions, max_agents_per_session: r.max_agents_per_session }; };
    if (!same(view.defaults, form.defaults)) out.push({ scope: 'defaults', scope_list: null, payload: { defaults: form.defaults }, base_hash: (view.base_hash || {}).defaults });
    (view.rows || []).forEach(function (r) {
      var was = r.source === 'list' ? pick(r) : null, now = form.lists && Object.prototype.hasOwnProperty.call(form.lists, r.slug) ? pick(form.lists[r.slug]) : null;
      if (!same(was, now)) out.push({ scope: 'list:' + r.slug, scope_list: r.list_id || null, payload: { slug: r.slug, row: now }, base_hash: (view.base_hash || {})['list:' + r.slug] });
    });
    return out;
  }
  // may this reader press this control now? null = yes, else the reason after "Not available on the web page" (decisions 2 and 5)
  function verdict(ctx, action, s, extra) {
    var dev = ctx.device, label = dev ? dev.label : 'the PC';
    // HomeOS W4-7a (Q13 B): Continue in Claude is a homeos-claude:// link the handler on the PC where the session ran opens; the web
    // cannot tell which PC this browser is on, so the link stays live, its title names that PC, and on any other computer the #211
    // answer says "ran on <PC>, open it there" (harness.js continueFeedbackText)
    if (action === 'claude') return null;
    if (action === 'copy') return null;   // the command text is in the published model; copying it needs no PC
    if (!dev) return 'no PC publishes this run';
    if (ctx.readAt != null && ctx.now - ctx.readAt > SILENT_MS) return "the page's data is from " + hhmm(ctx.readAt) + ': it cannot read the database now';
    var silent = !dev.beat_at || ctx.now - Date.parse(dev.beat_at) > SILENT_MS || dev.state !== 'running';
    if (silent) return label + ' is silent';
    if (!dev.controls) return 'remote control is off on ' + label;
    var ownsPc = dev.owner_id && dev.owner_id === ctx.me, ownsList = function (id) { return !!id && ctx.roles[id] === 'owner'; };
    if (action === 'limits') {
      var sc = extra && extra.scope;
      if (sc === 'machine') return ownsPc ? null : 'only the owner of ' + label + ' may change mothers at once';
      if (sc === 'defaults') return ownsPc ? null : 'only the owner of ' + label + ' may change the default limits';
      if (sc && sc.indexOf('list:') === 0) { var row = (ctx.limits && ctx.limits.rows || []).filter(function (r) { return 'list:' + r.slug === sc; })[0]; return ownsList(row && row.list_id) ? null : 'only the owners of this list may change its limits'; }
      return ownsPc || (ctx.limits && ctx.limits.rows || []).some(function (r) { return ownsList(r.list_id); }) ? null : 'only the owners of a list may change limits';
    }
    if (s && s.role === 'master') return ownsPc ? null : 'only the owner of ' + label + ' may control its master';
    var id = s ? ctx.sessionList[s.name] : null;
    if (s && !id) return 'this session belongs to no list you own';
    return ownsList(id) ? null : 'only the owners of ' + (s && s.list ? s.list : 'this list') + ' may';
  }

  // ---------- pure: the database clock and fresh data (HomeOS W3-2) ----------
  function hhmm(ms) { var d = new Date(ms); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }
  // the database clock minus this browser's, from one harness_now call sent at sentMs and answered at gotMs; null when it gave no time
  function clockOffset(serverIso, sentMs, gotMs) { var t = Date.parse(serverIso); return isNaN(t) ? null : Math.round(t - (sentMs + gotMs) / 2); }
  // the rows of a run readable at its head: { rows, newer } - newer: a part written after the head was read (read the head again)
  function partsAtHead(rows, head) {
    var at = head && head.seq != null ? Number(head.seq) : null, newer = false;
    var out = (rows || []).filter(function (r) { if (at == null || r.seq == null || Number(r.seq) <= at) return true; newer = true; return false; });
    return { rows: out, newer: newer };
  }
  // the line under the header: "Data from 12:41 · last push failed 12:43: <error>", or null when the data is under 2 minutes old and the
  // last push went through. d: the device row; h: the opened run's head; now: database time (ms)
  function freshness(d, h, now) {
    if (!d) return null;
    var at = NaN;
    [d.last_push_at, h && h.updated_at].forEach(function (x) { var t = Date.parse(x); if (!isNaN(t) && (isNaN(at) || t > at)) at = t; });
    var fail = d.last_push_error ? String(d.last_push_error) : '', m = /^(\S+)\s+([\s\S]*)$/.exec(fail), failAt = m ? Date.parse(m[1]) : NaN;
    var parts = [];
    if (!isNaN(at) && (fail || now - at > 2 * 60000)) parts.push('Data from ' + hhmm(at) + (now - at > 2 * 60000 ? ' (' + Math.round((now - at) / 60000) + ' min old)' : ''));
    if (fail) parts.push('last push failed' + (!isNaN(failAt) ? ' ' + hhmm(failAt) : '') + ': ' + (m && !isNaN(failAt) ? m[2] : fail).slice(0, 200));
    return parts.length ? parts.join(' · ') + '.' : null;
  }

  // ---------- pure: Workload limits from the person's own row (db/041) ----------
  var LIMIT_DEFAULTS = { max_sessions: 2, max_agents_per_session: 2 }, LIMIT_MAX = { max_sessions: 10, max_agents_per_session: 20 };
  // row: { prefs, version, updated_at } or null; lists: the board's lists; pubRows: the live counts a PC last published
  function limitsFromRow(row, lists, pubRows) {
    var p = (row && row.prefs) || {}, def = p.defaults || LIMIT_DEFAULTS, own = p.lists || {}, live = {}, by = {};
    (pubRows || []).forEach(function (r) { live[r.slug] = r.live || 0; });
    (lists || []).forEach(function (l) { by[l.slug] = l; });
    var slugs = (lists || []).map(function (l) { return l.slug; });
    Object.keys(own).forEach(function (x) { if (slugs.indexOf(x) < 0) slugs.push(x); });
    return { state: 'ok', source: 'db', version: row ? row.version : null, updated_at: row ? row.updated_at : null, errors: [], file: '', board: 'ok', defaults: def, max: LIMIT_MAX, base_hash: {}, ignored: [],
      rows: slugs.map(function (x) { var r = own[x] || def, l = by[x]; return { slug: x, name: l ? l.name : x, list_id: l ? l.id : null, on_board: !!l, source: own[x] ? 'list' : 'defaults', enabled: r.enabled !== false, max_sessions: r.max_sessions, max_agents_per_session: r.max_agents_per_session, live: live[x] || 0 }; }) };
  }
  // the row after a Workload save: { defaults, lists } (the whole form; other lists kept) or { scope: 'machine', payload: { max_mothers } } for one PC
  function rowAfterSave(prefs, form, device) {
    var p = JSON.parse(JSON.stringify(prefs || {}));
    p.version = 1; p.defaults = p.defaults || LIMIT_DEFAULTS; p.lists = p.lists || {}; p.devices = p.devices || {};
    if (form && form.scope === 'machine') { if (!device) throw new Error('no PC of yours is known yet: run the harness on it once'); p.devices[device] = Object.assign({}, p.devices[device], { max_mothers: form.payload && form.payload.max_mothers }); return p; }
    if (form && form.defaults) p.defaults = form.defaults;
    if (form && form.lists) Object.keys(form.lists).forEach(function (x) { p.lists[x] = form.lists[x]; });
    return p;
  }
  // what GET /api/config answers on the web. pub: a harness_configs row or null; fresh: { row, lists, budgets, device, error, at }
  function configAnswer(pub, fresh, label) {
    var c = (pub && pub.config) || {}, b = Object.assign({}, c.board || {}), f = fresh || {}, old = {};
    ((c.board && c.board.lists) || []).forEach(function (l) { old[l.id] = l; });
    if (f.lists) b.lists = f.lists.map(function (l) { var o = old[l.id] || {}, same = o.mode === l.mode; return Object.assign({}, l, { effective: same && o.effective ? o.effective : l.mode, why: same ? o.why || [] : [], overrides: o.overrides || 0, set_by: o.set_by || null, owner: o.owner || null }); });
    else if (!b.lists) b.lists = [];
    if (f.budgets) b.budgets = Object.assign({}, b.budgets || {}, { rows: f.budgets });
    var mine = f.row && f.row.prefs && f.row.prefs.devices && f.device ? f.row.prefs.devices[f.device] : null;
    var machine = Object.assign({}, c.machine || {}, mine && mine.max_mothers != null ? { max_mothers_set: mine.max_mothers } : {});
    return { device: c.device || label, limits: limitsFromRow(f.row, b.lists, c.limits && c.limits.rows), board: b, board_error: f.error || null, board_at: f.at || c.board_at || null, machine: machine, published_at: pub ? pub.published_at : null };
  }

  // HomeOS harness v2 T6: the day's results. Pure: rows of items (with result = ai->result) and lists to { id, ref, title, closed_at, result },
  // tasks that carry a result, or (before v2) a finished Do's check card body, oldest first. dayWindow: the UTC window of a Lisbon day (yyyy-mm-dd), wide enough for summer time.
  function resultRows(items, lists) {
    var names = {};
    (lists || []).forEach(function (l) { names[l.id] = l.name; });
    return (items || []).filter(function (it) { return it && ((it.result && typeof it.result === 'object') || (typeof it.card === 'string' && it.card.trim())); })
      .sort(function (a, b) { return String(a.completed_at || a.check_at || '').localeCompare(String(b.completed_at || b.check_at || '')); })
      .map(function (it) { return { id: it.id, ref: (names[it.list_id] || '?') + ' #' + it.num, title: it.title || '', closed_at: it.completed_at || null, result: (it.result && typeof it.result === 'object') ? it.result : null, card: it.card || null, status: it.status || null }; });
  }
  function dayWindow(day) {
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(day || ''))) return null;
    var start = Date.parse(day + 'T00:00:00Z') - 3600000;   // Lisbon is UTC+0 or UTC+1
    return { since: new Date(start).toISOString(), until: new Date(start + 25 * 3600000).toISOString() };
  }

  // HomeOS harness v2 T7: a device that has published nothing (no beat, no head update) for more than OFFLINE_MS is offline. Its runs
  // without a day report show "not closed · device offline": never Live, never picked by default. Pure: d = harness_devices row or null,
  // hs = that device's harness_heads rows, now = ms.
  function lastSeen(d, hs) {
    var t = d && d.beat_at ? Date.parse(d.beat_at) : NaN;
    (hs || []).forEach(function (h) { var u = Date.parse(h.updated_at); if (!isNaN(u) && (isNaN(t) || u > t)) t = u; });
    return isNaN(t) ? null : t;
  }
  function deviceOffline(d, hs, now) { var t = lastSeen(d, hs); return t == null || now - t > OFFLINE_MS; }
  // one run row of /api/runs: { ...head.run, ts, device (label), device_id } -> with live false and offline/unclosed marks when the device is offline
  function runRow(h, d, offline) {
    var run = (h.head && h.head.run) || {}, out = Object.assign({ ts: h.run_ts }, run, { ts: h.run_ts, device: (d || {}).label || h.device, device_id: h.device });
    var closed = !!(run.day_report || run.stopped);
    out.live = !!h.live && !offline;
    if (!closed && (offline || run.unclosed)) { out.unclosed = true; if (offline) out.offline = true; }
    return out;
  }
  // #207: the runs of every device, newest first (run_ts, then device), each with its own device's offline mark
  function byNewest(a, b) { return a.run_ts < b.run_ts ? 1 : a.run_ts > b.run_ts ? -1 : String(a.device).localeCompare(String(b.device)); }
  function runRows(heads, devs, now) {
    var hs = heads || [];
    return hs.slice().sort(byNewest).map(function (h) { return runRow(h, devs[h.device], deviceOffline(devs[h.device], hs.filter(function (x) { return x.device === h.device; }), now)); });
  }
  // #207: the run the page opens, { ts, device } or null. A run is device plus start time. want = { ts, device } from the address:
  // both -> exactly that run; ts only -> that time on any device, the newest live one first; nothing -> the newest live run of an online
  // device, else the newest run on an online device, else the newest closed run, else the newest run (T7: an offline device's open run last)
  function pickRun(heads, devs, want, now) {
    var all = (heads || []).slice().sort(byNewest);
    var on = function (h) { return !deviceOffline(devs[h.device], all.filter(function (x) { return x.device === h.device; }), now); };
    var closed = function (h) { var r = (h.head && h.head.run) || {}; return !!(r.day_report || r.stopped); };
    var best = function (hs) { return hs.filter(function (h) { return h.live && on(h); })[0] || hs.filter(on)[0] || hs.filter(closed)[0] || hs[0] || null; };
    var w = want || {}, h = null;
    if (w.ts && w.device) h = all.filter(function (x) { return x.run_ts === w.ts && x.device === w.device; })[0] || null;
    if (!h && w.ts) h = best(all.filter(function (x) { return x.run_ts === w.ts; }));
    if (!h) h = best(all);
    return h ? { ts: h.run_ts, device: h.device } : null;
  }
  // #207: the harness_request arguments of a button press: always the opened run's device, never one the caller passes
  function commandArgs(dev, args, key) { return Object.assign({}, args, { p_device: dev, p_idem_key: key }); }
  // #207: the address of a run, its device included when known
  function runHash(ts, dev) { return '#run=' + ts + (dev ? '&device=' + dev : ''); }

  // ---------- the page's own settings in the database (HomeOS wave 5 #4) ----------
  // The view (Modern / Classic), the zoom, the panel layout of each view and the Configurations tab were kept only in this browser's
  // localStorage. They now live in the person's preferences row app 'harness-ui' (db/054 rpc/merge_preferences, by key); localStorage
  // stays as the offline cache harness.js and config.js read at start. The database wins when both have a key; a key only this browser
  // has goes up (the first visit after the change); a key changed here goes up 1 s later, by itself.
  var UI_APP = 'harness-ui', UI_KEYS = ['eis-zoom', 'eis-cfg-tab', 'eisenhower-harness-view', 'eisenhower-harness-prefs-modern', 'eisenhower-harness-prefs-classic'];
  // local, remote: { key: string } (remote null = no row yet) -> { setLocal: { key: string }, push: { key: string } }
  function mirrorPlan(local, remote, keys) {
    var setLocal = {}, push = {}, l = local || {}, r = remote && typeof remote === 'object' ? remote : null;
    (keys || UI_KEYS).forEach(function (k) {
      var lv = typeof l[k] === 'string' ? l[k] : null, rv = r && typeof r[k] === 'string' ? r[k] : null;
      if (rv !== null) { if (lv !== rv) setLocal[k] = rv; }
      else if (lv !== null) push[k] = lv;
    });
    return { setLocal: setLocal, push: push };
  }

  // ---------- answering a Delegate card on this page (HomeOS wave 5 #26) ----------
  // The board's own rules, from app/td-core.js (TDCore, loaded by index.html before this file): the same questions (delegateQuestions),
  // the same plan question (planReadyOf, planQuestion, planAnswer), the same text under ## Your answer (decisionAnswerText, setAnswer)
  // and the same two-answer write (answerDecision; db/053 refuses a different second answer). Nothing here decides on its own.
  var WITHHELD = '[withheld]';
  // a card row (cards(): body_md, details, delegate, approval, version, status) -> the task shape TDCore reads
  function cardTask(r) {
    r = r || {};
    return { id: r.id, status: r.status || 'open', notes: String(r.body_md || ''), version: r.version, details: r.details && typeof r.details === 'object' ? r.details : (r.decision ? { decision: r.decision } : {}),
      ai: { delegate: r.delegate || null, approval: r.approval || null, check: r.check || null } };
  }
  // what this page may offer for one card. C: TDCore; who: { handle, is_household }. -> { mode, ... }
  //   mode 'board'    : answer on the board only (why: a part is withheld, no answer place, closed, or TDCore missing)
  //   mode 'answered' : already answered (text: the answer, or the button's label)
  //   mode 'form'     : questions [{ q, more, options, recIndex, ownLetter, plan }], dec { label_1, label_0 } | null, free (one free text box)
  function answerModel(r, C, who) {
    if (!C || !C.delegateCard) return { mode: 'board', why: 'the answer rules did not load on this page' };
    var t = cardTask(r), d = r && r.delegate || {};
    if (C.CLOSED && C.CLOSED.indexOf(t.status) >= 0) return { mode: 'answered', text: 'Closed on the board.' };
    var blob = JSON.stringify([t.notes, d.question, d.options, r && r.title]);
    if (blob.indexOf(WITHHELD) >= 0) return { mode: 'board', why: 'part of this card is hidden here (it looked like a card or ID number): answer it on the board' };
    var dec = C.decisionOf(t), ans = C.answerSection(t.notes), card = C.delegateQuestions(t, t.notes);
    if (dec && dec.answer !== null) return { mode: 'answered', text: (dec.answer ? dec.label_1 : dec.label_0) + (ans && ans.text ? ': ' + ans.text : '') };
    if (!dec && ans && ans.text) return { mode: 'answered', text: ans.text };
    if (dec && dec.applied_at) return { mode: 'answered', text: 'Answered and applied.' };
    var qs0 = card ? card.questions : [], isCheck = C.decisionKind ? C.decisionKind(t) === 'check' : false;
    var planV = C.planReadyOf(t), planOpt = planV && who && who.is_household && card && C.planOptionOf ? C.planOptionOf(qs0, planV) : null;   // #26 follow-up: one approval question
    var planQ = planV && !planOpt && who && who.is_household && card ? C.planQuestion(planV) : null;
    if (!qs0.length && !dec && !ans) return { mode: 'board', why: 'this card has no answer place: open it on the board' };
    var two = dec ? C.twoWayOf(t, qs0) : null;   // 2026-12-21, error 2: the two buttons are the two options
    if (two && ans && ans.text) return { mode: 'answered', text: ans.text };
    return { mode: 'form', questions: qs0.concat(planQ ? [planQ] : []), own: qs0.length, plan: planV || null, planQ: !!planQ, planOpt: planOpt, two: !!two, dec: dec ? { label_1: dec.label_1, label_0: dec.label_0 } : null, free: !qs0.length && !!ans && (!dec || isCheck), check: isCheck, cls: card && card.cls ? card.cls : '' };
  }
  // the answer of a question: an option's text, or the own answer (always for a question without options); '' = not answered.
  // a: { pick: index | 'own', own: text }. A bare yes/no card's question is answered by its first button (C.bareAnswer)
  function answerOfQ(C, q, a, dec) {
    a = a || {};
    var own = String(a.own || '').replace(/\s+/g, ' ').trim();
    if (a.pick === 'own' || !(q.options || []).length) return own || C.bareAnswer(q, dec);
    return typeof a.pick === 'number' && q.options[a.pick] != null ? q.options[a.pick] : C.bareAnswer(q, dec);
  }
  // input: { answers: [{ pick, own }] per question, free: text, decline: { reason } | null, value: 1 | 0 | null (a two-answer card's button) }
  // -> { approve: version | null, body: new body_md | null, fields: { details, status } | null } or { error }
  function answerPlan(r, input, C, who, nowIso) {
    var m = answerModel(r, C, who);
    if (m.mode !== 'form') return { error: m.mode === 'answered' ? 'already answered' : m.why };
    var t = cardTask(r), inp = input || {}, qs = m.questions, own = qs.slice(0, m.own), decl = inp.decline || null;
    var got = qs.map(function (q, i) { return answerOfQ(C, q, (inp.answers || [])[i], m.dec); });
    // the stored button is the picked option's (core answerValue); on a two-way card an own answer and a decline are text alone, never A or B
    var value = !m.dec ? null : decl ? (m.two ? null : 0) : inp.value === 0 ? 0 : C.answerValue(t, own, got.slice(0, own.length));
    var tooLong = C.answerTooLong(decl ? [decl.reason] : m.free ? [inp.free] : got);
    if (tooLong) return { error: tooLong };
    var pa = m.planQ ? C.planAnswer(qs[qs.length - 1], got[qs.length - 1]) : null, text = '';
    var optApprove = !!m.planOpt && got[m.planOpt.qi] === qs[m.planOpt.qi].options[m.planOpt.oi];   // the card's own option approves the plan
    if (decl) text = own.length || m.free ? C.decisionAnswerText(own, [], { reason: decl.reason }) : '';
    else if (m.free) text = m.check && value === 1 ? '' : String(inp.free || '').trim();   // a check: text with no button counts as Needs changes, so Accept writes none
    else {
      if (got.some(function (x) { return !x; })) return { error: qs.length > 1 ? 'Answer every question first.' : 'Pick an answer first.' };
      text = C.decisionAnswerText(own, got.slice(0, own.length));
      if (pa && pa.line) text = (text ? text + '\n' : '') + pa.line;
    }
    if (m.free && !m.dec && !decl && !text) return { error: 'Write your answer first.' };
    var body = text ? C.setAnswer(t.notes, text) : null;
    var fields = value !== null ? C.answerDecision(t, value, who && who.handle, nowIso) : null;
    if (value !== null && !fields) return { error: 'This card cannot take an answer any more: open it on the board.' };
    return { approve: !decl && ((pa && pa.approve) || optApprove) ? m.plan : null, body: body !== null && body !== t.notes ? body : null, fields: fields, value: value, text: text };
  }
  // pure: what the send button says for this input
  function labelOf(r, input, C, who) {
    var m = answerModel(r, C, who); if (m.mode !== 'form' || !m.own) return 'Send answer';
    var qs = m.questions.slice(0, m.own);
    return C.sendLabel(cardTask(r), qs, qs.map(function (q, i) { return answerOfQ(C, q, ((input || {}).answers || [])[i], m.dec); }));
  }
  // after approve_plan (db/052): it appends "Approved by <name> · plan v<n> · <time>" to the end of the body, which is inside ## Your answer.
  // The answers go there on the row approve_plan wrote, with that line kept after them (a re-read would see the section filled and drop
  // the answers: bug found in the person's test of #26, 2026-12-19, card #12604). plan: answerPlan's result on the row before the approval
  var APPROVED_LINE = /^Approved by .* · plan v\d+ · /;
  function afterApproval(r2, plan, C, who, nowIso) {
    var t = cardTask(r2), sec = C.answerSection(t.notes), kept = sec ? sec.text.split('\n').filter(function (l) { return APPROVED_LINE.test(l.trim()); }) : [];
    var text = C.withApprovalLines ? C.withApprovalLines(t.notes, plan.text || '') : [plan.text || ''].concat(kept).filter(Boolean).join('\n\n');
    var body = text ? C.setAnswer(t.notes, text) : null;
    var fields = plan.value !== null && plan.value !== undefined ? C.answerDecision(t, plan.value, who && who.handle, nowIso) : null;
    return { approve: plan.approve, body: body !== null && body !== t.notes ? body : null, fields: fields, value: plan.value, text: text };
  }
  // a save that met another answer: the board's sentence (C.answeredMeanwhile), the db/053 refusal, or a plain "changed" line
  function meanwhileText(C, remoteRow, mine, err, names) {
    if (err && err.code === '22023' && /already answered by/i.test(err.message || '')) return 'Answered meanwhile by ' + String(err.message).replace(/^.*already answered by\s*/i, '').replace(/\.?$/, '.');
    var s = remoteRow && mine ? C.answeredMeanwhile(cardTask(remoteRow), { details: mine.details }, names) : null;
    if (s) return s;
    var rm = remoteRow ? answerModel(remoteRow, C, null) : null;
    if (rm && rm.mode === 'answered') return 'Answered meanwhile: ' + rm.text;
    return 'The card changed meanwhile: read it again (reload) or open it on the board.';
  }

  // ---------- the browser side ----------
  if (typeof window === 'undefined' || !window.document) { if (typeof module === 'object') module.exports = { afterApproval: afterApproval, cardTask: cardTask, answerModel: answerModel, answerOfQ: answerOfQ, answerPlan: answerPlan, labelOf: labelOf, meanwhileText: meanwhileText, WITHHELD: WITHHELD, SILENT_MS: SILENT_MS, clockOffset: clockOffset, partsAtHead: partsAtHead, freshness: freshness, hhmm: hhmm, lastSeen: lastSeen, deviceOffline: deviceOffline, runRow: runRow, runRows: runRows, pickRun: pickRun, runHash: runHash, commandArgs: commandArgs, OFFLINE_MS: OFFLINE_MS, resultRows: resultRows, dayWindow: dayWindow, merge: merge, mergeFeed: mergeFeed, sessionLists: sessionLists, limitScopes: limitScopes, verdict: verdict, configAnswer: configAnswer, limitsFromRow: limitsFromRow, rowAfterSave: rowAfterSave, UI_APP: UI_APP, UI_KEYS: UI_KEYS, mirrorPlan: mirrorPlan }; return; }
  var W = window, CFG = null, session = null, me = null, device = null, devices = {}, heads = [], roles = {}, lastLimits = null, sessionList = {}, headAt = {};
  var offsetMs = 0, offsetAt = 0, readAt = null, DEV_COLS = 'device,label,owner_id,beat_at,state,controls', DEV_COLS_W3 = DEV_COLS + ',last_push_at,last_push_error,code', devCols = DEV_COLS_W3;
  var dbNow = function () { return Date.now() + offsetMs; };   // W3-2: the database's clock
  // W3-2: the offset from rpc/harness_now, at the start and then once a minute; a database without it keeps this browser's clock
  function syncClock() {
    if (offsetAt && Date.now() - offsetAt < 60000) return Promise.resolve();
    var sent = Date.now(); offsetAt = sent;
    return rpc('harness_now', {}).then(function (t) { var o = clockOffset(typeof t === 'string' ? t : t && t.now, sent, Date.now()); if (o != null) offsetMs = o; }).catch(function () {});
  }
  var store = function (s) { try { return s(); } catch (e) { return null; } };
  var ls = { get: function (k) { return store(function () { return localStorage.getItem(k); }); }, set: function (k, v) { store(function () { localStorage.setItem(k, v); }); } };
  var ss = { get: function (k) { return store(function () { return sessionStorage.getItem(k); }); }, set: function (k, v) { store(function () { sessionStorage.setItem(k, v); }); }, del: function (k) { store(function () { sessionStorage.removeItem(k); }); } };
  var bc = store(function () { return new BroadcastChannel('td.auth'); });
  var hosted = /^https:/.test(location.origin) && !/^https:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(location.origin);

  function loadConfig() {
    if (W.TD_CONFIG) return Promise.resolve(W.TD_CONFIG);
    return new Promise(function (resolve, reject) {
      var sc = document.createElement('script');
      sc.src = '/config/tasksdashboard.config.js';
      sc.onload = function () { W.TD_CONFIG ? resolve(W.TD_CONFIG) : reject(new Error('the app config has no values')); };
      sc.onerror = function () { reject(new Error('the app config could not be loaded')); };
      document.head.appendChild(sc);
    });
  }
  function readRefresh() {
    var hand = ss.get(HANDOVER_KEY);
    if (hand) {   // back from /signin: its session becomes this origin's td.auth, as the board does
      ss.del(HANDOVER_KEY);
      try { var h = JSON.parse(hand); if (h && h.refresh_token) { var t = { refresh_token: h.refresh_token, uid: null }; (ls.get(STAY_KEY) === '0' ? ss : ls).set(AUTH_KEY, JSON.stringify(t)); return { kind: ls.get(STAY_KEY) === '0' ? 'session' : 'local', token: h.refresh_token }; } } catch (e) {}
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

  function rest(path, opt, retried) {
    opt = opt || {};
    return refresh(false).then(function (s) {
      if (!s) throw new Error('not signed in');
      var hd = { apikey: CFG.publishableKey, Authorization: 'Bearer ' + s.access_token, 'Content-Type': 'application/json', 'x-homeos-via': 'app:harness' };
      if (opt.prefer) hd.Prefer = opt.prefer;
      return fetch(CFG.supabaseUrl + '/rest/v1/' + path, { method: opt.method || 'GET', headers: hd,
        body: opt.body === undefined ? undefined : JSON.stringify(opt.body) });
    }).then(function (r) {
      if (r.status === 401 && !retried) return refresh(true).then(function () { return rest(path, opt, true); });
      return r.text().then(function (t) { var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { j = t; } if (!r.ok) { var err = new Error((j && j.message) || ('HTTP ' + r.status)); err.code = j && j.code; err.status = r.status; throw err; } return j; });
    });
  }
  var rpc = function (name, args) { return rest('rpc/' + name, { method: 'POST', body: args }); };
  var q = encodeURIComponent;

  function loadDevices() {
    syncClock();
    return rest('harness_devices?select=' + devCols).catch(function (e) {   // W3-2 columns missing (a database before db/050): the db/031 ones
      if (devCols === DEV_COLS || !(e.code === '42703' || e.code === '42501' || e.status === 400 || e.status === 403)) throw e;
      devCols = DEV_COLS; return rest('harness_devices?select=' + devCols);
    }).then(function (rows) { devices = {}; (rows || []).forEach(function (d) { devices[d.device] = d; }); readAt = dbNow(); });
  }
  function loadHeads() {
    return rest('harness_heads?select=device,run_ts,seq,live,head,updated_at&order=run_ts.desc').then(function (rows) { heads = rows || []; readAt = dbNow(); });
  }
  // #207: the opened run's device, chosen once when the page loads (the address, else the newest live run of an online device); the
  // address then names both, so harness.js opens that time and every read and button goes to that device
  function openRun() {
    var rm = /[#&]run=([0-9a-z_-]+)/i.exec(location.hash), dm = /[#&]device=([A-Za-z0-9_-]{1,40})/.exec(location.hash);
    var r = pickRun(heads, devices, { ts: rm ? rm[1] : null, device: dm ? dm[1] : null }, dbNow());
    device = r ? r.device : null;
    if (r && (!rm || rm[1] !== r.ts || !dm || dm[1] !== r.device)) {
      var keep = location.hash.replace(/^#/, '').split('&').filter(function (p) { return p && !/^(run|device)=/.test(p); });
      var h = runHash(r.ts, r.device) + (keep.length ? '&' + keep.join('&') : '');
      try { history.replaceState(null, '', h); } catch (e) { location.hash = h; }
    }
  }
  var myHeads = function () { return heads.filter(function (h) { return h.device === device; }); };
  var offlineNow = function () { return deviceOffline(devices[device], myHeads(), dbNow()); };
  var headOf = function (ts) { return myHeads().filter(function (h) { return h.run_ts === ts; })[0] || null; };

  var ready = loadConfig().then(function (c) { CFG = c; return refresh(false); }).then(function (s) {
    if (!s) {
      if (hosted) { location.replace('/signin?next=/harness/'); return new Promise(function () {}); }
      throw new Error('not signed in. Sign in on the board (/board/) in this browser, then reload this page');
    }
    me = s.user && s.user.id;
    return Promise.all([syncClock(), loadDevices(), loadHeads(), rest('list_members?select=list_id,role&profile_id=eq.' + q(me)).then(function (r) { roles = {}; (r || []).forEach(function (m) { roles[m.list_id] = m.role; }); }).catch(function () { roles = {}; })]).then(openRun);
  });

  // the page's settings: every write of a UI key to localStorage (harness.js, config.js) is sent by key; the row read once at start
  var uiPending = {}, uiRemove = {}, uiTimer = 0, uiApplying = false;
  function uiFlush() {
    uiTimer = 0;
    var patch = uiPending, remove = Object.keys(uiRemove); uiPending = {}; uiRemove = {};
    if (!Object.keys(patch).length && !remove.length) return;
    ready.then(function () { return rpc('merge_preferences', { p_app: UI_APP, p_patch: patch, p_remove: remove }); }).catch(function () { /* offline or before db/054: the cache keeps it */ });
  }
  function uiQueue(k, v) {
    if (uiApplying || UI_KEYS.indexOf(k) < 0) return;
    if (v === null) { delete uiPending[k]; uiRemove[k] = 1; } else { uiPending[k] = v; delete uiRemove[k]; }
    clearTimeout(uiTimer); uiTimer = setTimeout(uiFlush, 1000);
  }
  store(function () {
    var P = W.Storage && W.Storage.prototype, set0 = P.setItem, del0 = P.removeItem;
    P.setItem = function (k, v) { var r = set0.apply(this, arguments); if (this === W.localStorage) uiQueue(String(k), String(v)); return r; };
    P.removeItem = function (k) { var r = del0.apply(this, arguments); if (this === W.localStorage) uiQueue(String(k), null); return r; };
  });
  // the row wins: its values go into the cache and, when harness.js already started, into the open page
  function uiApply(set) {
    uiApplying = true;
    try { Object.keys(set).forEach(function (k) { ls.set(k, set[k]); }); } finally { uiApplying = false; }
    store(function () {
      if (!W.ZM) return;   // harness.js has not started: it reads the cache itself
      if ('eisenhower-harness-view' in set && typeof W.setView === 'function') W.setView(set['eisenhower-harness-view'] === 'classic' ? 'classic' : 'modern');
      if ((('eisenhower-harness-prefs-modern' in set) || ('eisenhower-harness-prefs-classic' in set)) && typeof W.loadP === 'function') { W.PR = W.loadP(W.VIEW); if (typeof W.applyLayout === 'function') W.applyLayout(); if (typeof W.syncDocks === 'function') W.syncDocks(true); }
      if ('eis-zoom' in set && typeof W.zoomUser === 'function') W.zoomUser(+set['eis-zoom'] || 1);
    });
  }
  ready.then(function () { return rest('preferences?select=prefs&profile_id=eq.' + q(me) + '&app=eq.' + UI_APP); }).then(function (rows) {
    var local = {}; UI_KEYS.forEach(function (k) { var v = ls.get(k); if (v !== null) local[k] = v; });
    var plan = mirrorPlan(local, rows && rows[0] ? rows[0].prefs : null);
    if (Object.keys(plan.setLocal).length) uiApply(plan.setLocal);
    Object.keys(plan.push).forEach(function (k) { uiPending[k] = plan.push[k]; });
    if (Object.keys(plan.push).length) uiFlush();
  }).catch(function () { /* signed out or offline: the cache only */ });

  function household(ts, field) {
    return rest('harness_parts?select=v:body->' + field + '&device=eq.' + q(device) + '&run_ts=eq.' + q(ts) + '&part=eq.household').then(function (r) { return r && r[0] ? r[0].v : null; });
  }
  // HomeOS W4-10: dev reads another PC's run (Both PCs); the opened run's device by default
  function readRun(ts, again, dev) {
    dev = dev || device;
    var mine = dev === device, hsOf = function () { return heads.filter(function (h) { return h.device === dev; }); }, offNow = function () { return deviceOffline(devices[dev], hsOf(), dbNow()); };
    return rest('harness_parts?select=part,list_id,seq,body&device=eq.' + q(dev) + '&run_ts=eq.' + q(ts) + '&part=not.like.' + q('feed:*')).then(function (rows) {
      var h = hsOf().filter(function (x) { return x.run_ts === ts; })[0] || null, at = partsAtHead(rows, h);
      if (at.newer && !again) return loadHeads().then(function () { return readRun(ts, true, dev); });   // W3-2: a push came in between: its head first
      rows = at.rows;
      var want = h && h.head && Array.isArray(h.head.parts) ? h.head.parts : null, parts = {};
      rows = (rows || []).filter(function (r) { return !want || want.indexOf(r.part) >= 0; });   // C3: only the parts the head names
      rows.forEach(function (r) { parts[r.part] = r.body; });
      Object.assign(sessionList, sessionLists(rows));
      var m = merge(parts);
      if (m.limits_view && mine) lastLimits = m.limits_view;
      delete m.budget; delete m.limits_view; delete m.config;   // config: GET /api/config reads it on its own
      m.ts = m.ts || ts; m.at = h && h.head ? h.head.at || null : null; if (mine) headAt[ts] = h ? h.seq : null;
      var hr = (h && h.head && h.head.run) || {};
      if (!m.day_report && !hr.stopped && (offNow() || hr.unclosed)) {   // T7: not closed and nobody publishing: never Live
        m.live = false; m.unclosed = true; m.offline = offNow();
        (m.sessions || []).forEach(function (x) { if (x && (x.state === 'running' || x.state === 'starting')) x.state = 'lost'; });
      }
      if (!rows.length) throw new Error('no data of this run on the web yet');
      return m;
    });
  }
  function readFeed(ts, name, after) {
    return rest('harness_parts?select=part,body&device=eq.' + q(device) + '&run_ts=eq.' + q(ts) + '&part=like.' + q('feed:' + name + ':*')).then(function (rows) {
      var f = mergeFeed(name, (rows || []).map(function (r) { return r.body; }));
      if (after >= 0) f.entries = f.entries.filter(function (e) { return e.i > after; });
      return f;
    });
  }
  function getJson(u) {
    return ready.then(function () {
      var m;
      if (u === '/api/runs') return Promise.all([loadHeads(), loadDevices()]).then(function () { return runRows(heads, devices, dbNow()); });
      if (u === '/api/budget') { var n = myHeads()[0]; return n ? household(n.run_ts, 'budget').then(function (b) { return b || {}; }) : Promise.resolve({}); }
      if (u === '/api/limits') return webConfig().then(function (c) { return c.limits; });
      if ((m = /^\/api\/runs\/([0-9a-z_-]+)\/feed\/([a-z0-9_-]+)(?:\?after=(-?\d+))?$/.exec(u))) return readFeed(m[1], m[2], m[3] ? Number(m[3]) : -1);
      if ((m = /^\/api\/runs\/([0-9a-z_-]+)$/.exec(u))) return readRun(m[1]);
      if (u === '/api/config' || u === '/api/config?fresh=1') return webConfig();
      throw new Error('not on the web: ' + u);
    });
  }

  // db/041: the person's own row, the board read now, and what a PC last published; no PC or run head needed
  var LCOLS = 'id,slug,name,owner_id,autonomy,e2e_self,notify_telegram,project_dir,brief_decisions,brief_naming,brief_instruction,brief_concept';
  var readRow = function () { return rpc('harness_prefs_read', {}); };
  function myDevice() {
    if (device) return device;
    var own = Object.keys(devices).filter(function (k) { return devices[k].owner_id === me; });
    return own[0] || null;
  }
  function webConfig() {
    return ready.then(function () {
    var f = { device: myDevice(), at: new Date().toISOString() }, label = (devices[f.device] || {}).label || f.device || 'the PC';
    return Promise.all([
      rest('harness_configs?select=device,config,published_at&order=published_at.desc').catch(function () { return []; }),
      readRow().catch(function () { return null; }),
      rest('lists?select=' + LCOLS + '&archived_at=is.null&order=name').catch(function (e) { f.error = friendly(e); return null; }),
      rpc('budget_status', { p_list: null }).catch(function () { return null; })
    ]).then(function (x) {
      var pubs = x[0] || [], pub = pubs.filter(function (p) { return p.device === f.device; })[0] || pubs[0] || null;
      f.row = x[1];
      f.lists = x[2] ? x[2].map(function (l) { return { id: l.id, slug: l.slug, name: l.name, owner_id: l.owner_id, mode: l.autonomy || 'guided', intake: { e2e_self: l.e2e_self, notify_telegram: l.notify_telegram }, project_dir: l.project_dir || null,
        brief_texts: { decisions: l.brief_decisions || '', naming: l.brief_naming || '', instruction: l.brief_instruction || '', concept: l.brief_concept || '' } }; }) : null;
      var overall = x[3];
      var per = overall && f.lists ? Promise.all(f.lists.map(function (l) { return rpc('budget_status', { p_list: l.id }).catch(function () { return []; }); })) : Promise.resolve([]);
      return per.then(function (lists) {
        if (overall) {
          var rows = overall.filter(function (r) { return r.scope === 'overall'; }).slice();
          lists.forEach(function (rs, i) { (rs || []).filter(function (r) { return r.list_id === f.lists[i].id; }).forEach(function (r) { rows.push(Object.assign({}, r, { slug: f.lists[i].slug })); }); });
          f.budgets = rows;
        }
        var a = configAnswer(pub, f, label); lastLimits = a.limits; return a;
      });
    });
    });
  }

  function idem() { var a = new Uint8Array(12); (W.crypto || {}).getRandomValues ? W.crypto.getRandomValues(a) : a.forEach(function (_, i) { a[i] = Math.random() * 256; }); return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); }
  function friendly(e) {
    if (e.code === '28000') return 'Sign in again: a note or a limits change needs a sign-in from the last 15 minutes. Sign out and in on the board, then press again.';
    return String(e.message || e);
  }
  function request(args) {
    return rpc('harness_request', commandArgs(device, args, idem())).then(function (c) {
      var until = Date.now() + WAIT_MS;
      var look = function () {
        return rest('harness_commands?select=state,result&id=eq.' + q(c.id)).then(function (r) {
          var x = (r && r[0]) || c;
          if (x.state === 'pending' || x.state === 'taken') { if (Date.now() > until) return { state: 'expired', result: 'no answer from the PC' }; return new Promise(function (ok) { setTimeout(ok, 2000); }).then(look); }
          return x;
        });
      };
      return look();
    });
  }
  function postJson(u, body) {
    return ready.then(function () {
      var label = (devices[device] || {}).label || device;
      if (u === '/api/action') {
        return request({ p_run_ts: body.run, p_action: body.action, p_name: body.name, p_note: body.note || null, p_expect_state: body.expect_state || null }).then(function (x) {
          return x.state === 'done' ? { ok: true, status: 200, json: { queued: label + ': ' + (x.result || 'done') + '.' } } : { ok: false, status: 409, json: { error: x.state + (x.result ? ': ' + x.result : '') } };
        }, function (e) { return { ok: false, status: 400, json: { error: friendly(e) } }; });
      }
      if (u === '/api/limits') {
        var write = function (again) {
          return readRow().then(function (row) {
            return rpc('harness_prefs_write', { p_prefs: rowAfterSave(row && row.prefs, body, myDevice()), p_expected: row ? row.version : null });
          }).catch(function (e) { if (!again && (e.status === 409 || e.code === 'PT409')) return write(true); throw e; });
        };
        return write(false).then(function () { return getJson('/api/limits'); }).then(function (v) { return { ok: true, status: 200, json: v }; },
          function (e) { return { ok: false, status: e.status || 400, json: { error: 'not saved', errors: [friendly(e)] } }; });
      }
      return { ok: false, status: 404, json: { error: 'not on the web' } };
    });
  }

  function events(ts, h) {
    var lastSeq = null, lastList = null, lastDev = null, timer = 0;
    var tick = function () {
      ready.then(function () { return Promise.all([loadHeads(), loadDevices()]); }).then(function () {
        var head = headOf(ts), d = devices[device];
        var list = heads.map(function (x) { return x.device + '/' + x.run_ts + (x.live ? '*' : ''); }).join(',');
        if (lastList !== null && list !== lastList) h.runs();
        lastList = list;
        if (head && lastSeq !== null && head.seq !== lastSeq) h.change();
        if (head) lastSeq = head.seq;
        var now = dbNow(), silent = !d || !d.beat_at || now - Date.parse(d.beat_at) > SILENT_MS || d.state !== 'running';
        var devSig = silent + '|' + !!(d && d.controls);   // the PC fell silent, came back or switched its controls: render the buttons again
        if (lastDev !== null && devSig !== lastDev) h.change();
        lastDev = devSig;
        var fresh = freshness(d, head, now);
        if (silent) h.error('No data from ' + (d ? d.label : 'the PC') + (d && d.beat_at ? ' for ' + Math.round((now - Date.parse(d.beat_at)) / 60000) + ' min' : '') + (offlineNow() ? ': device offline, its open runs are not closed' : '') + '. Buttons work again once the PC publishes (harness-web.js serve there).' + (fresh ? ' ' + fresh : ''));
        else if (fresh) h.error(fresh);
        else h.open();
        if (!document.hidden) rpc('harness_view', { p_device: device }).catch(function () {});
      }).catch(function (e) { h.error('The web copy cannot be read: ' + friendly(e) + (readAt != null ? ". The page's data is from " + hhmm(readAt) + '.' : '')); if (lastDev !== null && readAt != null && dbNow() - readAt > SILENT_MS) h.change(); }).then(function () {
        timer = setTimeout(tick, document.hidden ? POLL_HIDDEN_MS : POLL_MS);
      });
    };
    document.addEventListener('visibilitychange', function () { if (!document.hidden) { clearTimeout(timer); tick(); } });
    tick();
  }

  function can(action, s, extra) {
    if (action === 'limits') return me ? { ok: true } : { ok: false, why: 'sign in on the board' };   // db/041: the reader's own row
    var why = verdict({ device: devices[device] || null, me: me, roles: roles, sessionList: sessionList, limits: lastLimits, now: dbNow(), readAt: readAt }, action, s, extra);
    return why ? { ok: false, why: why } : { ok: true };
  }

  // what the buttons depend on besides the session (the PC's beat, its controls switch): harness.js renders the open panel again when it changes
  function stamp() { var d = devices[device], now = dbNow(); return d ? [!d.beat_at || now - Date.parse(d.beat_at) > SILENT_MS || d.state !== 'running', !!d.controls, me, readAt != null && now - readAt > SILENT_MS].join('|') : ''; }

  // HomeOS harness v2 T6: ai.result of the day's closed tasks and of one task, read with the reader's own sign-in (RLS: only lists they see),
  // so the Day report shows both devices' work. ITEM_RESULT names the columns; result is ai->result.
  var ITEM_RESULT = 'id,num,title,list_id,status,completed_at,result:ai->result,acceptance:ai->acceptance,card:ai->check->>card_body,check_at:ai->check->>at';
  function listNames() { return rest('lists?select=id,name'); }
  function results(o) {
    var w = dayWindow(o && o.day);
    if (!w) return Promise.resolve([]);
    return ready.then(function () {
      return Promise.all([rest('items?select=' + ITEM_RESULT + '&status=eq.done&category=eq.task&deleted_at=is.null&completed_at=gte.' + q(w.since) + '&completed_at=lt.' + q(w.until) + '&order=completed_at.asc&limit=300'), listNames(),
        // a Do that finished this day under the old check-card path (before v2): its check card body is its result
        rest('items?select=' + ITEM_RESULT + '&category=eq.task&deleted_at=is.null&ai->check->>at=gte.' + q(w.since) + '&ai->check->>at=lt.' + q(w.until) + '&limit=300')]);
    }).then(function (x) { var seen = {}, all = (x[0] || []).concat(x[2] || []).filter(function (it) { if (!it || seen[it.id]) return false; seen[it.id] = 1; return true; }); return resultRows(all, x[1]); });
  }
  function taskResult(id) {
    if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return Promise.resolve(null);
    return ready.then(function () { return Promise.all([rest('items?select=' + ITEM_RESULT + '&id=eq.' + q(id) + '&deleted_at=is.null'), listNames()]); })
      .then(function (x) { var it = (x[0] || [])[0]; if (!it) return null; var name = ((x[1] || []).filter(function (l) { return l.id === it.list_id; })[0] || {}).name || '?'; return { id: it.id, ref: name + ' #' + it.num, title: it.title || '', closed_at: it.completed_at || null, result: it.result || null, acceptance: it.acceptance || null, card: it.card || null, status: it.status || null }; });
  }

  // HomeOS W4-6: the open Delegate cards for "Waiting for you", read from the board with the reader's own sign-in (RLS: only lists they see),
  // so a card raised on a PC that is silent now still shows. { loaded, rows: [{ id, gid, num, title, list_id, list_slug, list_name, status,
  // delegate: ai->delegate, decision: details->decision, body_md }], error }. A database before db/046 has no gid: read again without it.
  // #26: version, details and ai->approval too, so the card can be answered here with the board's rules (answerModel)
  var CARD_COLS = 'id,gid,num,title,list_id,status,quadrant,version,body_md,details,delegate:ai->delegate,approval:ai->approval,check:ai->check,decision:details->decision,check_body:ai->check->>card_body';
  // #26 follow-up (Maksym 2026-12-20, "the numbers do not match"): the same set as the board's Delegate quadrant: open Delegate cards, open
  // check cards (details.decision kind check, not answered: "waits for your check") and any other open task stored in quadrant C
  var OPEN = '&deleted_at=is.null&status=not.in.(done,cancelled)&order=updated_at.desc';
  function cardRows(cols) {
    return Promise.all([
      rest('items?select=' + cols + '&ai->delegate->>card=eq.true&ai->delegate->>returned_at=is.null' + OPEN + '&limit=100'),
      rest('items?select=' + cols + '&details->decision->>kind=eq.check&details->decision->>answer=is.null' + OPEN + '&limit=100'),
      rest('items?select=' + cols + '&quadrant=eq.C' + OPEN + '&limit=200')
    ]).then(function (x) { var seen = {}; return [].concat(x[0] || [], x[1] || [], x[2] || []).filter(function (r) { if (!r || seen[r.id]) return false; seen[r.id] = 1; return true; }); });
  }
  function cards() {
    return ready.then(function () {
      return Promise.all([cardRows(CARD_COLS).catch(function (e) { if (e.code === '42703') return cardRows(CARD_COLS.replace('gid,', '')); throw e; }), rest('lists?select=id,slug,name')]);
    }).then(function (x) {
      var by = {};
      (x[1] || []).forEach(function (l) { by[l.id] = l; });
      return { loaded: true, rows: (x[0] || []).map(function (r) { var l = by[r.list_id] || {}; return Object.assign({}, r, { list_slug: l.slug || null, list_name: l.name || null }); }) };
    }, function (e) { return { loaded: false, rows: [], error: friendly(e) }; });
  }

  // #26: answer a Delegate card from this page, through the board's write: the row read again (one answer wins: a card answered meanwhile
  // is not written), approve_plan first when the plan question says Approve (db/052), then one versioned PATCH of body_md and details/status
  // (the board's edit(); db/053 refuses a different second answer with 22023). -> { ok, text, meanwhile }
  var who = null, names = null;
  function whoAmI() {
    if (who) return Promise.resolve(who);
    return rest('profiles?select=id,handle,display_name,is_household').then(function (rows) {
      names = {}; (rows || []).forEach(function (p) { if (p && p.handle) names[p.handle] = p.display_name || p.handle; });
      var mine = (rows || []).filter(function (p) { return p.id === me; })[0] || {};
      who = { handle: mine.handle || null, is_household: !!mine.is_household }; return who;
    }, function () { who = { handle: null, is_household: false }; return who; });
  }
  var ANSWER_COLS = 'id,gid,num,title,list_id,status,version,body_md,details,delegate:ai->delegate,approval:ai->approval';
  function readCard(id) { return rest('items?select=' + ANSWER_COLS + '&id=eq.' + q(id)).then(function (x) { return (x || [])[0] || null; }); }
  function answer(row, input) {
    var C = W.TDCore, plan = null, fresh = null;
    if (!C || !row || !/^[0-9a-f-]{36}$/i.test(String(row.id || ''))) return Promise.resolve({ ok: false, text: 'This card cannot be answered here: open it on the board.' });
    return ready.then(whoAmI).then(function () { return readCard(row.id); }).then(function (r) {
      fresh = r;
      if (!r) return { ok: false, text: 'The card is gone or no longer yours to answer.' };
      plan = answerPlan(r, input, C, who, new Date(dbNow()).toISOString());
      if (plan.error) return plan.error === 'already answered' ? { ok: false, meanwhile: true, text: meanwhileText(C, r, null, null, names) } : { ok: false, text: plan.error };
      var first = plan.approve ? rpc('approve_plan', { p_id: r.id, p_version: r.version }).then(function () { return readCard(r.id); }) : Promise.resolve(r);
      return first.then(function (r2) {
        if (!r2) return { ok: false, text: 'The card is gone.' };
        if (plan.approve) { fresh = r2; plan = afterApproval(r2, plan, C, who, new Date(dbNow()).toISOString()); }
        if (!plan.body && !plan.fields) return { ok: true, text: plan.approve ? 'Plan v' + plan.approve + ' approved. A Do session may start it.' : 'Nothing to send.' };
        var patch = {};
        if (plan.body) patch.body_md = plan.body;
        if (plan.fields) { patch.details = plan.fields.details; if (plan.fields.status) patch.status = plan.fields.status; }
        return rest('items?id=eq.' + q(r2.id) + '&version=eq.' + q(r2.version), { method: 'PATCH', body: patch, prefer: 'return=representation' }).then(function (rows) {
          if (rows && rows.length === 1) return { ok: true, text: (plan.approve ? 'Plan v' + plan.approve + ' approved. ' : '') + (plan.fields && plan.fields.status === 'done' ? 'Answered. The card is closed; the task moves on at the next check.' : 'Answered. The task goes on once your answer is read.') };
          return readCard(r2.id).then(function (r3) { return { ok: false, meanwhile: true, text: meanwhileText(C, r3, plan.fields, null, names) }; });
        }, function (e) {
          if (e.code === '22023' && /already answered/i.test(e.message || '')) return { ok: false, meanwhile: true, text: meanwhileText(C, null, null, e, names) };
          throw e;
        });
      });
    }).catch(function (e) {
      var C2 = W.TDCore;
      if (plan && plan.approve && C2 && C2.approvePlanError && (e.code === 'PT409' || e.code === '40001' || e.code === '42501' || e.code === '22023')) return { ok: false, text: C2.approvePlanError({ code: e.code, message: e.message }) };
      return { ok: false, text: 'Not sent: ' + friendly(e) + '. Your answer is kept.' };
    });
  }
  // whether Send answer is on: '' when the answer is complete, else the hint (sync: answerView has read who first)
  // the text of the send button: the option it sends on a two-way card (core sendLabel)
  function answerLabel(row, input) { return labelOf(row, input, W.TDCore, who); }
  function answerCheck(row, input) { var p = answerPlan(row, input, W.TDCore, who, new Date(dbNow()).toISOString()); return p.error || ''; }
  // HomeOS #26 follow-up (Maksym, 2026-12-20): "Waiting for you" shows only cards of the lists switched on in Configurations (Per list,
  // On). Read fresh on every call, never cached: lists and their On box change. -> { on: [slug], off: [slug], label } (limitsFromRow)
  function listsOn() {
    return ready.then(function () { return Promise.all([readRow(), rest('lists?select=id,slug,name&archived_at=is.null')]); }).then(function (x) {
      var v = limitsFromRow(x[0], x[1] || [], null), d = myDevice();
      return { on: v.rows.filter(function (r) { return r.enabled; }).map(function (r) { return r.slug; }), off: v.rows.filter(function (r) { return !r.enabled; }).map(function (r) { return r.slug; }), label: (devices[d] || {}).label || d || null };
    });
  }
  // #26 follow-up: whether the person still owes this card's newest answer (core personWaits, the board's label rule); true without TDCore
  function waits(row) { var C = W.TDCore; return !C || !C.personWaits ? true : !!C.personWaits(cardTask(row)); }
  function answerView(row) { return ready.then(whoAmI).then(function () { return answerModel(row, W.TDCore, who); }); }

  // rpc and ready: the Configurations page (config.js) writes Autonomy, intake and budgets with this origin's sign-in through them
  // #207 opened(): the run this page shows, { device, label } (header, Runs mark, Configurations heading)
  // HomeOS W4-10: every PC side by side: its row, its newest run and that run's model (read with the reader's own sign-in, so each list part
  // is what this reader may see). [{ device, label, beat_at, silent, offline, opened, ts, model, error }], the opened run's PC first.
  function devicesView() {
    return ready.then(function () { return Promise.all([loadHeads(), loadDevices()]); }).then(function () {
      var now = dbNow(), ids = Object.keys(devices);
      heads.forEach(function (h) { if (ids.indexOf(h.device) < 0) ids.push(h.device); });
      ids.sort(function (a, b) { return a === device ? -1 : b === device ? 1 : a.localeCompare(b); });
      return Promise.all(ids.map(function (id) {
        var hs = heads.filter(function (h) { return h.device === id; }).sort(byNewest), h = hs[0] || null, d = devices[id] || null;
        var v = { device: id, label: (d || {}).label || id, beat_at: d ? d.beat_at : null, silent: !d || !d.beat_at || now - Date.parse(d.beat_at) > SILENT_MS || d.state !== 'running',
          offline: deviceOffline(d, hs, now), opened: id === device, ts: h ? h.run_ts : null, model: null };
        if (!h) return v;
        return readRun(h.run_ts, false, id).then(function (m) { v.model = m; return v; }, function (e) { v.error = friendly(e); return v; });
      }));
    });
  }
  // HomeOS W4-8a: what the health sentence needs of the opened run's PC, on the database's clock
  function fresh() {
    var d = devices[device], h = myHeads()[0];
    if (!d) return null;
    var at = NaN; [d.last_push_at, h && h.updated_at].forEach(function (x) { var t = Date.parse(x); if (!isNaN(t) && (isNaN(at) || t > at)) at = t; });
    var m = /^(\S+)\s/.exec(d.last_push_error || ''), now = dbNow();
    return { at: isNaN(at) ? null : at, fail: d.last_push_error || null, fail_at: m ? Date.parse(m[1]) : null, silent: !d.beat_at || now - Date.parse(d.beat_at) > SILENT_MS || d.state !== 'running' };
  }
  function opened() { return device ? { device: device, label: (devices[device] || {}).label || device } : null; }
  W.HarnessTransport = { devicesView: devicesView, cards: cards, answer: answer, answerView: answerView, answerCheck: answerCheck, answerLabel: answerLabel, listsOn: listsOn, waits: waits, fresh: fresh, opened: opened, getJson: getJson, postJson: postJson, events: events, can: can, stamp: stamp, rpc: rpc, ready: ready, results: results, taskResult: taskResult, whoami: function () { return me; } };
})();
