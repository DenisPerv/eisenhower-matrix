// HomeOS wave 5 #26: answering a Delegate card on the harness page (harness/harness-remote.js answerModel, answerPlan, meanwhileText) with
// the board's own rules (app/td-core.js). No network. Run: node --test "test/*.test.js"
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const R = require(path.join(__dirname, '..', 'harness', 'harness-remote.js'));
const C = require(path.join(__dirname, '..', 'app', 'td-core.js'));

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HOUSE = { handle: 'maksym', is_household: true }, GUEST = { handle: 'guest-a', is_household: false };
const NOW = '2026-12-19T12:00:00.000Z';
const card = (questions, extra) => ['Original task text', '', 'Plan v2 ready for approval', '', '---', '', '## Delegate · 2026-12-19 10:00', 'Session: **do-142 · e2e**', '', '### Questions',
  ...questions, '', 'Class: E2 · access', '', '---', '', C.ANSWER_HEADING, C.ANSWER_PROMPT].concat(extra || []).join('\n');
const Q2 = ['**1. Keep how many remote backups?**', 'A) 2', 'B) 4', 'Recommended: A) 2', '', '**2. Which name for the bucket?**'];
const row = (o) => Object.assign({ id: ID, status: 'open', version: 7, body_md: card(Q2), details: {}, delegate: { card: true }, approval: null, title: 'Backups' }, o || {});

test('answerModel: the card questions, then the plan question for a household person only', () => {
  const m = R.answerModel(row(), C, HOUSE);
  assert.equal(m.mode, 'form');
  assert.deepEqual(m.questions.map((q) => q.q), ['Keep how many remote backups?', 'Which name for the bucket?', 'Approve plan v2?']);
  assert.equal(m.own, 2);
  assert.equal(m.planQ, true);
  assert.equal(m.questions[0].recIndex, 0);
  const g = R.answerModel(row(), C, GUEST);
  assert.equal(g.questions.length, 2, 'a guest gets no plan question (the board shows it only to the household)');
  assert.equal(R.answerModel(row({ approval: { plan_version: 2 } }), C, HOUSE).planQ, false, 'an approved plan is not asked again');
});

test('answerModel: withheld parts, closed cards and answered cards go to the board or show the answer', () => {
  assert.equal(R.answerModel(row({ body_md: card(Q2).replace('B) 4', 'B) [withheld]') }), C, HOUSE).mode, 'board');
  assert.equal(R.answerModel(row({ delegate: { card: true, question: 'Use card [withheld]?' } }), C, HOUSE).mode, 'board');
  assert.match(R.answerModel(row(), null, HOUSE).why, /did not load/);
  assert.equal(R.answerModel(row({ status: 'done' }), C, HOUSE).mode, 'answered');
  const a = R.answerModel(row({ body_md: card(Q2, ['1. A) 2', '2. homeos-backups']) }), C, HOUSE);
  assert.equal(a.mode, 'answered');
  assert.match(a.text, /homeos-backups/);
  const d = R.answerModel(row({ body_md: 'x', details: { decision: { kind: 'delegate', label_1: 'Yes', label_0: 'No', answer: 0, answered_by: 'anastasiia' } } }), C, HOUSE);
  assert.deepEqual([d.mode, d.text], ['answered', 'No']);
  assert.equal(R.answerModel(row({ body_md: 'no card here' }), C, HOUSE).mode, 'board', 'no questions, no decision, no answer place');
});

test('answerPlan: writes the board text under ## Your answer, every other byte kept, plan Changes needed as its line', () => {
  const r = row();
  assert.match(R.answerPlan(r, { answers: [{ pick: 0 }] }, C, HOUSE, NOW).error, /every question/);
  const p = R.answerPlan(r, { answers: [{ pick: 0 }, { own: 'homeos-backups' }, { pick: 1 }] }, C, HOUSE, NOW);
  assert.equal(p.error, undefined);
  assert.equal(p.approve, null);
  assert.equal(p.fields, null, 'no details.decision: only the body is written');
  const want = C.setAnswer(r.body_md, '1. A) 2\n2. homeos-backups\nChanges needed');
  assert.equal(p.body, want);
  assert.ok(p.body.startsWith(r.body_md.slice(0, r.body_md.indexOf(C.ANSWER_PROMPT))));
});

test('answerPlan: Approve on the plan question asks for approve_plan first', () => {
  const p = R.answerPlan(row(), { answers: [{ pick: 1 }, { own: 'b' }, { pick: 0 }] }, C, HOUSE, NOW);
  assert.equal(p.approve, 2);
  assert.match(p.body, /1\. B\) 4\n2\. b$/m);
  assert.doesNotMatch(p.body, /Changes needed/);
});

test('afterApproval: approve_plan appended its line inside ## Your answer; the answers still go there, the line kept after them (#12604)', () => {
  const r = row(), p = R.answerPlan(r, { answers: [{ pick: 0 }, { own: 'voice-archive' }, { pick: 0 }] }, C, HOUSE, NOW);
  assert.equal(p.approve, 2);
  const line = 'Approved by Maksym · plan v2 · 2026-12-19 22:50';
  const r2 = row({ version: 8, body_md: r.body_md.replace(/\s+$/, '') + '\n\n' + line, approval: { plan_version: 2 } });
  assert.equal(R.answerModel(r2, C, HOUSE).mode, 'answered', 'the reason the answers were dropped: the section looks filled');
  const a = R.afterApproval(r2, p, C, HOUSE, NOW);
  assert.equal(a.body, C.setAnswer(r2.body_md, '1. A) 2\n2. voice-archive\n\n' + line));
  assert.equal((a.body.match(/Approved by/g) || []).length, 1);
  assert.equal(a.fields, null);
});

