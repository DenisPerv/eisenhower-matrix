// harness/harness-remote.js, the web transport of the Eisenhower Harness page (db/031): the merge of the parts a reader selected, the
// session-to-list index from list parts, the per-scope limits commands and the greyed-control verdicts (decisions 2 and 5). No network.
// HomeOS keeps merge equal to its lib/run-snapshot.js (HomeOS-TasksBoardHarness/test/copies.test.js). Run: node --test "test/*.test.js"
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const R = require(path.join(__dirname, '..', 'harness', 'harness-remote.js'));

const L1 = '11111111-1111-4111-8111-111111111111', L2 = '22222222-2222-4222-8222-222222222222';
const parts = {
  household: { sessions: [{ _i: 0, e: { name: 'master', role: 'master' } }], tasks: [], wakes: null, decisions: ['10:00 x'], board: { items: [{ _i: 1, e: { ref: 'h#1' } }], lists: [] }, mother_decisions: { m0: ['a'] } },
  ['list:' + L1]: { sessions: [{ _i: 1, e: { name: 'do-a-1', list: 'a' } }], board_items: [{ _i: 0, e: { ref: 'a#1' } }], mother_decisions: { 'mother-a': ['b'] } },
  ['list:' + L2]: { sessions: [{ _i: 2, e: { name: 'do-b-1', list: 'b' } }] },
};

test('merge: arrays come back in their original order, a null list array stays null, mother decisions join', () => {
  const m = R.merge(parts);
  assert.deepEqual(m.sessions.map((s) => s.name), ['master', 'do-a-1', 'do-b-1']);
  assert.equal(m.wakes, null);
  assert.deepEqual(m.board.items.map((i) => i.ref), ['a#1', 'h#1']);
  assert.deepEqual(Object.keys(m.mother_decisions).sort(), ['m0', 'mother-a']);
});

test('merge: a guest without the household part gets typed empties and only their list', () => {
  const m = R.merge({ ['list:' + L1]: parts['list:' + L1] });
  assert.deepEqual(m.sessions.map((s) => s.name), ['do-a-1']);
  assert.deepEqual(m.decisions, []);
  assert.deepEqual(m.day.done, []);
  assert.equal(m.board.items.length, 1);
});

test('mergeFeed and sessionLists', () => {
  const f = R.mergeFeed('do-a-1', [{ k: 1, entries: [{ i: 60 }], last_index: 60, dropped: 1 }, { k: 0, entries: [{ i: 1 }] }]);
  assert.deepEqual(f.entries.map((e) => e.i), [1, 60]);
  assert.equal(f.last_index, 60);
  assert.equal(f.dropped, 1);
  assert.deepEqual(R.sessionLists([{ part: 'household', body: parts.household }, { part: 'list:' + L1, body: parts['list:' + L1] }]), { 'do-a-1': L1 });
});

test('limitScopes: one command per changed scope, each with its base hash and list id', () => {
  const view = { defaults: { max_sessions: 2, max_agents_per_session: 2 }, base_hash: { defaults: 'd0', 'list:a': 'a0', 'list:b': 'b0' },
    rows: [{ slug: 'a', list_id: L1, source: 'list', enabled: true, max_sessions: 1, max_agents_per_session: 0 }, { slug: 'b', list_id: L2, source: 'defaults', enabled: true, max_sessions: 2, max_agents_per_session: 2 }] };
  assert.deepEqual(R.limitScopes(view, { defaults: view.defaults, lists: { a: { enabled: true, max_sessions: 1, max_agents_per_session: 0 } } }), []);
  const s = R.limitScopes(view, { defaults: { max_sessions: 3, max_agents_per_session: 2 }, lists: { b: { enabled: false, max_sessions: 1, max_agents_per_session: 0 } } });
  assert.deepEqual(s.map((x) => [x.scope, x.scope_list, x.base_hash]), [['defaults', null, 'd0'], ['list:a', L1, 'a0'], ['list:b', L2, 'b0']]);
  assert.deepEqual(s[1].payload, { slug: 'a', row: null }, 'a list row left out of the form is removed');
  assert.deepEqual(s[2].payload.row, { enabled: false, max_sessions: 1, max_agents_per_session: 0 });
});

