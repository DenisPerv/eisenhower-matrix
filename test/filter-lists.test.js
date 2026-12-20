// HomeOS #26 follow-up (Maksym, 2026-12-20: "the Lists filter is not remembered, I set it from zero every time"): the Lists selection is the
// top-level preferences key filterLists, so merge_preferences (by top-level key) never overwrites it with a write of another filter.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const C = require(path.join(__dirname, '..', 'app', 'td-core.js'));

test('prefsFromRow: filterLists is the Lists selection; a row from before keeps filters.lists', () => {
  assert.deepEqual(C.prefsFromRow({ filters: { lists: ['a'] }, filterLists: ['b', 'c', 'b'] }).filters.lists, ['b', 'c']);
  assert.deepEqual(C.prefsFromRow({ filters: { lists: ['a'] } }).filters.lists, ['a']);
  assert.deepEqual(C.prefsFromRow({ filterLists: [] , filters: { lists: ['a'] } }).filters.lists, [], 'an empty selection saved on purpose stays empty');
  assert.deepEqual(C.prefsFromRow({ filterLists: [1] }).filters.lists, [], 'not strings: ignored');
});

test('a write of another filter carries no list selection: filters has no lists, filterLists is its own key', () => {
  const web = fs.readFileSync(path.join(__dirname, '..', 'TasksDashboard.html'), 'utf8');
  assert.match(web, /filters: \{ mine: st\.mine, due: st\.due, from: st\.dueFrom, to: st\.dueTo, tags: \[\.\.\.st\.tags\], cats: \[\.\.\.st\.cats\], low: st\.lowc \}, filterLists: \[\.\.\.st\.lists\],/);
  const base = { filters: { mine: false }, filterLists: ['x', 'y'] }, next = { filters: { mine: true }, filterLists: ['x', 'y'] };
  const d = C.prefsDiff(base, next);
  assert.deepEqual(Object.keys(d.patch), ['filters'], 'Mine on writes only filters; the lists another device chose stay');
});
