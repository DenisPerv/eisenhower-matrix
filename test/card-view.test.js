// the task window's text and the check-card rules of the core block: renderMd, the blocks, the answer section, the badge, the Continue link
// (HomeOS-TasksBoardHarness/docs/card-contract.md). No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCore } from '../cli/lib.mjs';

const C = loadCore();
const PROMPT = C.ANSWER_PROMPT;
const NOW = '2026-11-05T10:00:00.000Z';

test('renderMd: tables, headings, rules, links, inline code', () => {
  const h = C.renderMd('# One\n## Two\n\ntext `a*b*c` and **bold** *it*\n\n---\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n- x\n  - y\n1. z\n\n[site](https://example.com/?a=1&b=2)');
  assert.match(h, /<h3>One<\/h3><h4>Two<\/h4>/);
  assert.match(h, /<code>a\*b\*c<\/code>/, 'markers stay inside code');
  assert.match(h, /<strong>bold<\/strong> <em>it<\/em>/);
  assert.match(h, /<hr>/);
  assert.match(h, /<div class="md-tbl" tabindex="0"><table><thead><tr><th>A<\/th><th>B<\/th><\/tr><\/thead><tbody><tr><td>1<\/td><td>2<\/td><\/tr><\/tbody><\/table><\/div>/);
  assert.match(h, /<ul><li>x<\/li><li class="md-sub">y<\/li><\/ul><ol><li>z<\/li><\/ol>/);
  assert.match(h, /<a href="https:\/\/example\.com\/\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">site<\/a>/);
});

