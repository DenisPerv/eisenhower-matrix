// prefs.saveCloses (Card layout, Options; homeos-tasks#210): does Save on an open task close it. Off by default.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const C = require('../app/td-core.js');

test('saveCloses: off by default, booleans kept, anything else falls back', () => {
  assert.equal(C.PREFS_DEFAULTS.saveCloses, false);
  assert.equal(C.prefsFromRow(null).saveCloses, false);
  assert.equal(C.prefsFromRow({}).saveCloses, false);
  assert.equal(C.prefsFromRow({ saveCloses: true }).saveCloses, true);
  assert.equal(C.prefsFromRow({ saveCloses: false }).saveCloses, false);
  for (const v of ['true', 1, null, {}, []]) assert.equal(C.prefsFromRow({ saveCloses: v }).saveCloses, false);
});

test('saveCloses: round trip through rowFromPrefs and prefsFromRow', () => {
  for (const v of [true, false]) {
    const row = C.rowFromPrefs('u1', C.prefsFromRow({ saveCloses: v }));
    assert.equal(row.prefs.saveCloses, v);
    assert.equal(C.prefsFromRow(JSON.parse(JSON.stringify(row.prefs))).saveCloses, v);
  }
});

test('saveCloses: both clients offer the switch and read it on Save', () => {
  const web = fs.readFileSync(path.join(__dirname, '..', 'TasksDashboard.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');
  assert.match(web, /data-save-closes/);
  assert.match(web, /Save closes the task/);
  assert.match(web, /else if \(!t \|\| saveCloses\) deck\.dlg\.close\(\)/);
  assert.match(app, /id="cl-save-closes"/);
  assert.match(app, /if \(D\.prefs\.saveCloses\)/);
});
