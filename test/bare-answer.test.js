// 2026-12-17 (HomeOS #209): a yes/no card whose question has no options is answered by its first button alone.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../app/td-core.js");

test("bareAnswer: no options on a yes/no card gives the first button's label", () => {
  const dec = { kind: "delegate", label_1: "Approve plan v1", label_0: "Needs changes", answer: null };
  assert.equal(C.bareAnswer({ q: "Approve plan v1 of #209?", options: [] }, dec), "Approve plan v1");
  assert.equal(C.bareAnswer({ q: "Push?", options: ["A) yes", "B) no"] }, dec), "", "a question with options still needs a pick");
  assert.equal(C.bareAnswer({ q: "Which?", options: [] }, null), "", "a card with no buttons still needs a typed answer");
});

test("#209 card shape: the parsed question has no options and the answer text is the button label", () => {
  const body = "x\n\n---\n\n## Delegate · 2026-12-17 12:21\nSession: **master**\n\nQuestion: **Approve plan v1 of #209?**\nRecommended: Approve plan v1\n\nClass: E0 · never decided by an agent\n\nComes back to: Do\n\n---\n\n" + C.ANSWER_HEADING + "\n" + C.ANSWER_PROMPT;
  const dec = { v: 1, kind: "delegate", label_1: "Approve plan v1", label_0: "Needs changes", answer: null };
  const t = { notes: body, details: { decision: dec }, ai: { delegate: { card: true, yesno: true } }, status: "open" };
  const dq = C.delegateQuestions(t, body);
  assert.ok(dq && dq.questions.length === 1);
  assert.deepEqual(dq.questions[0].options, []);
  assert.equal(C.decisionAnswerText(dq.questions, [C.bareAnswer(dq.questions[0], dec)]), "Approve plan v1");
});