test('limitScopes: the Workload machine scope (mothers at once, db/036) is one command with no list', () => {
  const view = { defaults: { max_sessions: 2, max_agents_per_session: 2 }, base_hash: { defaults: 'd0', machine: 'm0' }, rows: [] };
  assert.deepEqual(R.limitScopes(view, { scope: 'machine', payload: { max_mothers: 3 }, base_hash: 'm1' }),
    [{ scope: 'machine', scope_list: null, payload: { machine: { max_mothers: 3 } }, base_hash: 'm1' }]);
  assert.equal(R.limitScopes(view, { scope: 'machine', payload: { max_mothers: 2 }, base_hash: null })[0].base_hash, 'm0', 'falls back to the view hash');
});

test('verdict: Continue in Claude live (W4-7a), Copy allowed; silent, controls off, owners of the list, the PC owner for the master and defaults', () => {
  const now = Date.parse('2026-11-09T12:00:00Z');
  const dev = { label: 'Laptop', owner_id: 'me', beat_at: new Date(now - 30000).toISOString(), state: 'running', controls: true };
  const ctx = { device: dev, me: 'me', roles: { [L1]: 'owner', [L2]: 'editor' }, sessionList: { 'do-a-1': L1, 'do-b-1': L2 }, limits: { rows: [{ slug: 'a', list_id: L1 }, { slug: 'b', list_id: L2 }] }, now };
  assert.equal(R.verdict(ctx, 'claude', { name: 'do-a-1' }), null, 'W4-7a: Continue in Claude is live on the web');
  assert.equal(R.verdict(ctx, 'copy', { name: 'do-a-1' }), null);
  assert.equal(R.verdict(ctx, 'stop', { name: 'do-a-1', list: 'a' }), null);
  assert.match(R.verdict(ctx, 'stop', { name: 'do-b-1', list: 'b' }), /only the owners of b/);
  assert.equal(R.verdict(ctx, 'continue', { name: 'master', role: 'master' }), null);
  assert.match(R.verdict({ ...ctx, me: 'other' }, 'continue', { name: 'master', role: 'master' }), /owner of Laptop/);
  assert.match(R.verdict({ ...ctx, device: { ...dev, beat_at: new Date(now - 4 * 60000).toISOString() } }, 'stop', { name: 'do-a-1' }), /Laptop is silent/);
  assert.match(R.verdict({ ...ctx, device: { ...dev, state: 'offline' } }, 'stop', { name: 'do-a-1' }), /silent/);
  assert.match(R.verdict({ ...ctx, device: { ...dev, controls: false } }, 'stop', { name: 'do-a-1' }), /remote control is off on Laptop/);
  assert.equal(R.verdict(ctx, 'limits', null, { scope: 'list:a' }), null);
  assert.match(R.verdict(ctx, 'limits', null, { scope: 'list:b' }), /owners of this list/);
  assert.equal(R.verdict(ctx, 'limits', null, { scope: 'defaults' }), null);
  assert.equal(R.verdict(ctx, 'limits', null, { scope: 'machine' }), null, 'the PC owner sets mothers at once');
  assert.match(R.verdict({ ...ctx, me: 'other' }, 'limits', null, { scope: 'machine' }), /only the owner of Laptop may change mothers at once/);
  assert.match(R.verdict({ ...ctx, me: 'other', roles: { [L2]: 'owner' } }, 'limits', null, { scope: 'machine' }), /owner of Laptop/, 'a list owner is not the PC owner');
  assert.match(R.verdict({ ...ctx, device: { ...dev, controls: false } }, 'limits', null, { scope: 'machine' }), /remote control is off/);
  assert.match(R.verdict({ ...ctx, me: 'x', roles: {} }, 'limits', null, { scope: 'any' }), /owners of a list/);
  assert.match(R.verdict({ ...ctx, device: null }, 'stop', { name: 'do-a-1' }), /no PC/);
});

test('verdict: Copy is allowed on the web (the command is in the published model); Continue in Claude is live (HomeOS W4-7a)', () => {
  const now = Date.parse('2026-11-09T12:00:00Z');
  const ctx = { device: { label: 'Laptop', owner_id: 'me', beat_at: new Date(now - 30000).toISOString(), state: 'running', controls: true }, me: 'x', roles: {}, sessionList: {}, limits: null, now };
  assert.equal(R.verdict(ctx, 'copy', { name: 'do-a-1' }), null);
  assert.equal(R.verdict({ ...ctx, device: null }, 'copy', { name: 'do-a-1' }), null, 'even with no PC');
  assert.equal(R.verdict(ctx, 'claude', { name: 'do-a-1' }), null, 'the handler on the PC where it ran opens it');
  assert.equal(R.verdict({ ...ctx, device: { ...ctx.device, beat_at: null } }, 'claude', { name: 'do-a-1' }), null, 'a silent publisher does not grey it: no command goes through the database');
});

