// node --test test/  — W4-2 (HomeOS harness wave 4, db/052): Approve plan for a household person. The core rule planReadyOf (when the
// button shows) against the shared fixture test/fixtures/plan-hash-cases.json (HomeOS approve.js reads its own copy), the refusal texts,
// and db/930's embedded cases equal to the fixture (tools/plan-hash-cases-sql.mjs writes them). No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let C, casesBlock;
test.before(async () => { C = (await import('../cli/lib.mjs')).loadCore(); casesBlock = (await import('../tools/plan-hash-cases-sql.mjs')).casesBlock; });
const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'plan-hash-cases.json'), 'utf8'));
const task = (notes, ai, status) => ({ id: 'i', notes, ai: ai === undefined ? null : ai, status: status || 'open', version: 3 });

test('db/930 embeds exactly the fixture cases', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', '930_selftest_person_approval.sql'), 'utf8').replace(/\r\n/g, '\n'); // a CRLF checkout (core.autocrlf)
  const m = sql.match(/-- cases:start[\s\S]*?-- cases:end/);
  assert.ok(m, 'markers present');
  assert.equal(m[0], casesBlock(FIX), 'run: node tools/plan-hash-cases-sql.mjs and paste the block into db/930');
  assert.ok(FIX.cases.length >= 8);
});

test('planReadyOf: the version of the last ready line, the same as approve.js planVersion for every fixture case with one', () => {
  for (const c of FIX.cases) {
    const ready = /^Plan v\d+ ready for approval\b/m.test(c.body.replace(/\r\n?/g, '\n'));
    const got = C.planReadyOf(task(c.body));
    if (!ready) assert.equal(got, null, c.name);
    else if (/^Changes needed\b/m.test(c.body.replace(/\r\n?/g, '\n').split(/^Plan v\d+ ready for approval.*$/m).pop())) assert.equal(got, null, c.name);
    else assert.equal(got, c.version, c.name);
  }
});

test('planReadyOf: hidden when sent back, answered, already approved for that version, or closed', () => {
  const plan = '## Plan\nx\nPlan v2 ready for approval · plan-a · t';
  assert.equal(C.planReadyOf(task(plan)), 2);
  assert.equal(C.planReadyOf(task(plan + '\nChanges needed (plan v2): more')), null);
  assert.equal(C.planReadyOf(task(plan + '\n\n## Answer (read 2026-12-19)\nok')), null);
  assert.equal(C.planReadyOf(task(plan, { approval: { by: 'master-x', plan_version: 2 } })), null);
  assert.equal(C.planReadyOf(task(plan, { approval: { by: 'master-x', plan_version: 1 } })), 2, 'an approval of v1 does not cover v2');
  assert.equal(C.planReadyOf(task(plan, null, 'done')), null);
  assert.equal(C.planReadyOf(task('Plan v3 ready for approvalX')), null, 'word boundary as approve.js');
  assert.equal(C.planReadyOf(null), null);
});

test('approvePlanError: plain words per code', () => {
  assert.match(C.approvePlanError({ code: 'PT409', message: 'the task changed meanwhile (now version 4)' }), /changed meanwhile/);
  assert.match(C.approvePlanError({ code: '40001' }), /changed meanwhile/);
  assert.match(C.approvePlanError({ code: '42501', message: 'not allowed' }), /household person/);
  assert.equal(C.approvePlanError({ code: '22023', message: 'this plan is already approved' }), 'This plan is already approved.');
  assert.match(C.approvePlanError({ code: '500', message: 'boom' }), /^Not approved: boom/);
  assert.match(C.approvePlanError(null), /^Not approved/);
});

test('the web window and the phone sheet show the button only to a household person, and call approve_plan', () => {
  const web = fs.readFileSync(path.join(__dirname, '..', 'TasksDashboard.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');
  assert.match(web, /planV && editable && me && me\.is_household/);
  assert.match(web, /rest\('POST', 'rpc\/approve_plan', \{ p_id: t\.id, p_version: t\.version \}\)/);
  assert.match(app, /planV && !ro && me\(\) && me\(\)\.is_household/);
  assert.match(app, /D\.approvePlan\(TS\.id\)/);
});
