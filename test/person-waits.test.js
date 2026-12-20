// HomeOS #26 follow-up (Maksym, 2026-12-20): "waits for your check" / "waits for your answer" only while the person still owes the newest
// answer (core personWaits), and one approval question when a card's own option approves the plan (core planOptionOf).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const C = require(path.join(__dirname, '..', 'app', 'td-core.js'));

const AH = C.ANSWER_HEADING + '\n' + C.ANSWER_PROMPT;
const card = (o) => Object.assign({ status: 'open', notes: 'Task\n\n---\n\n## Delegate · 2026-12-20 01:00\n\n### Questions\n**1. Go on?**\nA) Yes\nB) No\n\n---\n\n' + AH, details: {}, ai: { delegate: { card: true } } }, o);
const check = (o) => Object.assign({ status: 'waiting', notes: 'Task\n\n' + AH, details: { decision: { kind: 'check', in_place: true, label_1: 'Accept', label_0: 'Needs changes', answer: null } }, ai: { check: { n: 1 } } }, o);

test('personWaits: an open Delegate card with an empty answer section waits; answered text, a button answer or an Approved line does not', () => {
  assert.equal(C.personWaits(card()), 'answer');
  assert.equal(C.personWaits(card({ notes: card().notes + '\n1. A) Yes' })), null);
  assert.equal(C.personWaits(card({ notes: card().notes + '\n\nApproved by Maksym · plan v3 · 2026-12-20 01:53' })), null, '#9613: the approval is the answer');
  assert.equal(C.personWaits(card({ details: { decision: { kind: 'delegate', label_1: 'Yes', label_0: 'No', answer: 1 } } })), null);
  assert.equal(C.personWaits(card({ ai: { delegate: { card: true, returned_at: '2026-12-20T00:00:00Z' } } })), null, 'a returned card is done');
  assert.equal(C.personWaits(card({ status: 'done' })), null);
});

test('personWaits: an older answered round never keeps the label for a newer, unanswered card', () => {
  const two = 'Task\n\n## Answer (read 2026-12-19)\nA) Yes\n\n---\n\n## Delegate · 2026-12-20 02:00\n\n### Questions\n**1. Again?**\nA) Yes\n\n---\n\n' + AH;
  assert.equal(C.personWaits(card({ notes: two })), 'answer');
  const applied = card({ details: { decision: { kind: 'delegate', label_1: 'Yes', label_0: 'No', answer: 1, applied_at: '2026-12-19T10:00:00Z' } } });
  assert.equal(C.personWaits(applied), 'answer', 'an applied button answer of an earlier round does not answer the open section');
});

test('personWaits: a check waits until Accept or Needs changes; an answered check shows nothing until settle.js moves it', () => {
  assert.equal(C.personWaits(check()), 'check');
  assert.equal(C.personWaits(check({ details: { decision: { kind: 'check', in_place: true, answer: 1 } } })), null);
  assert.equal(C.personWaits(check({ details: { decision: { kind: 'check', in_place: true, answer: 0 } } })), null);
  assert.equal(C.personWaits(check({ ai: { check: { n: 1, settled_n: 1 } } })), null, 'settled');
  assert.equal(C.personWaits({ status: 'open', notes: '', details: {}, ai: {} }), null, 'a plain task carries no label');
});

test('planOptionOf: the option that approves the same plan version, else null', () => {
  const qs = [{ q: 'May the harness build plan v3?', options: ['A) Go on with plan v3: press Approve plan v3 on this card', 'B) Do not move the page'] }];
  assert.deepEqual(C.planOptionOf(qs, 3), { qi: 0, oi: 0 });
  assert.equal(C.planOptionOf(qs, 4), null, 'another version is not this approval');
  assert.equal(C.planOptionOf([{ q: 'x', options: ['A) 2', 'B) 4'] }], 3), null);
  assert.equal(C.planOptionOf(qs, null), null);
});

test('board and phone use the rules for the label and the one approval question', () => {
  const web = fs.readFileSync(path.join(__dirname, '..', 'TasksDashboard.html'), 'utf8');
  assert.match(web, /C\.personWaits\(t\)/);
  assert.match(web, /const planOpt = planV && dqOn && editable && me && me\.is_household \? C\.planOptionOf\(dqCard\.questions, planV\) : null;/);
  assert.match(web, /const planQ = planV && !planOpt/);
  const app = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');
  assert.match(app, /const pw = C\.personWaits\(t\)/);
  assert.match(app, /C\.planOptionOf\(TS\.dq\.qs, planV\)/);
});

test('checkWaitNote: an answered in-place check says it was answered, not "Waits for your check" (live check #13427)', () => {
  assert.match(C.checkWaitNote(check()), /answer it here/);
  assert.equal(C.checkWaitNote(check({ details: { decision: { kind: 'check', in_place: true, answer: 1 } } })), "Answered: the task moves on the master's next check.");
});