test('configAnswer (db/041): no waiting state; fresh lists and budgets over the published copy; limits from the own row', () => {
  const pub = { device: 'PC1', published_at: '2026-11-13T10:00:00Z', config: { device: 'MDENYSIUK-PERS', board: { lists: [{ id: 'l1', slug: 'a', mode: 'guided', effective: 'guided', why: [], overrides: 2, owner: 'maksym' }], routing: { base: {} } }, machine: { host: 'h' }, limits: { rows: [{ slug: 'a', live: 1 }] } } };
  const row = { prefs: { defaults: { max_sessions: 1, max_agents_per_session: 1 }, lists: { a: { enabled: false, max_sessions: 2, max_agents_per_session: 0 } }, devices: { PC1: { max_mothers: 3 } } }, version: 4 };
  const fresh = { row, device: 'PC1', lists: [{ id: 'l1', slug: 'a', name: 'A', mode: 'ai_brain', intake: {}, project_dir: null, brief_texts: {} }, { id: 'l2', slug: 'b', name: 'B', mode: 'guided' }], budgets: [{ scope: 'overall', period: 'month', cap_usd: 10 }] };
  const a = R.configAnswer(pub, fresh, 'PC');
  assert.equal(a.web, undefined);
  assert.deepEqual(a.board.lists.map((l) => [l.slug, l.mode, l.effective, l.overrides]), [['a', 'ai_brain', 'ai_brain', 2], ['b', 'guided', 'guided', 0]], 'a mode changed since the publish shows the board\'s value');
  assert.deepEqual(a.board.routing, { base: {} });
  assert.equal(a.board.deploy_targets, undefined);
  assert.equal(a.machine.max_mothers_set, 3);
  assert.deepEqual(a.limits.rows.map((r) => [r.slug, r.enabled, r.max_sessions, r.live, r.source]), [['a', false, 2, 1, 'list'], ['b', true, 1, 0, 'defaults']]);
  const none = R.configAnswer(null, { row: null, lists: [{ id: 'l1', slug: 'a', name: 'A', mode: 'guided' }] }, 'PC');
  assert.equal(none.published_at, null);
  assert.equal(none.board.lists.length, 1, 'no PC published: the lists still show');
  assert.equal(none.limits.state, 'ok');
  assert.deepEqual(none.limits.defaults, { max_sessions: 2, max_agents_per_session: 2 });
});

test('rowAfterSave (db/041): the whole form keeps other lists; mothers at once is per PC', () => {
  const prev = { defaults: { max_sessions: 1, max_agents_per_session: 1 }, lists: { x: { enabled: true, max_sessions: 1, max_agents_per_session: 1 } }, devices: { Laptop: { max_mothers: 1 } } };
  const p = R.rowAfterSave(prev, { defaults: prev.defaults, lists: { a: { enabled: false, max_sessions: 0, max_agents_per_session: 0 } } }, 'PC1');
  assert.deepEqual(Object.keys(p.lists).sort(), ['a', 'x']);
  const m = R.rowAfterSave(prev, { scope: 'machine', payload: { max_mothers: 4 } }, 'PC1');
  assert.deepEqual(m.devices, { Laptop: { max_mothers: 1 }, PC1: { max_mothers: 4 } });
  assert.throws(() => R.rowAfterSave(prev, { scope: 'machine', payload: { max_mothers: 4 } }, null), /no PC/);
  assert.deepEqual(prev.devices, { Laptop: { max_mothers: 1 } }, 'the input is not changed');
});