test('check card (waits for your check): Accept writes only the answer, Needs changes takes the optional text; nothing closes it', () => {
  const chk = row({ status: 'waiting', body_md: 'Task\n\n' + C.ANSWER_HEADING + '\n' + C.ANSWER_PROMPT, details: { decision: { v: 1, kind: 'check', in_place: true, label_1: 'Accept', label_0: 'Needs changes', answer: null } } });
  const m = R.answerModel(chk, C, HOUSE);
  assert.deepEqual([m.mode, m.check, m.free, m.questions.length], ['form', true, true, 0]);
  const a = R.answerPlan(chk, { value: 1, free: 'ignored text' }, C, HOUSE, NOW);
  assert.equal(a.body, null, 'Accept writes no text: text with no button would count as Needs changes');
  assert.deepEqual([a.fields.details.decision.answer, a.fields.status], [1, undefined], 'an in-place check is not closed by the page; settle.js moves it');
  const n = R.answerPlan(chk, { value: 0, free: 'add the link' }, C, HOUSE, NOW);
  assert.equal(n.body, C.setAnswer(chk.body_md, 'add the link'));
  assert.equal(n.fields.details.decision.answer, 0);
  assert.equal(R.answerPlan(chk, { value: 0 }, C, HOUSE, NOW).error, undefined, 'Needs changes without text is allowed, as on the board');
});

test('#9613: a card whose own option approves plan v<n> asks once; that option runs approve_plan', () => {
  const Qa = ['**1. May the harness build plan v2?**', 'A) Go on with plan v2: press Approve plan v2 on this card', 'B) Do not build it'];
  const r = row({ body_md: card(Qa) });
  const m = R.answerModel(r, C, HOUSE);
  assert.equal(m.questions.length, 1, 'no second "Approve plan v2?" question');
  assert.deepEqual(m.planOpt, { qi: 0, oi: 0 });
  assert.equal(R.answerPlan(r, { answers: [{ pick: 0 }] }, C, HOUSE, NOW).approve, 2);
  const b = R.answerPlan(r, { answers: [{ pick: 1 }] }, C, HOUSE, NOW);
  assert.equal(b.approve, null);
  assert.equal(b.body, C.setAnswer(r.body_md, 'B) Do not build it'));
});

test('answerPlan: Decline writes the board decline text; a two-answer card gets answerDecision (status done, who, when)', () => {
  const dec = { decision: { kind: 'delegate', label_1: 'Send answer', label_0: 'Decline', answer: null } };
  const p = R.answerPlan(row({ details: dec }), { decline: { reason: 'not now' } }, C, HOUSE, NOW);
  assert.equal(p.body, C.setAnswer(card(Q2), 'Declined: not now'));
  assert.equal(p.fields.status, 'done');
  assert.deepEqual([p.fields.details.decision.answer, p.fields.details.decision.answered_by, p.fields.details.decision.answered_at], [0, 'maksym', NOW]);
  const y = R.answerPlan(row({ body_md: 'plain', details: dec }), { value: 1 }, C, HOUSE, NOW);
  assert.equal(y.body, null);
  assert.equal(y.fields.details.decision.answer, 1);
  assert.equal(R.answerPlan(row({ body_md: 'plain', details: { decision: Object.assign({}, dec.decision, { answer: 1 }) } }), { value: 0 }, C, HOUSE, NOW).error, 'already answered');
});

test('answerPlan: Decline on a card without two answers writes only the text', () => {
  const p = R.answerPlan(row(), { decline: { reason: 'not this month' } }, C, HOUSE, NOW);
  assert.equal(p.error, undefined);
  assert.equal(p.fields, null);
  assert.equal(p.approve, null);
  assert.equal(p.body, C.setAnswer(card(Q2), 'Declined: not this month'));
});

test('answerPlan: a card with only a free Your answer box takes a free text', () => {
  const r = row({ body_md: 'Task\n\n' + C.ANSWER_HEADING + '\n' + C.ANSWER_PROMPT });
  assert.equal(R.answerModel(r, C, HOUSE).free, true);
  assert.match(R.answerPlan(r, { free: '  ' }, C, HOUSE, NOW).error, /Write your answer/);
  assert.equal(R.answerPlan(r, { free: 'use the old one' }, C, HOUSE, NOW).body, C.setAnswer(r.body_md, 'use the old one'));
});

test('meanwhileText: one answer wins, in the board words (db/053 refusal or the row answered meanwhile)', () => {
  assert.equal(R.meanwhileText(C, null, null, { code: '22023', message: 'already answered by Anastasiia: Yes' }), 'Answered meanwhile by Anastasiia: Yes.');
  const remote = row({ body_md: 'x', details: { decision: { kind: 'delegate', label_1: 'Yes', label_0: 'No', answer: 1, answered_by: 'anastasiia' } } });
  assert.equal(R.meanwhileText(C, remote, { details: { decision: { answer: 0 } } }, null, { anastasiia: 'Anastasiia' }), 'Answered meanwhile by Anastasiia: Yes.');
  assert.match(R.meanwhileText(C, row({ body_md: card(Q2, ['an answer']) }), null, null), /^Answered meanwhile: an answer/);
  assert.match(R.meanwhileText(C, row(), null, null), /changed meanwhile/);
});
