// Continue in Claude never clicks silently (homeos-tasks#208): the core helper continueFeedback for each reason. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const C = require('../app/td-core.js');

const SID = '5168303d-609e-4627-bad9-78d02d71674a', CMD = 'claude --resume ' + SID + ' --fork-session';

test('no-handler: the reason, the real installer path and the command to copy', () => {
  const f = C.continueFeedback('no-handler', CMD);
  assert.equal(f.reason, 'no-handler');
  assert.match(f.text, /Nothing opened on this computer/);
  assert.ok(f.text.includes('HomeOS-TasksBoardHarness/tools/install-continue-handler.ps1'));
  assert.equal(f.command, CMD);
  assert.equal(C.CONTINUE_INSTALL, 'HomeOS-TasksBoardHarness/tools/install-continue-handler.ps1');
});

test('no-handler: a command that is not a clean resume command is not offered', () => {
  for (const bad of ['', null, undefined, 'rm -rf /', CMD + '; calc', 'claude --resume x --fork-session']) {
    const f = C.continueFeedback('no-handler', bad);
    assert.equal(f.command, '');
    assert.match(f.text, /install-continue-handler\.ps1\.$/);
  }
});

test('no-session: says there is nothing to continue, no command', () => {
  const f = C.continueFeedback('no-session');
  assert.equal(f.reason, 'no-session');
  assert.match(f.text, /no plan or do session/);
  assert.equal(f.command, '');
});

test('the board link carries the command and the tooltip names the real path; no button without a session', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'TasksDashboard.html'), 'utf8');
  assert.ok(!page.includes('tools/continue/install-continue-handler.ps1 once'), 'old tooltip path');
  assert.match(page, /data-cmd="' \+ esc\(c\.command\)/);
  assert.match(page, /document\.addEventListener\('click', continueWatch, true\)/);
  assert.equal(C.continueLink({ num: 3, ai: { sessions: [] } }, 'tasks'), null);
  assert.equal(C.continueLink({ num: 3, ai: { sessions: [{ role: 'do', session_id: SID }] } }, 'tasks').command, CMD);
});