test('resultRows (HomeOS harness v2): only tasks with a result, oldest close first, the ref from the list name; dayWindow covers a Lisbon day', () => {
  const rows = R.resultRows([
    { id: 'b', num: 2, title: 'Two', list_id: L1, completed_at: '2026-12-07T15:00:00Z', result: { v: 1, kind: 'done', done: 'x' } },
    { id: 'a', num: 1, title: 'One', list_id: L2, completed_at: '2026-12-07T09:00:00Z', result: { v: 1, kind: 'accepted', done: 'y' } },
    { id: 'c', num: 3, title: 'Closed by hand', list_id: L1, completed_at: '2026-12-07T10:00:00Z', result: null },
  ], [{ id: L1, name: 'HomeOS - Games' }, { id: L2, name: 'HomeOS - Tasks' }]);
  assert.deepEqual(rows.map((r) => [r.id, r.ref]), [['a', 'HomeOS - Tasks #1'], ['b', 'HomeOS - Games #2']]);
  assert.deepEqual(R.dayWindow('2026-12-07'), { since: '2026-12-06T23:00:00.000Z', until: '2026-12-08T00:00:00.000Z' });
  assert.equal(R.dayWindow('bad'), null);
});

test('T7: a device silent for more than 30 min is offline; its open runs are not Live, are marked, and are not opened by default', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  const lap = { device: 'lap', label: 'Laptop', beat_at: '2026-11-09T12:00:00Z' }, pc = { device: 'pc', label: 'PC', beat_at: '2026-12-07T09:59:00Z' };
  const hLap = { device: 'lap', run_ts: '2026-11-09--06-00', live: true, updated_at: '2026-11-09T12:00:00Z', head: { run: { ts: '2026-11-09--06-00' } } };
  const hPc = { device: 'pc', run_ts: '2026-12-06--06-00', live: false, updated_at: '2026-12-06T23:50:00Z', head: { run: { ts: '2026-12-06--06-00', day_report: true } } };
  assert.equal(R.deviceOffline(lap, [hLap], now), true);
  assert.equal(R.deviceOffline(pc, [hPc], now), false);
  assert.equal(R.deviceOffline(null, [], now), true, 'never seen = offline');
  assert.equal(R.deviceOffline({ beat_at: '2026-12-07T09:40:00Z' }, [], now), false, '20 min is not offline yet');
  const row = R.runRow(hLap, lap, true);
  assert.equal(row.live, false); assert.equal(row.unclosed, true); assert.equal(row.offline, true); assert.equal(row.device, 'Laptop');
  const closed = R.runRow(hPc, pc, false);
  assert.equal(closed.unclosed, undefined, 'a closed run is just closed');
  assert.equal(R.runRow({ device: 'pc', run_ts: 'x', live: false, head: { run: { unclosed: true } } }, pc, false).unclosed, true, 'the PC marked it not closed');
  const devs = { lap: lap, pc: pc };
  assert.deepEqual(R.pickRun([hLap, hPc], devs, null, now), { ts: hPc.run_ts, device: 'pc' }, 'the live head of an offline device does not win');
  assert.deepEqual(R.pickRun([hLap, hPc], devs, { ts: hLap.run_ts, device: 'lap' }, now), { ts: hLap.run_ts, device: 'lap' }, 'the address still opens it');
});

// #207: the runs of every device in one list; a run is device plus start time
const now7 = Date.parse('2026-12-17T11:00:00Z');
const devs7 = { pc: { device: 'pc', label: 'Max PC', beat_at: '2026-12-17T10:59:00Z' }, lap: { device: 'lap', label: "Anastasiia's laptop", beat_at: '2026-12-17T10:58:00Z' }, old: { device: 'old', label: 'Old PC', beat_at: '2026-11-01T10:00:00Z' } };
const H = (device, run_ts, live, run, upd) => ({ device, run_ts, live, seq: 1, updated_at: upd || '2026-12-17T10:50:00Z', head: { run: Object.assign({ ts: run_ts, sessions: 3, escalations: 0 }, run || {}) } });
const pcLive = H('pc', '2026-12-17--10-51', true), lapOpen = H('lap', '2026-12-17--00-45', false), pcOld = H('pc', '2026-12-16--01-21', false, { day_report: true });
const oldOpen = H('old', '2026-12-17--09-00', true, {}, '2026-11-01T10:00:00Z');