test('renderMd: no HTML from the database, only http(s) links', () => {
  const bad = ['<img src=x onerror=alert(1)>', '[x](javascript:alert(1))', '[x](JaVaScRiPt:alert(1))', '[x](data:text/html,<script>1</script>)', '[x](vbscript:x)', '[x](//evil.example)', '[x](https://a"onclick="b)', '| <b>a</b> | c |\n|---|---|\n| <script>x</script> | d |', '`<script>`', '```\n<script>\n```', '# <i>h</i>', '> <i>q</i>'];
  bad.forEach(s => {
    const h = C.renderMd(s);
    assert.ok(!/<(img|script|b>|i>)/.test(h), s + ' -> ' + h);
    assert.ok(!/href="(?!https?:)/i.test(h), s + ' -> ' + h);
    assert.ok(!/<a [^>]*onclick/.test(h), s + ' -> ' + h);
  });
  assert.ok(!/<a /.test(C.renderMd('[x](javascript:alert(1))')), 'stays plain text');
  assert.equal(C.renderMd('a\u00000\u0000b'), '<p>a0b</p>', 'a held-text mark in the data is dropped');
});

test('renderMd: a numbered list split by text shows the written numbers', () => {
  assert.equal(C.renderMd('1. a\n\nx\n\n2. b'), '<ol><li>a</li></ol><p>x</p><ol start="2"><li>b</li></ol>');
  assert.equal(C.renderMd('For later:\n3. c\n4. d'), '<p>For later:</p><ol start="3"><li>c</li><li>d</li></ol>');
  assert.equal(C.renderMd('1. a\n2. b'), '<ol><li>a</li><li>b</li></ol>', 'a list from 1 carries no attribute');
});

const LINK = u => '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + u + '</a>';
test('renderMd: a bare http(s) address is a link; the punctuation after it is not part of it', () => {
  assert.equal(C.renderMd('see https://a.example/p?x=1&y=2 now'), '<p>see ' + LINK('https://a.example/p?x=1&amp;y=2') + ' now</p>');
  assert.equal(C.renderMd('https://a.example/c, saved'), '<p>' + LINK('https://a.example/c') + ', saved</p>');
  assert.equal(C.renderMd('End https://a.example/c.'), '<p>End ' + LINK('https://a.example/c') + '.</p>');
  assert.equal(C.renderMd('(https://a.example/c)'), '<p>(' + LINK('https://a.example/c') + ')</p>');
  assert.equal(C.renderMd('https://a.example/w_(x) y'), '<p>' + LINK('https://a.example/w_(x)') + ' y</p>', 'a closing bracket with its opening one stays');
  assert.equal(C.renderMd('**https://a.example**'), '<p><strong>' + LINK('https://a.example') + '</strong></p>');
  assert.equal(C.renderMd('- Source: https://a.example/*x*'), '<ul><li>Source: ' + LINK('https://a.example/*x') + '*</li></ul>', 'a star inside an address is no italic');
});

test('renderMd: no link where there is already one, in code, or without an address', () => {
  const count = s => (C.renderMd(s).match(/<a /g) || []).length;
  assert.equal(count('[t](https://a.example)'), 1);
  assert.equal(count('[https://a.example](https://b.example)'), 1, 'an address as link text');
  assert.equal(count('[see https://a.example here](https://b.example)'), 1, 'an address inside link text');
  assert.equal(C.renderMd('[https://a.example](https://b.example)'), '<p><a href="https://b.example" target="_blank" rel="noopener noreferrer">https://a.example</a></p>');
  [ '`https://a.example`', '```\nhttps://a.example\n```', 'xhttps://a.example', 'ftp://a.example', 'https://', 'https://.', '[x](https://a b)' ].forEach(s => assert.equal(count(s), 0, s));
});

test('renderMd: a bare address never carries markup out of the href', () => {
  ['https://a.example/"onclick="x', "https://a.example/'onclick='x", 'https://a.example/<script>x</script>', 'https://a.example/>y'].forEach(s => {
    const h = C.renderMd(s);
    assert.ok(!/<a [^>]*onclick/.test(h), s + ' -> ' + h);
    assert.ok(!/<script/.test(h), s + ' -> ' + h);
    assert.ok((h.match(/<a /g) || []).length === 1 && /href="https:\/\/a\.example\/"/.test(h), s + ' -> ' + h);
  });
});

test('mdBlocks: split at the fixed headings only, text before the first stays first, a fence hides a heading', () => {
  const b = C.mdBlocks('Task\n\n## Plan\nsteps\n## Context\nstays inside\n\n```\n## Result\n```\n\n## Result of s#1\nr\n\n---\n\n## Delegate · 2026-11-05\nq\n## Answer (read 2026-11-05)\na\n## Planet\nstays');
  assert.deepEqual(b.map(x => x.split('\n')[0]), ['Task', '## Plan', '## Result of s#1', '## Delegate · 2026-11-05', '## Answer (read 2026-11-05)']);
  assert.ok(b[1].includes('## Context') && b[1].includes('## Result\n'));
  assert.ok(!/---\s*$/.test(b[2]), 'a closing rule is not repeated');
  assert.ok(b[4].includes('## Planet'));
});

test('answerSection and setAnswer: last heading, stops at ## Links, the prompt is not the answer, other bytes stay', () => {
  const body = `Task\r\n\r\n## Your answer\nold\n\n## Plan\n| a |\n\n## Your answer\n${PROMPT}\n\n## Links\n- [p](https://github.com/x)\n`;
  assert.equal(C.answerSection(body).text, '');
  const w = C.setAnswer(body, 'Yes\n## Not a block\ndo it');
  assert.equal(C.answerSection(w).text, 'Yes\n## Not a block\ndo it');
  assert.ok(w.startsWith(`Task\r\n\r\n## Your answer\nold\n\n## Plan\n| a |\n\n## Your answer\n${PROMPT}\nYes\n`));
  assert.ok(w.endsWith('\n\n## Links\n- [p](https://github.com/x)\n'));
  assert.equal(C.answerSection('no section'), null);
  assert.equal(C.setAnswer('no section', 'x'), 'no section');
  assert.equal(C.answerSection(`a\n## Your answer\n${PROMPT}\nmine`).text, 'mine');
});

test('cardView: newest first, open answer on top, links last; a check card keeps stored order', () => {
  const d = `Task\n\n## Plan\np\n\n## Result\nr\n\n---\n\n## Delegate · d\nq\n\n## Your answer\n${PROMPT}\n`;
  const v = C.cardView(d, { answerable: true });
  assert.equal(v.answer, true);
  assert.deepEqual(v.blocks.map(x => x.split('\n')[0]), ['## Delegate · d', '## Result', '## Plan', 'Task']);
  assert.ok(!v.blocks.join().includes('## Your answer'));
  const v2 = C.cardView(d, { answerable: false });
  assert.equal(v2.answer, false);
  assert.equal(v2.blocks[0].split('\n')[0], '## Your answer');
  const answered = C.cardView(C.setAnswer(d, 'done'), { answerable: true });
  assert.equal(answered.answer, false, 'an answered section is an ordinary block');
  const card = `## What was done\nw\n\n## Deviations\nv\n\n## How to answer\nh\n\n## Your answer\n${PROMPT}\n\n## Links\n- [p](https://github.com/x)`;
  const c = C.cardView(card, { check: true, answerable: true });
  assert.equal(c.answer, true);
  assert.equal(c.blocks.length, 1);
  assert.ok(c.blocks[0].indexOf('## What was done') < c.blocks[0].indexOf('## Deviations') && c.blocks[0].indexOf('## Deviations') < c.blocks[0].indexOf('## How to answer'));
  assert.equal(c.links, '## Links\n- [p](https://github.com/x)');
  const html = C.cardViewHtml(c);
  assert.ok(html.indexOf('What was done') < html.indexOf('rel="noopener noreferrer"'), 'links last');
  assert.equal(C.cardViewHtml(v).split('md-blockrule').length - 1, 3, 'a rule between the blocks');
});

test('cardDesc: the first paragraph only, no table on a small card; Show more shows the whole text', () => {
  const md = '## Plan\n\nFirst line\nsecond line\n\n| a | b |\n|---|---|\n| 1 | 2 |';
  assert.equal(C.firstParagraph(md), 'First line\nsecond line');
  const s = C.cardDesc(md, 100, false);
  assert.deepEqual({ ...s }, { md: 'First line\nsecond line', hasMore: true });
  assert.ok(!C.renderMd(s.md).includes('<table'));
  assert.equal(C.cardDesc(md, 100, true).md, md);
  assert.deepEqual({ ...C.cardDesc('short', 100, false) }, { md: 'short', hasMore: false });
  assert.deepEqual({ ...C.cardDesc('hello world this is long', 8, false) }, { md: 'hello …', hasMore: true });
  assert.equal(C.firstParagraph('| a |\n|---|\n| 1 |'), '| a |');
});

test('answerDecision: status done for every decision card, with no kind and with a kind (check, delegate close at once)', () => {
  const card = kind => ({ status: 'open', details: { other: 1, decision: Object.assign({ v: 1, label_1: 'Accept', label_0: 'Needs changes', answer: null }, kind ? { kind } : {}) } });
  assert.equal(C.answerDecision(card(null), 1, 'm', NOW).status, 'done');
  ['check', 'delegate'].forEach(k => {
    const ch = C.answerDecision(card(k), 0, 'm', NOW);
    assert.equal(ch.status, 'done', k);
    assert.equal(ch.details.decision.answer, 0);
    assert.equal(ch.details.decision.kind, k);
    assert.equal(ch.details.other, 1);
  });
  const applied = card('check'); applied.details.decision.applied_at = NOW;
  assert.equal(C.answerDecision(applied, 1, 'm', NOW), null);
  assert.equal(C.decisionKind(card('check')), 'check');
  assert.equal(C.decisionKind(card(null)), null);
});

test('rowToTask keeps ai as data; taskToPatch never writes it', () => {
  const ai = { check: { n: 1 } };
  const t = C.rowToTask({ id: 'i', list_id: 'L', num: 1, title: 'x', status: 'waiting', ai });
  assert.deepEqual({ ...t.ai }, ai);
  assert.notEqual(t.ai, ai);
  assert.equal(C.rowToTask({ id: 'i', list_id: 'L', num: 1, title: 'x' }).ai, null);
  assert.ok(!('ai' in C.taskToPatch(t)));
});

test('awaitingCheck reads the data, not the tag; readOnlyTask', () => {
  const w = check => ({ status: 'waiting', ai: { check } });
  assert.equal(C.awaitingCheck(w({ n: 1 })), true);
  assert.equal(C.awaitingCheck(w({ n: 2, settled_n: 1 })), true);
  assert.equal(C.awaitingCheck(w({ n: 2, settled_n: 2 })), false);
  assert.equal(C.awaitingCheck({ status: 'open', ai: { check: { n: 1 } } }), false);
  assert.equal(C.awaitingCheck({ status: 'waiting', ai: null }), false);
  assert.equal(C.awaitingCheck({ status: 'waiting' }), false);
  assert.equal(C.readOnlyTask({ status: 'done' }, false), true);
  assert.equal(C.readOnlyTask({ status: 'cancelled' }, false), true);
  assert.equal(C.readOnlyTask({ status: 'open' }, true), true);
  assert.equal(C.readOnlyTask({ status: 'waiting' }, false), false);
  assert.equal(C.readOnlyTask(null, false), false);
});

test('continueLink: the latest do, else the latest plan; a bad id or ref gives none', () => {
  const A = '11111111-2222-3333-4444-555555555555', B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', Z = '99999999-2222-3333-4444-555555555555';
  const t = sessions => ({ num: 15, ai: { sessions } });
  const c = C.continueLink(t([{ session_id: Z, role: 'do' }, { session_id: A, role: 'do' }, { session_id: B, role: 'plan' }, { session_id: Z, role: 'mother' }]), 'homeos-game_1');
  assert.equal(c.sid, A);
  assert.equal(c.href, `homeos-claude://continue?sid=${A}&ref=homeos-game_1%2315`);
  assert.equal(c.command, `claude --resume ${A} --fork-session`);
  assert.equal(C.continueLink(t([{ session_id: B, role: 'plan' }, { session_id: Z, role: 'mother' }]), 's').sid, B);
  assert.equal(C.continueLink(t([{ session_id: Z, role: 'mother' }]), 's'), null);
  assert.equal(C.continueLink(t([]), 's'), null);
  assert.equal(C.continueLink({ num: 1, ai: null }, 's'), null);
  assert.equal(C.continueLink({ num: 1 }, 's'), null);
  ['x', A + '&x=1', A + ' ', 'rm -rf; ' + A].forEach(id => assert.equal(C.continueLink(t([{ session_id: id, role: 'do' }]), 's'), null, id));
  ['Bad Slug', 'a&b', 'a#b', '', undefined].forEach(sl => assert.equal(C.continueLink(t([{ session_id: A, role: 'do' }]), sl), null, String(sl)));
});

test('click to edit (2026-11-07): an edited description and a typed answer are both kept (notesNow = setAnswer(raw, answer))', () => {
  const md = '## What was done\nA thing.\n\n## Your answer\n' + C.ANSWER_PROMPT + '\n\n## Links\n- [a](https://x.y/a)\n';
  const raw = md.replace('A thing.', 'A thing, edited.').replace(/\s+$/, '');
  const out = C.setAnswer(raw, 'Please redo it');
  assert.ok(out.includes('A thing, edited.'), 'the description edit');
  assert.equal(C.answerSection(out).text, 'Please redo it', 'the answer in its place');
  assert.ok(out.endsWith('## Links\n- [a](https://x.y/a)'), 'the links stay last');
  // the rendered description of the edited raw text still keeps the answer box apart (answer section empty there)
  assert.equal(C.cardView(raw, { check: true, answerable: true }).answer, true);
});

test('D95: a check on the task itself is answered without closing the task; the legacy check card still closes at once', () => {
  const task = { status: 'waiting', ai: { check: { n: 1, card_id: 'I1' } }, details: { decision: { v: 1, kind: 'check', in_place: true, round: 1, label_1: 'Accept', label_0: 'Needs changes', answer: null } } };
  const ch = C.answerDecision(task, 1, 'anastasiia', NOW);
  assert.equal(ch.status, undefined, 'the task stays waiting: settle.js moves it');
  assert.equal(ch.details.decision.answer, 1);
  assert.equal(ch.details.decision.in_place, true);
  assert.equal(C.inPlaceCheck(task), true);
  assert.equal(C.checkCard(task), false);
  assert.match(C.checkWaitNote(task), /answer it here/);
  assert.match(C.doneBlock(task), /answer it here/);
  const legacy = { status: 'open', details: { decision: { v: 1, kind: 'check', label_1: 'Accept', label_0: 'Needs changes', answer: null } } };
  assert.equal(C.answerDecision(legacy, 1, 'm', NOW).status, 'done');
  assert.equal(C.checkCard(legacy), true);
  assert.match(C.checkWaitNote(legacy), /its check card/);
});

test('D95: the check block is a block of its own, newest first; its open answer section shows the box', () => {
  const md = 'Do the thing.\n\n## Plan\nsteps\n\n---\n\n## Check · 2026-12-14 10:00 (round 1)\n## What was done\nBuilt it.\n## How to check it\nOpen it.\n## Your answer\n' + C.ANSWER_PROMPT + '\n\n## Links\n- [a](https://github.com/o/r/blob/x/a)';
  const v = C.cardView(md, { check: false, answerable: true });
  assert.equal(v.answer, true);
  assert.match(v.blocks[0], /^## Check · 2026-12-14/);
  assert.match(v.links, /^## Links/);
});

test('D95: a task accepted and waiting for its deploy', () => {
  const t = { status: 'waiting', ai: { check: { n: 1, settled_n: 1 }, deploy: { state: 'pending' } } };
  assert.equal(C.awaitingDeploy(t), true);
  assert.equal(C.awaitingCheck(t), false);
  assert.match(C.doneBlock(t), /closes by itself once its deploy has passed/);
  assert.equal(C.awaitingDeploy({ status: 'done', ai: { deploy: { state: 'done' } } }), false);
});

// W4-1 (card contract C9, C10): the decision block from ai.delegate; test/fixtures/delegate-contract.json is a full contract
import { readFileSync } from 'node:fs';
const DCON = JSON.parse(readFileSync(new URL('./fixtures/delegate-contract.json', import.meta.url), 'utf8')).delegate;

test('delegateView: a full contract in the order of the block, the named fields only', () => {
  const v = C.delegateView({ ai: { delegate: Object.assign({ secret_extra: 'x' }, DCON) } });
  assert.equal(v.cannot, 'Publish the release: the deploy needs the Cloudflare account.', 'the label says Cannot once');
  assert.equal(v.reason, DCON.reason);
  assert.equal(v.summary, DCON.summary);
  assert.deepEqual(v.facts, DCON.facts);
  assert.equal(v.tried.length, 2);
  assert.equal(C.dvTriedLine(v.tried[0]), 'deploy: wrangler pages deploy → exit 1 (Authentication error [code: 10000])');
  assert.equal(C.dvTriedLine(v.tried[1]), 'token: read CLOUDFLARE_API_TOKEN → missing');
  assert.deepEqual(v.need.map(n => n.label), ['Who', 'Account or organisation', 'Role or permission']);
  assert.equal(v.blocker, 'access');
  assert.match(v.blockerWord, /account or permission/);
  assert.equal(v.host, 'MDENYSIUK-PERS');
  assert.equal(v.at, DCON.at);
  assert.deepEqual(v.why, { rule: 'e0-deploy', mode: 'guided', source: 'list' });
  assert.deepEqual(v.options.map(o => [o.id, o.doneBy, !!o.warn]), [['A', 'person', true], ['B', 'board', false], ['C', 'harness', false]]);
  assert.match(v.options[0].warn, /your own sign-in or account/);
  assert.equal(v.options[0].effect, 'the next run deploys');
  assert.equal(JSON.stringify(v).includes('secret_extra'), false, 'only named fields');
});

test('delegateView: a person-hands option without access is warned harder; an old card is null; missing fields are empty', () => {
  const v = C.delegateView({ ai: { delegate: Object.assign({}, DCON, { blocker: 'policy' }) } });
  assert.match(v.options[0].warn, /blocker is policy: a person's hands are meant only for access/);
  // an older card (before the contract): question and reason only; the window keeps parsing the card text
  assert.equal(C.delegateView({ ai: { delegate: { card: true, question: '1. Which?', reason: 'stuck' } } }), null);
  assert.equal(C.delegateView({ ai: null }), null);
  assert.equal(C.delegateView(null), null);
  const m = C.delegateView({ ai: { delegate: { cannot: 'Cannot read the file.', options: [{ label: 'A) Retry' }, { nope: 1 }, 'B) text'] } } });
  assert.deepEqual([m.summary, m.facts, m.tried, m.need, m.host, m.at, m.blocker], ['', [], [], [], '', '', '']);
  assert.deepEqual(m.options.map(o => [o.label, o.doneBy, o.warn]), [['A) Retry', '', '']]);
  assert.equal(C.delegateView({ ai: { delegate: { blocker: 'bogus', cannot: 'x' } } }).blocker, '', 'unknown blocker dropped');
});

test('dvOptionFor: the contract option behind an answer chip, by letter or label', () => {
  const v = C.delegateView({ ai: { delegate: DCON } });
  assert.equal(C.dvOptionFor(v, 'A) Add the token').id, 'A');
  assert.equal(C.dvOptionFor(v, 'C: retry later').id, 'C');
  assert.equal(C.dvOptionFor(v, 'B) Skip the deploy this time').doneBy, 'board');
  assert.equal(C.dvOptionFor(v, 'Z) nothing'), null);
  assert.equal(C.dvOptionFor(null, 'A) x'), null);
});

test('the web window and the phone sheet draw the W4-1 block from C.delegateView, Facts open', () => {
  const web = readFileSync(new URL('../TasksDashboard.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
  for (const [name, src] of [['web', web], ['app', app]]) {
    assert.match(src, /C\.delegateView\(t\)/, name);
    assert.match(src, /<summary>What the task is<\/summary>/, name);
    assert.match(src, /open><summary>Facts<\/summary>/, name);
    assert.match(src, /Asked from /, name);
    assert.match(src, /Why it asked/, name);
    assert.match(src, /dv-warn/, name);
  }
});

test('W4-1b lastRunMode: the newest session entry when it ran as another mode than set; lastRunText', () => {
  const ss = [
    { name: 'do-a-1', at: '2026-12-19T08:00:00Z', effective: 'ai_brain', host: 'LAPTOP' },
    { name: 'do-a-2', at: '2026-12-19T10:00:00Z', effective: 'guided', why: 'AI Brain was not set by a household person: Guided', host: 'MDENYSIUK-PERS' },
    { name: 'plan-a', at: '2026-12-19T09:00:00Z', effective: 'ai_brain' }
  ];
  const r = C.lastRunMode({ ai: { sessions: ss } }, 'ai_brain');
  assert.deepEqual([r.mode, r.name, r.host, r.session], ['guided', 'Mixed', 'MDENYSIUK-PERS', 'do-a-2']);
  assert.equal(C.lastRunText(r, '2026-12-19 10:00'), 'last run: Mixed · AI Brain was not set by a household person: Guided · MDENYSIUK-PERS · 2026-12-19 10:00');
  assert.equal(C.lastRunMode({ ai: { sessions: ss } }, 'guided'), null, 'the same as set: nothing');
  assert.equal(C.lastRunMode({ ai: { sessions: [{ name: 'old', at: '2026-12-20T00:00:00Z' }].concat(ss) } }, 'ai_brain'), null, 'the newest has no effective: nothing');
  assert.equal(C.lastRunMode({ ai: { sessions: [{ at: 'x', effective: 'guided', why: ['a', 'b', 3] }] } }, 'ai_brain').why, 'a; b');
  assert.equal(C.lastRunMode({ ai: {} }, 'ai_brain'), null);
  assert.equal(C.lastRunMode(null, 'ai_brain'), null);
  assert.equal(C.lastRunText(null, 'x'), '');
  const web = readFileSync(new URL('../TasksDashboard.html', import.meta.url), 'utf8'), app = readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
  assert.match(web, /C\.lastRunMode\(t, C\.autonomyOf\(t, ctx\)\.mode\)/);
  assert.match(app, /C\.lastRunMode\(t, C\.autonomyOf\(t, autoCtx\(t\)\)\.mode\)/);
});

test('W4-3 leaseView, leaseWarn and the host on continueLink', () => {
  const NOWMS = Date.parse('2026-12-19T10:00:00Z');
  const lease = (o = {}) => ({ status: 'open', ai: { lease: Object.assign({ holder: 'do-tasks-3', until: '2026-12-19T10:30:00Z', host: 'MDENYSIUK-PERS', claimed_at: '2026-12-19T09:30:00Z', beat_at: '2026-12-19T09:52:00Z' }, o) } });
  const v = C.leaseView(lease(), NOWMS);
  assert.deepEqual([v.holder, v.host, v.ageMin, v.stale, v.chip], ['do-tasks-3', 'MDENYSIUK-PERS', 8, false, 'do-tasks-3 · MDENYSIUK-PERS']);
  assert.equal(v.line, 'Held by do-tasks-3 on MDENYSIUK-PERS · beat 8 min ago');
  assert.equal(C.leaseWarn(lease(), NOWMS, 'move it'), 'An agent on MDENYSIUK-PERS holds this task (do-tasks-3): move it anyway?');
  // within the 5 minutes' grace still held; after it stale, and a stale lease asks nothing
  assert.equal(C.leaseView(lease({ until: '2026-12-19T09:57:00Z' }), NOWMS).stale, false);
  const st = C.leaseView(lease({ until: '2026-12-19T09:50:00Z' }), NOWMS);
  assert.equal(st.stale, true); assert.match(st.chip, /^stale · /); assert.match(st.line, /^Stale: .* its lease ran out/);
  assert.equal(C.leaseWarn(lease({ until: '2026-12-19T09:50:00Z' }), NOWMS), '');
  assert.equal(C.leaseView(lease({ beat_at: undefined }), NOWMS).ageMin, 30, 'no beat yet: the claim time');
  assert.equal(C.leaseView({ status: 'done', ai: lease().ai }, NOWMS), null, 'closed');
  assert.equal(C.leaseView({ status: 'open', ai: {} }, NOWMS), null, 'released');
  assert.equal(C.leaseWarn(null, NOWMS), '');
  const sid = '5168303d-609e-4627-bad9-78d02d71674a';
  const c = C.continueLink({ num: 3, ai: { sessions: [{ role: 'do', session_id: sid, host: 'LAPTOP-1' }] } }, 'tasks');
  assert.equal(c.host, 'LAPTOP-1'); assert.equal(c.ranOn, 'ran on LAPTOP-1');
  assert.equal(C.continueLink({ num: 3, ai: { sessions: [{ role: 'do', session_id: sid }] } }, 'tasks').ranOn, '');
  const web = readFileSync(new URL('../TasksDashboard.html', import.meta.url), 'utf8'), app = readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
  for (const v2 of ["'move it'", "'complete it'", "'cancel it'"]) { assert.ok(web.includes(v2), 'web ' + v2); assert.ok(app.includes(v2), 'app ' + v2); }
  assert.match(web, /C\.leaseView\(t, Date\.now\(\)\)/); assert.match(app, /C\.leaseView\(t, Date\.now\(\)\)/);
});

test('W4-5b originOf: the origin line of an agent-made child or repair task; null for a task a person made', () => {
  const kid = { ai: { origin: { child: true, parent_gid: '1000', parent_id: 'p', reason: 'decomposition', key: 'collector', by: 'plan-l-1', at: '2026-12-18T10:00:00Z' } } };
  assert.equal(C.originOf(kid).line, 'made by plan-l-1 · reason decomposition · from #1000');
  assert.equal(C.originOf({ ai: { origin: Object.assign({}, kid.ai.origin, { plan_version: 2 }) } }).line, 'made by plan-l-1 · reason decomposition · from plan v2 of #1000');
  const rep = C.originOf({ ai: { origin: { parent_gid: '9610', reason: 'blocker', session: 'mother-homeos-voice-satellites' } } });
  assert.equal(rep.line, 'made by mother-homeos-voice-satellites · reason blocker · from #9610');
  assert.equal(rep.child, false);
  assert.equal(C.originOf({ ai: { origin: { parent_gid: 'x;y' } } }), null, 'a bad gid and no reason');
  assert.equal(C.originOf({ ai: {} }), null);
  assert.equal(C.originOf(null), null);
  const web = readFileSync(new URL('../TasksDashboard.html', import.meta.url), 'utf8'), app = readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
  assert.match(web, /role === 'child' \? C\.originOf\(x\)/, 'the reason chip in the subtask list');
  assert.match(web, /g && g\.depth \? C\.originOf\(t\)/, 'the reason on a grouped child card');
  assert.match(web, /forigin/); assert.match(app, /forigin/);
});

// HomeOS wave 5 #10: links open in a new tab with no opener and no referrer; only http(s), never javascript:
test('links: http(s) only, target _blank, rel noopener noreferrer; javascript: and data: stay text', () => {
  assert.equal(C.renderInline('see https://example.com/x'), 'see <a href="https://example.com/x" target="_blank" rel="noopener noreferrer">https://example.com/x</a>');
  assert.ok(!/<a /.test(C.renderInline('[x](javascript:alert(1))')));
  assert.ok(!/<a /.test(C.renderInline('javascript:alert(1)')));
  assert.ok(!/<a /.test(C.renderInline('[x](data:text/html,1)')));
  assert.ok(!/<a /.test(C.renderMd('[x](JaVaScRiPt:alert(1))')));
  assert.match(C.renderMd('- item https://a.example/p?q=1'), /href="https:\/\/a\.example\/p\?q=1" target="_blank" rel="noopener noreferrer"/);
});

// HomeOS wave 5 #14: the plan approval is one more question of the Decision section
test('plan question: Approve approves; Changes needed or an own answer writes the line approve.js reads', () => {
  const q = C.planQuestion(2);
  assert.deepEqual(q.options, ['Approve plan v2', 'Changes needed']);
  assert.equal(q.plan, 2);
  assert.deepEqual(C.planAnswer(q, 'Approve plan v2'), { approve: true });
  assert.deepEqual(C.planAnswer(q, 'Changes needed'), { line: 'Changes needed' });
  assert.deepEqual(C.planAnswer(q, 'use the cheaper model'), { line: 'Changes needed: use the cheaper model' });
  assert.equal(C.planAnswer(q, '  '), null);
  // the line ends the plan's wait: planReadyOf reads it after the plan line
  const t = { status: 'open', notes: 'Plan v2 ready for approval\n\n## Your answer\nChanges needed: x', ai: {} };
  assert.equal(C.planReadyOf(t), null);
});
