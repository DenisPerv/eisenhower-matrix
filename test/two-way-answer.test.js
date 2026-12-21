// Harness report 2026-12-21, errors 2 and 11: on a card whose two buttons are its two options the send button stored option A whatever was
// picked. Core rules and the harness page's plan; the clicks in the three pages: e2e group "answers" and HomeOS test/live/harness-fixture.mjs.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const C = require(path.join(ROOT, 'app', 'td-core.js'));
const R = require(path.join(ROOT, 'harness', 'harness-remote.js'));

const HOUSE = { handle: 'maksym', is_household: true }, NOW = '2026-12-21T12:00:00.000Z';
const A = 'A) Open no ports: link each satellite once', B = 'B) Open port 1900 for the home network only';
const body = (qs) => ['Task', '', '---', '', '## Delegate · 2026-12-21 10:00', '', '### Questions', ...qs, '', '---', '', C.ANSWER_HEADING, C.ANSWER_PROMPT].join('\n');
const dec = (o) => Object.assign({ v: 1, kind: 'delegate', label_1: 'Open no ports: link each satellite once', label_0: 'Open port 1900 for the home network only', answer: null }, o);
const row = (o, d) => Object.assign({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'open', version: 3, title: 'Ports', body_md: body(['**Which way?**', A, B, 'Recommended: A)']), details: { decision: dec(d) }, delegate: { card: true, yesno: true }, approval: null }, o);
const plan = (r, input) => R.answerPlan(r, input, C, HOUSE, NOW);
const stored = (p) => [p.fields ? p.fields.details.decision.answer : null, p.text];

test('two-way card: the picked option is what is stored, for A and for B', () => {
  assert.deepEqual(stored(plan(row(), { value: 1, answers: [{ pick: 0 }] })), [1, A]);
  assert.deepEqual(stored(plan(row(), { value: 1, answers: [{ pick: 1 }] })), [0, B], 'B used to be stored as A');
});

test('two-way card: an own answer and a decline are text alone, never A or B; the card then reads as answered', () => {
  const own = plan(row(), { value: 1, answers: [{ pick: 'own', own: 'use a VPN' }] });
  assert.deepEqual([own.fields, own.text], [null, 'use a VPN']);
  const no = plan(row(), { value: 0, decline: { reason: 'not now' } });
  assert.deepEqual([no.fields, no.text], [null, 'Declined: not now']);
  assert.deepEqual([R.answerModel(row({ body_md: own.body }), C, HOUSE).mode, C.personWaits(R.cardTask(row({ body_md: own.body })))], ['answered', null]);
});

test('the send button names what it sends', () => {
  const label = (a) => R.labelOf(row(), { answers: [a] }, C, HOUSE);
  assert.deepEqual([label({}), label({ pick: 0 }), label({ pick: 1 }), label({ pick: 'own', own: 'x' })], ['Send answer', 'Send answer A', 'Send answer B', 'Send own answer']);
});

test('twoWayOf: labels cut at 80 characters, Yes / No, swapped labels, two_way by order; not generic buttons, checks or several questions', () => {
  const t = (d, ai) => ({ status: 'open', notes: body(['**Q?**']), details: { decision: dec(d) }, ai: ai || {} }), q = (...o) => [{ q: 'Q?', options: o }];
  const long = 'Go on with ' + 'x'.repeat(90);
  assert.deepEqual(C.twoWayOf(t({ label_1: long.slice(0, 80), label_0: 'Stop' }), q('A) ' + long, 'B) Stop')).values, [1, 0]);
  assert.deepEqual(C.twoWayOf(t({ label_1: 'Yes', label_0: 'No' }), q('A) Yes, publish it', 'B) No, keep it')).values, [1, 0]);
  assert.equal(C.twoWayOf(t({ label_1: 'Yes', label_0: 'No' }), q('A) Yesterday', 'B) Nothing')), null, 'only whole words');
  assert.deepEqual(C.twoWayOf(t({ label_1: 'Stop', label_0: 'Go' }), q('A) Go', 'B) Stop')).values, [0, 1]);
  assert.deepEqual(C.twoWayOf(t({}, { delegate: { two_way: true } }), q('A) other', 'B) words')).values, [1, 0]);
  const gen = { label_1: 'Accept', label_0: 'Decline' };
  assert.equal(C.twoWayOf(t(gen), q('A) 2', 'B) 4')), null);
  assert.equal(C.answerValue(t(gen), q('A) 2', 'B) 4'), ['B) 4']), 1, 'generic buttons: Accept sends the answers');
  assert.equal(C.sendLabel(t(gen), q('A) 2', 'B) 4'), ['B) 4']), 'Accept');
  assert.equal(C.twoWayOf(t({ kind: 'check' }), q('A) x', 'B) y')), null);
  assert.equal(C.twoWayOf(t({}), q(A, B).concat(q(A, B))), null);
});

test('a two-way card whose option A approves the plan: A approves and stores 1, B stores 0 without approving (#9613)', () => {
  const r = row({ body_md: body(['**Build plan v3?**', 'A) Go on with plan v3: press Approve plan v3', 'B) Do not move the page']).replace('Task', 'Task\n\nPlan v3 ready for approval') }, { label_1: 'Go on with plan v3', label_0: 'Do not move the page' });
  const a = plan(r, { value: 1, answers: [{ pick: 0 }] }), b = plan(r, { value: 1, answers: [{ pick: 1 }] });
  assert.deepEqual([a.approve, a.value, b.approve, b.value], [3, 1, null, 0]);
});

test('a long reason is kept whole; over the limit it is refused with the count, never cut', () => {
  const why = 'r'.repeat(1500), over = 'r'.repeat(C.ANSWER_MAX + 1);
  assert.equal(plan(row(), { decline: { reason: why } }).text, 'Declined: ' + why);
  assert.match(plan(row(), { decline: { reason: over } }).error, /Too long: 4001 of 4000/);
  assert.match(plan(row(), { answers: [{ pick: 'own', own: over }] }).error, /Too long/);
  assert.equal(C.answerCount(why), '1500 of 4000 characters');
  for (const f of ['TasksDashboard.html', 'app/index.html', 'harness/harness.js']) {
    const s = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const m of s.matchAll(/id="(?:t-)?dq-why"[^>]*>|id="(?:t-)?dqo-[^>]*>/g)) assert.doesNotMatch(m[0], /maxlength/, f);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'harness', 'harness.js'), 'utf8'), /(?:rt|ft|t)\.maxLength=/);
});

test('project folder: a path from the HomeOS folder is accepted; one that leaves it is not (db/056)', () => {
  const ok = (p) => assert.equal(C.projectDirCheck(p).error, '', p), no = (p) => assert.notEqual(C.projectDirCheck(p).error, '', p);
  ['references/StocksAnalysis', 'HomeOS-VoiceSatellites', 'references\\ArticulationGymBot', '.claude/x', 'a..b/c', 'D:\\Projects\\App', '/home/me/app'].forEach(ok);
  ['..', '../x', 'a/../../x', 'a\\..\\..', 'a/.. /x', './x', 'a//b', 'a/', '\\x', '\\\\srv\\share', '~/x', 'D:x', 'a:b/c'].forEach(no);
});
