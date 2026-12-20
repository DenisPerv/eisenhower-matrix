// HomeOS wave 5 #26 fix (2026-12-19, cards #12604 and #12607): answers sent together with "Approve plan v<n>" on the board, the phone and the
// harness page. approve_plan (db/052) appends its "Approved by …" line inside ## Your answer; the answers go there after it, the line kept.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const C = require(path.join(__dirname, '..', 'app', 'td-core.js'));

const body = ['Task', '', 'Plan v1 ready for approval', '', '---', '', '## Delegate · 2026-12-19 22:53', '', '### Questions', '**1. Keep how many?**', 'A) 2', 'B) 4', '', '---', '',
  C.ANSWER_HEADING, C.ANSWER_PROMPT].join('\n');
const LINE = 'Approved by Maksym · plan v1 · 2026-12-19 22:54';
const approved = body + '\n\n' + LINE;   // what approve_plan writes: the old body, trimmed, then the line

test('withApprovalLines: the answers first, then the Approved line approve_plan put in the section', () => {
  assert.equal(C.withApprovalLines(approved, '1. B) 4'), '1. B) 4\n\n' + LINE);
  const out = C.setAnswer(approved, C.withApprovalLines(approved, '1. B) 4'));
  assert.ok(out.endsWith(C.ANSWER_PROMPT + '\n1. B) 4\n\n' + LINE), out.slice(-120));
  assert.equal((out.match(/Approved by/g) || []).length, 1);
  assert.equal(out.slice(0, body.length), body, 'every byte above the answer is kept');
});

test('withApprovalLines: nothing approved, or no answer section: the text as it is', () => {
  assert.equal(C.withApprovalLines(body, '1. A) 2'), '1. A) 2');
  assert.equal(C.withApprovalLines('no section', ' x '), 'x');
  assert.equal(C.withApprovalLines(approved, ''), LINE);
});

test('web and phone: Approve on the plan question writes the answers through withApprovalLines on the approved row', () => {
  const web = fs.readFileSync(path.join(__dirname, '..', 'TasksDashboard.html'), 'utf8');
  assert.match(web, /C\.setAnswer\(t2\.notes, C\.withApprovalLines\(t2\.notes, answerText\(\)\)\)/, 'web: straight onto the row approve_plan wrote');
  const app = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');
  assert.match(app, /st\.notes0 = fresh\.notes/, 'phone: the sheet base becomes the approved row');
  assert.match(app, /C\.withApprovalLines\(st\.notes0, ans0\)/);
});