test('#207 runRows: both devices on one day, newest first, each labelled; an offline device keeps its mark', () => {
  const rows = R.runRows([pcOld, lapOpen, oldOpen, pcLive], devs7, now7);
  assert.deepEqual(rows.map((r) => [r.ts, r.device, r.device_id]), [
    ['2026-12-17--10-51', 'Max PC', 'pc'], ['2026-12-17--09-00', 'Old PC', 'old'], ['2026-12-17--00-45', "Anastasiia's laptop", 'lap'], ['2026-12-16--01-21', 'Max PC', 'pc']]);
  assert.equal(rows[0].live, true);
  assert.equal(rows[1].live, false); assert.equal(rows[1].offline, true); assert.equal(rows[1].unclosed, true, 'offline device: not closed · device offline');
  assert.equal(rows[2].offline, undefined, 'an online device is not marked offline');
});

test('#207 same start time on two devices: two rows that open separately', () => {
  const a = H('pc', '2026-12-17--06-00', false), b = H('lap', '2026-12-17--06-00', true);
  const rows = R.runRows([a, b], devs7, now7);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.device_id).sort(), ['lap', 'pc']);
  assert.deepEqual(R.pickRun([a, b], devs7, { ts: '2026-12-17--06-00', device: 'pc' }, now7), { ts: '2026-12-17--06-00', device: 'pc' });
  assert.deepEqual(R.pickRun([a, b], devs7, { ts: '2026-12-17--06-00', device: 'lap' }, now7), { ts: '2026-12-17--06-00', device: 'lap' });
  assert.deepEqual(R.pickRun([a, b], devs7, { ts: '2026-12-17--06-00' }, now7), { ts: '2026-12-17--06-00', device: 'lap' }, '#run only: the live one first');
  assert.equal(R.runHash('2026-12-17--06-00', 'pc'), '#run=2026-12-17--06-00&device=pc');
  assert.equal(R.runHash('2026-12-17--06-00', null), '#run=2026-12-17--06-00');
});

test('#207 pickRun default: the newest live run of an online device; an offline live head and an unknown address do not win', () => {
  assert.deepEqual(R.pickRun([pcOld, lapOpen, oldOpen, pcLive], devs7, null, now7), { ts: '2026-12-17--10-51', device: 'pc' });
  assert.deepEqual(R.pickRun([pcOld, lapOpen, oldOpen], devs7, {}, now7), { ts: '2026-12-17--00-45', device: 'lap' }, 'no live run: newest on an online device');
  assert.deepEqual(R.pickRun([pcOld, lapOpen, pcLive], devs7, { ts: '2026-12-17--00-45' }, now7), { ts: '2026-12-17--00-45', device: 'lap' }, '#run only opens that time');
  assert.deepEqual(R.pickRun([pcOld, pcLive], devs7, { ts: 'nope', device: 'lap' }, now7), { ts: '2026-12-17--10-51', device: 'pc' }, 'an unknown run falls back to the default');
  assert.equal(R.pickRun([], devs7, null, now7), null);
});

test('#207 commandArgs: a button press goes to the opened run device only', () => {
  const x = R.commandArgs('lap', { p_run_ts: '2026-12-17--00-45', p_action: 'stop', p_name: 'do-x', p_device: 'pc' }, 'k1');
  assert.equal(x.p_device, 'lap'); assert.equal(x.p_idem_key, 'k1'); assert.equal(x.p_action, 'stop');
});

test('#207 the browser side no longer reads eis.web.device to pick the default', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'harness', 'harness-remote.js'), 'utf8');
  assert.equal(/ss\.get\(DEV_KEY\)|'eis\.web\.device'\s*[;,]/.test(src), false);
});

// ---------- HomeOS W3-2: fresh data ----------
test('W3-2 clockOffset: the database clock minus this browser, taken at the middle of the call; no time gives null', () => {
  const t = Date.parse('2026-12-18T12:00:00Z');
  assert.equal(R.clockOffset('2026-12-18T12:05:00Z', t - 200, t + 200), 300000);
  assert.equal(R.clockOffset(null, 0, 0), null);
  assert.equal(R.clockOffset('not a time', 0, 0), null);
});

