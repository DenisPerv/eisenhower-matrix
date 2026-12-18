// node --test test/  — task links and the global task number (db/046): items.gid shown as #<gid>, /board/<gid> and /app/<gid>.
// Rows without gid (046 not applied yet) keep the old ref and change no address. No network.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
let C;
test.before(async () => { C = (await import('../cli/lib.mjs')).loadCore(); });

test('gidOf: a positive safe integer from the row, else null (046 not applied: no gid)', () => {
  assert.equal(C.gidOf({ gid: 12 }), 12);
  assert.equal(C.gidOf({ gid: '12' }), 12);
  for (const r of [{}, { gid: null }, { gid: '' }, { gid: 0 }, { gid: -3 }, { gid: 'x' }, null]) assert.equal(C.gidOf(r), null, JSON.stringify(r));
});

test('rowToTask carries gid; a row without it has gid null', () => {
  assert.equal(C.rowToTask({ id: 'a', list_id: 'l', num: 3, gid: 1001 }).gid, 1001);
  assert.equal(C.rowToTask({ id: 'a', list_id: 'l', num: 3 }).gid, null);
});

test('taskToPatch never sends gid', () => {
  const p = C.taskToPatch(C.rowToTask({ id: 'a', list_id: 'l', num: 3, gid: 9, title: 't' }));
  assert.ok(!('gid' in p));
});

test('taskLinkOf: /board/<gid> and /app/<gid> only', () => {
  assert.deepEqual(C.taskLinkOf('/board/42'), { page: 'board', gid: 42 });
  assert.deepEqual(C.taskLinkOf('/app/7/'), { page: 'app', gid: 7 });
  for (const p of ['/board/', '/app/', '/board/0', '/board/x', '/harness/3', '/board/3/4', '', null]) assert.equal(C.taskLinkOf(p), null, String(p));
});

test('taskLinkBase and taskLinkPath: the address under /board/ or /app/, nothing elsewhere', () => {
  assert.equal(C.taskLinkBase('/board/'), '/board/');
  assert.equal(C.taskLinkBase('/app/55'), '/app/');
  assert.equal(C.taskLinkBase('/D:/x/TasksDashboard.html'), null);
  assert.equal(C.taskLinkPath('/board/', 55), '/board/55');
  assert.equal(C.taskLinkPath('/board/', null), '/board/');
  assert.equal(C.taskLinkPath('/app/', undefined), '/app/');
  assert.equal(C.taskLinkPath(null, 55), null);
});

test('gidRef: #<gid>, else the old ref', () => {
  assert.equal(C.gidRef({ gid: 8 }, 'H3'), '#8');
  assert.equal(C.gidRef({ gid: null }, 'H3'), 'H3');
  assert.equal(C.gidRef(null, 'H3'), 'H3');
});

test('signinRedirect keeps a task link as next on a hosted origin', () => {
  const O = 'https://eisenhower-agentic-planner-app.pages.dev';
  assert.equal(C.signinRedirect(O, '/board/42'), '/signin?next=/board/42');
  assert.equal(C.signinRedirect(O, '/app/42'), '/signin?next=/app/42');
  assert.equal(C.signinRedirect(O, '/board/42x'), '/signin?next=/board/');
  assert.equal(C.signinRedirect('http://localhost:8788', '/board/42'), null);
});