test('W3-2 a browser clock 5 minutes wrong changes no button: verdict runs on the database time the page passes in', () => {
  const dbNow = Date.parse('2026-12-18T12:00:00Z');
  const dev = { label: 'PC', owner_id: 'me', beat_at: new Date(dbNow - 30000).toISOString(), state: 'running', controls: true };
  const ctx = { device: dev, me: 'me', roles: {}, sessionList: {}, limits: null, readAt: dbNow - 5000 };
  for (const skew of [-5 * 60000, 0, 5 * 60000]) {
    const browser = dbNow + skew, offset = R.clockOffset(new Date(dbNow).toISOString(), browser, browser);
    assert.equal(R.verdict({ ...ctx, now: browser + offset }, 'stop', { role: 'master', name: 'master' }), null, `skew ${skew}`);
  }
  assert.match(R.verdict({ ...ctx, readAt: null, now: dbNow + 5 * 60000 }, 'stop', { role: 'master', name: 'master' }), /silent/, 'without the offset a fast clock would grey it');
  assert.equal(R.SILENT_MS, 3 * 60000, "the database's 3 minutes (db/031 harness_request)");
});

test('W3-2 a stale list cache refuses: no read for more than 3 minutes greys every button with the time of the data', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  const ctx = { device: { label: 'PC', owner_id: 'me', beat_at: new Date(now - 30000).toISOString(), state: 'running', controls: true }, me: 'me', roles: {}, sessionList: {}, limits: null, now };
  assert.equal(R.verdict({ ...ctx, readAt: now - 60000 }, 'stop', { role: 'master', name: 'master' }), null);
  assert.match(R.verdict({ ...ctx, readAt: now - 4 * 60000 }, 'stop', { role: 'master', name: 'master' }), /^the page's data is from \d\d:\d\d: it cannot read the database now$/);
  assert.equal(R.verdict({ ...ctx, readAt: now - 4 * 60000 }, 'copy', { name: 'x' }), null, 'Copy needs no PC');
});

test('W3-2 partsAtHead: only parts at or below the head read; a newer one asks for the head again', () => {
  const rows = [{ part: 'household', seq: 3 }, { part: 'list:a', seq: 1 }, { part: 'list:b', seq: 4 }];
  assert.deepEqual(R.partsAtHead(rows, { seq: 3 }), { rows: rows.slice(0, 2), newer: true });
  assert.deepEqual(R.partsAtHead(rows, { seq: 4 }), { rows, newer: false });
  assert.deepEqual(R.partsAtHead(rows, null), { rows, newer: false }, 'no head read: nothing to compare');
});

test('W3-2 freshness: "data from" when old or a push failed, with the failed push time and error; nothing when fresh', () => {
  const now = Date.parse('2026-12-18T12:45:00Z'), loc = (iso) => R.hhmm(Date.parse(iso));
  assert.equal(R.freshness({ last_push_at: '2026-12-18T12:44:30Z' }, { updated_at: '2026-12-18T12:44:00Z' }, now), null);
  assert.equal(R.freshness({ last_push_at: '2026-12-18T12:41:00Z' }, null, now), 'Data from ' + loc('2026-12-18T12:41:00Z') + ' (4 min old).');
  const f = R.freshness({ last_push_at: '2026-12-18T12:44:00Z', last_push_error: '2026-12-18T12:44:50.000Z harness_push: upstream broke' }, null, now);
  assert.equal(f, 'Data from ' + loc('2026-12-18T12:44:00Z') + ' · last push failed ' + loc('2026-12-18T12:44:50Z') + ': harness_push: upstream broke.');
  assert.match(R.freshness({ last_push_error: 'odd text' }, null, now), /^last push failed: odd text\.$/);
  assert.equal(R.freshness(null, null, now), null);
});

// HomeOS wave 5 #4: the page's own settings (view, zoom, panels, Configurations tab) live in preferences app harness-ui
test('harness page settings: the row wins, keys only this browser has go up, nothing else is touched', () => {
  assert.equal(R.UI_APP, 'harness-ui');
  assert.deepEqual(R.mirrorPlan({ 'eis-zoom': '2', 'eis-cfg-tab': 'limits' }, null), { setLocal: {}, push: { 'eis-zoom': '2', 'eis-cfg-tab': 'limits' } });
  assert.deepEqual(R.mirrorPlan({ 'eis-zoom': '2', 'eisenhower-harness-view': 'modern' }, { 'eis-zoom': '3', other: 'x' }),
    { setLocal: { 'eis-zoom': '3' }, push: { 'eisenhower-harness-view': 'modern' } });
  assert.deepEqual(R.mirrorPlan({ 'eis-zoom': '3' }, { 'eis-zoom': '3' }), { setLocal: {}, push: {} });
  assert.deepEqual(R.mirrorPlan({ 'not-a-ui-key': 'x' }, null), { setLocal: {}, push: {} });
});
