#!/usr/bin/env node
// End-to-end test of TasksDashboard.html against the live TasksDashboardDB, through a headless Chrome / Edge DevTools connection.
// node test/e2e.mjs --env <file> --out <dir> [--smoke] [--group auth|data|sync|archive|errors|ui|filters|lists|searchrow|appfilters|links|card|harness|guests|request|smoke] [--page <html>]
//   [--url <https origin or page> [--access-env <file>]]
// Without --url the page is the local file (file://). With --url it is <origin>/ or the page path given (https://host/board/, a
// directory path ending in /), and sessions are seeded on <origin>/version.json
// (same origin, same storage); --access-env adds the Cloudflare Access service-token headers to requests for that origin only.
// No dependencies. Real sessions come from a REST sign-in in Node, seeded into the page's td.auth (or, for the hand-over from
// /signin, into sessionStorage td.request.auth); the page has no password form (Google only since 2026-10-30), so nothing is
// ever typed into it. Writes stay in the _selftest list (and test lists it creates and archives; guests: see gGuests). The
// transport never logs CDP parameters.
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readEnv, missingEnv, connect, loadCore, APP_HTML, e2eArgs, hostedOrigin, accessCreds, accessHeaders, strayHosts, guestLogins, guestLeaks } from '../cli/lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = e2eArgs(process.argv.slice(2));
let ORIGIN = null, PAGE_PATH = '/', ACCESS = null; // --url (origin, page path) and --access-env, set in main
const GROUPS = ['auth', 'data', 'sync', 'archive', 'errors', 'ui', 'filters', 'lists', 'searchrow', 'appfilters', 'links', 'card', 'harness', 'answers', 'guests', 'request'];
const want = args.smoke ? ['smoke'] : args.group ? String(args.group).split(',') : GROUPS;
// the request group alone needs no login and no live database: every auth and RPC call is answered in the browser
const OFFLINE = want.every(g => g === 'request');
const OUT = path.resolve(args.out || path.join(os.tmpdir(), 'td-e2e-' + Date.now()));
const PAGE = path.resolve(args.page || APP_HTML);
const RUN = 'e2e-' + new Date().toISOString().replace(/\D/g, '').slice(2, 12);
// a Cyrillic name new on every run (no ASCII letters or digits, so the slug is list-xxxxxx): since db/012 a same name as an
// archived list of an earlier run is refused with Restore, so a fixed name would fail from the second run on
const CYR_LIST = 'Тестовий список ' + RUN.slice(4).replace(/\d/g, (d) => 'абвгдежзик'[d]);
const sleep = ms => new Promise(r => setTimeout(r, ms));
// real key presses (CDP Input): implicit form submission and the dialog's Escape only follow trusted keys. Modifiers: Alt 1
const KEYS = { Enter: { code: 'Enter', vk: 13, text: '\r' }, Escape: { code: 'Escape', vk: 27 }, F2: { code: 'F2', vk: 113 }, ArrowUp: { code: 'ArrowUp', vk: 38 }, ArrowDown: { code: 'ArrowDown', vk: 40 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 }, ArrowRight: { code: 'ArrowRight', vk: 39 }, PageUp: { code: 'PageUp', vk: 33 }, PageDown: { code: 'PageDown', vk: 34 }, Tab: { code: 'Tab', vk: 9 } };
const rows = [], leftovers = [], kpiTimes = [], reviewApiTimes = [], timelineTimes = [];
let pass = 0, fail = 0, skipped = 0;
const check = (group, what, ok, note) => { ok ? pass++ : fail++; rows.push(`| ${group} | ${what} | ${ok ? 'pass' : 'FAIL'} | ${String(note || '').replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 160)} |`); console.log(`${ok ? 'pass' : 'FAIL'} ${group}: ${what}`); };
// a check that cannot run here (a login missing from the env): reported, never counted as passed or failed
const skip = (group, what, note) => { skipped++; rows.push(`| ${group} | ${what} | skipped | ${String(note || '').replace(/\|/g, '/')} |`); console.log(`skip ${group}: ${what} (${note})`); };

// ---- browser ----
function findBrowser() {
  const c = [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1181', 'chrome-win', 'chrome.exe'),
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  return c.find(p => p && fs.existsSync(p));
}
async function launch() {
  const exe = findBrowser();
  if (!exe) throw new Error('no Chrome, Edge or Playwright chromium found');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-e2e-profile-'));
  const proc = spawn(exe, ['--headless=new', '--user-data-dir=' + dir, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', 'about:blank'], { stdio: 'ignore', windowsHide: true });
  const portFile = path.join(dir, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
  const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('DevTools connection failed')); });
  let id = 0;
  const waiting = new Map(), listeners = new Set();
  ws.onmessage = m => {
    const msg = JSON.parse(m.data);
    if (msg.id && waiting.has(msg.id)) { const w = waiting.get(msg.id); waiting.delete(msg.id); msg.error ? w.rej(new Error(w.method + ' failed')) : w.res(msg.result); }
    else if (msg.method) listeners.forEach(l => l(msg));
  };
  // never logs parameters: a failure names only the method
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; waiting.set(i, { res, rej, method }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const close = () => { try { ws.close(); } catch (e) {} try { proc.kill(); } catch (e) {} setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} }, 1500); };
  return { send, on: l => { listeners.add(l); return () => listeners.delete(l); }, close };
}

// one tab in a browser context; console errors and the hosts it contacts are recorded
async function tab(B, ctxId, opts = {}) {
  const { targetId } = await B.send('Target.createTarget', { url: 'about:blank', browserContextId: ctxId });
  const { sessionId } = await B.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => B.send(m, p, sessionId);
  const T = { sessionId, targetId, ctxId, errors: [], hosts: new Set(), requests: [], paused: null };
  B.on(msg => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Runtime.exceptionThrown') T.errors.push((msg.params.exceptionDetails.exception || {}).description || msg.params.exceptionDetails.text);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') T.errors.push(msg.params.args.map(a => a.value || a.description || '').join(' '));
    if (msg.method === 'Network.requestWillBeSent') { const u = msg.params.request.url; if (/^https?:/.test(u)) { T.hosts.add(new URL(u).host); T.requests.push(u); } }
    if (msg.method === 'Page.javascriptDialogOpening') s('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    // CSP violations and other security messages count as console errors
    if (msg.method === 'Log.entryAdded' && msg.params.entry.source === 'security') T.errors.push('security: ' + msg.params.entry.text);
    if (msg.method === 'Fetch.requestPaused') {
      // the page origin first: the CF-Access headers are added to its requests only (accessHeaders is null for any other origin)
      const h = ACCESS && accessHeaders(msg.params.request, ORIGIN, ACCESS);
      if (h) s('Fetch.continueRequest', { requestId: msg.params.requestId, headers: h }).catch(() => {});
      else if (T.paused) T.paused(msg.params);
      else s('Fetch.continueRequest', { requestId: msg.params.requestId }).catch(() => {});
    }
  });
  await s('Page.enable'); await s('Runtime.enable'); await s('Network.enable'); await s('Log.enable');
  if (ACCESS) await s('Fetch.enable', { patterns: fetchPatterns() });
  T.send = s;
  T.ev = async expr => {
    const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('page script failed: ' + ((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text).split('\n')[0]);
    return r.result.value;
  };
  T.wait = async (expr, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await T.ev(expr)) return true; } catch (e) {} await sleep(150); } return false; };
  T.click = sel => T.ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.click();return true})()`);
  T.text = sel => T.ev(`(document.querySelector(${JSON.stringify(sel)})||{}).textContent||''`);
  T.has = sel => T.ev(`!!document.querySelector(${JSON.stringify(sel)})`);
  T.go = async url => { await s('Page.navigate', { url }); await T.wait('document.readyState==="complete"', 15000); };
  T.reload = async () => { await s('Page.reload', {}); await sleep(300); await T.wait('document.readyState==="complete"', 15000); };
  T.size = (width, height) => s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 700 });
  T.theme = v => s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: v }] });
  T.shot = async name => { const r = await s('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(r.data, 'base64')); return name + '.png'; };
  // real pointer input (CDP Input): a press at (x, y), released at (x2, y2); a hover; a touch swipe of dx px (touch emulation on for it)
  T.mouse = async (x, y, x2 = x, y2 = y) => { await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); await s('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    if (x2 !== x || y2 !== y) for (let i = 1; i <= 5; i++) await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + (x2 - x) * i / 5, y: y + (y2 - y) * i / 5, button: 'left', buttons: 1 });
    await s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', buttons: 0, clickCount: 1 }); };
  T.hover = (x, y) => s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  T.swipe = async (x, y, dx) => { await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }); await s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let i = 1; i <= 5; i++) await s('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * i / 5, y }] });
    await s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await s('Emulation.setTouchEmulationEnabled', { enabled: false }); };
  T.insert = async (sel, text) => { await T.ev(`document.querySelector(${JSON.stringify(sel)}).focus()`); await s('Input.insertText', { text }); };
  T.key = async (key, modifiers = 0) => {
    const k = KEYS[key], base = { modifiers, key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
    await s('Input.dispatchKeyEvent', Object.assign({ type: 'keyDown' }, base, k.text ? { text: k.text, unmodifiedText: k.text } : {}));
    await s('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
  };
  // round 3: the first-login welcome is closed with Later unless a test keeps it (T.keepWelcome)
  // every page starts on the Matrix: a person's saved view (prefs.view, e.g. Review, maybe set by someone using the app meanwhile)
  // has no quadrant + buttons and no cards. Preferences are put back in cleanup
  T.ready = async () => {
    const ok = await T.wait('!document.querySelector(".gate") && !!document.querySelector(".matrix, .ar, .tl, .rvw")', 20000);
    if (ok && !T.keepWelcome) await T.ev('(document.getElementById("wl-later")?.click(),true)');
    if (ok && !T.keepFilters) await T.ev('(document.getElementById("clear")?.click(),true)'); // saved filters must not hide the run's cards
    if (ok && !(await T.has('.matrix'))) { await T.click('[data-view=matrix]'); await T.wait('!!document.querySelector(".matrix")', 5000); }
    return ok;
  };
  T.close = () => B.send('Target.closeTarget', { targetId });
  await T.size(opts.width || 1440, opts.height || 900);
  return T;
}
const ctx = async B => (await B.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId;
const pageUrl = (q = '') => (ORIGIN ? ORIGIN + PAGE_PATH : pathToFileURL(PAGE).href) + q;
// a page on the app's origin that runs no app code: seed.html beside the report, or the hosted version.json
const seedUrl = () => ORIGIN ? ORIGIN + '/version.json' : pathToFileURL(path.join(OUT, 'seed.html')).href;
const where = () => ORIGIN || 'file://';
const onlyHosts = () => ORIGIN ? 'only the Supabase host and the page origin are contacted' : 'only the Supabase host is contacted';
// a session made in Node, written into the page's own storage (same origin) before the app loads
async function seed(T, session, kind = 'local') {
  await T.go(seedUrl());
  await T.ev(`(()=>{localStorage.removeItem('td.auth');sessionStorage.removeItem('td.auth');${kind === 'local' ? 'localStorage' : 'sessionStorage'}.setItem('td.auth',${JSON.stringify(JSON.stringify({ refresh_token: session.refresh_token }))});return true})()`);
}
// signin.html's hand-over: its session in this tab's sessionStorage (td.request.auth) and the Stay box of the page that sent
// the visitor there (td.signin.stay), as signin.html leaves them before location.replace to /board/
async function seedSignin(T, session, stay) {
  await T.go(seedUrl());
  const s = { access_token: session.access_token, refresh_token: session.refresh_token, expires_at: session.expires_at, email: (session.user && session.user.email) || '' };
  await T.ev(`(()=>{localStorage.removeItem('td.auth');sessionStorage.removeItem('td.auth');sessionStorage.setItem('td.request.auth',${JSON.stringify(JSON.stringify(s))});sessionStorage.setItem('td.signin.stay',${JSON.stringify(stay ? '1' : '0')});return true})()`);
}
// signed out: the board's sign-in card (file://, localhost) or, on a hosted origin, the public /signin page (Google only)
const SIGNED_OUT = '(!!document.getElementById("signin") || location.pathname === "/signin")';
const signedOut = (T, ms) => T.wait(SIGNED_OUT, ms);
async function open(T, session, kind) { if (session) await seed(T, session, kind); await T.go(pageUrl()); return T.ready(); }
// Fetch patterns of a tab: the page origin while --access-env is on (headers added), plus a test's own pattern
function fetchPatterns(pattern) {
  return (ACCESS ? [{ urlPattern: ORIGIN + '/*', requestStage: 'Request' }] : []).concat(pattern ? [{ urlPattern: pattern, requestStage: 'Request' }] : []);
}
// answer the next requests matching a URL pattern: fn(params) returns { status, body } or null to let it through
async function intercept(T, pattern, fn) {
  await T.send('Fetch.enable', { patterns: fetchPatterns(pattern) });
  T.paused = async p => {
    // the CORS preflight is answered here, so an intercepted request never reaches the network at all
    if (p.request.method === 'OPTIONS') return T.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 204, body: '', responseHeaders: [
      { name: 'Access-Control-Allow-Origin', value: '*' }, { name: 'Access-Control-Allow-Methods', value: 'GET,POST,PATCH,OPTIONS' },
      { name: 'Access-Control-Allow-Headers', value: 'apikey,authorization,content-type,prefer,x-homeos-via,x-client-info' }, { name: 'Access-Control-Max-Age', value: '0' }] }).catch(() => {});
    const r = fn(p);
    if (!r) return T.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
    return T.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: r.status, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }],
      body: Buffer.from(JSON.stringify(r.body)).toString('base64') }).catch(() => {});
  };
}
const unintercept = async T => { T.paused = null; await (ACCESS ? T.send('Fetch.enable', { patterns: fetchPatterns() }) : T.send('Fetch.disable')).catch(() => {}); };

// ---- main ----
const usage = 'usage: node test/e2e.mjs --env <file> --out <dir> [--group …] [--smoke] [--url <https origin or page, e.g. https://host/board/> [--access-env <file>]]';
// --url: an https origin, or one page path on it ending in / (the app host serves the board at /board/)
function hostedPage(s) {
  let u;
  try { u = new URL(String(s)); } catch (e) { throw new Error('--url: not a URL'); }
  if (u.username || u.password || u.search || u.hash) throw new Error('--url: an origin or a page path only, no query or credentials');
  if (u.pathname !== '/' && !/^\/[a-z0-9-]+\/$/i.test(u.pathname)) throw new Error('--url: the page path must be one folder ending in / (https://host/board/)');
  return { origin: hostedOrigin(u.origin), path: u.pathname };
}
if (typeof args.env !== 'string') { console.error(usage); process.exit(2); }
if (args.url !== undefined) { try { const h = hostedPage(args.url); ORIGIN = h.origin; PAGE_PATH = h.path; } catch (e) { console.error(e.message); process.exit(2); } }
if (args['access-env'] !== undefined) {
  if (!ORIGIN || typeof args['access-env'] !== 'string') { console.error('--access-env <file> needs --url <https origin>\n' + usage); process.exit(2); }
  let a;
  try { a = accessCreds(args['access-env']); } catch (e) { console.error('--access-env: cannot read the file'); process.exit(2); }
  if (a.missing.length) { console.error('access env missing: ' + a.missing.join(', ')); process.exit(2); }
  ACCESS = a;
}
const env = readEnv(args.env);
const miss = OFFLINE ? [] : missingEnv(env, 'maksym').concat(missingEnv(env, 'anastasiia'), missingEnv(env, 'homeos-agent')).filter((x, i, a) => a.indexOf(x) === i);
if (miss.length) { console.error('env missing: ' + miss.join(', ')); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
if (!ORIGIN) fs.writeFileSync(path.join(OUT, 'seed.html'), '<!doctype html><title>seed</title>');
const core = loadCore(PAGE);
const SUPA = env.TASKSDB_URL ? new URL(env.TASKSDB_URL).host : null;
const cli = (...a) => spawnSync(process.execPath, [path.join(HERE, '..', 'cli', 'tasks.mjs'), ...a, '--env', args.env, '--run-id', RUN], { encoding: 'utf8', windowsHide: true });

let B, MK, AN, ST, prefsSnap = {}, testLists = [], testTagLists = [];
// tags round: Maksym's own live tag lists' sort before the run (a list move writes tag_lists.sort; put back in cleanup), and the
// undo steps of the tags-round checks (share by name, Anastasiia's shared test tag list), run first in cleanup
let ownSortSnap = {};
const tagUndo = [];
const canon = v => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(y => [y, x[y]])) : x);
// HomeOS wave 5 #4: the run never writes a person's whole preferences row. A check that sets a value writes only that key (db/054
// rpc/merge_preferences; a database without it: read, merge, write the merged row), and cleanup puts back only the keys that differ
// from the snapshot, so a key the run never touched (another device's change, a newer client's key) is never overwritten
const mergeKeys = async (c, patch, remove = []) => {
  const r = await c.rest('POST', 'rpc/merge_preferences', { p_app: 'tasksdashboard', p_patch: patch, p_remove: remove });
  if (!core.noMergeRpc(r)) return r;
  const cur = await c.rest('GET', 'preferences?select=prefs&profile_id=eq.' + c.uid + '&app=eq.tasksdashboard');
  if (!cur.ok || !cur.json.length) return cur.ok ? { ok: false, err: { message: 'no preferences row' } } : cur;
  return c.rest('PATCH', 'preferences?profile_id=eq.' + c.uid + '&app=eq.tasksdashboard', { prefs: core.mergePrefs(cur.json[0].prefs, patch, remove) });
};
const clients = []; // every session this run made is logged out at the end
const grantFor = async who => { const c = await connect(env, who, { core, via: 'script:e2e', runId: RUN }); clients.push(c); return c.session; };
const mkItem = async (title, extra = {}) => {
  const r = await MK.rest('POST', 'items', Object.assign({ list_id: ST.id, category: 'task', title: `${RUN} ${title}`, quadrant: 'B', sort_key: Date.now() % 100000 }, extra), { Prefer: 'return=representation' });
  if (!r.ok) throw new Error('setup insert failed: ' + r.err.message);
  return r.json[0];
};
const item = async id => (await MK.rest('GET', 'items?select=*&id=eq.' + id)).json[0];
const until = async (fn, ms = 12000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(400); } return v; };

async function setup() {
  if (OFFLINE) return;
  MK = await connect(env, 'maksym', { core, via: 'script:e2e', runId: RUN });
  AN = await connect(env, 'anastasiia', { core, via: 'script:e2e', runId: RUN });
  clients.push(MK, AN);
  for (const [who, c] of [['maksym', MK], ['anastasiia', AN]]) {
    const r = await c.rest('GET', 'preferences?select=prefs&profile_id=eq.' + c.uid + '&app=eq.tasksdashboard');
    prefsSnap[who] = r.ok && r.json.length ? r.json[0].prefs : null;
  }
  const os0 = await MK.rest('GET', `tag_lists?select=id,sort&archived_at=is.null&owner_id=eq.${MK.uid}`);
  if (os0.ok) ownSortSnap = Object.fromEntries(os0.json.map(x => [x.id, x.sort]));
  if (want.includes('smoke')) return;
  const rl = cli('restore-list', '--list', '_selftest', '--as', 'maksym');
  check('setup', '_selftest restored with cli/tasks.mjs restore-list (exit 0, or 8 when not archived)', rl.status === 0 || rl.status === 8, 'exit ' + rl.status);
  ST = (await MK.rest('GET', 'lists?select=id,slug,name,archived_at&slug=eq._selftest')).json[0];
  await MK.rest('POST', 'list_members?on_conflict=list_id,profile_id', [{ list_id: ST.id, profile_id: AN.uid, role: 'editor' }], { Prefer: 'resolution=ignore-duplicates' });
  await MK.rest('PATCH', `list_members?list_id=eq.${ST.id}&profile_id=eq.${AN.uid}`, { role: 'editor' });
}
async function cleanup() {
  if (!MK) return;
  for (const undo of guestUndo.reverse()) { try { await undo(); } catch (e) { leftovers.push('guests cleanup step failed: ' + e.message); } }
  for (const undo of tagUndo.reverse()) { try { await undo(); } catch (e) { leftovers.push('tags-round cleanup step failed: ' + e.message); } }
  for (const [who, c] of [['maksym', MK], ['anastasiia', AN]]) {
    if (prefsSnap[who] === undefined) continue;
    if (prefsSnap[who] === null) { leftovers.push(`a preferences row for ${who} that did not exist before`); continue; }
    // only the keys the run changed go back (no whole-row write): a key that equals the snapshot is not written at all
    const now0 = await c.rest('GET', 'preferences?select=prefs&profile_id=eq.' + c.uid + '&app=eq.tasksdashboard');
    const cur = now0.ok && now0.json[0] ? now0.json[0].prefs : {}, d = core.prefsDiff(cur, prefsSnap[who]);
    if (!d.empty) { const r = await mergeKeys(c, d.patch, d.remove); if (!r.ok) leftovers.push(`preferences of ${who} not restored: ${r.err.message}`); }
    // read back: the whole row equals the snapshot (tagListFavs, tagListOrder, tagListOrderV, taskSwitcher, cardLayout included)
    const back = await c.rest('GET', 'preferences?select=prefs&profile_id=eq.' + c.uid + '&app=eq.tasksdashboard');
    const same = back.ok && back.json[0] && canon(back.json[0].prefs) === canon(prefsSnap[who]);
    rows.push(`| cleanup | preferences of ${who}: ${Object.keys(d.patch).length + d.remove.length} changed key(s) put back by key, row equal to the snapshot | ${same ? 'pass' : 'FAIL'} | ${Object.keys(d.patch).concat(d.remove).join(', ')} |`);
    same ? pass++ : fail++;
  }
  // tags round: Maksym's own tag lists back to their sort before the run (a list move writes tag_lists.sort for own lists)
  const os1 = await MK.rest('GET', `tag_lists?select=id,sort&owner_id=eq.${MK.uid}&id=in.(${Object.keys(ownSortSnap).join(',') || '00000000-0000-0000-0000-000000000000'})`);
  const moved = os1.ok ? os1.json.filter(x => ownSortSnap[x.id] !== undefined && x.sort !== ownSortSnap[x.id]) : [];
  for (const x of moved) await MK.rest('PATCH', 'tag_lists?id=eq.' + x.id, { sort: ownSortSnap[x.id] });
  const os2 = await MK.rest('GET', `tag_lists?select=id,sort&owner_id=eq.${MK.uid}&id=in.(${Object.keys(ownSortSnap).join(',') || '00000000-0000-0000-0000-000000000000'})`);
  const sortsOk = os2.ok && os2.json.every(x => x.sort === ownSortSnap[x.id]);
  rows.push(`| cleanup | Maksym's own tag lists: sort as before the run (${moved.length} put back) | ${sortsOk ? 'pass' : 'FAIL'} | |`);
  if (!ST) return;
  await MK.rest('PATCH', `list_members?list_id=eq.${ST.id}&profile_id=eq.${AN.uid}`, { role: 'editor' });
  for (const l of [ST].concat(testLists)) {
    const lr = await MK.rest('GET', 'lists?select=id,archived_at&id=eq.' + l.id);
    if (lr.ok && lr.json[0] && lr.json[0].archived_at) await MK.rest('PATCH', 'lists?id=eq.' + l.id, { archived_at: null });
    const d = await MK.rest('PATCH', `items?list_id=eq.${l.id}&deleted_at=is.null`, { deleted_at: new Date().toISOString() }, { Prefer: 'return=representation' });
    const a = await MK.rest('PATCH', 'lists?id=eq.' + l.id, { archived_at: new Date().toISOString() }, { Prefer: 'return=representation' });
    rows.push(`| cleanup | ${l.slug || l.id}: ${d.ok ? d.json.length : 'n/a'} items soft-deleted, list archived | ${a.ok && a.json.length === 1 ? 'pass' : 'FAIL'} | |`);
    if (l === ST) continue;
    // HomeOS #26 follow-up (Maksym 2026-12-20, "you made test lists and did not delete them"): a list this run made is deleted for good
    // (db/029 delete_archived_list, with its items); only one it could not delete is left, archived, and named
    const del = a.ok ? await MK.rest('POST', 'rpc/delete_archived_list', { p_list: l.id }) : null;
    rows.push(`| cleanup | ${l.slug || l.id}: deleted for good | ${del && del.ok ? 'pass' : 'FAIL'} | ${del && !del.ok ? String(del.err.message).replace(/\|/g, '/') : ''} |`);
    if (!del || !del.ok) leftovers.push(`archived test list ${l.slug} (${l.name})`);
  }
  // round 3: test tag lists (Tags window) are archived; nothing is deleted
  for (const tl of testTagLists) {
    const r = await MK.rest('POST', 'rpc/set_tag_list_archived', { p_tag_list: tl.id, p_archived: true });
    rows.push(`| cleanup | tag list ${tl.name}: archived | ${r.ok ? 'pass' : 'FAIL'} | ${r.ok ? '' : r.err.message} |`);
    leftovers.push(`archived test tag list ${tl.name}`);
  }
}

// ---- groups ----
async function gAuth() {
  const G = 'auth';
  const c1 = await ctx(B), T = await tab(B, c1);
  // signed out: Google only, no password field anywhere; hosted pages go to /signin?next=/board/
  await T.go(seedUrl()); await T.ev('localStorage.clear();sessionStorage.clear();true');
  await T.go(pageUrl());
  check(G, 'signed out: the sign-in shows (the card here, /signin on a hosted origin)', await signedOut(T));
  check(G, 'no password field', await T.ev('!document.querySelector("input[type=password]")'));
  if (await T.ev('location.pathname === "/signin"')) {
    check(G, 'hosted: signed out goes to /signin, next=/board/ kept in this tab', await T.ev('JSON.parse(sessionStorage.getItem("td.signin.next") || "null") === "/board/"'));
  } else {
    check(G, 'the card: Continue with Google, Stay signed in ticked, the privacy line with the contact and a privacy link',
      await T.ev('!!document.getElementById("si-google") && document.getElementById("si-stay").checked && document.querySelector(".si-privacy").textContent.includes("md.solutions.homeos@gmail.com") && ["privacy.html", "/privacy"].includes(document.querySelector(".si-privacy a").getAttribute("href"))'));
    if (!ORIGIN) {
      await T.click('#si-google');
      check(G, 'file://: Continue with Google explains that it needs an https or localhost page; nothing is sent', await T.wait('document.getElementById("si-msg").textContent.includes("https or localhost")', 5000));
    }
  }
  // back from /signin: its session becomes td.auth (Stay signed in), the hand-over key is deleted
  const real = await grantFor('maksym');
  await seedSignin(T, real, true);
  await T.go(pageUrl());
  check(G, `the hand-over from /signin (Stay signed in) loads the board from ${where()}`, await T.ready());
  check(G, 'td.auth is kept in localStorage; td.request.auth and td.signin.stay are gone', await T.ev('!!localStorage.getItem("td.auth") && !sessionStorage.getItem("td.auth") && !sessionStorage.getItem("td.request.auth") && !sessionStorage.getItem("td.signin.stay")'));
  await T.reload();
  check(G, 'a reload stays signed in', await T.ready());
  // a 401 on a REST call: one silent refresh and a retry
  let hit = 0;
  await intercept(T, '*rest/v1/preferences*', () => (hit++ === 0 ? { status: 401, body: { code: 'PGRST301', message: 'JWT expired' } } : null));
  await T.reload();
  check(G, 'a 401 refreshes silently (board loads, no form)', await T.ready() && hit >= 2 && !(await T.ev(SIGNED_OUT)), `prefs requests ${hit}`);
  await unintercept(T);
  // two tabs in one context share the refresh (Web Lock + BroadcastChannel), both modes
  const T2 = await tab(B, c1);
  await T2.go(pageUrl());
  check(G, 'a second tab (Stay signed in) opens signed in', await T2.ready());
  let h1 = 0, h2 = 0;
  await intercept(T, '*rest/v1/items*', () => (h1++ === 0 ? { status: 401, body: { code: 'PGRST301' } } : null));
  await intercept(T2, '*rest/v1/items*', () => (h2++ === 0 ? { status: 401, body: { code: 'PGRST301' } } : null));
  await Promise.all([T.ev('dispatchEvent(new Event("focus")),true'), T2.ev('dispatchEvent(new Event("focus")),true')]);
  await sleep(4000);
  await unintercept(T); await unintercept(T2);
  check(G, 'both tabs refresh at the same time and stay signed in', !(await T.ev(SIGNED_OUT)) && !(await T2.ev(SIGNED_OUT)), `${h1}/${h2}`);
  await T2.close();
  // unticked (the Stay box of the page that went to /signin): sessionStorage only; a new tab is signed out; a duplicated tab
  // (same sessionStorage) keeps working
  const c2 = await ctx(B), U = await tab(B, c2);
  await U.go(seedUrl()); await U.ev('localStorage.clear();sessionStorage.clear();true');
  const real2 = await grantFor('maksym');
  await seedSignin(U, real2, false);
  await U.go(pageUrl());
  check(G, 'unticked: signs in, td.auth only in sessionStorage', await U.ready() && await U.ev('!localStorage.getItem("td.auth") && !!sessionStorage.getItem("td.auth")'));
  const U2 = await tab(B, c2);
  await U2.go(pageUrl());
  check(G, 'unticked: a new tab is signed out', await signedOut(U2));
  const copied = await U.ev('sessionStorage.getItem("td.auth")');
  await U2.go(seedUrl()); await U2.ev(`sessionStorage.setItem('td.auth', ${JSON.stringify(copied)});true`); await U2.go(pageUrl());
  const dupOk = await U2.ready();
  let hd = 0;
  await intercept(U, '*rest/v1/items*', () => (hd++ === 0 ? { status: 401, body: { code: 'PGRST301' } } : null));
  await U.ev('dispatchEvent(new Event("focus")),true'); await sleep(3000); await unintercept(U);
  check(G, 'a duplicated tab (copied sessionStorage) opens, and the first tab still refreshes after it', dupOk && !(await U.ev(SIGNED_OUT)));
  await U2.close(); await U.close();
  // round 4, item 1: Anastasiia signed in once on this browser, then Maksym: the account menu has no other accounts and no
  // Add account (only Sign out), and Sign out shows the sign-in form
  const c3 = await ctx(B), S = await tab(B, c3);
  await open(S, await grantFor('anastasiia'));
  await S.wait('!!document.getElementById("profile")');
  await S.click('#profile'); await S.click('[data-signout]');
  await signedOut(S);
  await open(S, await grantFor('maksym'));
  await S.click('#profile');
  await S.wait('!!document.querySelector("[data-signout]")');
  check(G, 'account menu: no Accounts on this browser, no Add account, Sign out only (round 4)', await S.ev('!document.querySelector("[data-switch],[data-forget],[data-addaccount]") && !/Accounts on this browser|Add account/.test(document.getElementById("pop")?.textContent||"")'));
  await S.click('[data-signout]');
  check(G, 'Sign out shows the sign-in (the card here, /signin on a hosted origin)', await signedOut(S));
  check(G, 'sign-out removes td.auth', await S.ev('!localStorage.getItem("td.auth") && !sessionStorage.getItem("td.auth")'));
  // a second context stays signed in after the first signs out
  await T.click('#profile'); await T.click('[data-signout]');
  await signedOut(T);
  const c4 = await ctx(B), V = await tab(B, c4);
  const okBefore = await open(V, await grantFor('maksym'));
  const W = await tab(B, c3);
  await open(W, await grantFor('maksym'));
  await W.click('#profile'); await W.click('[data-signout]'); await signedOut(W);
  await V.reload();
  check(G, 'a second context stays signed in after the first signs out', okBefore && await V.ready());
  for (const x of [T, S, V, W]) await x.close().catch(() => {});
}

let MP = null; // Maksym's page for data / archive / errors
async function maksymPage() {
  if (MP) return MP;
  MP = await tab(B, await ctx(B));
  await open(MP, await grantFor('maksym'));
  return MP;
}
// a list chip may sit behind +N (five chips show): open that menu first
const pick = async (T, listId) => { if (!(await T.has(`.lists [data-list="${listId}"]`)) && await T.has('#more')) { await T.click('#more'); await T.wait(`!!document.querySelector('#pop [data-list="${listId}"]')`, 5000); } await T.click(`[data-list="${listId}"]`); await T.wait(`document.querySelector('[data-list="${listId}"]').getAttribute('aria-pressed')==="true"`); };
const undo = T => T.click('.toast button');
// 2026-11-14: a save no longer closes the task window (it stays on the task, or moves on to the next one),
// so a test that goes on with the board behind closes the window itself
// Save fills the window again in place: closed while that runs, the next click on the card did not open it (the card group stopped, 2026-12-21)
const afterSave = async T => { await sleep(1000); await closeDialogs(T); await sleep(400); };
const toastText = T => T.text('.toast span');
// keep: the check that follows needs the window the page shows next (a refused save or a clash reopens it with the text),
// so nothing is closed here; without it a fast answer was closed by afterSave before the check looked
async function dialogSave(T, fields, keep) {
  if (!(await T.wait('!!document.querySelector("dialog[open] #fs")'))) throw new Error('the task window did not open; page errors: ' + (T.errors.slice(-2).join(' / ') || 'none'));
  await T.ev(`(()=>{const d=document.querySelector('dialog[open]');const f=${JSON.stringify(fields)};
    if(f.title!==undefined)d.querySelector('#ft').textContent=f.title; if(f.notes!==undefined)d.querySelector('#fn').textContent=f.notes;
    if(f.list)d.querySelector('#fl').value=f.list; d.querySelector('#fs').click();return true})()`);
  if (!keep) await afterSave(T);
}

async function gData() {
  const G = 'data', T = await maksymPage();
  await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(1500);
  await pick(T, ST.id);
  // add through the window
  await T.click('[data-add="B"]');
  await dialogSave(T, { title: `${RUN} added`, list: ST.id });
  const added = await until(async () => (await MK.rest('GET', `items?select=*&list_id=eq.${ST.id}&title=eq.${encodeURIComponent(RUN + ' added')}`)).json[0]);
  check(G, 'add: stored with a client uuid, quadrant B, created_via app, start_at empty (task links: a new task starts blank)', added && added.quadrant === 'B' && added.created_via === 'app' && !added.start_at && typeof added.sort_key === 'number');
  await undo(T);
  check(G, 'undo add: soft-deleted', await until(async () => (await item(added.id)).deleted_at));
  // edit, quadrant move, undo
  const e = await mkItem('edit me', { quadrant: 'B' });
  await T.ev('dispatchEvent(new Event("focus")),true'); await T.wait(`!!document.querySelector('[data-card="${e.id}"]')`);
  await T.click(`[data-card="${e.id}"]`);
  await dialogSave(T, { title: `${RUN} edited`, notes: 'line one' });
  const ed = await until(async () => { const x = await item(e.id); return x.title === `${RUN} edited` && x.body_md === 'line one' && x; });
  check(G, 'edit: title and description saved, version up', ed && ed.version === e.version + 1);
  await undo(T);
  check(G, 'undo edit: the old title is back', await until(async () => (await item(e.id)).title === `${RUN} edit me`));
  await T.wait('!document.querySelector("dialog[open]")');
  // quadrant buttons (2026-11-07, Anastasiia; replaces edit window item 1): four buttons under the title, the current one pressed;
  // a pick plus an End change is one versioned write, as a drag writes the quadrant (stored quadrant, pin)
  await T.click(`[data-card="${e.id}"]`); await T.wait('!!document.querySelector("dialog[open] #ft")');
  // the live window only: in Coverflow the neighbours' read-only copies (.tk-pv) carry the same buttons
  const qb = await T.ev('[...document.querySelectorAll("dialog[open] .tk-card .fquad [data-fq]")].map(b=>b.dataset.fq+(b.getAttribute("aria-pressed")==="true"?"*":"")).join(" ")');
  check(G, 'the task window shows four quadrant buttons, the current one pressed', qb === 'A B* C D', qb);
  await T.ev(`(()=>{const d=document.querySelector('dialog[open]');d.querySelector('[data-fq="C"]').click();d.querySelector('#fd').value='2026-12-01T18:00';d.querySelector('#fd').dispatchEvent(new Event('input',{bubbles:true}));d.querySelector('#fs').click();return true})()`);
  const qm = await until(async () => { const x = await item(e.id); return x.quadrant === 'C' && x.due_at && x; });
  check(G, 'quadrant buttons: a pick plus a new End in one save (quadrant C, pin set, version +1)', !!qm && qm.urgent_pin === true && qm.version > ed.version, qm && JSON.stringify({ q: qm.quadrant, pin: qm.urgent_pin, v: qm.version }));
  await undo(T);
  check(G, 'undo the pick: back to B, End and pin cleared', await until(async () => { const x = await item(e.id); return x.quadrant === 'B' && x.urgent_pin === null && !x.due_at; }));
  await afterSave(T);
  await T.wait('!document.querySelector("dialog[open]")');
  await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(800);
  await T.ev(`(()=>{const src=document.querySelector('[data-card="${e.id}"]'),dst=document.querySelector('section.q[data-q="A"]');const dt=new DataTransfer();const r=dst.getBoundingClientRect();
    const fire=(el,type)=>el.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:dt,clientX:r.left+r.width/2,clientY:r.bottom-4}));
    fire(src,'dragstart');fire(dst,'dragover');fire(dst,'drop');fire(src,'dragend');return true})()`);
  check(G, 'quadrant move by drag: quadrant A, pin set (urgency by hand)', await until(async () => { const x = await item(e.id); return x.quadrant === 'A' && x.urgent_pin === true; }));
  await undo(T);
  check(G, 'undo move: back to B, pin cleared', await until(async () => { const x = await item(e.id); return x.quadrant === 'B' && x.urgent_pin === null; }));
  // reorder by drag: a, b, c in B; drop c before a
  const [a, b, c] = [await mkItem('order a', { sort_key: 10 }), await mkItem('order b', { sort_key: 20 }), await mkItem('order c', { sort_key: 30 })];
  await T.ev('dispatchEvent(new Event("focus")),true'); await T.wait(`!!document.querySelector('[data-card="${c.id}"]')`);
  await T.ev(`(()=>{const src=document.querySelector('[data-card="${c.id}"]'),dst=document.querySelector('[data-card="${a.id}"]');const dt=new DataTransfer();const r=dst.getBoundingClientRect();
    const fire=(el,type,y)=>el.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:dt,clientX:r.left+10,clientY:y}));
    fire(src,'dragstart',0);fire(dst,'dragover',r.top+2);fire(dst,'drop',r.top+2);fire(src,'dragend',0);return true})()`);
  const keys = await until(async () => { const [x, y] = [await item(a.id), await item(c.id)]; return y.sort_key < x.sort_key && [x.sort_key, y.sort_key]; });
  check(G, 'reorder: the dropped card gets a sort_key before its new neighbour', !!keys, JSON.stringify(keys));
  // drag lag fix (2026-10-29): the drop line is at full strength within 50 ms of the first dragover and does not slide when
  // the pointer moves from the upper to the lower half (no running transition on the card, only one marked card on the page)
  const line = await T.ev(`(async()=>{const src=document.querySelector('[data-card="${a.id}"]'),dst=document.querySelector('[data-card="${b.id}"]');if(!src||!dst)return null;const dt=new DataTransfer();const r=dst.getBoundingClientRect();
    const fire=(el,type,y)=>el.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:dt,clientX:r.left+20,clientY:y}));
    const st=()=>({cls:dst.classList.contains('drop-before')?'before':dst.classList.contains('drop-after')?'after':'',anim:dst.getAnimations().length,shadow:getComputedStyle(dst).boxShadow!=='none',marked:document.querySelectorAll('.drop-before,.drop-after').length});
    fire(src,'dragstart',0);fire(dst,'dragover',r.top+3);await new Promise(z=>setTimeout(z,50));const up=st();
    fire(dst,'dragover',r.bottom-3);await new Promise(z=>setTimeout(z,50));const down=st();fire(src,'dragend',0);return {up,down}})()`);
  check(G, 'drag: the drop line is full within 50 ms and does not slide (no transition, one marked card)', !!line && line.up.cls === 'before' && line.down.cls === 'after' &&
    line.up.anim === 0 && line.down.anim === 0 && line.up.shadow && line.down.shadow && line.up.marked === 1 && line.down.marked === 1, JSON.stringify(line));
  await T.reload(); await T.ready(); await pick(T, ST.id);
  const order = await T.ev(`[...document.querySelectorAll('section.q[data-q="B"] [data-card]')].map(x=>x.dataset.card).filter(id=>[${JSON.stringify(a.id)},${JSON.stringify(b.id)},${JSON.stringify(c.id)}].includes(id)).join()`);
  check(G, 'the card order survives a reload', order === [c.id, a.id, b.id].join(), order);
  await undo(T).catch(() => {});
  // done, restore (keeps proposed), cancel
  const p = await mkItem('proposed', { status: 'proposed' });
  await T.ev('dispatchEvent(new Event("focus")),true'); await T.wait(`!!document.querySelector('[data-done="${p.id}"]')`);
  await T.click(`[data-done="${p.id}"]`);
  check(G, 'done: status done, completed_at set', await until(async () => { const x = await item(p.id); return x.status === 'done' && x.completed_at; }));
  await undo(T);
  check(G, 'undo done: back to proposed', await until(async () => (await item(p.id)).status === 'proposed'));
  await T.wait(`!!document.querySelector('[data-done="${p.id}"]')`); await T.click(`[data-done="${p.id}"]`);
  await until(async () => (await item(p.id)).status === 'done');
  await T.click('[data-view="archive"]'); await T.wait(`!!document.querySelector('[data-restore="${p.id}"]')`);
  await T.click(`[data-restore="${p.id}"]`);
  check(G, 'restore from the archive keeps proposed (status before completion)', await until(async () => (await item(p.id)).status === 'proposed'));
  await T.click('[data-view="matrix"]');
  await T.wait(`!!document.querySelector('[data-card="${p.id}"]')`); await T.click(`[data-card="${p.id}"]`);
  await T.wait('!!document.querySelector("dialog[open] #fcancel")'); await T.click('dialog[open] #fcancel');
  check(G, 'cancel: status cancelled', await until(async () => (await item(p.id)).status === 'cancelled'));
  await undo(T);
  check(G, 'undo cancel: back to proposed', await until(async () => (await item(p.id)).status === 'proposed'));
  // list move (new num), into the Cyrillic test list made in errors, or a fresh one
  const target = testLists[0] || await newTestList(T, CYR_LIST);
  await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(1500); await pick(T, ST.id);
  await T.wait(`!!document.querySelector('[data-card="${b.id}"]')`); await T.click(`[data-card="${b.id}"]`);
  await dialogSave(T, { list: target.id });
  const moved = await until(async () => { const x = await item(b.id); return x.list_id === target.id && x; });
  check(G, 'list move: the item takes the target list\'s next number', moved && moved.num !== b.num || (moved && moved.list_id === target.id), moved ? `num ${b.num} -> ${moved.num}` : '');
  await undo(T);
  check(G, 'undo list move: back in _selftest', await until(async () => (await item(b.id)).list_id === ST.id));
  // delete from the window, undo
  await T.wait('!document.querySelector("dialog[open]")'); await T.wait(`!!document.querySelector('[data-card="${a.id}"]')`);
  await T.click(`[data-card="${a.id}"]`); await T.wait('!!document.querySelector("dialog[open] #fdel")'); await T.click('dialog[open] #fdel');
  check(G, 'delete: soft delete (deleted_at)', await until(async () => !!(await item(a.id)).deleted_at));
  await undo(T);
  check(G, 'undo delete: restored', await until(async () => !(await item(a.id)).deleted_at));
  await T.reload(); await T.ready(); await pick(T, ST.id);
  check(G, 'everything survives a reload', await T.has(`[data-card="${a.id}"]`) && await T.has(`[data-card="${p.id}"]`) && !(await T.has(`[data-card="${added.id}"]`)));
}
async function newTestList(T, name) {
  await T.click('#newlist'); await T.wait('!!document.getElementById("nl-name")');
  await T.insert('#nl-name', name); await T.ev('performance.clearMarks();document.getElementById("nl-shared").checked=false;document.getElementById("nl-go").click();true');
  const l = await until(async () => (await MK.rest('GET', 'lists?select=id,slug,name&archived_at=is.null&order=created_at.desc&limit=1&name=eq.' + encodeURIComponent(name))).json[0]);
  if (l) testLists.push(l);
  // round 3: the page marks the RPC's answer (td:list-rpc) and the first frame after the chip is drawn (td:list-shown)
  if (l && await T.wait('performance.getEntriesByName("td:list-shown").length>0', 5000)) l.ms = await T.ev('Math.round(performance.getEntriesByName("td:list-shown")[0].startTime-performance.getEntriesByName("td:list-rpc")[0].startTime)');
  return l;
}

async function gSync() {
  const G = 'sync', M = await maksymPage();
  const A = await tab(B, await ctx(B));
  check(G, 'Anastasiia opens signed in', await open(A, await grantFor('anastasiia')));
  await pick(A, ST.id); await M.ev('dispatchEvent(new Event("focus")),true'); await pick(M, ST.id);
  const x = await mkItem('sync me'), y = await mkItem('sync two', { sort_key: 999999 });
  await M.ev('dispatchEvent(new Event("focus")),true'); await A.ev('dispatchEvent(new Event("focus")),true');
  await M.wait(`!!document.querySelector('[data-card="${x.id}"]')`); await A.wait(`!!document.querySelector('[data-card="${x.id}"]')`);
  await M.click(`[data-card="${x.id}"]`); await dialogSave(M, { title: `${RUN} by maksym` });
  await until(async () => (await item(x.id)).title === `${RUN} by maksym`);
  const t0 = Date.now(), poll = 30000;
  const seen = await A.wait(`(document.querySelector('[data-card="${x.id}"] .t')||{}).textContent==="${RUN} by maksym"`, poll + 8000);
  check(G, 'Maksym\'s edit shows for Anastasiia within one poll', seen, `${Math.round((Date.now() - t0) / 1000)} s`);
  // reorder by Maksym (REST is enough to show the shared order; the drag itself is in data)
  await MK.rest('PATCH', 'items?id=eq.' + y.id, { sort_key: -1e6 });
  await A.ev('dispatchEvent(new Event("focus")),true');
  check(G, 'a reorder shows for Anastasiia (shared sort_key)', await A.wait(`(document.querySelector('section.q[data-q="B"] [data-card]')||{}).dataset?.card===${JSON.stringify(y.id)}`, 8000));
  // conflict, no clash: Anastasiia changes the title; Maksym's page (old version) changes the description -> both land
  await AN.rest('PATCH', 'items?id=eq.' + x.id, { title: `${RUN} by anastasiia` });
  await M.wait('!document.querySelector("dialog[open]")');
  await M.click(`[data-card="${x.id}"]`); await dialogSave(M, { notes: 'note by maksym' });
  check(G, 'conflict without a clash: Maksym\'s change is re-applied on the new version, hers kept', await until(async () => { const r = await item(x.id); return r.body_md === 'note by maksym' && r.title === `${RUN} by anastasiia`; }));
  // conflict with a clash: both change the title -> hers saved, the window stays open with his text and a notice
  await M.ev('dispatchEvent(new Event("focus")),true'); await sleep(1500);
  await M.click(`[data-card="${x.id}"]`); await M.wait('!!document.querySelector("dialog[open] #fs")');
  await AN.rest('PATCH', 'items?id=eq.' + x.id, { title: `${RUN} hers again` });
  await dialogSave(M, { title: `${RUN} his text` }, true);
  const kept = await M.wait(`!!document.querySelector('dialog[open] .note') && document.querySelector('dialog[open] #ft').textContent==="${RUN} his text"`, 10000);
  check(G, 'conflict with a clash: the window reopens with his text and says what changed', kept && (await item(x.id)).title === `${RUN} hers again`);
  await closeDialogs(M);
  // a poll while the window is open: her change to another field arrives, his title still lands, hers stays
  await M.ev('dispatchEvent(new Event("focus")),true'); await sleep(1500);
  await M.click(`[data-card="${x.id}"]`); await M.wait('!!document.querySelector("dialog[open] #fs")');
  await AN.rest('PATCH', 'items?id=eq.' + x.id, { body_md: 'her note during his edit' });
  await M.ev('dispatchEvent(new Event("focus")),true'); await sleep(2500);
  await dialogSave(M, { title: `${RUN} after poll` });
  check(G, 'a poll while the window is open: his title and her description both land', await until(async () => { const r = await item(x.id); return r.title === `${RUN} after poll` && r.body_md === 'her note during his edit'; }));
  await M.ev('document.querySelector("dialog[open]")?.close(),true');
  // two quick edits both land
  await M.ev('dispatchEvent(new Event("focus")),true'); await sleep(1500);
  await M.click(`[data-done="${y.id}"]`); await M.click(`[data-card="${x.id}"]`); await dialogSave(M, { title: `${RUN} quick` });
  check(G, 'two quick edits both land', await until(async () => (await item(y.id)).status === 'done' && (await item(x.id)).title === `${RUN} quick`));
  // offline: a new item waits, then is sent once on reconnect
  await M.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await M.click('[data-add="D"]'); await dialogSave(M, { title: `${RUN} offline`, list: ST.id });
  const offTxt = await M.wait('/Offline: \\d+ change/.test((document.querySelector(".toast span")||{}).textContent||"")', 8000);
  await M.shot('sync-offline-toast');
  await M.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await M.ev('dispatchEvent(new Event("online")),true');
  const count = await until(async () => { const r = await MK.rest('GET', `items?select=id&list_id=eq.${ST.id}&title=eq.${encodeURIComponent(RUN + ' offline')}`); return r.json.length || 0; }, 15000);
  await sleep(2000);
  const again = (await MK.rest('GET', `items?select=id&list_id=eq.${ST.id}&title=eq.${encodeURIComponent(RUN + ' offline')}`)).json.length;
  check(G, 'offline: the toast counts waiting changes; on reconnect the item is stored once', offTxt && count === 1 && again === 1, `toast ${offTxt}, stored ${again}`);
  gSync.A = A;
}

// a test list this run made: archived, then deleted for good through the RPC (never a real list), so no leftover stays
async function dropTestList(l) {
  await MK.rest('PATCH', 'lists?id=eq.' + l.id, { archived_at: new Date().toISOString() });
  const r = await MK.rest('POST', 'rpc/delete_archived_list', { p_list: l.id });
  if (r.ok) testLists = testLists.filter(x => x.id !== l.id);
  return r;
}
async function gArchive() {
  const G = 'archive', T = await maksymPage(), AL = await mkList(MK, `${RUN} archive`, true);
  const z = await mkItem('in archived list', { list_id: AL.id });
  await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(1500);
  await pick(T, AL.id);
  await T.click('#listmenu'); await T.wait('!!document.querySelector("[data-archive-list]")'); await T.click('[data-archive-list]');
  check(G, 'the chip menu archives a test list (archived_at set)', await until(async () => !!(await MK.rest('GET', 'lists?select=archived_at&id=eq.' + AL.id)).json[0].archived_at));
  await T.wait(`!document.querySelector('.lists [data-list="${AL.id}"]')`, 8000);
  check(G, 'it leaves the chips and All', !(await T.has(`[data-list="${AL.id}"]`)) && !(await T.has(`[data-card="${z.id}"]`)));
  await T.ev(`(()=>{const q=document.getElementById('q');q.value=${JSON.stringify(RUN + ' in archived')};q.dispatchEvent(new Event('input'));return true})()`);
  check(G, 'search finds nothing in it', await T.wait('/No matches/.test((document.getElementById("dd")||{}).textContent||"")', 5000));
  await T.click('#clear');
  const pr = await MK.rest('PATCH', 'items?id=eq.' + z.id, { title: 'thaw' });
  check(G, 'a PATCH of one of its items is refused (42501, list archived)', !pr.ok && pr.err.kind === 'denied' && /archived/.test(pr.err.message), pr.err && pr.err.message);
  await T.click('#profile'); await T.wait('!!document.querySelector("[data-menu=lists]")'); await T.click('[data-menu=lists]');
  await T.wait('!!document.querySelector("dialog[open] #lm-sw")', 5000); await T.click('#lm-sw');
  check(G, 'it shows under Archived lists with Restore', await T.wait(`!!document.querySelector('[data-restore-list="${AL.id}"]')`));
  await T.click(`[data-restore-list="${AL.id}"]`);
  const rt = await T.wait(`!!document.querySelector('.lists [data-list="${AL.id}"]') || !!document.getElementById('more')`, 10000);
  // #more is there already when many lists overflow the chips, so wait for the database rather than the page alone
  check(G, 'Restore brings it back', rt && await until(async () => !(await MK.rest('GET', 'lists?select=archived_at&id=eq.' + AL.id)).json[0].archived_at),(await toastText(T)) + ' | dialogs ' + (await T.ev('document.querySelectorAll("dialog").length')) + ' | ' + T.errors.slice(-2).join(' / '));
  await closeDialogs(T); await sleep(200);
  await pick(T, AL.id);
  await T.click('#listmenu'); await T.click('[data-archive-list]');
  check(G, 'archived again', await until(async () => !!(await MK.rest('GET', 'lists?select=archived_at&id=eq.' + AL.id)).json[0].archived_at));
  const dr = await dropTestList(AL);
  check(G, 'the test list is deleted afterwards', dr.ok, dr.err && dr.err.message);
  await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(1500);
}

// the list panels and the Lists window (2026-11-05): writes only in lists this run makes, and preferences put back by cleanup(); _selftest
// is only refused. Delete happens only to test lists.
// the search line folds away (#searchhandle) and stays as it was left (prefs.searchRow); the snapshot puts prefs back
async function gSearchRow() {
  const G = 'searchrow', T = await maksymPage(), errs = T.errors.length;
  const hidden = () => T.ev('document.getElementById("searchrow").hidden');
  const real = () => T.ev('Math.round(document.querySelector(".top").getBoundingClientRect().height)');
  const pref = async () => { const r = (await MK.rest('GET', 'preferences?select=prefs&app=eq.tasksdashboard&profile_id=eq.' + MK.uid)).json[0]; return r && r.prefs && r.prefs.searchRow; };
  try {
    check(G, 'it starts as the preference says', (await hidden()) === ((await pref()) === 'collapsed'));
    if (await hidden()) { await T.click('#searchhandle'); await sleep(200); } // the person's own setting may be Collapsed
    for (const [w, h] of [[1440, 900], [390, 844]]) {
      await T.size(w, h); await sleep(300);
      check(G, w + ': open before folding', (await hidden()) === false);
      await T.shot('searchrow-open-' + w + 'x' + h);
      const h0 = await real();
      await T.click('#searchhandle'); await sleep(200);
      check(G, w + ': the button folds it', (await hidden()) === true);
      check(G, w + ': the top bar gets shorter', (await real()) < h0, JSON.stringify([h0, await real()]));
      check(G, w + ': --top matches the bar', w < 700 || Math.abs((await real()) - parseInt(await T.ev('getComputedStyle(document.documentElement).getPropertyValue("--top")'))) <= 2, JSON.stringify([await real(), await T.ev('getComputedStyle(document.documentElement).getPropertyValue("--top")')]));
      check(G, w + ': no sideways scroll', await T.ev('document.documentElement.scrollWidth<=innerWidth'));
      await T.shot('searchrow-closed-' + w + 'x' + h);
      await T.click('#searchhandle'); await sleep(200);
      check(G, w + ': the button brings it back and focuses search', (await hidden()) === false && await T.ev('document.activeElement.id==="q"'));
      check(G, w + ': the handle is centred on the bar', await T.ev('(()=>{const r=document.getElementById("searchhandle").getBoundingClientRect(),t=document.querySelector(".top").getBoundingClientRect();return Math.abs(r.left+r.width/2-(t.left+t.width/2))<=2&&r.top<t.bottom&&r.bottom>t.bottom})()'));
      await T.click('#searchhandle'); await sleep(200);
      check(G, w + ': the handle folds it and stays on the bar', (await hidden()) === true && await T.ev('(()=>{const r=document.getElementById("searchhandle").getBoundingClientRect(),t=document.querySelector(".top").getBoundingClientRect();return r.height>=24&&r.top<t.bottom&&r.bottom>t.bottom})()'));
      await T.shot('searchhandle-closed-' + w + 'x' + h);
      await T.click('#searchhandle'); await sleep(200);
      check(G, w + ': the handle opens it', (await hidden()) === false);
      await T.shot('searchhandle-open-' + w + 'x' + h);
    }
    await T.size(1440, 900); await sleep(300);
    await T.ev('document.activeElement.blur(),true');
    await T.click('#searchhandle'); await sleep(100);
    await T.ev('document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"/",bubbles:true})),true'); await sleep(200);
    check(G, 'the / key opens it', (await hidden()) === false && await T.ev('document.activeElement.id==="q"'));
    // Escape with text clears the search line, every card shows again, the cursor stays; a second Escape changes nothing (2026-11-07)
    const cards = () => T.ev('document.querySelectorAll("[data-card]").length');
    const all0 = await cards();
    await T.ev('(()=>{const q=document.getElementById("q");q.value="zzz-no-such-task";q.dispatchEvent(new Event("input",{bubbles:true}));return true})()'); await sleep(300);
    const few = await cards();
    await T.key('Escape'); await sleep(300);
    check(G, 'Escape clears the search, shows every task again and keeps the cursor in the field', await T.ev('document.getElementById("q").value===""&&document.activeElement.id==="q"') && (await cards()) === all0 && (few < all0 || !all0), JSON.stringify([all0, few, await cards()]));
    await T.key('Escape'); await sleep(200);
    check(G, 'a second Escape with an empty line keeps the row open', (await hidden()) === false);
    await T.ev('(()=>{const q=document.getElementById("q");q.value="zzz";q.dispatchEvent(new Event("input",{bubbles:true}));return true})()'); await sleep(200);
    await T.click('#searchhandle'); await sleep(200);
    check(G, 'folded with search on: the button shows it', await T.ev('document.getElementById("searchhandle").classList.contains("on")'));
    await T.shot('searchrow-closed-filter-1440x900');
    await T.click('#searchhandle'); await sleep(100); await T.click('#clear'); await sleep(200);
    await sleep(1800);
    check(G, 'an open row is remembered', (await pref()) === 'expanded', JSON.stringify(await pref()));
    await T.click('#searchhandle'); await sleep(1800);
    check(G, 'a folded row is remembered', (await pref()) === 'collapsed', JSON.stringify(await pref()));
    await T.ev('location.reload(),true'); await sleep(1500); await T.wait('!!document.getElementById("searchhandle")', 15000); await sleep(800);
    check(G, 'a reload stays folded', (await hidden()) === true);
    await T.click('#profile'); await T.wait('!!document.querySelector("[data-menu=general]")', 4000); await T.click('[data-menu=general]');
    await T.wait('!!document.getElementById("s-name")', 4000);
    check(G, 'General settings has no search line setting', await T.ev('!document.getElementById("s-search")'));
    await closeDialogs(T); await sleep(100);
    await T.click('#searchhandle'); await sleep(1800);
    check(G, 'opened again is remembered', (await pref()) === 'expanded' && (await hidden()) === false);
    check(G, 'no console errors', T.errors.length === errs, JSON.stringify(T.errors.slice(errs)));
  } finally { await T.size(1440, 900); }
}
// the phone's Search: tags by tag list and the selected list as on the board, the Mine picker on the Mine chip
async function gAppFilters() {
  const G = 'appfilters', made = [];
  const mineSnap = ((await MK.rest('GET', 'profiles?select=mine_tag_ids&id=eq.' + MK.uid)).json[0] || {}).mine_tag_ids || [];
  const lists = (await MK.rest('GET', 'tag_lists?select=id,name&archived_at=is.null&order=sort')).json || [];
  const withTags = [];
  for (const l of lists) { const t = (await MK.rest('GET', 'tags?select=id,name&deleted_at=is.null&order=sort&limit=1&tag_list_id=eq.' + l.id)).json || []; if (t.length) withTags.push({ l, t: t[0] }); }
  if (withTags.length < 2) { check(G, 'two tag lists with a tag each to test on', false); return; }
  const [{ t: a }, { t: b }] = withTags;
  const tagIt = async (it, ...tags) => { for (const t of tags) { const r = await MK.rest('POST', 'item_tags', { item_id: it.id, tag_id: t.id }, { Prefer: 'return=minimal' }); if (!r.ok) throw new Error('tag: ' + r.message); } return it; };
  try {
    await MK.rest('PATCH', 'profiles?id=eq.' + MK.uid, { mine_tag_ids: [] });
    const la = await mkList(MK, RUN + ' phone a', true); made.push(la);
    const iBoth = await tagIt(await mkItem('phone both', { list_id: la.id }), a, b);
    const iOne = await tagIt(await mkItem('phone one', { list_id: la.id }), a);
    const iOther = await tagIt(await mkItem('phone other list'), a, b);
    const P = await tab(B, await ctx(B), { width: 390, height: 844 });
    await seed(P, await grantFor('maksym'));
    await P.go(pathToFileURL(path.join(path.dirname(PAGE), 'app', 'index.html')).href);
    check(G, 'the phone loaded the test tasks and no Mine tags', await P.wait('S.ready&&[' + [iBoth, iOther].map(x => JSON.stringify(x.id)).join() + '].every(id=>(D.all().find(t=>t.id===id)||{tags:[]}).tags.length===2)&&!(me().mine_tag_ids||[]).length', 30000));
    await P.ev('document.querySelectorAll("dialog[open]").forEach(d=>d.close()),true');
    await P.click('.tab[data-tab=search]'); await P.wait('!!document.querySelector("#filters [data-k=mine]")', 8000);
    const shown = () => P.ev('[...document.querySelectorAll("#results [data-tid]")].map(x=>x.dataset.tid)');
    const has = (ids, it) => ids.includes(it.id);
    await P.ev('setList("all"),SF.tag=[],renderSearch(),true'); await sleep(200);
    const all0 = await shown();
    check(G, 'All: results from every list', has(all0, iBoth) && has(all0, iOther));
    await P.ev('setList(' + JSON.stringify(la.id) + '),renderSearch(),true'); await sleep(200);
    const inA = await shown();
    check(G, 'a selected list: only its tasks', has(inA, iBoth) && has(inA, iOne) && !has(inA, iOther), JSON.stringify(inA.length));
    check(G, 'the count line names the list', (await P.text('#results .count-line')).includes(la.name));
    await P.ev('SF.tag=' + JSON.stringify([a.id, b.id]) + ',renderSearch(),true'); await sleep(200);
    const both = await shown();
    check(G, 'tags from two tag lists: both must match', has(both, iBoth) && !has(both, iOne));
    await P.ev('SF.tag=[],setList("all"),renderSearch(),true'); await sleep(200);
    await P.click('#filters [data-k=mine]'); await sleep(200);
    check(G, 'Mine with no tags opens the picker, Mine stays off', await P.has('#fopts [data-act=mine-pick]') && !(await P.ev('SF.mine')));
    await P.shot('appfilters-picker-390x844');
    await P.click('#fopts [data-act=mine-pick][data-v="' + a.id + '"]'); await sleep(1200);
    const saved = ((await MK.rest('GET', 'profiles?select=mine_tag_ids&id=eq.' + MK.uid)).json[0] || {}).mine_tag_ids || [];
    check(G, 'a tap saves the tag as Mine', saved.includes(a.id), JSON.stringify(saved));
    await P.click('#fopts [data-act=mine-done]'); await sleep(200);
    const mine = await shown();
    check(G, 'Show my tasks switches Mine on with that tag', (await P.ev('SF.mine')) && has(mine, iBoth) && has(mine, iOne));
    const chipH = await P.ev('Math.max(...[...document.querySelectorAll("#filters .chip")].map(c=>c.getBoundingClientRect().height))');
    check(G, 'Mine on: the filter chips keep their height', chipH <= 48, String(chipH));
    check(G, 'Mine on: the hint sits in the results, not in the chip row', await P.ev('!document.querySelector("#filters p")&&document.getElementById("results").innerText.includes("Hold Mine")'));
    await P.shot('appfilters-mine-on-390x844');
    await P.ev('(()=>{const m=document.querySelector("#filters [data-k=mine]");m.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}));return true})()'); await sleep(750);
    check(G, 'a long press opens the picker', await P.has('#fopts [data-act=mine-pick]'));
    await sleep(500); await P.ev('SF.open=null,renderSearch(),true');
    await P.ev('document.querySelector("#filters [data-k=mine]").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true})),true'); await sleep(200);
    check(G, 'the right button opens it too', await P.has('#fopts [data-act=mine-pick]'));
    await P.shot('appfilters-mine-390x844');
    check(G, 'no sideways scroll', await P.ev('document.documentElement.scrollWidth<=innerWidth'));
    await P.ev('SF.open=null,SF.mine=false,renderSearch(),true');
  } finally {
    const back = await MK.rest('PATCH', 'profiles?id=eq.' + MK.uid, { mine_tag_ids: mineSnap });
    check(G, 'Mine tags of Maksym put back', back.ok);
    for (const l of made) { await MK.rest('PATCH', 'lists?id=eq.' + l.id, { archived_at: new Date().toISOString() }); const r = await MK.rest('POST', 'rpc/delete_archived_list', { p_list: l.id }); check(G, 'test list deleted', r.ok, r.message); if (r.ok) testLists = testLists.filter(x => x.id !== l.id); }
  }
}
async function gLists() {
  const G = 'lists', T = await maksymPage(), errs = T.errors.length, made = [];
  const mk = async n => { const l = await mkList(MK, `${RUN} ${n}`, true); made.push(l); return l; };
  // the person's own panels decide what fits on a row, so the group runs on the default bar and puts theirs back
  const prefsSnap = ((await MK.rest('GET', 'preferences?select=prefs&profile_id=eq.' + MK.uid + '&app=eq.tasksdashboard')).json || [])[0]?.prefs;
  try {
    if (prefsSnap) { await mergeKeys(MK, { listBar: null, list: 'all' }); await T.reload(); await T.ready(); }
    await T.size(1440, 900); await sleep(300);
    const [la, lb, lc, ld] = [await mk('pa'), await mk('pb'), await mk('pc'), await mk('pd')];
    const i1 = await mkItem('task one', { list_id: la.id }), i2 = await mkItem('task two', { list_id: la.id });
    await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(2000);
    const rowsNow = () => T.ev(`[...document.querySelectorAll('.panels .lists')].map(r=>[...r.querySelectorAll('[data-list]')].map(b=>b.dataset.list).filter(x=>x!=='all'))`);
    const openLM = async arch => {
      await closeDialogs(T); await sleep(100);
      await T.click('#profile'); await T.wait('!!document.querySelector("[data-menu=lists]")', 4000); await T.click('[data-menu=lists]');
      const ok = await T.wait('!!document.querySelector("dialog[open] .lm-seg")', 5000);
      await T.wait('/\\(\\d+\\)/.test((document.querySelector("#lm-sw")||{}).textContent||"")', 8000); // the archive has been read
      if (arch) { await T.click('#lm-sw'); await T.wait('document.querySelector("#lm-t").textContent==="Archived lists"', 3000); }
      return ok;
    };
    const dragTo = (src, dst, before, vertical) => T.ev(`(()=>{const dt=new DataTransfer(),s=document.querySelector(${JSON.stringify(src)}),d=document.querySelector(${JSON.stringify(dst)});if(!s||!d)return false;const r=d.getBoundingClientRect();
      const o={bubbles:true,cancelable:true,dataTransfer:dt,clientX:${vertical} ? r.left+10 : (${before} ? r.left+1 : r.right-1),clientY:${vertical} ? (${before} ? r.top+1 : r.bottom-1) : r.top+r.height/2};
      const f=(el,t)=>el.dispatchEvent(new DragEvent(t,o));f(s,'dragstart');f(d,'dragover');f(d,'drop');f(s,'dragend');return true})()`);
    const savedBar = async () => { await sleep(2400); const r = await MK.rest('GET', 'preferences?select=prefs&profile_id=eq.' + MK.uid + '&app=eq.tasksdashboard'); return r.ok && r.json[0] ? r.json[0].prefs.listBar : undefined; };

    // the menu and panel 2
    await T.click('#profile'); await T.wait('!!document.querySelector("[data-menu=lists]")', 4000);
    check(G, 'the account menu has Lists instead of Archived lists and Hidden lists', !(await T.has('[data-menu=archived]')) && !(await T.has('[data-menu=hidden]')));
    await T.ev('document.body.click(),true'); await sleep(100);
    check(G, 'the Lists window opens with panels and zones', await openLM() && await T.has('dialog[open] [data-zone="0"]') && await T.has('dialog[open] [data-zone="rest"]'));
    await T.click('[data-lm-two="0"]'); await sleep(150);
    await T.shot('lists-panels-one-1440x900');
    await T.click('[data-lm-two="1"]'); await sleep(200);
    const geo = await T.ev(`(()=>{const t=document.querySelector('.top').getBoundingClientRect(),m=document.querySelector('#matrix').getBoundingClientRect(),v=parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--top'));return {two:document.documentElement.classList.contains('two-panels'),p2:!!document.querySelector('.lists.p2'),top:t.height,matrix:m.top,v,zone:!!document.querySelector('dialog[open] [data-zone="1"]')}})()`);
    check(G, 'Two panels: a second row shows on the board behind the window, the bar fits --top and the matrix starts under it', geo.two && geo.p2 && geo.zone && geo.top <= geo.v + 1 && geo.matrix >= geo.top - 1, JSON.stringify(geo));
    const n0 = await T.ev(`+document.querySelector('[data-zone="1"] output').textContent`);
    await T.click('[data-lm-less="1"]'); await sleep(150);
    const n1 = await T.ev(`+document.querySelector('[data-zone="1"] output').textContent`), b1 = (await rowsNow())[1] || [];
    await T.click('[data-lm-more="1"]'); await sleep(150);
    const n2 = await T.ev(`+document.querySelector('[data-zone="1"] output').textContent`);
    check(G, 'the − and + of a panel change its count and the board', n1 === n0 - 1 && b1.length <= n1 && n2 === n0, `${n0} ${n1} ${n2}`);
    await closeDialogs(T); await sleep(100);
    const sb = await savedBar();
    await T.reload(); await T.ready(); await sleep(400);
    check(G, 'panels survive a reload', !!sb && sb.two === true && await T.has('.lists.p2'), JSON.stringify(sb));

    // the stray chip, the list menu, moves across panels
    await pick(T, la.id);
    const stray = await T.ev(`!!document.querySelector('.lists.p2 .chip.stray [data-list="${la.id}"]') && !!document.querySelector('.lists.p2 #listmenu')`);
    check(G, 'a list selected from +N shows last on the last panel, dashed, with … on its row', stray);
    await T.click('#listmenu'); await T.wait('!!document.querySelector("#pop [data-list-to]")', 3000);
    const menu = await T.ev(`[...document.querySelectorAll('#pop button')].map(b=>b.textContent)`);
    check(G, 'the list menu: Rename, Share, Move to panel 1 and 2, Archive, All lists', ['Rename', 'Move to panel 1', 'Move to panel 2', 'Archive', 'All lists…'].every(x => menu.includes(x)) && menu.some(x => /^Share /.test(x)) && !menu.includes('Move under +N'), menu.join(' | '));
    await T.click('[data-list-to="0"]'); await sleep(200);
    let r0 = await rowsNow();
    check(G, 'Move to panel 1 puts it at the end of panel 1, not stray', r0[0][r0[0].length - 1] === la.id && !(await T.has('.chip.stray')), JSON.stringify(r0));
    await dragTo(`.lists [data-list="${la.id}"]`, `.lists.p2 [data-list]`, true); await sleep(200);
    r0 = await rowsNow();
    check(G, 'a chip dragged onto panel 2 lands there, before the chip it was dropped on', r0[1][0] === la.id && !r0[0].includes(la.id), JSON.stringify(r0));
    await T.ev(`document.querySelector('.lists [data-list="${la.id}"]').focus()`); await T.key('ArrowLeft', 1); await sleep(200);
    r0 = await rowsNow();
    check(G, 'Alt+Left at the start of panel 2 crosses to the end of panel 1', r0[0][r0[0].length - 1] === la.id, JSON.stringify(r0));
    check(G, 'the focus stays on the chip', await T.ev(`document.activeElement===document.querySelector('.lists [data-list="${la.id}"]')`));
    await T.key('ArrowRight', 1); await sleep(200);
    r0 = await rowsNow();
    check(G, 'Alt+Right crosses back', r0[1][0] === la.id, JSON.stringify(r0));

    // the window's drag, panel 2 off and on
    await openLM();
    await dragTo(`[data-grip="${lb.id}"]`, `[data-row="${la.id}"]`, false, true); await sleep(200);
    r0 = await rowsNow();
    check(G, 'a row dragged in the window lands on that panel, and the board follows', r0[1][0] === la.id && r0[1][1] === lb.id, JSON.stringify(r0));
    await T.shot('lists-window-1440x900');
    await T.ev(`document.querySelector('[data-name="${lb.id}"]').focus()`); await T.key('ArrowUp', 1); await sleep(200);
    r0 = await rowsNow();
    check(G, 'Alt+Up in the window moves the row', r0[1][0] === lb.id && r0[1][1] === la.id, JSON.stringify(r0));
    const before2 = r0[1].slice();
    await T.click('[data-lm-two="0"]'); await sleep(200);
    const off = await rowsNow(), note = await T.text('dialog[open] [data-zone="rest"] .lm-note');
    check(G, 'Panel 2 off: its lists leave the board and wait under +N, with a note', off.length === 1 && /Panel 2 is off/.test(note), JSON.stringify(off) + ' ' + note);
    await T.click('[data-lm-two="1"]'); await sleep(200);
    check(G, 'Panel 2 on: they come back in the same order', JSON.stringify((await rowsNow())[1]) === JSON.stringify(before2));

    // rename: double-click, F2, the window; a clash; a system list
    await closeDialogs(T); await sleep(100);
    await pick(T, la.id);
    await T.ev(`document.querySelector('.lists [data-list="${la.id}"]').dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:2})),true`);
    check(G, 'a double-click on a chip opens the name box', await T.wait('!!document.getElementById("ren")', 2000));
    const newName = `${RUN} renamed`;
    await T.insert('#ren', newName); await T.key('Enter');
    const renamed = await until(async () => (await MK.rest('GET', 'lists?select=name,slug&id=eq.' + la.id)).json[0].name === newName, 6000);
    const row = (await MK.rest('GET', 'lists?select=name,slug&id=eq.' + la.id)).json[0];
    check(G, 'Enter renames: the name changes, the slug stays', renamed && row.slug === la.slug, JSON.stringify(row));
    check(G, 'the chip shows the new name', (await T.text(`.lists [data-list="${la.id}"]`)).includes(newName));
    await T.ev(`document.querySelector('.lists [data-list="${la.id}"]').focus()`); await T.key('F2'); await T.wait('!!document.getElementById("ren")', 2000);
    await T.insert('#ren', 'not this'); await T.key('Escape'); await sleep(200);
    check(G, 'F2 opens the name box, Escape leaves the name as it was', !(await T.has('#ren')) && (await MK.rest('GET', 'lists?select=name&id=eq.' + la.id)).json[0].name === newName);
    await T.ev(`document.querySelector('.lists [data-list="${la.id}"]').focus()`); await T.key('F2'); await T.wait('!!document.getElementById("ren")', 2000);
    await T.insert('#ren', lb.name); await T.key('Enter'); await sleep(900);
    check(G, 'a name in use is refused with a message', /already have/.test(await toastText(T)) && (await MK.rest('GET', 'lists?select=name&id=eq.' + la.id)).json[0].name === newName, await toastText(T));
    await openLM();
    await T.ev(`(()=>{const i=document.querySelector('[data-name="${lc.id}"]');i.value=${JSON.stringify(RUN + ' pc2')};i.dispatchEvent(new Event('change'));return true})()`);
    check(G, 'the name box in the window renames too', await until(async () => (await MK.rest('GET', 'lists?select=name&id=eq.' + lc.id)).json[0].name === RUN + ' pc2', 6000));
    check(G, 'a system list has no name box and no Archive in the window', !(await T.has(`[data-name="${ST.id}"]`)) && !(await T.has(`[data-lm-arch="${ST.id}"]`)) && await T.has(`[data-keys="${ST.id}"]`));

    // New list from the window
    const nn = `${RUN} from window`;
    await T.insert('#lm-new', nn); await T.key('Enter');
    const created = await until(async () => { const r = await MK.rest('GET', 'lists?select=id,slug,name&name=eq.' + encodeURIComponent(nn)); return r.ok && r.json[0]; }, 6000);
    if (created) { testLists.push(created); made.push(created); }
    check(G, 'New list in the window creates it, opens it and it waits under +N', !!created && await T.wait(`!!document.querySelector('.chip.stray [data-list="${created.id}"]') && !!document.querySelector('dialog[open] [data-zone="rest"] [data-row="${created.id}"]')`, 4000));
    await closeDialogs(T); await sleep(100);

    // system list on the board
    await pick(T, ST.id);
    await T.ev(`document.querySelector('.lists [data-list="${ST.id}"]').focus()`); await T.key('F2'); await sleep(150);
    await T.click('#listmenu'); await T.wait('!!document.querySelector("#pop [data-list-to]")', 3000);
    check(G, '_selftest: no name box on F2, no Rename or Archive in its menu', !(await T.has('#ren')) && !(await T.has('#pop [data-rename-list]')) && !(await T.has('#pop [data-archive-list]')));
    await T.ev('document.body.click(),true'); await sleep(100);

    // right-click opens the same menu
    const onlyChip = (await rowsNow())[0][0];
    await T.ev(`document.querySelector('.lists [data-list="${onlyChip}"]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:400,clientY:30})),true`);
    check(G, 'a right-click selects the list and opens its menu', await T.wait(`!!document.querySelector('#pop [data-list-to]') && document.querySelector('.lists [data-list="${onlyChip}"]').getAttribute('aria-pressed')==='true'`, 2000));
    await T.ev('document.body.click(),true'); await sleep(100);

    // archive and restore to its place
    await pick(T, lc.id); await T.click('#listmenu'); await T.wait('!!document.querySelector("[data-list-to=\\"1\\"]")', 3000); await T.click('[data-list-to="1"]'); await sleep(200);
    await T.ev(`document.querySelector('.lists [data-list="${lc.id}"]').focus()`); await T.key('ArrowLeft', 1); await sleep(200);
    let place = -1;
    await until(async () => { const b = await savedBar(); place = b && b.rows[1] ? b.rows[1].indexOf(lc.id) : -1; return place >= 0; }, 12000);
    await T.click('#listmenu'); await T.wait('!!document.querySelector("[data-archive-list]")', 3000); await T.click('[data-archive-list]');
    await until(async () => !!(await MK.rest('GET', 'lists?select=archived_at&id=eq.' + lc.id)).json[0].archived_at, 6000);
    await T.wait(`!document.querySelector('.lists [data-list="${lc.id}"]')`, 6000);
    check(G, 'Archive takes it off the board without a question and offers Undo', !(await T.has(`[data-list="${lc.id}"]`)) && /Archived/.test(await toastText(T)) && await T.has('.toast button'), await toastText(T));
    await openLM(true);
    check(G, 'it shows in the archive with its date and Restore and Delete', await T.wait(`!!document.querySelector('[data-arow="${lc.id}"] [data-restore-list]') && !!document.querySelector('[data-arow="${lc.id}"] [data-delete-list]') && /\\d{4}-\\d\\d-\\d\\d/.test(document.querySelector('[data-arow="${lc.id}"] .lm-meta').textContent)`, 8000));
    check(G, 'a system list in the archive has no action, when one is there', await T.ev(`!document.querySelector('[data-restore-list="${ST.id}"]')`));
    await T.click(`[data-restore-list="${lc.id}"]`);
    const backOn = await until(async () => !(await MK.rest('GET', 'lists?select=archived_at&id=eq.' + lc.id)).json[0].archived_at, 8000);
    const sbp = await savedBar();
    check(G, 'Restore returns it to its old place on the panel', backOn && place >= 0 && sbp.rows[1].indexOf(lc.id) === place, 'place ' + place + ', now ' + sbp.rows[1].indexOf(lc.id));

    // delete: only from the archive, with a popup, with its tasks. A member also loses it and sees no action
    const del = await MK.rest('POST', 'rpc/delete_archived_list', { p_list: la.id });
    check(G, 'a list that is not archived is refused by the RPC', !del.ok, del.err && del.err.message);
    await MK.rest('POST', 'list_members?on_conflict=list_id,profile_id', [{ list_id: la.id, profile_id: AN.uid, role: 'viewer' }], { Prefer: 'resolution=ignore-duplicates' });
    await T.ev('(document.querySelector("#lm-sw").click(),true)'); await closeDialogs(T); await sleep(100);
    await pick(T, la.id); await T.click('#listmenu'); await T.wait('!!document.querySelector("[data-archive-list]")', 3000); await T.click('[data-archive-list]');
    await until(async () => !!(await MK.rest('GET', 'lists?select=archived_at&id=eq.' + la.id)).json[0].archived_at, 6000);
    await sleep(500);
    const A = await tab(B, await ctx(B)); await open(A, await grantFor('anastasiia'));
    await A.click('#profile'); await A.wait('!!document.querySelector("[data-menu=lists]")', 5000); await A.click('[data-menu=lists]');
    await A.wait('/\\(\\d+\\)/.test((document.querySelector("#lm-sw")||{}).textContent||"")', 8000); await A.click('#lm-sw');
    check(G, 'a member sees it in the archive without Restore or Delete', await A.wait(`!!document.querySelector('[data-arow="${la.id}"]')`, 8000) && !(await A.has(`[data-restore-list="${la.id}"]`)) && !(await A.has(`[data-delete-list="${la.id}"]`)));
    await A.close().catch(() => {});
    await openLM(true);
    await T.wait(`!!document.querySelector('[data-lm-tasks="${la.id}"]')`, 8000);
    const count = await T.text(`[data-lm-tasks="${la.id}"]`);
    await T.click(`[data-lm-tasks="${la.id}"]`); await sleep(150);
    const titles = await T.ev(`[...document.querySelectorAll('.lm-tasks li')].map(x=>x.textContent)`);
    check(G, 'the archive shows the task count and read-only titles', count === '2 tasks' && titles.some(x => x.includes('task one')) && titles.some(x => x.includes('task two')) && !(await T.has('.lm-tasks input')), count + ' ' + titles.join(' | '));
    await T.shot('lists-archive-1440x900');
    await T.click(`[data-delete-list="${la.id}"]`);
    await T.wait('!!document.querySelector("#dl-go") && !document.querySelector("#dl-go").disabled', 8000);
    const pop = await T.ev(`({warn:document.querySelector('.lm-del .warn').textContent,who:document.querySelector('#dl-who').textContent,bk:document.querySelector('#dl-bk').textContent,focus:document.activeElement.id})`);
    check(G, 'the popup says what goes, that it cannot be undone, who also loses it and the last backup; Cancel has the focus', /the list and its 2 tasks/.test(pop.warn) && /can't be undone/.test(pop.warn) && /Anastasiia.* also loses? it/.test(pop.who) && !/bot/i.test(pop.who) && /^Last backup (\d{4}-\d\d-\d\d \d\d:\d\d|time unknown)$/.test(pop.bk) && pop.focus === 'dl-no', JSON.stringify(pop));
    await T.shot('lists-delete-popup-1440x900');
    await T.click('#dl-no'); await sleep(200);
    check(G, 'Cancel deletes nothing', (await MK.rest('GET', 'lists?select=id&id=eq.' + la.id)).json.length === 1);
    await T.click(`[data-delete-list="${la.id}"]`);
    await T.wait('!!document.querySelector("#dl-go") && !document.querySelector("#dl-go").disabled', 8000);
    await T.click('#dl-go');
    const gone = await until(async () => (await MK.rest('GET', 'lists?select=id&id=eq.' + la.id)).json.length === 0, 8000);
    const left = (await MK.rest('GET', `items?select=id&id=in.(${i1.id},${i2.id})`)).json.length;
    if (gone) testLists = testLists.filter(x => x.id !== la.id);
    check(G, 'Delete removes the list and its tasks', gone && left === 0, `items left ${left}`);
    check(G, 'the row leaves the archive at once', await T.wait(`!document.querySelector('[data-arow="${la.id}"]')`, 8000) && /Deleted/.test(await toastText(T)), await toastText(T));
    await closeDialogs(T); await sleep(100);
    const sb2 = await savedBar();
    check(G, 'the deleted list leaves the saved panels', !!sb2 && !sb2.rows.flat().includes(la.id), JSON.stringify(sb2));

    // refusals on _selftest
    const r1 = await MK.rest('POST', 'rpc/delete_archived_list', { p_list: ST.id });
    check(G, '_selftest open: the RPC refuses', !r1.ok, r1.err && r1.err.message);
    await MK.rest('PATCH', 'lists?id=eq.' + ST.id, { archived_at: new Date().toISOString() });
    try {
      const r2 = await MK.rest('POST', 'rpc/delete_archived_list', { p_list: ST.id });
      check(G, '_selftest archived: the RPC refuses, a system list', !r2.ok && /system list/.test(r2.err.message), r2.err && r2.err.message);
      await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(1200);
      await openLM(true);
      await T.wait(`!!document.querySelector('[data-arow="${ST.id}"]')`, 8000);
      check(G, '_selftest in the archive: no Restore, no Delete', await T.has(`[data-arow="${ST.id}"]`) && !(await T.has(`[data-restore-list="${ST.id}"]`)) && !(await T.has(`[data-delete-list="${ST.id}"]`)));
    } finally {
      await MK.rest('PATCH', 'lists?id=eq.' + ST.id, { archived_at: null });
      await closeDialogs(T); await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(1500);
    }

    // too narrow: what does not fit shows under +N, the saved rows do not change
    await openLM();
    for (let i = 0; i < 12; i++) { if (!(await T.has('[data-lm-more="0"]:not([disabled])'))) break; await T.click('[data-lm-more="0"]'); await sleep(60); }
    await closeDialogs(T); await sleep(100);
    const sb3 = await savedBar();
    await T.size(800, 800); await sleep(500);
    const nar = await T.ev(`[...document.querySelectorAll('.panels .lists')].every(x=>x.scrollWidth<=x.clientWidth+1)`), shown = (await rowsNow()).flat().length;
    const sb4 = await savedBar();
    check(G, 'a narrow window: each panel stays one line, what does not fit goes under +N, the saved rows stay', nar && JSON.stringify(sb3.rows) === JSON.stringify(sb4.rows) && shown < sb3.rows[0].length + sb3.rows[1].length, `shown ${shown} of ${sb3.rows.flat().length}`);
    await openLM();
    check(G, 'the window says why', /out of room/.test(await T.text('dialog[open] [data-zone="rest"] .lm-note')));
    await closeDialogs(T); await sleep(100);
    await T.size(1440, 900); await sleep(500);

    // screens at both widths, both themes: one panel, two panels, the window, the archive
    for (const theme of ['light', 'dark']) {
      await T.ev(`(document.documentElement.dataset.theme=${JSON.stringify(theme)},true)`); await sleep(150); // the person's saved theme would win over T.theme
      for (const [w, h] of [[1440, 900], [390, 844]]) {
        await T.size(w, h); await sleep(400);
        const tag = `${w}x${h}-${theme}`;
        await openLM(); await T.click('[data-lm-two="1"]'); await sleep(200); await T.shot(`lists-window-${tag}`);
        await T.click('[data-lm-two="0"]'); await sleep(150); await closeDialogs(T); await sleep(200); await T.shot(`lists-one-panel-${tag}`);
        await openLM(); await T.click('[data-lm-two="1"]'); await sleep(150); await closeDialogs(T); await sleep(200); await T.shot(`lists-two-panels-${tag}`);
        const wide = await T.ev('document.documentElement.scrollWidth>innerWidth');
        check(G, `no sideways scroll at ${tag}`, !wide);
        await openLM(true); await sleep(300); await T.shot(`lists-archive-${tag}`);
        if (await T.has('[data-delete-list]')) {
          await T.click('[data-delete-list]'); await T.wait('!!document.querySelector("#dl-no")', 3000); await sleep(500); await T.shot(`lists-delete-${tag}`); await T.click('#dl-no'); await sleep(150);
        }
        await closeDialogs(T); await sleep(150);
      }
    }
    await T.size(1440, 900);

    // the phone: the archive's tasks, Delete with the same popup and the backup line, at 390 px
    await mkItem('phone task', { list_id: ld.id });
    await MK.rest('PATCH', 'lists?id=eq.' + ld.id, { archived_at: new Date().toISOString() });
    const P = await tab(B, await ctx(B), { width: 390, height: 844 });
    await seed(P, await grantFor('maksym'));
    await P.go(pathToFileURL(path.join(path.dirname(PAGE), 'app', 'index.html')).href);
    await P.wait('!!document.querySelector(".tab[data-tab=me]")', 20000); await sleep(1500);
    await P.ev('document.querySelectorAll("dialog[open]").forEach(d=>d.close()),true');
    await P.click('.tab[data-tab=me]'); await P.wait('!!document.querySelector("[data-act=pg-alists]")', 8000); await P.click('[data-act=pg-alists]');
    const pHas = await P.wait(`!!document.querySelector('[data-alist="${ld.id}"] [data-act="alist-tasks"]')`, 10000);
    await P.click(`[data-alist="${ld.id}"] [data-act="alist-tasks"]`); await sleep(200);
    check(G, 'phone: the archived page shows the task count and titles, with Restore and Delete', pHas && (await P.text(`[data-alist="${ld.id}"] .altasks`)).includes('phone task') && await P.has(`[data-alist="${ld.id}"] [data-act="alist-restore"]`) && await P.has(`[data-alist="${ld.id}"] [data-act="alist-delete"]`) && !(await P.ev('document.documentElement.scrollWidth>innerWidth')));
    check(G, 'phone: a system list offers nothing', !(await P.has(`[data-act="alist-delete"][data-id="${ST.id}"]`)));
    await sleep(300); await P.shot('lists-phone-archive-390x844');
    await P.click(`[data-alist="${ld.id}"] [data-act="alist-delete"]`);
    await P.wait('document.querySelector("#dlg-confirm").open', 8000);
    const pp = await P.ev(`({h:document.querySelector('#cf-h').textContent,p:document.querySelector('#cf-p').textContent,n:document.querySelector('#cf-n').textContent})`);
    check(G, 'phone: the popup says it cannot be undone and shows the last backup in small print', /and its 1 task/.test(pp.p) && /can't be undone/.test(pp.p) && /^Last backup (\d{4}-\d\d-\d\d \d\d:\d\d|time unknown)$/.test(pp.n), JSON.stringify(pp));
    await sleep(300); await P.shot('lists-phone-delete-390x844');
    await P.click('#cf-yes');
    const pg = await until(async () => (await MK.rest('GET', 'lists?select=id&id=eq.' + ld.id)).json.length === 0, 8000);
    if (pg) testLists = testLists.filter(x => x.id !== ld.id);
    check(G, 'phone: Delete removes the list and the row', pg && await P.wait(`!document.querySelector('[data-alist="${ld.id}"]')`, 8000));
    await P.close().catch(() => {});
    check(G, 'no console errors in this group', T.errors.length === errs, T.errors.slice(errs).join(' / '));
  } finally {
    await closeDialogs(T).catch(() => {});
    for (const l of made) if (testLists.some(x => x.id === l.id)) { const r = await dropTestList(l); check(G, 'test list deleted: ' + l.name, r.ok, r.err && r.err.message); }
    await sleep(2400); // the page's own debounced save lands before the person's bar goes back
    if (prefsSnap) { const back = await mergeKeys(MK, { listBar: prefsSnap.listBar === undefined ? null : prefsSnap.listBar, list: prefsSnap.list === undefined ? 'all' : prefsSnap.list }); check(G, 'the person\'s list panels put back (listBar and list only)', back.ok); }
    await T.reload().catch(() => {}); await T.ready().catch(() => {});
  }
}

async function gErrors() {
  const G = 'errors', T = await maksymPage();
  await pick(T, ST.id);
  await T.click('[data-add="C"]');
  await dialogSave(T, { title: `${RUN} sensitive`, notes: 'pay 4111 1111 1111 1111', list: ST.id }, true);
  const msg = await T.wait('/card number/.test((document.querySelector("dialog[open] #fe")||{}).textContent||"")', 10000);
  check(G, 'a card number in the body: the window stays open with the database\'s message', msg && await T.ev('/4111/.test(document.querySelector("dialog[open] #fn").textContent)'));
  await T.shot('errors-sensitive-maksym-1440x900');
  await T.ev('document.querySelector("dialog[open]")?.close(),true');
  const l = testLists[0] || await newTestList(T, CYR_LIST);
  check(G, 'a Cyrillic list name works (slug list-xxxxxx), the new list is selected', !!l && /^list-[a-z0-9]{6}$/.test(l.slug) && await T.wait(`document.querySelector('[data-list="${l.id}"]')?.getAttribute('aria-pressed')==="true"`, 8000), l && l.slug);
  // role-limited: Anastasiia as viewer on _selftest sees no add, done or drag controls there
  const A = gSync.A || await (async () => { const x = await tab(B, await ctx(B)); await open(x, await grantFor('anastasiia')); return x; })();
  const v = await mkItem('viewer sees');
  await MK.rest('PATCH', `list_members?list_id=eq.${ST.id}&profile_id=eq.${AN.uid}`, { role: 'viewer' });
  await A.ev('dispatchEvent(new Event("focus")),true'); await sleep(2500); await pick(A, ST.id);
  await A.wait(`!!document.querySelector('[data-card="${v.id}"]')`);
  check(G, 'viewer: no add, no done, not draggable; the window is read only', !(await A.has('[data-add]')) && !(await A.has(`[data-done="${v.id}"]`)) && await A.ev(`!document.querySelector('[data-card="${v.id}"]').draggable`));
  await A.click(`[data-card="${v.id}"]`);
  check(G, 'viewer: the task window has no Save', await A.wait('!!document.querySelector("dialog[open]") && !document.querySelector("dialog[open] #fs")'));
  await A.shot('errors-viewer-anastasiia-1440x900');
  await A.ev('document.querySelector("dialog[open]")?.close(),true');
  await MK.rest('PATCH', `list_members?list_id=eq.${ST.id}&profile_id=eq.${AN.uid}`, { role: 'editor' });
}

async function gUi() {
  const G = 'ui';
  // round 4: a reminder with a long description (Show more at 300), an end date (the small card's End line), a category badge
  const r4 = await mkItem('round 4 long description', { category: 'reminder', body_md: ('Round four ' + 'word '.repeat(90)).trim(), due_at: new Date(Date.now() + 3 * 864e5).toISOString() });
  const r4c = `document.querySelector('[data-card="${r4.id}"]')`;
  for (const [who, theme] of [['maksym', 'light'], ['anastasiia', 'dark']]) {
    const T = await tab(B, await ctx(B));
    await T.theme(theme);
    // round 3, adjustment 12, then 2026-10-29 (version 3): the welcome is one card (what is new, then the Urgency and Card
    // layout forms, then Later and Save); it shows once per person and version (prefs.welcomeVersion < 3; put back in cleanup)
    const c0 = who === 'maksym' ? MK : AN;
    const readPrefs = async () => { const r = await c0.rest('GET', 'preferences?select=prefs&profile_id=eq.' + c0.uid + '&app=eq.tasksdashboard'); return r.ok && r.json.length ? r.json[0].prefs : null; };
    const p0 = await readPrefs();
    if (p0) await mergeKeys(c0, { welcomeSeen: true, welcomeVersion: 2, view: 'matrix' });
    const P = core.prefsFromRow(p0), S = P.settings; // the person's values
    const WL = `document.getElementById('welcome')`;
    // the card's values as the page reads them, and where its parts sit
    const wlState = `(()=>{const el=${WL};if(!el)return null;const q=s=>el.querySelector(s),leg=[...el.querySelectorAll('legend')].map(l=>l.textContent);return {win:+q('[data-u=win]').value,th:+q('[data-u=th]').value,lim:+q('[data-u=lim]').value,
      sw:q('input[name=s-switch]:checked')?.value,mode:q('input[name=cl-mode]:checked')?.value,auto:+q('[data-cl-auto]').value,fields:${JSON.stringify(core.CARD_FIELDS)}.every(k=>q('[data-cl="'+k+'"]').checked===!!${JSON.stringify(P.cardLayout)}[k]),tags:q('input[name=cl-tags]:checked')?.value,
      cards:[...el.querySelectorAll('.wl-card h3')].map(h=>h.textContent),order:leg.indexOf('Moving between tasks')<leg.indexOf('Cards open')&&leg.indexOf('Cards open')>=0,text:el.textContent,
      focus:document.activeElement===q('[data-u=win]'),act:document.activeElement?document.activeElement.outerHTML.slice(0,160):null,dialog:el.tagName==='DIALOG'||el.getAttribute('role')==='dialog',beacon:document.getElementById('profile').classList.contains('beacon'),old:!!q('#wl-next,#wl-back,#wl-urg,#wl-cl'),
      ids:[...el.querySelectorAll('[id]')].every(x=>document.querySelectorAll('#'+CSS.escape(x.id)).length===1)}})()`;
    T.keepWelcome = true;
    check(G, `${who}: opens signed in`, await open(T, await grantFor(who)));
    const w0 = (await T.wait(`!!${WL}`, 5000)) ? await T.ev(wlState) : null;
    check(G, `${who}: someone who closed the two-panel note (welcomeVersion 2) sees the welcome card once`, !!w0);
    check(G, `${who}: the welcome is one card: the new task window text, then Urgency and Card layout forms, no Next or Back, not a dialog, the profile menu highlighted`,
      !!w0 && JSON.stringify(w0.cards) === '["Urgency","Card layout"]' && /previous or next task/.test(w0.text) && /Do, then Plan, Delegate, Eliminate/.test(w0.text) && /Unsaved changes ask first/.test(w0.text) && !w0.old && !w0.dialog && w0.beacon && w0.ids,
      w0 && JSON.stringify({ cards: w0.cards, old: w0.old, dialog: w0.dialog, beacon: w0.beacon, ids: w0.ids }));
    check(G, `${who}: the card's forms hold the person's values (Urgency window, Due soon, Do limit, Moving between tasks, Cards open, Shorten, A card shows, Tags)`,
      !!w0 && w0.win === S.windowDays && w0.th === S.threshold && w0.lim === S.doLimit && w0.sw === P.taskSwitcher && w0.mode === P.cards.mode && w0.auto === P.cardLayout.autoCollapse && w0.fields && w0.tags === P.cardLayout.tags,
      w0 && JSON.stringify({ win: w0.win, th: w0.th, lim: w0.lim, sw: w0.sw, mode: w0.mode, auto: w0.auto, fields: w0.fields, tags: w0.tags }));
    await T.shot(`welcome-card-1440x900-${theme}`);
    const wlRow = n => `(()=>{const t=[...${WL}.querySelectorAll('input[name=${n}]')].map(i=>i.closest('label').getBoundingClientRect());return t.length===2&&Math.abs(t[0].top-t[1].top)<=2&&t[1].left>t[0].right})()`;
    check(G, `${who}: on the card Moving between tasks comes before Cards open, each radio group on one row; focus starts on the first field and Tab goes down`, !!w0 && w0.order && w0.focus &&
      await T.ev(wlRow('s-switch')) && await T.ev(wlRow('cl-mode')) && (await T.key('Tab'), await T.ev(`document.activeElement===${WL}.querySelector('[data-u=th]')`)),
      JSON.stringify({ order: w0 && w0.order, focus: w0 && w0.focus, act: w0 && w0.act, sw: await T.ev(wlRow('s-switch')), mode: await T.ev(wlRow('cl-mode')), active: await T.ev(`document.activeElement&&(document.activeElement.id||document.activeElement.dataset.u||document.activeElement.tagName)`) }));
    check(G, `${who}: at 1440 the card ends inside the screen, its body scrolls and Save stays in view`, await T.ev(`(()=>{const el=${WL},r=el.getBoundingClientRect(),b=el.querySelector('.wl-body'),s=el.querySelector('#wl-save').getBoundingClientRect();return r.bottom<=innerHeight&&s.bottom<=r.bottom&&s.top>=r.top&&(b.scrollHeight<=b.clientHeight||getComputedStyle(b).overflowY==='auto')})()`));
    await T.size(390, 844); await sleep(500);
    check(G, `${who}: at 390 px the card fits the screen, Save in view, nothing is wider than the screen or the card`, await T.ev(`(()=>{const el=${WL},r=el.getBoundingClientRect(),b=el.querySelector('.wl-body'),s=el.querySelector('#wl-save').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight+1&&s.bottom<=innerHeight&&document.documentElement.scrollWidth<=innerWidth&&b.scrollWidth<=b.clientWidth})()`));
    await T.shot(`welcome-card-390x844-${theme}`);
    await T.size(1440, 900); await sleep(300);
    // the board stays usable behind it: the search box takes focus and text while the card is open
    check(G, `${who}: the board stays usable while the card is open (search takes text)`, await T.ev(`(()=>{const s=document.querySelector('#q, input[type=search]');if(!s)return false;s.focus();return document.activeElement===s&&!!${WL}})()`));
    // Tasks Grouping asks first on the card too; Cancel puts the tick back and the card stays
    const grpWas = await T.ev(`${WL}.querySelector('[data-cl=group]').checked`);
    await T.click('#welcome [data-cl=group]');
    check(G, `${who}: changing Tasks Grouping on the card asks first; Cancel puts the tick back, the card stays`, await T.wait('!!document.querySelector("dialog[open] #grp-ok")', 2000) &&
      (await T.click('#grp-cancel'), await T.wait(`!document.querySelector('dialog[open]')&&!!${WL}&&${WL}.querySelector('[data-cl=group]').checked===${grpWas}`, 2000)));
    // a change on the card + Save is saved: settings and Card layout, read back from the database
    const lim0 = who === 'maksym' ? 8 : 5, auto0 = 280, sw0 = P.taskSwitcher === 'coverflow' ? 'standard' : 'coverflow';
    await T.ev(`(()=>{const el=${WL};el.querySelector('[data-u=lim]').value='${lim0}';el.querySelector('[data-cl-auto]').value='${auto0}';el.querySelector('input[name=s-switch][value=${sw0}]').checked=true;el.querySelector('#wl-save').click();return true})()`);
    check(G, `${who}: Save closes the card and the highlight goes`, await T.wait(`!${WL}&&!document.getElementById('profile').classList.contains('beacon')`, 3000));
    await sleep(2000);
    const pS = await readPrefs();
    check(G, `${who}: Save on the card saves both forms and marks it seen (Do limit ${lim0}, Shorten ${auto0}, ${sw0}, welcomeVersion 3, welcomeSeen true)`,
      !!pS && pS.settings.doLimit === lim0 && pS.settings.windowDays === S.windowDays && pS.cardLayout.autoCollapse === auto0 && pS.taskSwitcher === sw0 && pS.welcomeVersion === 3 && pS.welcomeSeen === true,
      pS ? JSON.stringify({ doLimit: pS.settings.doLimit, autoCollapse: pS.cardLayout.autoCollapse, taskSwitcher: pS.taskSwitcher, welcomeVersion: pS.welcomeVersion, welcomeSeen: pS.welcomeSeen }) : 'no row');
    // back to the person's own switcher (cleanup puts all preferences back too)
    await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.getElementById("cl-save")');
    await T.ev(`(()=>{const d=document.querySelector('dialog[open]');d.querySelector('input[name=s-switch][value=${P.taskSwitcher}]').checked=true;d.querySelector('#cl-save').click();return true})()`);
    // the board opens on the person's last list (a preference); the round-4 card checks need All lists
    await pick(T, 'all');
    await T.click('#profile'); await T.click('[data-menu=urgency]'); await T.wait('!!document.getElementById("s-lim")');
    const lim = who === 'maksym' ? 7 : 4;
    await T.ev(`document.getElementById('s-lim').value='${lim}';document.getElementById('s-save').click();true`);
    // round 3, adjustment 13: Card layout (cards open expanded, owner shown, auto-collapse 300)
    await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.getElementById("cl-save")');
    await T.shot(`ui-cardlayout-${who}-1440x900-${theme}`);
    // 2026-10-29: Moving between tasks above Cards open, and each radio group on one row
    check(G, `${who}: Card layout: Moving between tasks comes before Cards open, each radio group on one row at 1440 (Options tab)`, await T.ev(`(()=>{const d=document.querySelector('dialog[open]');d.querySelector('#cl-t-opts')?.click();const leg=[...d.querySelectorAll('legend')].map(l=>l.textContent);
      const row=n=>{const t=[...d.querySelectorAll('input[name='+n+']')].map(i=>i.closest('label').getBoundingClientRect());return t.length===2&&Math.abs(t[0].top-t[1].top)<=2&&t[1].left>t[0].right};
      return leg.indexOf('Moving between tasks')===0&&leg.indexOf('Cards open')===1&&row('s-switch')&&row('cl-mode')})()`));
    await T.shot(`cardlayout-order-1440x900-${theme}`);
    const archivedTl = ((await c0.rest('GET', 'tag_lists?select=id&archived_at=not.is.null')).json || []).map(x => x.id);
    check(G, `${who}: Card layout has no "Who it is for" and lists no archived tag list (edit window, items 3, 4; ${archivedTl.length} archived)`,
      await T.ev(`(()=>{const d=document.querySelector('dialog[open]');const a=new Set(${JSON.stringify(archivedTl)});return !d.querySelector('[data-cl=owner]')&&!/Who it is for/.test(d.textContent)&&![...d.querySelectorAll('[data-cl-list]')].some(b=>a.has(b.dataset.clList))})()`));
    await T.ev(`(()=>{const d=document.querySelector('dialog[open]');d.querySelector('input[name=cl-mode][value=expanded]').checked=true;d.querySelector('[data-cl=creator]').checked=true;d.querySelector('#cl-auto').value='300';d.querySelector('#cl-save').click();return true})()`);
    check(G, `${who}: Card layout expanded: cards open; "By <name>" on cards`, await T.wait(`!document.querySelector('[data-card]') || document.querySelectorAll('[data-card].full').length>0`, 5000), 'By-lines: ' + await T.ev(`[...document.querySelectorAll('.card.full .details .row span')].filter(s=>/^By /.test(s.textContent)).length`));
    // round 4, item 4: an open card cuts the long description at 300 characters with Show more (and Show less); item 3: no category badge
    check(G, `${who}: an open card cuts a 400-character description at 300, Show more shows the rest (round 4, item 4)`, await T.wait(`!!${r4c}?.querySelector('[data-more]')`, 8000) &&
      await T.ev(`${r4c}.querySelector('.md').textContent.length<=302`) && (await T.click(`[data-more="${r4.id}"]`), await T.wait(`${r4c}.querySelector('.md').textContent.length>390&&/Show less/.test(${r4c}.querySelector('[data-more]').textContent)`, 3000)),
      await T.ev(`${r4c}?.querySelector('.md')?.textContent.length`));
    check(G, `${who}: no category badge on a card while Source is off (round 4, item 3)`, await T.ev(`!!${r4c}&&!${r4c}.querySelector('.tbs .tb:not(.ai)')`));
    await sleep(2000);
    await T.reload(); await T.ready();
    check(G, `${who}: the welcome does not come back after a reload`, await T.ev('!document.getElementById("welcome")'));
    // General settings → Welcome card: Show again brings the card back with the values saved since; Later saves nothing; Escape closes it
    T.keepWelcome = true;
    await T.click('#profile'); await T.click('[data-menu=general]'); await T.wait('!!document.getElementById("s-welcome")'); await T.click('#s-welcome');
    const w1 = (await T.wait(`!!${WL}`, 3000)) ? await T.ev(wlState) : null;
    check(G, `${who}: Show again brings the welcome card back, its forms holding the values saved since (Do limit ${lim}, Shorten 300, Expanded)`, !!w1 && w1.lim === lim && w1.auto === 300 && w1.mode === 'expanded' && w1.focus,
      w1 && JSON.stringify({ lim: w1.lim, auto: w1.auto, mode: w1.mode, focus: w1.focus }));
    await T.ev(`(()=>{const el=${WL};el.querySelector('[data-u=lim]').value='33';el.querySelector('[data-cl-auto]').value='111';return true})()`);
    await T.click('#wl-later');
    check(G, `${who}: Later closes the card`, await T.wait(`!${WL}`, 2000));
    await sleep(2000);
    const pL = await readPrefs();
    check(G, `${who}: Later saves nothing from the card and marks it seen (Do limit ${lim}, Shorten 300, welcomeVersion 3)`, !!pL && pL.settings.doLimit === lim && pL.cardLayout.autoCollapse === 300 && pL.welcomeVersion === 3,
      pL ? JSON.stringify({ doLimit: pL.settings.doLimit, autoCollapse: pL.cardLayout.autoCollapse, welcomeVersion: pL.welcomeVersion }) : 'no row');
    await T.click('#profile'); await T.click('[data-menu=general]'); await T.wait('!!document.getElementById("s-welcome")'); await T.click('#s-welcome');
    await T.wait(`!!${WL}`, 3000); await T.key('Escape');
    check(G, `${who}: Escape closes the welcome card`, await T.wait(`!${WL}`, 2000));
    T.keepWelcome = false;
    await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.getElementById("cl-save")');
    check(G, `${who}: Card layout survives a reload`, await T.ev(`(()=>{const d=document.querySelector('dialog[open]');return d.querySelector('input[name=cl-mode][value=expanded]').checked&&d.querySelector('[data-cl=creator]').checked&&d.querySelector('#cl-auto').value==='300'})()`));
// Tasks Grouping (2026-10-29): Reset that changes grouping asks first; the run applies it (grp-ok) so no confirm stays open
    await T.ev('document.getElementById("cl-reset").click();document.getElementById("grp-ok")?.click();document.getElementById("cl-save").click();true');
    // round 4, item 5: a small card shows its number and a second line with what Card layout switches on (by default End)
    check(G, `${who}: a small card shows its number and an End line (round 4, item 5)`, await T.wait(`!!${r4c}?.classList.contains('compact')&&!!${r4c}.querySelector('.ref')&&/End \\d{4}-/.test(${r4c}.querySelector('.sub')?.textContent||'')`, 5000),
      await T.ev(`${r4c}?.querySelector('.sub')?.textContent`));
    await T.ev(`(${r4c}.click(),true)`); await T.wait('!!document.querySelector("dialog[open] #ft")', 5000);
    check(G, `${who}: the task window shows the number (Card layout) and no Sources while Source is off (round 4, items 3, 5)`,
      await T.ev(`(document.querySelector('dialog[open] #fref')?.textContent||'')===${r4c}.querySelector('.ref').textContent&&!document.querySelector('dialog[open] #srcs')`), await T.ev(`document.querySelector('dialog[open] #fref')?.textContent`));
    // Card layout v3: the number is its own block (#fref); the info line (#fwho: Created, By) is on the formatting row only when
    // Card layout shows one of them, so its place is checked when it is there
    // edit window, items 2-3: no For; the number sits on the formatting row (right at 1440, under the buttons at 390); the quadrant
    // buttons (2026-11-07) are there, four in one row that fits
    const rowAt = `(()=>{const d=document.querySelector('dialog[open] .tk-card')||document.querySelector('dialog[open]'),f=d.querySelector('.fbar .fmt'),w=d.querySelector('.fbar #fwho');if(!f)return null;const a=f.getBoundingClientRect(),b=w?w.getBoundingClientRect():null;return {who:!!w,same:!b||Math.abs((a.top+a.bottom)/2-(b.top+b.bottom)/2)<=4,below:!b||b.top>=a.bottom-1,right:!b||b.left>a.right,fits:(()=>{const o=document.querySelector('dialog[open]');return o.scrollWidth<=o.clientWidth&&d.querySelector('.fbar').scrollWidth<=d.querySelector('.fbar').clientWidth+1})(),fq:d.querySelectorAll('.fquad [data-fq]').length,fqFits:(()=>{const q=d.querySelector('.fquad');return !!q&&q.scrollWidth<=q.clientWidth+1})(),forText:(w?w.textContent:'').split(' ').includes('For'),qRow:(()=>{const q=d.querySelector('.fbar .fquad'),r=d.querySelector('.fbar');if(!q)return null;const c=q.getBoundingClientRect(),g=r.getBoundingClientRect();return {same:Math.abs((a.top+a.bottom)/2-(c.top+c.bottom)/2)<=4,centred:Math.abs((c.left+c.right)/2-(g.left+g.right)/2)<=2,between:c.left>a.right&&(!b||c.right<b.left)}})()}})()`;
    const wide = await T.ev(rowAt);
    check(G, `${who}: task window at 1440: four quadrant buttons, no For, the info line on the formatting row, right of the buttons (edit window, items 2-3)`, !!wide && wide.same && wide.right && wide.fq === 4 && wide.fqFits && !wide.forText, JSON.stringify(wide));
    // one row (Anastasiia, 2026-11-07): formatting left, the quadrant buttons centred between it and the number, the number right
    check(G, `${who}: task window at 1440: formatting, quadrant buttons (centred) and the number on one row`, !!wide && !!wide.qRow && wide.qRow.same && wide.qRow.centred && wide.qRow.between, JSON.stringify(wide && wide.qRow));
    await sleep(400); await T.shot(`ui-edit-window-${who}-1440x900-${theme}`);
    await T.size(390, 844); await sleep(400);
    const narrow = await T.ev(rowAt);
    check(G, `${who}: task window at 390: the info line wraps under the buttons, no horizontal scroll (edit window, item 2)`, !!narrow && narrow.below && narrow.fits && narrow.fqFits, JSON.stringify(narrow));
    await T.shot(`ui-edit-window-${who}-390x844-${theme}`);
    await T.size(1440, 900);
    await closeDialogs(T);
    // round 4, item 3: Source on shows the category badge and Sources with All lists, never with one list selected
    await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.getElementById("cl-save")');
    await T.ev('(document.querySelector("dialog[open] [data-cl=source]").checked=true,document.querySelector("dialog[open] #cl-save").click(),true)');
    check(G, `${who}: Source on, All lists: the card shows "Reminder" and the task window shows Sources (round 4, item 3)`, await T.wait(`/Reminder/.test(${r4c}?.querySelector('.tbs')?.textContent||'')`, 5000) &&
      (await T.ev(`(${r4c}.click(),true)`), await T.wait('!!document.querySelector("dialog[open] #srcs")', 5000)));
    await closeDialogs(T);
    // the app's state lives inside its script's closure (not page globals): select the list through its chip
    await pick(T, ST.id);
    check(G, `${who}: Source on, one list selected: no badge and no Sources (round 4, item 3)`, await T.wait(`!!${r4c}&&!${r4c}.querySelector('.tbs .tb:not(.ai)')`, 5000) &&
      (await T.ev(`(${r4c}.click(),true)`), await T.wait('!!document.querySelector("dialog[open] #ft")', 5000)) && await T.ev('!document.querySelector("dialog[open] #srcs")'),
      await T.ev(`JSON.stringify({pressed:document.querySelector('[data-list="${ST.id}"]')?.getAttribute('aria-pressed'),chip:!!document.querySelector('.lists [data-list="${ST.id}"]'),card:!!${r4c},tbs:(${r4c}?.querySelector('.tbs')?.textContent||'').slice(0,80),dlg:!!document.querySelector('dialog[open] #ft'),srcs:!!document.querySelector('dialog[open] #srcs')})`));
    await closeDialogs(T);
    // round 4, item 2: an owner's list menu has Share and no People; a member's has People and no Share
    const owns = (await MK.rest('GET', `lists?select=owner_id&id=eq.${ST.id}`)).json[0]?.owner_id === (who === 'maksym' ? MK : AN).uid;
    await T.click('#listmenu');
    check(G, `${who}: the _selftest list menu shows ${owns ? 'Share and no People (owner)' : 'People and no Share (member)'} (round 4, item 2)`,
      await T.ev(owns ? `!!document.querySelector('#pop [data-share-list]')&&!document.querySelector('#pop [data-people-list]')` : `!!document.querySelector('#pop [data-people-list]')&&!document.querySelector('#pop [data-share-list]')`));
    await pick(T, 'all');
    await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.getElementById("cl-save")');
    await T.ev('document.getElementById("cl-reset").click();document.getElementById("grp-ok")?.click();document.getElementById("cl-save").click();true');
    await T.click('#profile'); await T.click('[data-menu=urgency]'); await T.wait('!!document.getElementById("s-lim")');
    check(G, `${who}: settings and preferences survive a reload (Do limit ${lim})`, await T.ev(`document.getElementById('s-lim').value==='${lim}'`));
    check(G, `${who}: Urgency settings hold only window, due soon % and Do limit`, await T.ev('!!document.getElementById("s-win")&&!!document.getElementById("s-th")&&!document.getElementById("s-wd")&&!document.getElementById("s-hpd")&&!document.getElementById("s-name")'));
    await T.ev('document.querySelector("dialog[open]")?.close(),true');
    // round 3, adjustment 7: rail tabs Matrix, Archive, Review; task links: Timeline is the fourth tab
    check(G, `${who}: rail tabs are Matrix, Archive, Review (Timeline is in the account menu since 2026-10-29)`, await T.ev(`[...document.querySelectorAll('.views [role=tab]')].map(b=>b.dataset.view).join()==='matrix,archive,review'`));
    await T.click('[data-view=review]');
    // round 3, adjustment 8: the Weekly review view. Ten ISO weeks, this one picked and marked; Ctrl and Shift pick several
    check(G, `${who}: Review shows the week strip (10 weeks, this week picked and marked "now") and the hint`, await T.wait('document.querySelectorAll(".rvw .wk").length===10', 5000) &&
      await T.ev(`(()=>{const n=document.querySelector('.wk.now');return !!n&&n.getAttribute('aria-pressed')==='true'&&/W\\d+/.test(n.textContent)&&/Ctrl-click or Shift-click/.test(document.querySelector('.rv-hint').textContent)})()`));
    check(G, `${who}: the orange week line (--week) has at least 3:1 against the panel`, await T.ev(`(()=>{const rgb=c=>c.match(/[\\d.]+/g).slice(0,3).map(Number),L=c=>{const v=rgb(c).map(x=>x/255).map(x=>x<=.03928?x/12.92:((x+.055)/1.055)**2.4);return .2126*v[0]+.7152*v[1]+.0722*v[2]};const w=getComputedStyle(document.querySelector('.wk'),'::before').backgroundColor,p=getComputedStyle(document.querySelector('.rvw')).backgroundColor,a=L(w),b=L(p);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)>=3})()`),
      await T.ev(`getComputedStyle(document.querySelector('.wk'),'::before').backgroundColor`));
    const wk = await T.ev(`[...document.querySelectorAll('.wk')].map(b=>b.dataset.wk)`), cur = wk.indexOf(await T.ev('document.querySelector(".wk.now").dataset.wk'));
    const clickWk = (k, m) => T.ev(`(document.querySelector('[data-wk="${k}"]').dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:${!!m.ctrl},shiftKey:${!!m.shift}})),true)`);
    const picked = () => T.ev(`[...document.querySelectorAll('.wk[aria-pressed=true]')].map(b=>b.dataset.wk).join()`);
    await clickWk(wk[cur - 3], { ctrl: true });
    const two = await picked();
    await clickWk(wk[cur - 1], { shift: true });
    const range = await picked();
    await clickWk(wk[cur], {});
    check(G, `${who}: Ctrl-click adds a week, Shift-click picks the range from it, a click picks one`, two === [wk[cur - 3], wk[cur]].join() && range === wk.slice(cur - 3, cur).join() && await picked() === wk[cur], `${two} / ${range}`);
    await clickWk(wk[cur - 1], { shift: true });
    check(G, `${who}: tasks of the picked weeks by quadrant (four sections), rows open their task`, await T.ev('document.querySelectorAll(".rvq").length===4||!!document.querySelector(".rv-empty")') &&
      (await T.ev('!document.querySelector(".rv-r")') || (await T.click('.rv-r'), await T.wait('!!document.querySelector("dialog[open] #ft")', 5000))));
    await closeDialogs(T);
    // round 3 P1: U9 compact week tiles (one line, short); F3 no test list in the review; F4 list chips like files in Windows
    check(G, `${who}: week tiles are one compact line (≤ 34 px high) and keep the orange line (U9)`, await T.ev(`[...document.querySelectorAll('.rvw .wk')].every(b=>b.getBoundingClientRect().height<=34&&getComputedStyle(b,'::before').height==='2px')`),
      await T.ev(`Math.round(document.querySelector('.rvw .wk').getBoundingClientRect().height)+' px'`));
    check(G, `${who}: the review's list chips leave out test lists (_selftest) (F3)`, await T.ev(`![...document.querySelectorAll('[data-rvl]')].some(b=>b.dataset.rvl==='${ST.id}')`));
    const rvl = await T.ev(`[...document.querySelectorAll('[data-rvl]')].map(b=>b.dataset.rvl).filter(v=>v!=='all')`);
    if (rvl.length >= 3) {
      const clickL = (k, m) => T.ev(`(document.querySelector('[data-rvl="${k}"]').dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:${!!m.ctrl},shiftKey:${!!m.shift}})),true)`);
      const pickedL = () => T.ev(`[...document.querySelectorAll('[data-rvl][aria-pressed=true]')].map(b=>b.dataset.rvl).join()`);
      await clickL(rvl[0], {}); await clickL(rvl[2], { shift: true });
      const range = await pickedL();
      await clickL(rvl[1], { ctrl: true });
      const less = await pickedL();
      check(G, `${who}: list chips: a click picks one, Shift-click the range, Ctrl-click drops one (F4)`, range === rvl.slice(0, 3).join() && less === [rvl[0], rvl[2]].join(), `${range} / ${less}`);
      await T.click('[data-rvl="all"]');
    } else skip(G, `${who}: list chips Shift-click (F4)`, 'fewer than 3 lists');
    // round 4 wave B, item 7 (D6): the API rpc/review_report (db/016) for the picked weeks gives the rows the Review shows: the
    // same ids, kinds and quadrants, as this person, in under 2 s. The page's rows come from the DOM (its state is in a closure);
    // cancelled rows may move once the page has read their cancel times, so the comparison is retried for a few seconds
    const rvWeeks = (await picked()).split(',').filter(Boolean);
    const pageRows = () => T.ev(`[...document.querySelectorAll('.rvw .rvq')].flatMap(s=>[...s.querySelectorAll('.rv-r')].map(b=>s.dataset.q+':'+b.dataset.open+':'+['done','cancelled','overdue','due'].find(k=>b.classList.contains(k)))).sort()`);
    const t0r = Date.now(), rr = await c0.rest('POST', 'rpc/review_report', { p_weeks: rvWeeks }), rpcMs = Date.now() - t0r;
    const apiRows = rr.ok ? rr.json.groups.flatMap(g => g.lists.flatMap(l => (l.rows || []).map(r => g.q + ':' + r.id + ':' + r.kind))).sort() : null;
    const same = async () => { const p = await pageRows(); return apiRows && JSON.stringify(p) === JSON.stringify(apiRows) ? p : null; };
    const pr0 = await until(same, 8000);
    const diff = apiRows && !pr0 ? (pg => { const a = new Set(apiRows), b = new Set(pg); return 'api only: ' + apiRows.filter(x => !b.has(x)).slice(0, 4).join(' ') + '; page only: ' + pg.filter(x => !a.has(x)).slice(0, 4).join(' '); })(await pageRows()) : '';
    check(G, `${who}: rpc/review_report matches the Review for the picked weeks (ids, kinds, quadrants) in under 2 s (round 4 wave B, D6)`, !!pr0 && rpcMs < 2000,
      rr.ok ? `${apiRows.length} rows, ${rvWeeks.join(' ')}, ${rpcMs} ms${diff ? '; ' + diff : ''}` : 'rpc failed: ' + (rr.err && rr.err.message));
    reviewApiTimes.push({ who, ms: rpcMs, rows: apiRows ? apiRows.length : null, weeks: rvWeeks.join(' ') });
    // round 4, item 6 (replaces round 3 U10): Visuals (the KPI) are open on entering the Review, above the tasks, a --- line between
    check(G, `${who}: Visuals open on entering the Review, named Visuals, above the tasks with a line between (round 4, item 6)`, await T.ev(`(()=>{const k=document.getElementById('kpi'),hr=document.querySelector('.rvw hr.rv-sep'),t=document.querySelector('.rvw .rvq,.rvw .rv-empty,.rvw .rv-none');return !!k&&k.open&&/^Visuals/.test(k.querySelector('summary').textContent)&&!!hr&&!!(k.compareDocumentPosition(hr)&Node.DOCUMENT_POSITION_FOLLOWING)&&(!t||!!(hr.compareDocumentPosition(t)&Node.DOCUMENT_POSITION_FOLLOWING))})()`));
    // round 3 P1, U11: one block; Period | All time (or "All time = the same days"); three charts under their questions
    check(G, `${who}: KPI is one block with three charts under their questions, the dates beside the range (U11)`, await T.wait('document.querySelectorAll(".kpi-g").length===1 && !!document.querySelector(".kpi-g .kpi-area svg") && !!document.querySelector(".kpi-g .kpi-qs") && !!document.querySelector(".kpi-g .kpi-left")', 30000) &&
      await T.ev(`[...document.querySelectorAll('.kpi-qn')].map(f=>f.textContent).join('|')==='Is my open work growing, and where?|Where is my work, and how much is done?|How did tasks leave the board?'&&/\\d{4}/.test(document.querySelector('.kpi-per').textContent)&&!document.querySelector('.kpi-pie')`));
    const seg = await T.ev('document.querySelectorAll("[data-kpir]").length');
    if (seg) {
      await T.click('[data-kpir=all]');
      check(G, `${who}: the Period | All time switch shows All time (U11)`, await T.wait('document.querySelector(".kpi-g")?.dataset.kpi==="all"&&document.querySelector("[data-kpir=all]").getAttribute("aria-pressed")==="true"', 5000));
    } else check(G, `${who}: without a switch the KPI says "All time = the same days" (U11)`, await T.ev('/All time = the same days/.test(document.querySelector(".kpi-same")?.textContent||"")||!document.querySelector(".kpi-top .kpi-seg")'));
    check(G, `${who}: the line chart's date ticks are unique (F6)`, await T.ev(`(()=>{const t=[...document.querySelectorAll('.kpi-area .kx')].map(x=>x.textContent);return t.length>0&&new Set(t).size===t.length})()`),
      await T.ev(`[...document.querySelectorAll('.kpi-area .kx')].map(x=>x.textContent).join(', ')`));
    check(G, `${who}: the KPI's list chips leave out test lists, archived ones too (F3)`, await T.ev(`(document.getElementById('kpi-arch')?.getAttribute('aria-expanded')==='false'&&document.getElementById('kpi-arch').click(),true)`) &&
      await T.ev(`!document.querySelector('[data-kpil="${ST.id}"]')`));
    // the read time (ms), items, events and lists of the KPI, from the section's data-read (set once the read is done)
    const kt = await T.ev(`(()=>{const d=document.getElementById('kpi').dataset.read;if(!d)return null;const p=d.split(',');return {ms:+p[0],items:+p[1],events:+p[2],lists:+p[3],via:p[4]}})()`);
    kpiTimes.push(Object.assign({ who }, kt || {}));
    check(G, `${who}: KPI read (items and item_events, all lists) under 2 s`, !!kt && kt.ms < 2000, kt ? `${kt.ms} ms, ${kt.items} items, ${kt.events} events, ${kt.lists} lists, via ${kt.via}` : 'no data');
    check(G, `${who}: each quadrant row reads "Plan · n open · n closed · n%" and carries the exact numbers on hover (U11)`, await T.ev(`[...document.querySelectorAll('.kq')].length===4&&[...document.querySelectorAll('.kq')].every(r=>/· \\d+ open · \\d+ closed · \\d+%/.test(r.textContent)&&/\\d+ open, \\d+ closed; \\d+ of \\d+ \\(\\d+%\\)/.test(r.title))`));
    for (const [w, h] of [[1440, 900], [390, 844]]) {
      await T.size(w, h); await sleep(500); await T.shot(`ui-review-${who}-${w}x${h}-${theme}`);
      await T.ev('(document.getElementById("kpi").scrollIntoView(),true)'); await sleep(200); await T.shot(`ui-kpi-${who}-${w}x${h}-${theme}`);
      await T.ev('scrollTo(0,0),true');
    }
    await T.size(1440, 900);
    // round 4, item 6: folded Visuals open again after the view changes
    await T.ev('(document.querySelector("#kpi summary").click(),true)'); await T.wait('!document.getElementById("kpi").open', 3000);
    await T.click('[data-view=matrix]'); await T.click('[data-view=review]');
    check(G, `${who}: folded Visuals are open again after leaving the Review and coming back (round 4, item 6)`, await T.wait('!!document.getElementById("kpi")?.open', 5000) && await T.wait('!!document.querySelector(".kpi-g")', 30000));
    if (who === 'maksym') {
      // Download: one self-contained HTML file (no script, no network) with the review and the KPI charts
      const dlDir = OUT; // flat: the saved file lands next to the report
      await B.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir, browserContextId: T.ctxId });
      await T.click('#rv-dl');
      let file = null;
      for (let i = 0; i < 60 && !file; i++) { await sleep(250); file = fs.readdirSync(dlDir).find(f => /^tasks-review-.*\.html$/.test(f)); }
      const html = file ? fs.readFileSync(path.join(dlDir, file), 'utf8') : '';
      check(G, 'Download saves one HTML file: the review, the KPI charts as SVG, print styles, no script, no network', !!file && /<h1>Weekly review<\/h1>/.test(html) && /class="kpi-g"/.test(html) && /<svg/.test(html) && /@media print/.test(html) && !/<script/i.test(html) && !/(src|href)="https?:/i.test(html), file || 'no file');
      check(G, 'the saved file has the redesigned KPI (the three questions, quadrant rows) and no test list rows (U11, F3)', /Is my open work growing, and where\?/.test(html) && /class="kpi-qs"/.test(html) && !html.includes('kpi-pie') && !html.includes('_selftest'));
      check(G, 'the saved file puts Visuals first, then the line, then the tasks (round 4, item 6)', /<h2>Visuals<\/h2>/.test(html) && html.indexOf('class="kpi"') < html.indexOf('class="rv-sep"') && (html.indexOf('class="rvq') < 0 || html.indexOf('class="rv-sep"') < html.indexOf('class="rvq')));
      if (file) {
        const E = await tab(B, await ctx(B));
        await E.go(pathToFileURL(path.join(dlDir, file)).href); await sleep(300);
        for (const [w, h] of [[1440, 900], [390, 844]]) { await E.size(w, h); await sleep(300); await E.shot(`ui-export-${w}x${h}`); }
        check(G, 'the saved file opens with no console errors and no horizontal scroll at 390 px', !E.errors.length && await E.ev('document.documentElement.scrollWidth<=innerWidth'));
        await E.close();
      }
    }
    await T.click('#profile');
    check(G, `${who}: the account menu has General settings and Urgency settings, and Timeline, no Weekly review`, await T.ev(`(()=>{const t=document.getElementById('pop').textContent;return /General settings/.test(t)&&/Urgency settings/.test(t)&&/Timeline/.test(t)&&!/Weekly review/.test(t)})()`));
    await T.click('[data-menu=timeline]');
    check(G, `${who}: the account menu's Timeline opens the Timeline view; the Matrix tab stays reachable`, await T.wait('!!document.querySelector(".tl")', 5000) && await T.ev(`document.querySelector('.views [data-view=matrix]').tabIndex===0`));
    await T.click('#profile'); await T.click('[data-menu=general]');
    check(G, `${who}: General settings hold display name and time zone`, await T.wait('!!document.getElementById("s-name")&&!!document.getElementById("s-tz")&&!document.getElementById("s-lim")', 5000));
    await T.ev('document.querySelector("dialog[open]")?.close(),true');
    await T.click('[data-view=matrix]');
    // round 3, adjustments 5 and 6, then the tags round: Account menu → Tags shows every tag list as an open tray in my one order,
    // each live one with a grip and a ★ toggle (favourite), no "default" wording; the task window's tags grouped by tag list
    await T.click('#profile'); await T.click('[data-menu=tags]');
    const tgw = (await T.wait('!!document.querySelector("dialog[open] .tgl")', 5000)) ? await T.ev(`(()=>{const d=document.querySelector('dialog[open]'),live=[...d.querySelectorAll('.tgl:not(.arch)')];
      const attrs=[...d.querySelectorAll('[title],[aria-label]')].map(e=>(e.getAttribute('title')||'')+' '+(e.getAttribute('aria-label')||'')).join(' ');
      return {n:live.length,grip:live.every(s=>!!s.querySelector('.tgl-grip[data-grip]')),star:live.every(s=>{const b=s.querySelector('button.tgl-star[data-fav]');return !!b&&['true','false'].includes(b.getAttribute('aria-pressed'))&&b.title==='Favourite: opens in the task window'}),
        open:live.every(s=>{const t=s.querySelector('.tgl-tags');return !!t&&t.getBoundingClientRect().height>0})&&!d.querySelector('.tgl.shut'),noDefault:!/default/i.test(d.textContent+' '+attrs)}})()`) : null;
    check(G, `${who}: Tags shows every tag list as an open tray, each live one with a grip and a ★ toggle (aria-pressed); no "default" wording (tags round)`, !!tgw && tgw.n > 0 && tgw.grip && tgw.star && tgw.open && tgw.noDefault, JSON.stringify(tgw));
    for (const [w, h] of [[1440, 900], [390, 844]]) { await T.size(w, h); await sleep(400); await T.shot(`ui-tags-${who}-${w}x${h}-${theme}`); }
    await T.size(1440, 900); await closeDialogs(T);
    // a saved list with no open card (prefs.list, maybe set by someone using the app meanwhile): look in All
    if (!(await T.has('[data-card]')) && await T.has('[data-list="all"]')) { await T.click('[data-list="all"]'); await sleep(400); }
    // the shortest description on the board: a long plan rightly pushes End below the fold, and U8 is about the window, not about one person's data
    const cardIds = await T.ev(`[...document.querySelectorAll('[data-card]')].map(e=>e.dataset.card)`);
    const cardBodies = cardIds.length ? (await MK.rest('GET', 'items?select=id,body_md&id=in.(' + cardIds.join(',') + ')')).json || [] : [];
    const cardLen = id => { const r = cardBodies.find(x => x.id === id); return r ? String(r.body_md || '').length : 1e9; };
    const anyCard = cardIds.slice().sort((a, b) => cardLen(a) - cardLen(b))[0] || '';
    if (anyCard) {
      await T.click(`[data-card="${anyCard}"]`);
      // tags round: my favourites (★ on the head) start open, every other group closed; the order is my one order (prefs tagListOrder)
      // (a row from before the tags round is migrated and saved by the page on load: wait for tagListOrderV 2)
      const favs = core.prefsFromRow(await until(async () => { const p = await readPrefs(); return p && p.tagListOrderV === core.TAG_LIST_ORDER_V ? p : null; }, 8000) || await readPrefs()).tagListFavs;
      check(G, `${who}: the task window groups tags under their tag lists; my ${favs.length} favourite(s) open with ★, the others closed; the title wraps (two lines at most)`,
        await T.wait('document.querySelectorAll("dialog[open] .tgg[data-tgg]").length>0', 5000) &&
        await T.ev(`(()=>{const f=new Set(${JSON.stringify(favs)});return [...document.querySelectorAll('dialog[open] .tgg[data-tgg]')].every(g=>g.classList.contains('shut')===!f.has(g.dataset.tgg)&&!!g.querySelector('.tgg-h .star')===f.has(g.dataset.tgg))})()`) &&
        await T.ev(`getComputedStyle(document.querySelector('dialog[open] #ft')).whiteSpace!=='nowrap'`),
        await T.ev(`[...document.querySelectorAll('dialog[open] .tgg[data-tgg]')].map(g=>(g.classList.contains('shut')?'-':'+')+(g.querySelector('.tgg-h .star')?'*':'')).join('')`));
      // round 3 P1: no "Tags" label, a search box (U1, U6); names above chips, not buttons (U2, U4); wider window (U5); the tag box
      // scrolls inside about 40% of the height and Save stays in view (U8); at 1440 Title and End are in view too
      for (const [w, h] of [[1440, 900], [390, 844]]) {
        await T.size(w, h); await sleep(400); await T.shot(`ui-task-${who}-${w}x${h}-${theme}`);
        const m = await T.ev(`(()=>{const d=document.querySelector('dialog[open]'),r=(d.querySelector('.tk-card')||d).getBoundingClientRect(),b=d.querySelector('.tagbox'),cs=getComputedStyle(b),inV=e=>{if(!e)return false;const x=e.getBoundingClientRect();return x.top>=r.top-1&&x.bottom<=r.bottom+1&&x.bottom<=innerHeight+1};
          const g=d.querySelector('.tgg:not(.shut)'),gh=g&&g.querySelector('.tgg-h').getBoundingClientRect(),gc=g&&g.querySelector('.tgg-c').getBoundingClientRect();
          return {w:Math.round(r.width),maxH:parseFloat(cs.maxHeight),oy:cs.overflowY,vh:innerHeight,save:inV(d.querySelector('#fs')||d.querySelector('.actions button:last-child')),title:inV(d.querySelector('#ft')),end:inV(d.querySelector('#fd')),
            noX:d.scrollWidth<=d.clientWidth&&document.documentElement.scrollWidth<=innerWidth,label:[...d.querySelectorAll('.flabel')].some(x=>x.textContent.trim()==='Tags'),search:!!d.querySelector('#tg-q'),
            bulk:!!d.querySelector('[data-bulk]'),nameBtn:!!d.querySelector('.tgg-h > button:not(.tgg-t)'),above:!g||gc.top>=gh.bottom-1}})()`);
        const at = `${who} ${w}x${h}`;
        check(G, `${at}: the task window has no "Tags" label and a search box over the tags (U1, U6)`, !m.label && m.search);
        check(G, `${at}: each tag list's name sits above its chips and is not a button (U2, U4)`, m.above && !m.bulk && !m.nameBtn);
        check(G, `${at}: the task window is ${w > 700 ? 'about 720 px wide' : 'inside the screen'}, no horizontal scroll (U5)`, (w > 700 ? m.w >= 700 && m.w <= 730 : m.w <= w) && m.noX, m.w + ' px');
        check(G, `${at}: the tag box scrolls inside ≤ 40% of the height; Save in view${w > 700 ? '; Title and End in view' : ''} (U8)`, m.oy === 'auto' && m.maxH <= 0.41 * m.vh && m.save && (w < 700 || (m.title && m.end)), `max-height ${m.maxH} of ${m.vh}, save ${m.save}, title ${m.title}, end ${m.end}`);
      }
      await T.size(1440, 900); await closeDialogs(T);
    } else skip(G, `${who}: the task window's grouped tags`, 'no card on the board');
    // counts on the chips equal the database (open, live items on lists that are not archived)
    const c = who === 'maksym' ? MK : AN;
    const lists = (await c.rest('GET', 'lists?select=id,name&archived_at=is.null')).json;
    const items = (await c.getAll('items?select=list_id&deleted_at=is.null&status=not.in.(done,cancelled)')).json;
    const chips = await T.ev(`Object.fromEntries([...document.querySelectorAll('.lists [data-list]')].map(b=>[b.dataset.list,+b.querySelector('.n').textContent]))`);
    const bad = lists.filter(l => chips[l.id] !== undefined && chips[l.id] !== items.filter(i => i.list_id === l.id).length).map(l => l.name);
    check(G, `${who}: chip counts equal REST counts`, !bad.length && chips.all === items.filter(i => lists.some(l => l.id === i.list_id)).length, bad.join(', '));
    for (const [w, h] of [[1440, 900], [390, 844]]) { await T.size(w, h); await sleep(600); await T.shot(`ui-${who}-${w}x${h}-${theme}`); }
    await T.size(390, 844); await sleep(400);
    for (const v of ['matrix', 'review']) { await T.click(`[data-view=${v}]`); await sleep(300); check(G, `${who}: no horizontal scroll at 390 px (${v})`, await T.ev('document.documentElement.scrollWidth<=innerWidth'), await T.ev('document.documentElement.scrollWidth+" / "+innerWidth')); }
    await T.click('[data-view=matrix]');
    check(G, `${who}: no card overflows at 390 px (round 4: the small card's second line)`, await T.ev('[...document.querySelectorAll(".card")].every(c=>c.scrollWidth<=c.clientWidth+1)'),
      await T.ev(`(()=>{const c=${r4c};const o=[...document.querySelectorAll('.card')].filter(x=>x.scrollWidth>x.clientWidth+1).slice(0,3).map(x=>{const r=x.getBoundingClientRect();const e=[...x.querySelectorAll('*')].filter(y=>!y.children.length&&y.getBoundingClientRect().right>r.right+1).slice(0,3).map(y=>y.className+'='+y.textContent.trim().slice(0,24));return x.textContent.trim().slice(0,30)+' ['+e.join(', ')+']'});return (c?Math.round(c.getBoundingClientRect().height)+' px high (round-4 card)':'no round-4 card')+(o.length?'; overflowing: '+o.join(' | '):'')})()`));
    await T.size(1440, 900);
    check(G, `${who}: ${onlyHosts()}`, !strayHosts(T.hosts, SUPA, ORIGIN).length, [...T.hosts].join(', '));
    check(G, `${who}: no console errors`, !T.errors.length, T.errors.slice(0, 2).join(' / '));
    await T.close();
  }
  // a low-confidence item from the CLI as homeos-agent: marker and filter
  const T = await maksymPage();
  // round 3, adjustments 1 and 2: the new list is selected at once from the RPC's answer; the same name again is refused here
  const nl = await newTestList(T, `${RUN} list`);
  check(G, 'new list: selected, its chip drawn ≤ 300 ms after the RPC answers', !!nl && nl.ms !== undefined && nl.ms <= 300 && await T.ev(`document.querySelector('[data-list="${nl && nl.id}"]')?.getAttribute('aria-pressed')==="true"`), nl ? nl.ms + ' ms' : 'no list');
  await T.click('#newlist'); await T.wait('!!document.getElementById("nl-name")');
  const rpcs = () => T.requests.filter(u => /rpc\/create_list/.test(u)).length, sent = rpcs();
  await T.insert('#nl-name', `${RUN} LIST `); await T.click('#nl-go');
  check(G, 'the same name again (case, spaces): "You already have a list named …", no RPC sent', await T.wait('/You already have a list named/.test(document.getElementById("nl-e")?.textContent||"")', 5000) && rpcs() === sent);
  await T.shot('ui-newlist-clash-maksym-1440x900');
  await closeDialogs(T);
  // round 3 P1, F1: Enter in the name (a real key press) creates the list like Create, instead of closing the window
  await T.click('#newlist'); await T.wait('!!document.getElementById("nl-name")');
  await T.ev('(document.getElementById("nl-shared")&&(document.getElementById("nl-shared").checked=false),true)');
  const enterName = `${RUN} enter`;
  await T.insert('#nl-name', enterName); await T.key('Enter');
  const el = await until(async () => (await MK.rest('GET', 'lists?select=id,slug,name&archived_at=is.null&name=eq.' + encodeURIComponent(enterName))).json[0]);
  if (el) testLists.push(el);
  check(G, 'New list: Enter in the name creates the list, closes the window and selects it (F1)', !!el && await T.wait('!document.querySelector("dialog[open]")', 5000) &&
    await T.wait(`document.querySelector('[data-list="${el && el.id}"]')?.getAttribute('aria-pressed')==="true"`, 5000));
  await closeDialogs(T);
  // round 3 P1, F5: a cancelled task is listed in the Weekly review by when it was cancelled (its item_events row), not by a later
  // write that moved updated_at. On the test list made above (the review leaves _selftest out, F3)
  if (nl) {
    const ci = (await MK.rest('POST', 'items', { list_id: nl.id, category: 'task', title: `${RUN} cancel date`, quadrant: 'B', sort_key: 1000 }, { Prefer: 'return=representation' })).json[0];
    await MK.rest('PATCH', 'items?id=eq.' + ci.id, { status: 'cancelled' });
    await sleep(2500);
    await MK.rest('PATCH', 'items?id=eq.' + ci.id, { title: `${RUN} cancel date (edited later)` });
    const ev = (await MK.rest('GET', `item_events?select=at&item_id=eq.${ci.id}&diff->status->>new=eq.cancelled`)).json[0];
    const upd = (await item(ci.id)).updated_at;
    await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(1500);
    await T.click('[data-view=review]'); await T.click('[data-rvl="all"]');
    // the cancel times are read after the first render of the row (loadCancelTimes), which then renders again
    await T.wait(`!!document.querySelector('.rv-r[data-open="${ci.id}"]')`, 10000);
    if (ev) await T.wait(`+document.querySelector('.rv-r[data-open="${ci.id}"]')?.dataset.at===${Date.parse(ev.at)}`, 8000);
    const shown = await T.ev(`+(document.querySelector('.rv-r[data-open="${ci.id}"]')?.dataset.at||0)||null`);
    check(G, 'Weekly review: a cancelled task is listed at its cancel event, not at a later updated_at (F5)', !!ev && shown === Date.parse(ev.at) && Date.parse(upd) - Date.parse(ev.at) >= 2000, `shown ${shown}, event ${ev && Date.parse(ev.at)}, updated ${Date.parse(upd)}`);
    await T.click('[data-view=matrix]');
  } else skip(G, 'Weekly review cancel date (F5)', 'the test list was not made');
  await gUiTags(G, T);
  // the items edited just now stay shown through filters until a reload (st.keep): start the next checks fresh
  await T.reload(); await T.ready();
  const r = cli('add-task', '--as', 'homeos-agent', '--for', 'maksym', '--list', '_selftest', '--title', `${RUN} low confidence`, '--q', 'C', '--confidence', '0.42', '--needs-review', '--json');
  const low = r.status === 0 ? JSON.parse(r.stdout)[0] : null;
  check(G, 'CLI add-task as homeos-agent (needs review, confidence 0.42)', !!low, 'exit ' + r.status);
  if (low) {
    await T.ev('dispatchEvent(new Event("focus")),true'); await pick(T, ST.id);
    const lowSel = `!!document.querySelector('[data-card="${low.id}"].lowc .tb.ai')`;
    let lowOk = await T.wait(lowSel, 8000), lowNote = '';
    if (!lowOk) { // a card the poll has not brought yet: one reload (noted)
      lowNote = 'before reload: ' + await T.ev(`(()=>{const c=document.querySelector('[data-card="${low.id}"]');return c?'card '+c.className:'no card; list '+(document.querySelector('.lists [aria-pressed=true]')?.dataset.list===${JSON.stringify(ST.id)}?'_selftest':'other')})()`);
      await T.reload(); await T.ready(); await pick(T, ST.id); lowOk = await T.wait(lowSel, 8000);
      lowNote += '; after reload: ' + (lowOk ? 'shown' : await T.ev(`(()=>{const c=document.querySelector('[data-card="${low.id}"]');return c?'card '+c.className:'no card'})()`));
    }
    check(G, 'the low-confidence marker shows on the card', lowOk, lowNote);
    if (!(await T.has('#lowc'))) { await T.click('#barmenu'); await T.click('[data-bar="low"]'); await T.ev('(document.body.click(),true)'); }
    await T.click('#lowc');
    check(G, 'the "To check" filter shows only those items', await T.ev(`[...document.querySelectorAll('[data-card]')].every(c=>c.classList.contains('lowc')) && !!document.querySelector('[data-card="${low.id}"]')`));
    await T.click('#lowc');
  }
  // time zone: the same instant shown in New York
  const tz = await mkItem('time zone', { due_at: '2026-11-20T15:00:00Z' });
  const N = await tab(B, await ctx(B));
  await N.send('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' });
  await open(N, await grantFor('maksym')); await pick(N, ST.id);
  await N.wait(`!!document.querySelector('[data-card="${tz.id}"]')`); await N.click(`[data-card="${tz.id}"]`);
  check(G, 'time zone override: the end shows in the browser zone (10:00 in New York for 15:00 UTC)', await N.wait('document.querySelector("dialog[open] #fd")?.value==="2026-11-20T10:00"'));
  await N.close();
  await gDecision(G, T);
}

// self-improvement cards (HomeOS routine homeos-self-improvement): a card with details.decision in _selftest (made as Maksym: homeos-agent
// is not a member of _selftest; the routine writes as homeos-agent into its own list, and the client reads details the same way).
// Web: the decision block sits above the description; Yes saves the window's other change with it, marks the task done, keeps
// every other details key and closes the window; Undo puts both back; an applied answer turns the buttons off. Phone (app/ from
// file://): the same block in the task sheet, No answers. Screenshots of both at 1440x900 and 390x844
// the task window's text and check cards (HomeOS-TasksBoardHarness/docs/card-contract.md), on the local version (node scripts/tasksdb/serve-local.js):
// read mode renders, edit mode is the raw text and a save keeps every other byte, blocks newest first, an open answer on top, every answer closes the card
// at once (status done; settle.js moves the original later), done and archived tasks read only, the badge, the Continue button beside the number chip (the test writes ai on its own _selftest rows, as
// the harness does on real ones). Writes stay in _selftest and a test list. Screenshots at 1280x800 and 375x812
async function gCard() {
  const G = 'card', LOCAL = 'http://localhost:8788';
  if (ORIGIN || !(await fetch(LOCAL + '/board/').then(r => r.ok, () => false))) { skip(G, 'the card checks', 'the local server is not running on ' + LOCAL); return; }
  const SID = '11111111-2222-3333-4444-555555555555', W = 'dialog[open]';
  const T = await tab(B, await ctx(B), { width: 1280, height: 800 });
  const local = async (P, page) => { const g = await grantFor('maksym'); await P.go(LOCAL + '/privacy'); await P.ev('(()=>{localStorage.removeItem("td.auth");sessionStorage.removeItem("td.auth");localStorage.setItem("td.auth",' + JSON.stringify(JSON.stringify({ refresh_token: g.refresh_token })) + ');localStorage.setItem("td.app.list",' + JSON.stringify(ST.id) + ');return true})()'); await P.go(LOCAL + page); };
  await local(T, '/board/');
  check(G, 'the board loads on the local version', await T.ready(), T.errors.slice(-1).join(''));
  const wide = '| ' + Array.from({ length: 14 }, (_, i) => 'column ' + i).join(' | ') + ' |\n|' + '---|'.repeat(14) + '\n| ' + Array.from({ length: 14 }, (_, i) => 'value ' + i).join(' | ') + ' |';
  const RICH = 'First paragraph, **bold**, `code`.\n\n## Plan\n\n### Steps\n\n' + wide + '\n\n* a star bullet  \n  - a nested one\n1) a number\n\n[site](https://example.com/a?b=1&c=2) [bad](javascript:window.__xss=1) <img src=x onerror="window.__xss=1">\n\n---\n\nunder a rule\n\n## Result\n\nthe newest block\n';
  const rich = await mkItem('card rich', { body_md: RICH, sort_key: 9000001 });
  const CARD = '## What was done\nA thing.\n\n## How to check it\nOpen it.\n\n## Deviations\nNone that matter.\n\n## How to answer\nAccept, Needs changes, or text below.\n\n## When it takes effect\nOn the next run.\n\n## Your answer\n_Write your answer below this line, then save. Agents read it on the next scan._\n\n## Links\n- [a/b.md](https://github.com/x/y/blob/abc/a/b.md)\n';
  const DEC = { v: 1, kind: 'check', label_1: 'Accept', label_0: 'Needs changes', answer: null };
  const card = await mkItem('card check', { body_md: CARD, quadrant: 'C', sort_key: 9000002, details: { decision: DEC, e2e: RUN } });
  const done = await mkItem('card done', { body_md: '## Result\n\n| a | b |\n|---|---|\n| 1 | 2 |', status: 'done', sort_key: 9000003 });
  const wait = await mkItem('card waiting', { status: 'waiting', sort_key: 9000004 });
  const AL = await mkList(MK, RUN + ' card', true);
  const za = await mkItem('card in archived list', { list_id: AL.id, body_md: '## Result\n\n| a | b |\n|---|---|\n| 1 | 2 |' });
  await T.reload(); await T.ready(); await pick(T, ST.id);
  await T.wait('!!document.querySelector(\'[data-card="' + rich.id + '"]\')', 15000);
  // read mode
  await T.click('[data-card="' + rich.id + '"]'); await T.wait('!!document.querySelector("' + W + ' #fread")', 8000); await sleep(900);
  const read = await T.ev('(()=>{const d=document.querySelector("' + W + '"),m=d.querySelector(".fmd"),a=[...m.querySelectorAll("a")],txt=m.textContent;return {h:!!m.querySelector("h4")&&!!m.querySelector("h5"),table:!!m.querySelector(".md-tbl table"),rule:!!m.querySelector("hr:not(.md-blockrule)"),link:a.length===1&&a[0].href.startsWith("https://example.com/")&&a[0].rel==="noopener noreferrer"&&a[0].target==="_blank",code:!!m.querySelector("code"),img:!!m.querySelector("img"),bad:txt.includes("[bad](javascript:"),xss:window.__xss===1,newest:txt.indexOf("the newest block")<txt.indexOf("Steps"),blockrule:m.querySelectorAll("hr.md-blockrule").length,raw:d.querySelector("#fn").hidden}})()');
  check(G, 'read mode: table, heading, link and rule render; a javascript: link is plain text; no HTML from the data', read.h && read.table && read.rule && read.link && read.code && !read.img && read.bad && !read.xss && read.raw, JSON.stringify(read));
  check(G, 'read mode: blocks newest first with a rule between them; the text before the first heading stays last', read.newest && read.blockrule === 2, JSON.stringify(read));
  await T.shot('card-read-1280x800');
  await T.size(375, 812); await sleep(500);
  check(G, 'read mode at 375: the table scrolls inside its box, the page does not', await T.ev('(()=>{const b=document.querySelector("' + W + ' .md-tbl");return b.scrollWidth>b.clientWidth&&document.documentElement.scrollWidth<=innerWidth&&b.getBoundingClientRect().right<=innerWidth})()'));
  await T.shot('card-read-375x812');
  await T.size(1280, 800); await sleep(300);
  // edit mode: raw text, and a save keeps every other byte
  await T.ev('(()=>{const f=document.querySelector("' + W + ' #fd");f.value="2030-01-02T10:00";f.dispatchEvent(new Event("input",{bubbles:true}));document.querySelector("' + W + ' #fs").click();return true})()');
  const kept = await until(async () => { const x = await item(rich.id); return x && x.due_at ? x : null; });
  check(G, 'a save that did not touch the description keeps it byte for byte', !!kept && kept.body_md === RICH, kept && kept.body_md.length + ' of ' + RICH.length);
  await afterSave(T);
  await T.wait('!document.querySelector("' + W + '")', 4000);
  await T.wait('!!document.querySelector(\'[data-card="' + rich.id + '"]\')', 5000);
  await T.click('[data-card="' + rich.id + '"]'); await T.wait('!!document.querySelector("' + W + ' #fread[tabindex]")', 8000);
  check(G, 'no Edit text button any more', !(await T.has(W + ' #fedit')));
  await T.click(W + ' #fread'); await sleep(200);
  const raw = await T.ev('(()=>{const f=document.querySelector("' + W + ' #fn");return {shown:!f.hidden,same:f.value===' + JSON.stringify(RICH) + ',noEditable:f.tagName==="TEXTAREA",read:document.querySelector("' + W + ' #fread").hidden,focus:document.activeElement===f,caret:f.selectionStart===f.value.length}})()');
  check(G, 'a click on the rendered description shows the raw text, in a plain text box, the caret at its end', raw.shown && raw.same && raw.noEditable && raw.read && raw.focus && raw.caret, JSON.stringify(raw));
  await sleep(500); await T.shot('card-edit-1280x800');
  await T.ev('(()=>{const f=document.querySelector("' + W + ' #fn");f.value=f.value.replace("under a rule","under a rule, changed");f.dispatchEvent(new Event("input",{bubbles:true}));document.querySelector("' + W + ' #fl").focus();return true})()'); await sleep(200);
  const back = await T.ev('(()=>{const d=document.querySelector("' + W + '"),r=d.querySelector("#fread");return {read:!r.hidden,raw:d.querySelector("#fn").hidden,text:r.textContent.includes("under a rule, changed"),table:!!r.querySelector(".md-tbl table")}})()');
  check(G, 'focus leaving the description renders it again, with the edit', back.read && back.raw && back.text && back.table, JSON.stringify(back));
  await T.ev('(document.querySelector("' + W + ' #fs").click(),true)');
  const ed = await until(async () => { const x = await item(rich.id); return x && x.body_md.includes('changed') ? x : null; });
  check(G, 'a save through edit mode changes only what the person changed', !!ed && ed.body_md === RICH.replace('under a rule', 'under a rule, changed').replace(/\s+$/, ''), ed && ed.body_md.length + '');
  await afterSave(T);
  await T.wait('!document.querySelector("' + W + '")', 4000);
  // the small card
  const sm = await T.ev('(()=>{const c=document.querySelector(\'[data-card="' + rich.id + '"]\');const m=c&&c.querySelector(".md");return m?{table:!!m.querySelector("table"),first:m.textContent.startsWith("First paragraph")}:null})()');
  if (sm) check(G, 'an open card shows the first paragraph only, no table', sm.first && !sm.table, JSON.stringify(sm)); else skip(G, 'an open card shows the first paragraph only', 'cards are compact in this person\'s Card layout; unit test covers cardDesc');
  // the check card: answer first, stored order, links last, the answer writes in its place and the card closes at once
  await T.wait('!!document.querySelector(\'[data-card="' + card.id + '"]\')', 8000);
  await T.click('[data-card="' + card.id + '"]'); await T.wait('!!document.querySelector("' + W + ' #fans")', 8000); await sleep(900);
  const cv = await T.ev('(()=>{const d=document.querySelector("' + W + '"),a=d.querySelector("#fans"),m=d.querySelector(".fmd"),t=m.textContent,b=[...d.querySelectorAll(".tk-card [data-dec]")].sort((x,y)=>y.dataset.dec-x.dataset.dec);return {first:!!(a.compareDocumentPosition(m)&Node.DOCUMENT_POSITION_FOLLOWING),order:t.indexOf("What was done")<t.indexOf("How to check")&&t.indexOf("How to check")<t.indexOf("Deviations"),links:t.lastIndexOf("a/b.md")>t.indexOf("When it takes effect"),noPrompt:!t.includes("Write your answer below"),labels:b.map(x=>x.textContent),noBadge:!d.querySelector(".tb.check")}})()');
  check(G, 'a check card shows its answer box first, its sections in stored order, its links last', cv.first && cv.order && cv.links && cv.noPrompt && cv.noBadge && JSON.stringify(cv.labels) === '["Accept","Needs changes"]', JSON.stringify(cv));
  await T.shot('card-check-1280x800');
  await T.size(375, 812); await sleep(500);
  check(G, 'a check card at 375 fits', await T.ev('document.documentElement.scrollWidth<=innerWidth'));
  await T.shot('card-check-375x812');
  await T.size(1280, 800); await sleep(300);
  // edit the description and the answer, both kept on the answer's save; the answer renders once focus leaves it
  await T.ev('(()=>{const a=document.querySelector("' + W + ' #fans");a.focus();a.value="Please redo it";a.dispatchEvent(new Event("input",{bubbles:true}));document.querySelector("' + W + ' #fl").focus();return true})()'); await sleep(200);
  const ar = await T.ev('(()=>{const d=document.querySelector("' + W + '"),r=d.querySelector("#fans-r");return {shown:!!r&&!r.hidden,box:d.querySelector("#fans").hidden,text:!!r&&r.textContent.trim()==="Please redo it"}})()');
  check(G, 'Your answer renders once focus leaves it', ar.shown && ar.box && ar.text, JSON.stringify(ar));
  await T.click(W + ' #fans-r'); await sleep(150);
  check(G, 'a click on the rendered answer edits it again', await T.ev('(()=>{const a=document.querySelector("' + W + ' #fans");return !a.hidden&&document.activeElement===a&&a.value==="Please redo it"})()'));
  await T.click(W + ' #fread'); await sleep(150);
  await T.ev('(()=>{const f=document.querySelector("' + W + ' #fn");f.value=f.value.replace("A thing.","A thing, edited.");f.dispatchEvent(new Event("input",{bubbles:true}));document.querySelector("' + W + ' [data-dec=\\"0\\"]").click();return true})()');
  const ans = await until(async () => { const x = await item(card.id); return x && x.details && x.details.decision && x.details.decision.answer === 0 ? x : null; });
  check(G, 'Needs changes: the description edit and the answer both saved, the card closed at once (done), every other key and byte kept', !!ans && ans.status === 'done' && ans.details.decision.answered_by === 'maksym' && ans.details.e2e === RUN && ans.body_md === CARD.replace('A thing.', 'A thing, edited.').replace('next scan._\n\n## Links', 'next scan._\nPlease redo it\n\n## Links').replace(/\s+$/, ''), ans && JSON.stringify([ans.status, ans.body_md.slice(-90)]));
  await closeDialogs(T);
  // the badge reads the data
  const setAi = async (id, ai) => { await MK.rest('PATCH', 'items?id=eq.' + id, { ai }); await T.reload(); await T.ready(); await pick(T, ST.id); await T.wait('!!document.querySelector(\'[data-card="' + id + '"]\')', 15000); };
  await setAi(wait.id, { check: { n: 1 } });
  check(G, 'the badge "waits for your check" shows from status waiting and ai.check', (await T.text('[data-card="' + wait.id + '"] .tb.check')) === 'waits for your check');
  await T.shot('card-badge-1280x800');
  await setAi(wait.id, { check: { n: 1, settled_n: 1 } });
  check(G, 'no badge once settled', !(await T.has('[data-card="' + wait.id + '"] .tb.check')));
  // the Continue button
  const openWith = async (id, ai) => { await closeDialogs(T); await setAi(id, ai); await T.click('[data-card="' + id + '"]'); await T.wait('!!document.querySelector("' + W + ' #ft")', 5000); await sleep(150); };
  await openWith(wait.id, null);
  check(G, 'no ai.sessions: no Continue button', !(await T.has(W + ' .fcont')));
  await openWith(wait.id, { sessions: [{ session_id: 'not-a-uuid', role: 'do' }] });
  check(G, 'a session id that is not a UUID: no button', !(await T.has(W + ' .fcont')));
  await openWith(wait.id, { sessions: [{ session_id: SID, role: 'do', name: 'x', at: '2026-11-05T10:00:00Z' }] });
  await sleep(800);
  const btn = await T.ev('(()=>{const d=document.querySelector("' + W + '"),a=d.querySelector(".tk-head .tk-tl a.fcont"),h=d.querySelector(".tk-head .tk-h"),c=d.querySelector(".fbar .fwho .fref"),cs=a&&getComputedStyle(a),rs=c&&getComputedStyle(c);return a?{text:a.textContent,href:a.getAttribute("href"),right:h.getBoundingClientRect().right<=a.getBoundingClientRect().left,bg:!c||cs.backgroundColor===rs.backgroundColor,border:!c||cs.borderColor===rs.borderColor,radius:!c||cs.borderRadius===rs.borderRadius,tip:/install-continue-handler\.ps1/.test(a.title),copy:!!d.querySelector("[data-copy-cmd], .fcopy"),inWho:!!d.querySelector(".fwho a.fcont")}:null})()');
  check(G, 'the Continue button sits right of the window title, in the number chip style, with the tooltip, and is the only Continue control', !!btn && btn.text === 'Continue in Claude' && btn.right && btn.bg && btn.border && btn.radius && btn.tip && !btn.copy && !btn.inWho && /^homeos-claude:\/\/continue\?sid=11111111-2222-3333-4444-555555555555&ref=_?[a-z0-9_-]+%23\d+$/.test(btn.href), JSON.stringify(btn));
  await T.shot('card-continue-1280x800');
  await T.size(375, 812); await sleep(500);
  check(G, 'the button at 375 fits', await T.ev('(()=>{const a=document.querySelector("' + W + ' a.fcont");return a.getBoundingClientRect().right<=innerWidth&&document.documentElement.scrollWidth<=innerWidth})()'));
  await T.shot('card-continue-375x812');
  await T.size(1280, 800); await sleep(300);
  await closeDialogs(T);
  // done: from the archive, read only, the button stays
  await MK.rest('PATCH', 'items?id=eq.' + done.id, { ai: { sessions: [{ session_id: SID, role: 'plan' }] } }); await T.reload(); await T.ready(); await pick(T, ST.id);
  await T.ev('(document.querySelector("[data-view=archive]")?.click(),true)');
  const arOk = await T.wait('!!document.querySelector(\'.ar-open[data-open="' + done.id + '"]\')', 8000);
  if (arOk) { await T.click('.ar-open[data-open="' + done.id + '"]'); await T.wait('!!document.querySelector("' + W + ' #ft")', 5000); await sleep(800); }
  const ro = arOk ? await T.ev('(()=>{const d=document.querySelector("' + W + '");return {save:!!d.querySelector("#fs"),title:d.querySelector("#ft").getAttribute("contenteditable"),list:d.querySelector("#fl").disabled,del:!!d.querySelector("#fdel"),edit:!!d.querySelector("#fread[tabindex]"),table:!!d.querySelector(".fmd table"),cont:!!d.querySelector("a.fcont"),h:d.querySelector("#tk-h").textContent,fmt:!!d.querySelector(".fmt")}})()') : null;
  check(G, 'a done task opens from the archive read only, rendered, with the Continue button', !!ro && !ro.save && ro.title === 'false' && ro.list && !ro.del && !ro.edit && ro.table && ro.cont && ro.h === 'Task' && !ro.fmt, JSON.stringify(ro));
  await T.shot('card-done-1280x800');
  await T.size(375, 812); await sleep(500); await T.shot('card-done-375x812'); await T.size(1280, 800); await sleep(200);
  await closeDialogs(T);
  await T.ev('(document.querySelector("[data-view=matrix]")?.click(),true)'); await T.wait('!!document.querySelector(".matrix")', 5000);
  // the done checkbox (2026-11-07): none on a check card or a waiting task; a tick saves the edits with status done in one write and
  // shows the next task of the shown order
  const dn1 = await mkItem('card done tick a', { quadrant: 'B', sort_key: 9000011 }), dn2 = await mkItem('card done tick b', { quadrant: 'B', sort_key: 9000012 });
  await T.reload(); await T.ready(); await pick(T, ST.id);
  await T.wait('!!document.querySelector(\'[data-card="' + dn1.id + '"]\')', 10000);
  const noTick = async id => { if (!(await T.has('[data-card="' + id + '"]'))) return true; await T.click('[data-card="' + id + '"]'); await T.wait('!!document.querySelector("' + W + ' #ft")', 5000); const n = !(await T.has(W + ' #fdone')); await closeDialogs(T); await sleep(200); return n; };
  check(G, 'done checkbox: none on a check card or a waiting task', await noTick(card.id) && await noTick(wait.id));
  await T.click('[data-card="' + dn1.id + '"]'); await T.wait('!!document.querySelector("' + W + ' #fdone")', 5000);
  check(G, 'done checkbox: at the right end of the title row, labelled Mark done', await T.ev('(()=>{const d=document.querySelector("' + W + '"),c=d.querySelector("#fdone"),t=d.querySelector("#ft");return c.getAttribute("aria-label")==="Mark done"&&c.getBoundingClientRect().left>=t.getBoundingClientRect().right&&Math.abs((c.getBoundingClientRect().top+c.getBoundingClientRect().bottom)-(t.getBoundingClientRect().top+t.getBoundingClientRect().bottom))<24})()'));
  await T.shot('card-done-tick-1280x800');
  await T.ev('(()=>{const d=document.querySelector("' + W + '"),t=d.querySelector("#ft");t.textContent=' + JSON.stringify(RUN + ' card done tick a2') + ';t.dispatchEvent(new Event("input",{bubbles:true}));d.querySelector("#fdone").click();return true})()');
  const dt = await until(async () => { const x = await item(dn1.id); return x && x.status === 'done' ? x : null; });
  check(G, 'done checkbox: a tick saves the title edit and status done in one write', !!dt && dt.title === RUN + ' card done tick a2' && dt.version === dn1.version + 1, dt && JSON.stringify([dt.title, dt.version]));
  check(G, 'done checkbox: the window shows the next task', await T.wait('!!document.querySelector("' + W + ' #ft")&&!document.querySelector("' + W + ' #ft").textContent.includes("card done tick a")', 5000));
  await closeDialogs(T);
  // an archived list's task, web
  await T.reload(); await T.ready(); await pick(T, AL.id); await T.click('#listmenu'); await T.wait('!!document.querySelector("[data-archive-list]")'); await T.click('[data-archive-list]');
  await until(async () => !!(await MK.rest('GET', 'lists?select=archived_at&id=eq.' + AL.id)).json[0].archived_at);
  await sleep(600);
  await T.click('#profile'); await T.wait('!!document.querySelector("[data-menu=lists]")', 5000); await T.click('[data-menu=lists]');
  await T.wait('/\\(\\d+\\)/.test((document.querySelector("#lm-sw")||{}).textContent||"")', 8000); await T.click('#lm-sw');
  await T.wait('!!document.querySelector(\'[data-lm-tasks="' + AL.id + '"]\')', 8000); await T.click('[data-lm-tasks="' + AL.id + '"]');
  await T.wait('!!document.querySelector(\'[data-lm-open="' + za.id + '"]\')', 5000); await T.click('[data-lm-open="' + za.id + '"]');
  const az = await T.wait('!!document.querySelector(".ro-task .fmd table")', 8000);
  check(G, 'a task of an archived list opens read only, rendered, from the Lists window', az && !(await T.has('.ro-task #fs')) && !(await T.has('.ro-task input, .ro-task textarea')));
  await sleep(500); await T.shot('card-archived-1280x800');
  await T.size(375, 812); await sleep(400); await T.shot('card-archived-375x812'); await T.size(1280, 800);
  // the Decision section with long options: one option per full-width row, the text wraps inside it, and a "Something else" option
  // becomes the last row "D) Own answer", which opens the text box in place (screenshots at 1440 and 390)
  const LONG = 'a long option text that keeps going so that it must wrap inside its own row and never push the window wider than the screen';
  const DLONG = ['Original task text', '', '---', '', '## Delegate · 2026-11-13 10:00', 'Session: **do-1 · e2e**', '', '### Questions', '**1. Which way should the long option go?**',
    'A) First, ' + LONG, 'B) Second, ' + LONG, 'C) Something else: write it', 'Recommended: B', '', 'Class: E3 · data organisation and structure', '', '---', '', '## Your answer', core.ANSWER_PROMPT].join('\n');
  const dl = await mkItem('card decision long', { body_md: DLONG, quadrant: 'C', sort_key: 9000005, details: { decision: { v: 1, kind: 'delegate', label_1: 'Accept', label_0: 'Decline', answer: null }, e2e: RUN } });
  await closeDialogs(T); await T.size(1440, 900); await T.reload(); await T.ready(); await pick(T, ST.id);
  await T.wait('!!document.querySelector(\'[data-card="' + dl.id + '"]\')', 15000);
  const dlOpen = await openCard(T, dl.id, W + ' #fdx .dq');
  const rowsOf = sel => `(()=>{const f=document.querySelector('${sel}');const ls=[...f.querySelectorAll('label.chip, .dq-chip')],fr=f.getBoundingClientRect();return {n:ls.length,last:(ls[ls.length-1]||{}).textContent,full:ls.every(l=>l.getBoundingClientRect().width>=fr.width*0.9),stacked:ls.every((l,i)=>!i||l.getBoundingClientRect().top>=ls[i-1].getBoundingClientRect().bottom-1),inside:ls.every(l=>l.scrollWidth<=l.clientWidth+1),own:!!f.querySelector('[data-dqn],[data-act="t-dq-own"]'),page:document.documentElement.scrollWidth<=innerWidth}})()`;
  const dr = dlOpen ? await T.ev(rowsOf(W + ' #fdx fieldset.dq')) : null;
  check(G, 'Decision long options (1440): one full-width row each, text wraps inside, last row "C) Own answer", no separate Own answer button',
    !!dr && dr.n === 3 && /^C\) Own answer/.test(dr.last.trim()) && dr.full && dr.stacked && dr.inside && !dr.own && dr.page, JSON.stringify(dr));
  if (dlOpen) {
    await T.ev(`(()=>{document.querySelector('${W} #fdx input[name="dq-0"][value="own"]').click();return true})()`);
    check(G, 'Decision: pressing the Own answer row opens the text box in place, under that row', await T.ev(`(()=>{const f=document.querySelector('${W} #fdx fieldset.dq'),o=f.querySelector('#dqo-0');return !!o&&o.closest('.chips')===f.querySelector('.chips')&&document.activeElement===o})()`));
    await sleep(400); await T.shot('decision-long-1440x900');
    await T.size(390, 844); await sleep(500);
    const dr2 = await T.ev(rowsOf(W + ' #fdx fieldset.dq'));
    check(G, 'Decision long options (390): rows stay full width, text wraps inside, no horizontal scroll', dr2.full && dr2.stacked && dr2.inside && dr2.page, JSON.stringify(dr2));
    await T.shot('decision-long-390x844');
    await T.size(1280, 800); await sleep(300);
  }
  // Card layout: Save writes prefs.cardLayout, and a reload shows the saved values (desktop)
  await closeDialogs(T);
  const prefsOf = async () => { const r = (await MK.rest('GET', 'preferences?select=prefs&app=eq.tasksdashboard&profile_id=eq.' + MK.uid)).json[0]; return r && r.prefs || {}; };
  const cl0 = (await prefsOf()).cardLayout || {};
  const want = { creator: !cl0.creator, autoCollapse: cl0.autoCollapse === 777 ? 778 : 777 };
  await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.getElementById("cl-save")');
  await T.ev(`(()=>{const d=document.querySelector('dialog[open]');const c=d.querySelector('[data-cl=creator]');c.checked=${want.creator};c.dispatchEvent(new Event('change',{bubbles:true}));const a=d.querySelector('#cl-auto');a.value='${want.autoCollapse}';a.dispatchEvent(new Event('input',{bubbles:true}));d.querySelector('#cl-save').click();return true})()`);
  const stored = await until(async () => { const c = (await prefsOf()).cardLayout || {}; return c.creator === want.creator && c.autoCollapse === want.autoCollapse ? c : null; });
  check(G, 'Card layout (board): Save stores prefs.cardLayout in the database', !!stored, JSON.stringify(want));
  await T.reload(); await T.ready();
  await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.getElementById("cl-save")');
  const clBack = await T.ev(`(()=>{const d=document.querySelector('dialog[open]');return {creator:d.querySelector('[data-cl=creator]').checked,auto:Number(d.querySelector('#cl-auto').value)}})()`);
  check(G, 'Card layout (board): after a reload the window shows the saved values', clBack.creator === want.creator && clBack.auto === want.autoCollapse, JSON.stringify(clBack));
  await closeDialogs(T);
  // Save closes the task (prefs.saveCloses, Card layout Options; homeos-tasks#210): on closes after a save, off keeps it open,
  // a failed save never closes; the person's value is put back at the end
  const sc0 = (await prefsOf()).saveCloses === true;
  await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.getElementById("cl-save")');
  const scUi = await T.ev(`(()=>{const d=document.querySelector('dialog[open]');const c=d.querySelector('#cl-p-opts [data-save-closes]');if(!c)return {box:false};const h=c.closest('fieldset').textContent;c.checked=true;c.dispatchEvent(new Event('change',{bubbles:true}));d.querySelector('#cl-save').click();return {box:true,hint:h.includes('Save stores the task and closes it')}})()`);
  check(G, 'Save closes the task (board): the switch and its one-line description are on Card layout → Options', scUi.box && scUi.hint, JSON.stringify(scUi));
  check(G, 'Save closes the task (board): ticking it stores prefs.saveCloses true', !!(await until(async () => (await prefsOf()).saveCloses === true)));
  await T.reload(); await T.ready(); await pick(T, ST.id);
  await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.getElementById("cl-save")');
  check(G, 'Save closes the task (board): after a reload the switch is still on', await T.ev(`document.querySelector('dialog[open] [data-save-closes]').checked===true`));
  await closeDialogs(T);
  const scSave = async (due, emptyTitle) => {
    await T.wait('!!document.querySelector(\'[data-card="' + rich.id + '"]\')', 8000);
    await T.click('[data-card="' + rich.id + '"]'); await T.wait('!!document.querySelector("' + W + ' #fs")', 8000); await sleep(300);
    await T.ev(`(()=>{const d=document.querySelector('${W}');const f=d.querySelector('#fd');f.value='${due}';f.dispatchEvent(new Event('input',{bubbles:true}));${emptyTitle ? "d.querySelector('#ft').textContent='';" : ''}d.querySelector('#fs').click();return true})()`);
    await sleep(1500);
    return T.has(W + ' #fs');
  };
  check(G, 'Save closes the task (board): on, a failed save (empty title) keeps the task open', await scSave('2030-02-03T10:00', true));
  await closeDialogs(T); await T.reload(); await T.ready(); await pick(T, ST.id);
  check(G, 'Save closes the task (board): on, Save stores the task and closes the window', !(await scSave('2030-02-04T10:00')) && !!(await until(async () => { const x = await item(rich.id); return x && x.due_at && x.due_at.startsWith('2030-02-04'); })));
  await mergeKeys(MK, { saveCloses: false });
  await T.reload(); await T.ready(); await pick(T, ST.id);
  check(G, 'Save closes the task (board): off, Save stores the task and keeps it open', await scSave('2030-02-05T10:00'));
  await closeDialogs(T);
  await mergeKeys(MK, { saveCloses: sc0 });
  await closeDialogs(T); await T.close().catch(() => {});
  // the phone app
  const P = await tab(B, await ctx(B), { width: 375, height: 812 });
  await local(P, '/app/');
  // the phone shows one quadrant: pick the card's own, and drop filters another group left on
  const phoneCard = async (sel, q) => { await P.wait('!!document.querySelector(".card, [data-act=quad]")', 20000); await P.ev('document.querySelectorAll("dialog[open]").forEach(d=>d.close()),true'); await P.click('[data-act="quad"][data-q="' + q + '"]'); return P.wait('!!document.querySelector(\'' + sel + '\')', 8000); };
  const pc = '.card[data-tid="' + rich.id + '"] .cmain';
  let sh = await phoneCard(pc, 'B');
  if (sh) { await P.ev('document.querySelectorAll("dialog[open]").forEach(d=>d.id!=="dlg-task"&&d.close()),true'); await P.click(pc); sh = await P.wait('!!document.querySelector("#dlg-task[open] #t-read .fmd")', 8000); }
  await sleep(700);
  const pr = sh ? await P.ev('(()=>{const d=document.querySelector("#dlg-task"),m=d.querySelector(".fmd"),t=m.textContent,b=m.querySelector(".md-tbl");return {table:!!b&&b.scrollWidth>b.clientWidth,wide:document.documentElement.scrollWidth>innerWidth,head:!!m.querySelector("h4"),rule:!!m.querySelector("hr"),newest:t.indexOf("the newest block")<t.indexOf("Steps"),raw:d.querySelector("#t-desc").hidden,cont:!!d.querySelector(".fcont")}})()') : null;
  check(G, 'phone: read mode renders, newest first, the table scrolls inside its box; no Continue button', !!pr && pr.table && !pr.wide && pr.head && pr.rule && pr.newest && pr.raw && !pr.cont, JSON.stringify(pr));
  await P.shot('card-phone-read-375x812');
  check(G, 'phone: no Edit text button any more', !(await P.has('#t-edit')));
  await P.click('#t-read'); await sleep(200);
  check(G, 'phone: a tap on the rendered description shows the raw text', await P.ev('(()=>{const f=document.querySelector("#t-desc");return !!f&&!f.hidden&&f.value.includes("* a star bullet")&&document.querySelector("#t-read").hidden})()'));
  await P.ev('(document.querySelector("#t-list").focus(),true)'); await sleep(200);
  check(G, 'phone: focus leaving the description renders it again', await P.ev('(()=>{const r=document.querySelector("#t-read");return !r.hidden&&document.querySelector("#t-desc").hidden&&!!r.querySelector(".fmd")})()'));
  await P.ev('(document.querySelector(\'[data-act="task-close"]\')?.click(),true)'); await sleep(300);
  const c2 = await mkItem('card phone check', { body_md: CARD, quadrant: 'C', sort_key: 9000005, details: { decision: DEC, e2e: RUN } });
  await P.reload(); const pc2 = '.card[data-tid="' + c2.id + '"] .cmain';
  let sh2 = await phoneCard(pc2, 'C');
  if (sh2) { await P.ev('document.querySelectorAll("dialog[open]").forEach(d=>d.id!=="dlg-task"&&d.close()),true'); await P.click(pc2); sh2 = await P.wait('!!document.querySelector("#dlg-task[open] #t-ans")', 8000); }
  await sleep(700); await P.shot('card-phone-check-375x812');
  if (sh2) {
    await P.ev('(()=>{const a=document.querySelector("#t-ans");a.value="Phone answer";a.dispatchEvent(new Event("input",{bubbles:true}));document.querySelector(\'[data-act="t-decide"][data-v="1"]\').click();return true})()');
    const pa = await until(async () => { const x = await item(c2.id); return x && x.details.decision.answer === 1 ? x : null; });
    check(G, 'phone: Accept with an answer: the card closed at once (done), the text in its place', !!pa && pa.status === 'done' && pa.body_md === CARD.replace('next scan._\n\n## Links', 'next scan._\nPhone answer\n\n## Links'), pa && JSON.stringify([pa.status, pa.body_md.slice(-80)]));
  } else check(G, 'phone: the check card opens with its answer box', false, P.errors.slice(-2).join(' / '));
  // phone: the done checkbox at the right end of the title row marks the task done
  const pd = '.card[data-tid="' + dn2.id + '"] .cmain';
  if (await phoneCard(pd, 'B')) {
    await P.ev('document.querySelectorAll("dialog[open]").forEach(d=>d.close()),true'); await P.click(pd); await P.wait('!!document.querySelector("#dlg-task[open] #t-done")', 8000);
    await P.shot('card-phone-done-tick-375x812');
    await P.ev('(document.querySelector("#t-done").click(),true)');
    check(G, 'phone: the done checkbox marks the task done', !!(await until(async () => { const x = await item(dn2.id); return x && x.status === 'done'; })));
  } else check(G, 'phone: the done checkbox task shows on the board', false);
  // phone: an archived list's row opens
  await P.ev('document.querySelectorAll("dialog[open]").forEach(d=>d.close()),true');
  await P.click('.tab[data-tab=me]'); await P.wait('!!document.querySelector("[data-act=pg-alists]")', 8000); await P.click('[data-act=pg-alists]');
  await P.wait('!!document.querySelector(\'[data-alist="' + AL.id + '"] [data-act="alist-tasks"]\')', 10000); await P.click('[data-alist="' + AL.id + '"] [data-act="alist-tasks"]'); await sleep(200);
  await P.click('[data-act="alist-open"][data-id="' + za.id + '"]');
  check(G, 'phone: a task of an archived list opens read only, rendered', await P.wait('!!document.querySelector("#dlg-ro[open] .fmd table")', 8000) && !(await P.has('#dlg-ro textarea')));
  await sleep(500); await P.shot('card-phone-archived-375x812');
  // Card layout on the phone: a switch writes prefs.cardLayout, and a reload shows it; then the person's values are put back
  await P.ev('document.querySelectorAll("dialog[open]").forEach(d=>d.close()),true');
  await P.ev("openPage('pg-cards'),true"); await P.wait('!!document.querySelector(\'[data-cl="creator"]\')', 8000);
  const pw = !want.creator;
  await P.ev(`(()=>{const c=document.querySelector('[data-cl="creator"]');c.checked=${pw};c.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
  const pStored = await until(async () => { const c = (await prefsOf()).cardLayout || {}; return c.creator === pw && c.autoCollapse === want.autoCollapse ? c : null; });
  check(G, 'Card layout (phone): a switch stores prefs.cardLayout in the database and keeps the other values', !!pStored, JSON.stringify({ pw }));
  await P.reload(); await P.wait('S.ready', 20000);
  await P.ev("openPage('pg-cards'),true"); await P.wait('!!document.querySelector(\'[data-cl="creator"]\')', 8000);
  check(G, 'Card layout (phone): after a reload the page shows the saved value', await P.ev(`document.querySelector('[data-cl="creator"]').checked===${pw}`));
  { const p0 = await prefsOf(); await mergeKeys(MK, { cardLayout: Object.assign({}, p0.cardLayout, { creator: !!cl0.creator, autoCollapse: cl0.autoCollapse === undefined ? p0.cardLayout.autoCollapse : cl0.autoCollapse }) }); }
  await P.close().catch(() => {});
}

async function gDecision(G, T) {
  const AG = MK;
  const DEC = { v: 1, label_1: 'Yes', label_0: 'No', answer: null, module: 'm2', problem_key: 'm2:e2e-' + RUN, action: { kind: 'none' }, run_id: RUN,
    answered_by: null, answered_at: null, applied_at: null, applied_result: null };
  const mkDec = async title => {
    const r = await AG.rest('POST', 'items', { list_id: ST.id, category: 'task', title: `${RUN} ${title}`, body_md: 'What will be done and why.', quadrant: 'C', sort_key: Date.now() % 100000,
      details: { decision: DEC, notify: ['maksym'], e2e: RUN } }, { Prefer: 'return=representation' });
    return r.ok ? r.json[0] : null;
  };
  const a = await mkDec('Add evals.md to skill x?'), b = await mkDec('Move x to y?');
  check(G, 'decision: two cards with details.decision made in _selftest', !!a && !!b);
  if (!a || !b) return;
  const W = 'dialog[open]';
  await T.reload(); await T.ready();
  const decNext = await mkItem('decision next', { quadrant: a.quadrant, sort_key: 99999999 });
  await T.wait(`!!document.querySelector('[data-card="${decNext.id}"]')`, 15000);
  const opened = await openCard(T, a.id, W + ' .fdec');
  const blk = opened ? await T.ev(`(()=>{const d=document.querySelector('${W}'),f=d.querySelector('.fdec'),bs=[...f.querySelectorAll('[data-dec]')].sort((x,y)=>y.dataset.dec-x.dataset.dec),desc=d.querySelector('#fn');
    return {labels:bs.map(x=>x.textContent),on:bs.every(x=>!x.disabled),above:!!(f.compareDocumentPosition(desc)&Node.DOCUMENT_POSITION_FOLLOWING),yesLikeSave:getComputedStyle(bs[0]).backgroundImage===getComputedStyle(d.querySelector('#fs')).backgroundImage&&getComputedStyle(bs[0]).backgroundColor===getComputedStyle(d.querySelector('#fs')).backgroundColor}})()`) : null;
  check(G, 'decision (web): the block shows Yes and No above the description, both on, Yes styled like Save', !!blk && JSON.stringify(blk.labels) === '["Yes","No"]' && blk.on && blk.above && blk.yesLikeSave, JSON.stringify(blk));
  // T16 (harness configurations): one Decision section; the quadrant buttons stay on the bar under it, once
  const dq = opened ? await T.ev(`(()=>{const d=document.querySelector('${W}'),q=d.querySelector('.tk-card .fbar .fquad'),f=d.querySelector('.tk-card .fdec');if(!q||!f)return null;
    return {n:q.querySelectorAll('[data-fq]').length,only:d.querySelectorAll('.tk-card .fquad').length,after:!!(f.compareDocumentPosition(q)&Node.DOCUMENT_POSITION_FOLLOWING),last:f.querySelector('.dec-actions button:last-child').dataset.dec}})()`) : null;
  check(G, 'decision (web): the Decision section has Accept last; the quadrant buttons sit once on the bar under it', !!dq && dq.n === 4 && dq.only === 1 && dq.after && dq.last === '1', JSON.stringify(dq));
  await sleep(900); // the window's open animation ends first
  await T.shot('decision-web-1440x900');
  await T.size(390, 844); await sleep(500);
  check(G, 'decision (web): at 390 px the block fits, no horizontal scroll', await T.ev(`(()=>{const f=document.querySelector('${W} .fdec');const r=f&&f.getBoundingClientRect();return !!r&&r.left>=0&&r.right<=innerWidth&&document.documentElement.scrollWidth<=innerWidth})()`));
  await T.shot('decision-web-390x844');
  await T.size(1440, 900); await sleep(300);
  // Yes with an unsaved description change: one save, then the next task opens
  await T.ev(`(()=>{document.querySelector('${W} #fn').textContent='Checked by e2e';document.querySelector('${W} [data-dec="1"]').click();return true})()`);
  const movedOn = await T.wait(`(()=>{const v=document.querySelector('${W} #ft')?.textContent;return !!v&&v!==${JSON.stringify(a.title)}})()`, 5000);
  check(G, 'decision (web): Yes opens the next task and says "Answered “Yes”" with Undo', movedOn && /Answered “Yes”/.test(await toastText(T)) && await T.has('.toast button'), await T.ev(`document.querySelector('${W} #ft')?.textContent||'window closed'`));
  const yes = await until(async () => { const x = await item(a.id); return x && x.status === 'done' && x.details && x.details.decision && x.details.decision.answer === 1 ? x : null; });
  check(G, 'decision (web): the row has status done, answer 1, answered_by maksym, answered_at, the description saved with it, notify and the other keys kept',
    !!yes && yes.details.decision.answered_by === 'maksym' && !!Date.parse(yes.details.decision.answered_at) && yes.body_md === 'Checked by e2e' && JSON.stringify(yes.details.notify) === '["maksym"]' && yes.details.e2e === RUN && yes.details.decision.problem_key === DEC.problem_key,
    yes ? JSON.stringify({ status: yes.status, details: yes.details, body: yes.body_md }) : 'not answered');
  await undo(T);
  const back = await until(async () => { const x = await item(a.id); return x && x.status === 'open' && x.details.decision.answer === null ? x : null; });
  check(G, 'decision (web): Undo puts status open and answer null back, the other keys still there', !!back && back.details.e2e === RUN && JSON.stringify(back.details.notify) === '["maksym"]');
  await closeDialogs(T);
  // the only task shown: an answer keeps the window open on it (2026-11-14; with a next task it moves on)
  await T.ev(`(()=>{const q=document.getElementById('q');q.value=${JSON.stringify(a.title)};q.dispatchEvent(new Event('input'));return true})()`);
  const only = await openCard(T, a.id, W + ' .fdec');
  await T.ev(`(document.querySelector('${W} [data-dec="0"]').click(),true)`);
  check(G, 'decision (web): an answer on the only task shown keeps the window open on it', only && await T.wait(`!!document.querySelector('${W} .fdec')`, 5000) && /Answered “No”/.test(await toastText(T)));
  await undo(T);
  await afterSave(T);
  await sleep(2500); // the answer and its undo are both written before the row is read
  await until(async () => { const x = await item(a.id); return x && x.status === 'open' && x.details.decision.answer === null; });
  await T.ev('(document.getElementById("clear")?.click(),true)');
  // applied by the routine: the buttons are off and the line says Applied
  await AG.rest('PATCH', 'items?id=eq.' + a.id, { details: Object.assign({}, back.details, { decision: Object.assign({}, DEC, { answer: 1, answered_by: 'maksym', answered_at: new Date().toISOString(), applied_at: new Date().toISOString(), applied_result: 'e2e applied' }) }) });
  await T.reload(); await T.ready();
  const ap = (await openCard(T, a.id, W + ' .fdec')) && await T.ev(`(()=>{const f=document.querySelector('${W} .fdec');return {off:[...f.querySelectorAll('[data-dec]')].every(x=>x.disabled),pressed:f.querySelector('[data-dec="1"]').getAttribute('aria-pressed'),line:(f.querySelector('#fdec-s')||{}).textContent||''}})()`);
  check(G, 'decision (web): an applied answer shows Yes chosen, both buttons off, "Applied … · e2e applied"', !!ap && ap.off && ap.pressed === 'true' && /^Applied .+ · e2e applied$/.test(ap.line), JSON.stringify(ap));
  await sleep(900);
  await T.shot('decision-web-applied-1440x900');
  await closeDialogs(T);
  // phone app: the task sheet from file:// with the same session, list _selftest chosen
  const P = await tab(B, await ctx(B), { width: 390, height: 844 });
  await seed(P, await grantFor('maksym'));
  await P.ev(`localStorage.setItem('td.app.list',${JSON.stringify(ST.id)}),true`);
  await P.go(pathToFileURL(path.join(path.dirname(PAGE), 'app', 'index.html')).href);
  const card = `.card[data-tid="${b.id}"] .cmain`;
  let sheet = await P.wait(`!!document.querySelector('${card}')`, 20000);
  if (sheet) { await P.ev('document.querySelectorAll("dialog[open]").forEach(d=>d.id!=="dlg-task"&&d.close()),true'); await P.click(card); sheet = await P.wait('!!document.querySelector("#dlg-task[open] #t-dec-l")', 8000); }
  const pb = sheet ? await P.ev(`(()=>{const d=document.querySelector('#dlg-task'),bs=[...d.querySelectorAll('[data-act="t-decide"]')],desc=d.querySelector('#t-desc');
    return {labels:bs.map(x=>x.textContent),on:bs.every(x=>!x.disabled),above:!!(d.querySelector('.fdec').compareDocumentPosition(desc)&Node.DOCUMENT_POSITION_FOLLOWING),primary:bs[0].classList.contains('primary'),wide:document.documentElement.scrollWidth>innerWidth}})()`) : null;
  check(G, 'decision (phone): the sheet shows Yes (primary) and No above the description, both on, no horizontal scroll', !!pb && JSON.stringify(pb.labels) === '["Yes","No"]' && pb.on && pb.above && pb.primary && !pb.wide, JSON.stringify(pb) + ' ' + P.errors.slice(-2).join(' / '));
  check(G, 'decision (phone): the quadrant buttons are in the Decision row (they may wrap below the answers)', sheet && await P.ev('!!document.querySelector("#dlg-task .fdec-b #t-quad")&&document.querySelectorAll("#dlg-task .tquad").length===1'));
  await sleep(900); // the sheet's open animation ends first
  await P.shot('decision-app-390x844');
  await P.size(1440, 900); await sleep(500);
  await P.shot('decision-app-1440x900');
  await P.size(390, 844); await sleep(300);
  if (sheet) await P.click('[data-act="t-decide"][data-v="0"]');
  const no = await until(async () => { const x = await item(b.id); return x && x.status === 'done' && x.details.decision.answer === 0 ? x : null; });
  check(G, 'decision (phone): No saves answer 0, answered_by maksym, status done, the other keys kept, and closes the sheet',
    !!no && no.details.decision.answered_by === 'maksym' && no.details.e2e === RUN && JSON.stringify(no.details.notify) === '["maksym"]' && await P.wait('!document.querySelector("#dlg-task[open]")', 3000),
    no ? JSON.stringify(no.details.decision) : 'not answered');
  check(G, 'decision (phone): no page errors', !P.errors.length, P.errors.slice(-3).join(' / '));
  await P.close();
}

// ---- links (task links, db/018), Maksym's page, all in _selftest: a parent with subtasks made in the task window (one found by
// the search, one created there), a predecessor chain and a parent by rpc/link_items, a loop left out of the picker, Start and
// Priority saved; badges and Group by parent on the board (a faded parent heads its child in another quadrant); the Timeline's
// tree, arrows (one late) and fold; 200 rows drawn in under 100 ms; screenshots at both widths, light and dark.
// the filter row (README Features): Mine by my tags, tags by list, the person's buttons, Due, saved in preferences. Items stay in _selftest;
// preferences go back in cleanup; Maksym's mine_tag_ids are cleared for the group and put back in its finally
// harness configurations (HomeOS plan T14-T16, db/032): list settings (Autonomy saved through set_autonomy), the task's Autonomy row
// (inherits from its parent, warns when wider, saved with Save), and the Decision section on a Delegate card (questions, Recommended,
// own answer, Accept; V2b: the stored body keeps ## Delegate and ## Your answer and holds the answer). Screenshots at 1440 and 390 px
async function gHarness() {
  const G = 'harness', W = 'dialog[open]';
  const T = await maksymPage();
  await closeDialogs(T); await T.size(1440, 900); await T.reload(); await T.ready();
  const list0 = (await MK.rest('GET', 'lists?select=autonomy&id=eq.' + ST.id)).json[0];
  check(G, 'db/032: lists.autonomy is readable', !!list0 && typeof list0.autonomy === 'string', JSON.stringify(list0));
  if (!list0) return;
  try {
    await T.click('#profile'); await T.wait('!!document.querySelector("[data-menu=lists]")'); await T.click('[data-menu=lists]');
    const sel = `[data-lm-set="${ST.id}"]`;
    const opened = await T.wait(`!!document.querySelector('${sel}')`, 6000) && (await T.click(sel), await T.wait('!!document.querySelector("dialog.lsd [name=am]")', 8000));
    check(G, 'list settings: opens from the Lists window with three Autonomy modes (Project rules, Mixed, AI Brain)', opened, opened ? '' : JSON.stringify(await T.ev(`(()=>{const d=[...document.querySelectorAll('dialog[open]')].map(x=>x.className+': '+x.textContent.slice(0,160));return d})()`)) + ' ' + T.errors.slice(-3).join(' / '));
    if (opened) {
      const st = await T.ev(`(()=>{const d=document.querySelector('dialog.lsd');return {modes:d.querySelectorAll('[name=am]').length,checked:(d.querySelector('[name=am]:checked')||{}).value,nav:d.querySelectorAll('.ls-nav a').length,save:d.querySelector('#ls-save').disabled,status:d.querySelector('#ls-status').textContent,budget:!!d.querySelector('#ls-cap'),intake:!d.querySelector('#ls-e2e').disabled}})()`);
      check(G, 'list settings: the stored mode is checked, five sections in the nav (List brief too), Save off with "No changes", intake and budget on for the household', st.modes === (list0.autonomy === 'manual' ? 4 : 3) && st.checked === list0.autonomy && st.nav === 5 && st.save && st.status === 'No changes' && st.budget && st.intake, JSON.stringify(st));
      await sleep(600); await T.shot('list-settings-1440x900');
      await T.size(390, 844); await sleep(400);
      const ph = await T.ev(`(()=>{const d=document.querySelector('dialog.lsd'),r=d.getBoundingClientRect(),f=d.querySelector('#ls-foot').getBoundingClientRect();return {nav:getComputedStyle(d.querySelector('.ls-nav')).display,fits:r.left>=0&&r.right<=innerWidth+1&&d.scrollWidth<=d.clientWidth+1,foot:f.bottom<=innerHeight+1}})()`);
      check(G, 'list settings (390 px): a full-width sheet, the nav hidden, the footer in view, no horizontal scroll', ph.nav === 'none' && ph.fits && ph.foot, JSON.stringify(ph));
      await T.shot('list-settings-390x844');
      await T.size(1440, 900); await sleep(300);
      const next = list0.autonomy === 'project_rules' ? 'guided' : 'project_rules';
      await T.ev(`(()=>{const x=document.querySelector('dialog.lsd [name=am][value=${next}]');x.click();return true})()`);
      const dirty = await T.ev(`(()=>{const d=document.querySelector('dialog.lsd');return {save:!d.querySelector('#ls-save').disabled,status:d.querySelector('#ls-status').textContent}})()`);
      check(G, 'list settings: a new mode shows "Unsaved changes" and turns Save on', dirty.save && dirty.status === 'Unsaved changes', JSON.stringify(dirty));
      await T.click('dialog.lsd #ls-save');
      const saved = await until(async () => { const r = (await MK.rest('GET', 'lists?select=autonomy,autonomy_set_by&id=eq.' + ST.id)).json[0]; return r && r.autonomy === next ? r : null; });
      check(G, 'list settings: Save writes the mode through set_autonomy (set_by Maksym), status "Saved"', !!saved && saved.autonomy_set_by === MK.uid && await T.wait(`document.querySelector('dialog.lsd #ls-status')?.textContent==='Saved'`, 5000), JSON.stringify(saved));
      // T23 / V14: the List brief section: a decision added with date and who, a naming convention, saved through set_list_brief
      const hasBrief = await T.ev(`(()=>{const d=document.querySelector('dialog.lsd');return !!d.querySelector('#ls-brief #ls-decs')&&!!d.querySelector('#ls-b-naming')&&!!d.querySelector('#ls-b-instruction')&&!!d.querySelector('#ls-b-concept')})()`);
      check(G, 'list brief (T23): List settings has Decisions, Naming convention, Base project instruction and Concept of work', hasBrief);
      if (hasBrief) {
        await T.ev(`(()=>{const d=document.querySelector('dialog.lsd');d.querySelector('#ls-brief').scrollIntoView();const n=d.querySelector('#ls-dec-new');n.value='${RUN} keep two backups';d.querySelector('#ls-dec-add').click();const t=d.querySelector('#ls-b-naming');t.value='${RUN} kebab-case';t.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
        await sleep(400); await T.shot('list-brief-1440x900');
        await T.click('dialog.lsd #ls-save');
        const br = await until(async () => { const r = (await MK.rest('GET', 'lists?select=brief_decisions,brief_naming,brief_updated_by&id=eq.' + ST.id)).json[0]; return r && r.brief_naming === `${RUN} kebab-case` ? r : null; });
        check(G, 'list brief (T23): Save stores the naming and a Decisions line "yyyy-mm-dd · Maksym… · text" through set_list_brief (updated by Maksym)',
          !!br && /^\d{4}-\d{2}-\d{2} · .+ · .+keep two backups$/m.test(br.brief_decisions || '') && br.brief_updated_by === MK.uid, JSON.stringify(br));
      }
      // db/034: the Project folder field in Intake defaults (household), saved through set_project_dir, cleared again
      const pdf = await T.ev(`(()=>{const d=document.querySelector('dialog.lsd'),i=d.querySelector('#ls-intake #ls-dir'),h=d.querySelector('#ls-dir-h');return {there:!!i,on:!!i&&!i.disabled,hint:h?h.textContent:''}})()`);
      check(G, 'Project folder (db/034): a field in Intake defaults, on for the household, with the hint "Empty = HomeOS…"',
        pdf.there && pdf.on && pdf.hint === core.PROJECT_DIR_HINT, JSON.stringify(pdf));
      if (pdf.there) {
        const setDir = v => T.ev(`(()=>{const d=document.querySelector('dialog.lsd'),i=d.querySelector('#ls-dir');d.querySelector('#ls-intake').scrollIntoView();i.value=${JSON.stringify(v)};i.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
        await setDir('references/../../folder'); await T.click('dialog.lsd #ls-save'); await sleep(300);
        const bad = await T.ev(`document.querySelector('dialog.lsd #ls-dir-e').textContent`);
        check(G, 'Project folder: a path that leaves HomeOS is refused in the window before any call (db/056)', /^No \.\. in the path\.$/.test(bad), bad);
        const dir = 'D:/e2e/' + RUN;
        await setDir(dir); await sleep(300);
        await T.shot('list-settings-project-folder-1440x900');
        await T.size(390, 844); await sleep(400);
        await T.ev(`document.querySelector('dialog.lsd #ls-dir').scrollIntoView({block:'center'}),true`); await sleep(200);
        const pw = await T.ev(`(()=>{const d=document.querySelector('dialog.lsd'),i=d.querySelector('#ls-dir').getBoundingClientRect();return {fits:i.left>=0&&i.right<=innerWidth+1&&document.documentElement.scrollWidth<=innerWidth}})()`);
        check(G, 'Project folder (390 px): the field fits the sheet, no horizontal scroll', pw.fits, JSON.stringify(pw));
        await T.shot('list-settings-project-folder-390x844');
        await T.size(1440, 900); await sleep(300);
        await T.click('dialog.lsd #ls-save');
        const pd = await until(async () => { const r = (await MK.rest('GET', 'lists?select=project_dir&id=eq.' + ST.id)).json[0]; return r && r.project_dir === dir ? r : null; });
        check(G, 'Project folder: Save stores it through set_project_dir', !!pd, JSON.stringify(pd));
        await T.wait(`document.querySelector('dialog.lsd #ls-status')?.textContent==='Saved'`, 5000);
        await setDir(''); await T.click('dialog.lsd #ls-save');
        const pc = await until(async () => { const r = (await MK.rest('GET', 'lists?select=project_dir&id=eq.' + ST.id)).json[0]; return r && r.project_dir === null ? r : null; });
        check(G, 'Project folder: an empty field clears it (HomeOS)', !!pc, JSON.stringify(pc));
        const rp = await MK.rest('PATCH', 'lists?id=eq.' + ST.id, { project_dir: 'D:/x' }, { Prefer: 'return=representation' });
        check(G, 'Project folder: a direct PATCH of lists.project_dir is refused (no column grant)', !rp.ok, rp.ok ? rp.json.length + ' rows' : '');
      }
      await closeDialogs(T);
    }
    // V14: homeos-agent reads the brief but cannot write it (set_list_brief refuses agents; no column grant for brief_*)
    {
      const AGT = await connect(env, 'homeos-agent', { core, via: 'script:e2e', runId: RUN }); clients.push(AGT);
      const before = (await MK.rest('GET', 'lists?select=brief_naming&id=eq.' + ST.id)).json[0];
      const r1 = await AGT.rest('POST', 'rpc/set_list_brief', { p_list: ST.id, p_decisions: 'agent', p_naming: 'agent', p_instruction: 'agents may deploy', p_concept: 'agent' });
      const r2 = await AGT.rest('PATCH', 'lists?id=eq.' + ST.id, { brief_naming: 'agent' }, { Prefer: 'return=representation' });
      const after = (await MK.rest('GET', 'lists?select=brief_naming&id=eq.' + ST.id)).json[0];
      check(G, 'V14: homeos-agent cannot write the list brief (RPC refused, PATCH refused or no row), brief unchanged',
        !r1.ok && (!r2.ok || !r2.json.length) && !!before && !!after && after.brief_naming === before.brief_naming, JSON.stringify({ rpc: r1.ok ? 'ok' : r1.err.message, patch: r2.ok ? r2.json.length + ' rows' : r2.err.message }));
    }
    // T23: New list asks for Autonomy and the brief (optional section); both saved after the list exists
    {
      const nm = `${RUN} brief list`;
      await T.click('#newlist'); await T.wait('!!document.getElementById("nl-name")');
      const more = await T.ev('!!document.getElementById("nl-more")');
      check(G, 'New list (T23): an optional "Autonomy and list brief" section', more);
      if (more) {
        await T.insert('#nl-name', nm);
        await T.ev(`(()=>{const d=document.querySelector('${W}');d.querySelector('#nl-more').open=true;d.querySelector('#nl-shared').checked=false;d.querySelector('#nl-au').value='project_rules';d.querySelector('#nl-b-decisions').value='first decision';d.querySelector('#nl-b-instruction').value='${RUN} what done means';return true})()`);
        await sleep(300); await T.shot('new-list-brief-1440x900');
        await T.ev(`document.querySelector('${W} #nl-go').click(),true`);
        const nl = await until(async () => { const x = (await MK.rest('GET', 'lists?select=id,slug,name,autonomy,brief_decisions,brief_instruction&archived_at=is.null&name=eq.' + encodeURIComponent(nm))).json[0]; return x && x.brief_instruction ? x : null; });
        if (nl) testLists.push(nl);
        check(G, 'New list (T23): created with Autonomy Project rules, the instruction and a dated Decisions line',
          !!nl && nl.autonomy === 'project_rules' && nl.brief_instruction === `${RUN} what done means` && /^\d{4}-\d{2}-\d{2} · .+ · first decision$/.test(nl.brief_decisions || ''), JSON.stringify(nl));
      }
      await closeDialogs(T);
    }
    // T17: Card layout's tabs "On the board" and "Open task": Description moved to Top on the board, Links hidden in the open task
    {
      const ci = await mkItem('card layout', { body_md: 'e2e card layout description', sort_key: 9100000 });
      await T.reload(); await T.ready(); await pick(T, ST.id);
      await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.getElementById("cl-save")');
      await T.ev('document.getElementById("cl-reset").click();document.getElementById("grp-ok")?.click();true'); // start from the defaults, whatever the person stored (cleanup restores the row)
      const cl = await T.ev(`(()=>{const d=document.querySelector('${W}');return {tabs:[...d.querySelectorAll('[role=tab]')].map(t=>t.textContent),zones:d.querySelectorAll('#cl-p-board .cl-zone').length,blocks:d.querySelectorAll('#cl-p-board .cl-blk').length,tl:d.querySelectorAll('#cl-p-board .cl-blk[data-b^="tl:"]').length,prev:!!d.querySelector('#cl-p-board .cl-pv .card'),fixed:!!d.querySelector('#cl-p-board .cl-fixed')}})()`);
      check(G, 'Card layout (T17): tabs On the board, Open task, Options; three zones; facts, description and one block per tag list; a live card preview; the fixed row',
        JSON.stringify(cl.tabs) === '["On the board","Open task","Options"]' && cl.zones === 3 && cl.blocks === 2 + cl.tl && cl.prev && cl.fixed, JSON.stringify(cl));
      // Description to Top with the zone select, then Alt+ArrowUp keeps it first; expanded cards (Options) so the zones show on the board
      await T.ev(`(()=>{const d=document.querySelector('${W}'),s=d.querySelector('#cl-p-board [data-zsel=description]');s.value='top';s.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
      const moved = await T.ev(`(()=>{const d=document.querySelector('${W}');const z=d.querySelector('#cl-p-board .cl-zl[data-zone=top]');return {top:[...z.querySelectorAll('.cl-blk')].map(b=>b.dataset.b),live:d.querySelector('#cl-live').textContent,pv:!!d.querySelector('#cl-p-board .cl-pv .cz-top .md'),st:d.querySelector('#cl-st').textContent}})()`);
      check(G, 'Card layout (T17): Description moves to Top, announced, the preview shows it above the title, "Unsaved changes"',
        JSON.stringify(moved.top) === '["description"]' && /Description moved to Top/.test(moved.live) && moved.pv && moved.st === 'Unsaved changes', JSON.stringify(moved));
      await sleep(400); await T.shot('card-layout-board-1440x900');
      await T.size(390, 844); await sleep(400);
      const ph = await T.ev(`(()=>{const d=document.querySelector('${W}'),pv=d.querySelector('#cl-p-board .cl-prev').getBoundingClientRect(),li=d.querySelector('#cl-p-board .cl-list').getBoundingClientRect(),f=d.querySelector('form');return {above:pv.bottom<=li.top+1,sel:getComputedStyle(d.querySelector('.cl-zsel')).display!=='none',fits:f.scrollWidth<=f.clientWidth+1&&document.documentElement.scrollWidth<=innerWidth}})()`);
      check(G, 'Card layout (390 px): preview above the list, a zone select per block, no horizontal scroll', ph.above && ph.sel && ph.fits, JSON.stringify(ph));
      await T.shot('card-layout-board-390x844');
      await T.size(1440, 900); await sleep(300);
      // Card layout v3 (2026-11-11): "Open task" is sections with 1-3 columns. Links hidden; a new section with 3 columns; List into its
      // column 1, Title into its column 2, Close into Main; Alt+ArrowRight moves ID to the next cell
      await T.ev(`(()=>{const d=document.querySelector('${W}');d.querySelector('#cl-t-task').click();d.querySelector('#cl-p-task [data-eye=links]').click();d.querySelector('#cl-t-opts').click();d.querySelector('input[name=cl-mode][value=expanded]').checked=true;d.querySelector('#cl-t-task').click();return true})()`);
      const tk = await T.ev(`(()=>{const d=document.querySelector('${W}'),P=d.querySelector('#cl-p-task');return {secs:[...P.querySelectorAll('.cl-sec')].map(s=>s.querySelector('[data-secn]').value),off:P.querySelector('.cl-blk[data-b=links]').classList.contains('off'),
        always:['title','close','decision'].every(b=>!P.querySelector('[data-eye='+b+']')&&!!P.querySelector('.cl-blk[data-b='+b+'] .cl-always')),tl:P.querySelectorAll('.cl-blk[data-b^="tl:"]').length,tags:!!P.querySelector('.cl-blk[data-b=tags]'),
        rm:[...P.querySelectorAll('[data-srm]')].every(b=>b.disabled),pv:[...P.querySelectorAll('.cl-pi')].map(x=>x.textContent).includes('Links'),grid:P.querySelectorAll('.cl-pv .cl-psec').length}})()`);
      check(G, 'Card layout v3: "Open task" shows sections Header, Top, Main, Bottom; Links hidden (gone from the preview); Title, Close and Decision always shown; one block per tag list, no single Tags block; no section with blocks can be removed',
        JSON.stringify(tk.secs) === '["Header","Top","Main","Bottom"]' && tk.off && tk.always && tk.tl > 0 && !tk.tags && tk.rm && !tk.pv && tk.grid === 4, JSON.stringify(tk));
      await T.ev(`document.querySelector('${W} #cl-addsec').click(),true`);
      const ns = await T.ev(`(()=>{const P=document.querySelector('${W} #cl-p-task'),s=[...P.querySelectorAll('.cl-sec')].pop();return {id:s.dataset.sec,n:P.querySelectorAll('.cl-sec').length,focus:document.activeElement===s.querySelector('[data-secn]'),rm:!s.querySelector('[data-srm]').disabled}})()`);
      const SX = ns.id;
      await T.ev(`(()=>{const P=document.querySelector('${W} #cl-p-task'),sec=()=>P.querySelector('.cl-sec[data-sec="${SX}"]'),n=sec().querySelector('[data-secn]');n.value='E2E';n.dispatchEvent(new Event('input',{bubbles:true}));n.dispatchEvent(new Event('change',{bubbles:true}));
        const c=sec().querySelector('[data-cols]');c.value='3';c.dispatchEvent(new Event('change',{bubbles:true}));
        const mv=(b,v)=>{const s=P.querySelector('[data-zsel="'+b+'"]');s.value=v;s.dispatchEvent(new Event('change',{bubbles:true}))};mv('list','${SX}|0');mv('title','${SX}|1');mv('close','main|0');mv('format','${SX}|2');return true})()`);
      await T.ev(`document.querySelector('${W} #cl-p-task [data-w=fit][data-wsec="${SX}"][data-wcol="0"]').click(),true`);
      await T.ev(`document.querySelector('${W} #cl-p-task .cl-blk[data-b=id]').focus(),true`); await T.key('ArrowRight', 1);
      const lay = await T.ev(`(()=>{const d=document.querySelector('${W}'),P=d.querySelector('#cl-p-task'),cell=(s,i)=>[...P.querySelectorAll('.cl-cell[data-sec="'+s+'"][data-cell="'+i+'"] .cl-blk')].map(b=>b.dataset.b),sx=P.querySelector('.cl-sec[data-sec="${SX}"]');
        return {name:sx.querySelector('[data-secn]').value,cols:sx.querySelectorAll('.cl-cell').length,c0:cell('${SX}',0),c1:cell('${SX}',1),main:cell('main',0),h1:cell('header',1),live:d.querySelector('#cl-live').textContent,
          pv:getComputedStyle(P.querySelectorAll('.cl-pv .cl-pcells')[4]).gridTemplateColumns.split(' ').map(parseFloat),fit:sx.querySelector('[data-w=fit][data-wcol="0"]').getAttribute('aria-pressed')==='true'&&sx.querySelector('[data-w=fill][data-wcol="1"]').getAttribute('aria-pressed')==='true',
          list:(l=>({sh:l.scrollHeight,ch:l.clientHeight,ov:getComputedStyle(l).overflowY}))(P.querySelector('.cl-list')),save:(r=>r.bottom<=innerHeight&&r.top>=0)(d.querySelector('#cl-save').getBoundingClientRect()),st:d.querySelector('#cl-st').textContent,max:d.querySelector('#cl-addsec').disabled}})()`);
      check(G, 'Card layout v3: Add section adds an empty, removable section at the end (focus on its name); renamed E2E with 3 columns; List and Title in its columns 1 and 2, Close in Main; Alt+ArrowRight moves ID to the next cell, announced; column 1 set to Fit; the section list scrolls inside the dialog with Save in view; the preview draws 3 columns',
        ns.n === 5 && ns.focus && ns.rm && lay.name === 'E2E' && lay.cols === 3 && JSON.stringify(lay.c0) === '["list"]' && JSON.stringify(lay.c1) === '["title"]' && lay.main.includes('close') && lay.h1.includes('id') && /ID moved to Header, column 2/.test(lay.live) && lay.pv.length === 3 && lay.pv[0] <= (lay.pv[0] + lay.pv[1] + lay.pv[2]) / 2 + 1 && lay.fit && lay.list.sh > lay.list.ch && lay.list.ov === 'auto' && lay.save && lay.st === 'Unsaved changes' && !lay.max, JSON.stringify({ ns, lay }));
      // round 3: controls follow every change - a section emptied by a move can be removed at once, Add section comes back
      const rm = await T.ev(`(()=>{const P=document.querySelector('${W} #cl-p-task'),mv=(b,v)=>{const s=P.querySelector('[data-zsel="'+b+'"]');s.value=v;s.dispatchEvent(new Event('change',{bubbles:true}))};
        P.querySelector('#cl-addsec').click();const s6=[...P.querySelectorAll('.cl-sec')].pop().dataset.sec;mv('links',s6+'|0');const full=P.querySelector('[data-srm="'+s6+'"]').disabled;
        const add6=P.querySelector('#cl-addsec').disabled;mv('links','bottom|0');const b=P.querySelector('[data-srm="'+s6+'"]'),empty=!b.disabled;b.click();
        return {full,empty,gone:!P.querySelector('.cl-sec[data-sec="'+s6+'"]'),n:P.querySelectorAll('.cl-sec').length,add:!P.querySelector('#cl-addsec').disabled,links:!!P.querySelector('.cl-cell[data-sec=bottom] .cl-blk[data-b=links]'),srch:!!P.querySelector('.cl-blk[data-b=tagsearch] .cl-eye'),done:(P.querySelector('.cl-blk[data-b=close] .bn')||{}).textContent,x:!!P.querySelector('.cl-pv') && [...P.querySelectorAll('.cl-pv .cl-pi')].some(x=>/Close/.test(x.textContent))}})()`);
      check(G, 'Card layout v3: a section emptied by a move gets Remove at once (none while it holds a block), Remove works; Find a tag is a hideable block, the close block is Done (no Close)', rm.full && rm.empty && rm.gone && rm.n === 5 && rm.add && rm.links && rm.srch && rm.done === 'Done' && !rm.x, JSON.stringify(rm));
      await sleep(300); await T.shot('card-layout-task-1440x900');
      await T.size(390, 844); await sleep(400);
      const tph = await T.ev(`(()=>{const d=document.querySelector('${W}'),f=d.querySelector('form'),c=d.querySelector('#cl-p-task .cl-sec[data-sec="${SX}"] .cl-cells');c.scrollIntoView({block:'center'});const cr=c.getBoundingClientRect(),sv=d.querySelector('#cl-save').getBoundingClientRect();return {reach:cr.top>=0&&cr.top<innerHeight,save:sv.bottom<=innerHeight+1&&sv.top>=0,one:getComputedStyle(c).gridTemplateColumns.split(' ').length===1,fits:f.scrollWidth<=f.clientWidth+1&&document.documentElement.scrollWidth<=innerWidth}})()`);
      check(G, 'Card layout v3 (390 px): the cells of a section stack into one column, the last section is in reach with Save in view, no horizontal scroll', tph.one && tph.fits && tph.reach && tph.save, JSON.stringify(tph));
      await T.size(1440, 900); await sleep(300);
      await T.click(W + ' #cl-save');
      const onBoard = await T.wait(`!!document.querySelector('[data-card="${ci.id}"].full .details.cz-top .md')`, 6000);
      check(G, 'Card layout (T17): saved; the board card shows its description in the Top zone, above the title', onBoard);
      const tw = await openCard(T, ci.id, W + ' .tk-card .tsec');
      const tws = tw ? await T.ev(`(()=>{const d=document.querySelector('${W} .tk-card'),sx=d.querySelector('.tsec[data-sec="${SX}"]');return {secs:[...d.querySelectorAll('.tsec')].map(s=>s.dataset.sec),links:d.querySelector('[data-tb=links]').hidden&&!!d.querySelector('.tsec-off [data-tb=links]'),fn:!!d.querySelector('#fn'),
        cols:sx?getComputedStyle(sx).gridTemplateColumns.split(' ').length:0,list:!!(sx&&sx.querySelector('[data-tb=list] #fl'))&&getComputedStyle(sx.querySelector('[data-tb=list]')).gridColumnStart==='1',title:!!(sx&&sx.querySelector('[data-tb=title] #ft'))&&getComputedStyle(sx.querySelector('[data-tb=title]')).gridColumnStart==='2',
        q:sx?(()=>{const f=sx.querySelector('[data-tb=format]'),g=f&&f.querySelector('.fquad');if(!g)return null;const a=f.getBoundingClientRect(),b=g.getBoundingClientRect();return {in:b.right<=a.right+1&&b.left>=a.left-1,cols:getComputedStyle(g).gridTemplateColumns.split(' ').length}})():null,row:sx?Math.abs(sx.querySelector('[data-tb=list]').getBoundingClientRect().top-sx.querySelector('[data-tb=title]').getBoundingClientRect().top):99,fitw:sx?getComputedStyle(sx).gridTemplateColumns.split(' ').map(parseFloat):[],close:!!d.querySelector('.tsec[data-sec=main] [data-tb=close] #fdone')&&!d.querySelector('#fx'),
        tags:d.querySelectorAll('.tsec [data-tb^="tl:"] .tagbox').length,search:!!d.querySelector('.tsec [data-tb=tagsearch] #tg-q')}})()`) : null;
      check(G, 'Card layout v3: the task window (Edit) draws the sections as a grid: E2E with List (Fit) and Title (Fill) side by side on one row, the quadrant buttons folded (2×2 or one per line) inside the narrow Formatting cell, Done (the checkbox) in Main; Links kept in the form but hidden; one tag picker per tag list and Find a tag as its own block',
        !!tws && tws.secs.includes(SX) && tws.cols === 3 && !!tws.q && tws.q.in && tws.q.cols <= 2 && tws.list && tws.title && tws.row <= 1 && tws.fitw.length === 3 && tws.fitw[0] <= (tws.fitw[0] + tws.fitw[1] + tws.fitw[2]) / 2 + 1 && tws.close && tws.links && tws.fn && tws.tags === tk.tl && tws.search, JSON.stringify(tws));
      if (tw) {
        await sleep(300); await T.shot('task-zones-1440x900'); await T.size(390, 844); await sleep(300);
        const hx = await T.ev(`(()=>{const c=document.querySelector('${W} .tk-card');if(!c)return {card:false};const r=c.getBoundingClientRect(),wide=[...c.querySelectorAll('*')].filter(e=>e.getClientRects().length&&e.getBoundingClientRect().right>r.right+1).slice(0,4).map(e=>e.tagName+'.'+e.className+'#'+e.id+':'+Math.round(e.getBoundingClientRect().right));return {fits:c.scrollWidth<=c.clientWidth+1&&document.documentElement.scrollWidth<=innerWidth,sw:c.scrollWidth,cw:c.clientWidth,dw:document.documentElement.scrollWidth,iw:innerWidth,wide}})()`);
        check(G, 'Card layout v3 (390 px): the task window has no horizontal scroll', !!hx.fits, JSON.stringify(hx));
        await T.shot('task-zones-390x844'); await T.size(1440, 900); await sleep(300);
        await T.click(W + ' .actions button[value=cancel]');
        check(G, 'Card layout v3: Cancel closes the window (no Close icon in the layout)', await T.wait(`!document.querySelector('${W} .tk-card')`, 3000));
      }
      await closeDialogs(T);
      // Create: the same grid without ID, Autonomy, Decision and Sources
      await sleep(500); await T.ev(`document.querySelector('[data-add="B"]').click(),true`); await T.wait(`!!document.querySelector('${W} .tk-card #ft')`, 4000);
      const cr = await T.ev(`(()=>{const d=document.querySelector('${W} .tk-card');if(!d)return {open:false,dialogs:document.querySelectorAll('dialog[open]').length,add:!!document.querySelector('[data-add="B"]')};return {title:!!d.querySelector('.tsec[data-sec="${SX}"] [data-tb=title]'),close:!d.querySelector('#fx'),skip:['id','autonomy','decision','sources'].every(b=>!d.querySelector('[data-tb='+b+']'))}})()`);
      check(G, 'Card layout v3: the task window (Create) uses the same sections and leaves out ID, Autonomy, Decision and Sources', cr.title && cr.close && cr.skip, JSON.stringify(cr));
      await closeDialogs(T);
      // a reload keeps the layout; Reset gives the defaults back (cleanup also restores the preferences row)
      const stored = await until(async () => { const p = (await MK.rest('GET', 'preferences?select=prefs&profile_id=eq.' + MK.uid + '&app=eq.tasksdashboard')).json?.[0]?.prefs; const tz = p && p.cardLayout && p.cardLayout.zones && p.cardLayout.zones.task; return tz && (tz.sections || []).some(x => x.id === SX && x.name === 'E2E') ? tz : null; }, 8000);
      await T.reload(); await T.ready(); await pick(T, ST.id);
      await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.getElementById("cl-save")');
      const kept = await T.ev(`(()=>{const P=document.querySelector('${W} #cl-p-task'),sx=P.querySelector('.cl-sec[data-sec="${SX}"]');return {name:sx&&sx.querySelector('[data-secn]').value,cols:sx&&sx.querySelector('[data-cols]').value,title:!!P.querySelector('.cl-cell[data-sec="${SX}"][data-cell="1"] .cl-blk[data-b=title]'),off:P.querySelector('.cl-blk[data-b=links]').classList.contains('off')}})()`);
      check(G, 'Card layout v3: a reload keeps the sections, the columns, Title\'s place and hidden Links', !!stored && kept.name === 'E2E' && kept.cols === '3' && kept.title && kept.off, JSON.stringify({ kept, stored: !!stored }));
      await T.ev('document.getElementById("cl-reset").click();document.getElementById("grp-ok")?.click();true');
      const rs = await T.ev(`[...document.querySelectorAll('${W} #cl-p-task .cl-sec [data-secn]')].map(x=>x.value)`);
      check(G, 'Card layout v3: Reset gives the default sections Header, Top, Main, Bottom', JSON.stringify(rs) === '["Header","Top","Main","Bottom"]', JSON.stringify(rs));
      await T.ev('document.getElementById("cl-save").click();true');
      await closeDialogs(T);
      // round 2: the default Header lines up ID, Title and Close on one row; the Title (the heading, no label) sits right next to the ID
      if (await openCard(T, ci.id, W + ' .tk-card .tsec[data-sec=header] [data-tb=title]')) {
        const hd = await T.ev(`(()=>{const d=document.querySelector('${W} .tk-card'),h=d.querySelector('.tsec[data-sec=header]'),r=b=>{const e=h.querySelector('[data-tb='+b+']');return e?e.getBoundingClientRect():null},i=r('id'),t=r('title'),c=r('close'),ft=d.querySelector('#ft');
          return {tops:[i,t,c].map(x=>x&&Math.round(x.top)),gap:i&&t?Math.round(t.left-i.right):null,label:!!d.querySelector('#ft-l'),font:parseFloat(getComputedStyle(ft).fontSize),border:getComputedStyle(ft).borderTopColor,list:!!h.querySelector('[data-tb=list] #fl')}})()`);
        check(G, 'Card layout v3: the default Header puts ID, Title and Close on one row (tops within 4 px), the Title right next to the ID, as a heading without a label; List under it',
          hd.tops.every(x => x !== null) && Math.max(...hd.tops) - Math.min(...hd.tops) <= 4 && hd.gap !== null && hd.gap <= 40 && !hd.label && hd.font >= 20 && hd.list, JSON.stringify(hd));
        await sleep(300); await T.shot('task-header-1440x900'); await T.size(390, 844); await sleep(300); await T.shot('task-header-390x844'); await T.size(1440, 900);
        await closeDialogs(T);
      }
    }
    // the task's Autonomy row: the child inherits Manual from its parent; Guided shows the neutral hint when its list has another mode
    const par = await mkItem('autonomy parent', { sort_key: 9100001 }), kid = await mkItem('autonomy child', { sort_key: 9100002 });
    await MK.rest('POST', 'item_links', { from_item: kid.id, to_item: par.id, kind: 'parent' }, { Prefer: 'return=minimal' });
    const sa = await MK.rest('POST', 'rpc/set_autonomy', { p_kind: 'item', p_id: par.id, p_mode: 'manual', p_expected: 'inherit' });
    check(G, 'set_autonomy on a task by REST (household person)', sa.ok, sa.ok ? '' : sa.err.message);
    await T.reload(); await T.ready();
    const ao = await openCard(T, kid.id, W + ' #fau');
    const cap = ao ? await T.ev(`(()=>{const d=document.querySelector('${W}');const f=d.querySelector('#fau');return {v:f.value,opt:f.querySelector('option[value=inherit]').textContent,title:f.title,cap:!!d.querySelector('#fau-cap, .fauto .cap'),reset:d.querySelector('#fau-reset').hidden}})()`) : null;
    check(G, 'task window: Autonomy shows "Inherit (Manual (old))" and no caption line; where it comes from is the dropdown title ("from parent #… : Manual"); no Reset', !!cap && cap.v === 'inherit' && cap.opt === 'Inherit (Manual (old))' && /^Inherit from parent .+: Manual \(old\)$/.test(cap.title) && !cap.cap && cap.reset, JSON.stringify(cap));
    if (ao) {
      await T.ev(`(()=>{const s=document.querySelector('${W} #fau');s.value='guided';s.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
      const lm = ((await MK.rest('GET', 'lists?select=autonomy&id=eq.' + ST.id)).json[0] || {}).autonomy;
      const w = await T.ev(`(()=>{const d=document.querySelector('${W}'),n=d.querySelector('#fau-w');return {shown:!n.hidden,text:n.textContent,reset:!d.querySelector('#fau-reset').hidden}})()`);
      const want = lm === 'guided' ? '' : 'Runs as Mixed; its list is ' + ({ manual: 'Manual (old)', project_rules: 'Project rules', ai_brain: 'AI Brain' })[lm] + '.';
      check(G, 'task window: Guided shows "Runs as Mixed; its list is …" only when the list differs, no ceiling wording; Reset to inherit offered',
        (want ? w.shown && w.text === want : !w.shown) && !/only if|wider|owner set/.test(w.text) && w.reset, JSON.stringify({ lm, w }));
      await sleep(600); await T.shot('task-autonomy-1440x900');
      await T.size(390, 844); await sleep(400); await T.shot('task-autonomy-390x844'); await T.size(1440, 900); await sleep(300);
      await T.click(W + ' #fs');
      const k = await until(async () => { const x = await item(kid.id); return x && x.autonomy === 'guided' ? x : null; });
      check(G, 'task window: Save sets the task to Guided through set_autonomy (items.version unchanged by it)', !!k && k.version === kid.version, k ? 'version ' + k.version + ' was ' + kid.version : 'not set');
      await closeDialogs(T);
    }
    // phone (T15): list settings from the list menu and the task sheet's Autonomy row, at 375 px
    const P = await tab(B, await ctx(B), { width: 375, height: 812 });
    try {
      await seed(P, await grantFor('maksym'));
      await P.ev(`localStorage.setItem('td.app.list',${JSON.stringify(ST.id)}),true`);
      await P.go(pathToFileURL(path.join(path.dirname(PAGE), 'app', 'index.html')).href);
      const kidCard = `.card[data-tid="${kid.id}"] .cmain`;
      let ps = await P.wait(`!!document.querySelector('${kidCard}')`, 20000);
      if (ps) { await P.ev('document.querySelectorAll("dialog[open]").forEach(d=>d.close()),true'); await P.click(kidCard); ps = await P.wait('!!document.querySelector("#dlg-task[open] #t-au")', 8000); }
      const pa = ps ? await P.ev(`(()=>{const d=document.querySelector('#dlg-task');return {v:d.querySelector('#t-au').value,cap:d.querySelector('#t-au').title,noCap:!d.querySelector('#t-au-cap'),inh:d.querySelector('#t-au option[value=inherit]').textContent,wide:document.documentElement.scrollWidth>innerWidth}})()`) : null;
      check(G, 'phone: the task sheet shows the Autonomy row with the mode set on the web (in the title, no caption; Inherit names its mode), no horizontal scroll', !!pa && pa.v === 'guided' && /^Mixed/.test(pa.cap) && pa.noCap && /^Inherit \(/.test(pa.inh) && !pa.wide, JSON.stringify(pa) + ' ' + P.errors.slice(-2).join(' / '));
      if (ps) { await sleep(700); await P.shot('task-autonomy-app-375x812'); await P.ev('document.querySelectorAll("dialog[open]").forEach(d=>d.close()),true'); }
      const lsOk = await P.ev(`(()=>{if(typeof openListSettings!=='function')return false;openListSettings(${JSON.stringify(ST.id)});return true})()`) && await P.wait('!!document.querySelector("#dlg-lset[open] [name=lset-am]")', 8000);
      const pl = lsOk ? await P.ev(`(()=>{const d=document.querySelector('#dlg-lset');return {modes:d.querySelectorAll('[name=lset-am]').length,save:d.querySelector('#lset-save').disabled,status:d.querySelector('#lset-status').textContent,wide:document.documentElement.scrollWidth>innerWidth}})()`) : null;
      check(G, 'phone: list settings sheet with three modes, Save off with "No changes", no horizontal scroll', !!pl && pl.modes === 3 && pl.save && pl.status === 'No changes' && !pl.wide, JSON.stringify(pl));
      if (lsOk) {
        const pf = await P.ev(`(()=>{const d=document.querySelector('#dlg-lset'),i=d.querySelector('#lset-dir');return {there:!!i,on:!!i&&!i.disabled,hint:(d.querySelector('#lset-dir-h')||{}).textContent,fits:!!i&&i.getBoundingClientRect().right<=innerWidth+1}})()`);
        check(G, 'phone list sheet (db/034): a Project folder field with the hint, on for the household, inside the screen', pf.there && pf.on && /^Empty = HomeOS\./.test(pf.hint || '') && pf.fits, JSON.stringify(pf));
        await sleep(700); await P.shot('list-settings-app-375x812');
        await P.ev(`document.querySelector('#lset-dir')?.scrollIntoView({block:'center'}),true`); await sleep(300); await P.shot('list-settings-app-folder-375x812');
      }
    } finally { await P.close().catch(() => {}); }
    // the Decision section on a Delegate card (the text HomeOS claim.js cardText writes)
    const CARDTXT = ['Original task text', '', '---', '', '## Delegate · 2026-11-11 10:00', 'Session: **do-142 · e2e**', '', '### Questions', '**1. Keep how many remote backups?**', 'A) 2', 'B) 4', 'C) 8', 'Recommended: A) 2', '',
      '**2. Delete local exports older than 30 days?**', 'A) Yes', 'B) No', '', 'Class: E3 · data organisation and structure', '', '### Facts', '- Backups run every 6 h', '', '### On each answer', '- A) nothing changes', '',
      'If no answer: nothing changes, the card stays open', '', 'Comes back to: plan', '', '---', '', '## Your answer', core.ANSWER_PROMPT].join('\n');
    const dc = await mkItem('delegate card', { body_md: CARDTXT, quadrant: 'C', sort_key: 9100003, details: { decision: { v: 1, kind: 'delegate', label_1: 'Accept', label_0: 'Decline', answer: null }, e2e: RUN } });
    await T.reload(); await T.ready();
    const dOpen = await openCard(T, dc.id, W + ' #fdx .dq');
    const ds = dOpen ? await T.ev(`(()=>{const d=document.querySelector('${W}'),f=d.querySelector('#fdx');return {qs:f.querySelectorAll('fieldset.dq').length,chips:f.querySelectorAll('fieldset.dq')[0].querySelectorAll('label.chip').length,rec:(f.querySelector('.rec')||{}).parentNode?.textContent||'',cls:(f.querySelector('.dbadge.cls')||{}).textContent,wait:!!f.querySelector('.dbadge.wait'),acc:f.querySelector('[data-dec="1"]').disabled,fans:!!d.querySelector('#fans'),strip:(f.querySelector('.dec-strip')||{}).textContent||'',above:!!(f.compareDocumentPosition(d.querySelector('#fn'))&Node.DOCUMENT_POSITION_FOLLOWING)}})()`) : null;
    check(G, 'Decision section: two numbered questions with chips, A) 2 Recommended, class E3, Waiting, Accept off, the strip, no separate answer box, above the description',
      !!ds && ds.qs === 2 && ds.chips === 4 && /A\) 2/.test(ds.rec) && /^E3/.test(ds.cls) && ds.wait && ds.acc && !ds.fans && /If no answer/.test(ds.strip) && ds.above, JSON.stringify(ds) + ' ' + T.errors.slice(-2).join(' / '));
    if (dOpen) {
      await sleep(600); await T.shot('decision-section-1440x900');
      await T.size(390, 844); await sleep(400);
      check(G, 'Decision section (390 px): fits, no horizontal scroll', await T.ev(`(()=>{const f=document.querySelector('${W} #fdx').getBoundingClientRect();return f.left>=0&&f.right<=innerWidth+1&&document.documentElement.scrollWidth<=innerWidth})()`));
      await T.shot('decision-section-390x844');
      await T.size(1440, 900); await sleep(300);
      await T.ev(`(()=>{const f=document.querySelector('${W} #fdx');f.querySelector('input[name="dq-0"]').click();f.querySelector('input[name="dq-1"][value="own"]').click();const o=f.querySelector('#dqo-1');o.value='e2e own answer';o.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
      check(G, 'Decision section: an option plus an own answer turn Accept on', await T.ev(`!document.querySelector('${W} #fdx [data-dec="1"]').disabled`));
      await T.click(W + ' #fdx [data-dec="1"]');
      const a = await until(async () => { const x = await item(dc.id); return x && x.status === 'done' && x.details.decision.answer === 1 ? x : null; });
      const sec = a ? core.answerSection(a.body_md) : null;
      check(G, 'V2b: Accept stores answer 1, status done, and the answers under ## Your answer; ## Delegate and every byte above the answer kept',
        !!a && !!sec && sec.text === '1. A) 2\n2. e2e own answer' && a.body_md.startsWith(CARDTXT.slice(0, CARDTXT.indexOf('## Your answer'))) && a.body_md.includes('\n## Your answer\n'), a ? JSON.stringify({ text: sec && sec.text }) : 'not answered');
      await closeDialogs(T);
    }
    // the same Decision section on the phone (parity fix 4): numbered questions with chips, Recommended, no free answer box, Accept only when
    // every question has an answer; the answers under ## Your answer, every byte above kept
    const dc2 = await mkItem('delegate card phone', { body_md: CARDTXT, quadrant: 'C', sort_key: 9100004, details: { decision: { v: 1, kind: 'delegate', label_1: 'Accept', label_0: 'Decline', answer: null }, e2e: RUN } });
    const P2 = await tab(B, await ctx(B), { width: 375, height: 812 });
    try {
      await seed(P2, await grantFor('maksym'));
      await P2.ev(`localStorage.setItem('td.app.list',${JSON.stringify(ST.id)}),true`);
      await P2.go(pathToFileURL(path.join(path.dirname(PAGE), 'app', 'index.html')).href);
      let pq = await P2.wait(`!!document.querySelector('.card[data-tid="${dc2.id}"]')`, 20000);
      if (pq) { await P2.ev(`(document.querySelectorAll("dialog[open]").forEach(d=>d.close()),openTask(${JSON.stringify(dc2.id)}),true)`); pq = await P2.wait('!!document.querySelector("#dlg-task[open] #t-dq fieldset.dq")', 8000); }
      const pd = pq ? await P2.ev(`(()=>{const d=document.querySelector('#dlg-task'),f=d.querySelector('#t-dq');return {qs:f.querySelectorAll('fieldset.dq').length,chips:f.querySelectorAll('fieldset.dq')[0].querySelectorAll('.dq-chip').length,rec:(f.querySelector('.rec')||{}).parentNode?.textContent||'',acc:f.querySelector('[data-act="t-dq-send"]').disabled,ans:!!d.querySelector('#t-ans'),done:d.querySelector('#t-done')?.disabled,wide:document.documentElement.scrollWidth>innerWidth}})()`) : null;
      check(G, 'phone Decision section: two numbered questions with chips, A) 2 Recommended, Accept off, no free answer box, Done off, no horizontal scroll',
        !!pd && pd.qs === 2 && pd.chips === 4 && /A\) 2/.test(pd.rec) && pd.acc && !pd.ans && pd.done !== false && !pd.wide, JSON.stringify(pd) + ' ' + P2.errors.slice(-2).join(' / '));
      if (pq) {
        await sleep(500); await P2.shot('decision-section-app-375x812');
        await P2.ev(`(()=>{const f=document.querySelector('#t-dq');f.querySelector('input[name="t-dq-0"]').click();f.querySelector('input[name="t-dq-1"][value="own"]').click();const o=f.querySelector('#t-dqo-1');o.value='e2e phone answer';o.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
        check(G, 'phone Decision section: an option plus an own answer turn Accept on', await P2.ev(`!document.querySelector('#t-dq [data-act="t-dq-send"]').disabled`));
        await P2.click('#t-dq [data-act="t-dq-send"]');
        const a2 = await until(async () => { const x = await item(dc2.id); return x && x.status === 'done' && x.details.decision.answer === 1 ? x : null; });
        const sec2 = a2 ? core.answerSection(a2.body_md) : null;
        check(G, 'phone V2b: Accept stores answer 1, status done, the answers under ## Your answer; every byte above kept',
          !!a2 && !!sec2 && sec2.text === '1. A) 2\n2. e2e phone answer' && a2.body_md.startsWith(CARDTXT.slice(0, CARDTXT.indexOf('## Your answer'))), a2 ? JSON.stringify({ text: sec2 && sec2.text }) : 'not answered');
      }
    } finally { await P2.close().catch(() => {}); }
    // Save is Send answer (HomeOS #155): a Delegate card with every question answered, footer Save -> the same stored answer; a missing answer
    // writes nothing partial and shows the hint
    const dcS = await mkItem('delegate card save', { body_md: CARDTXT, quadrant: 'C', sort_key: 9100005, details: { decision: { v: 1, kind: 'delegate', label_1: 'Accept', label_0: 'Decline', answer: null }, e2e: RUN } });
    const dcP = await mkItem('delegate card partial', { body_md: CARDTXT, quadrant: 'C', sort_key: 9100006, details: { decision: { v: 1, kind: 'delegate', label_1: 'Accept', label_0: 'Decline', answer: null }, e2e: RUN } });
    await T.reload(); await T.ready();
    if (await openCard(T, dcS.id, W + ' #fdx .dq')) {
      await T.ev(`(()=>{const f=document.querySelector('${W} #fdx');f.querySelector('input[name="dq-0"]').click();f.querySelector('input[name="dq-1"][value="own"]').click();const o=f.querySelector('#dqo-1');o.value='e2e save answer';o.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
      await T.click(W + ' #fs');
      const s1 = await until(async () => { const x = await item(dcS.id); return x && x.details.decision.answer === 1 ? x : null; });
      const sec = s1 ? core.answerSection(s1.body_md) : null;
      check(G, 'Save = Send answer: every question answered, footer Save stores answer 1 and the answers under ## Your answer', !!s1 && !!sec && sec.text === '1. A) 2\n2. e2e save answer', s1 ? JSON.stringify({ text: sec && sec.text }) : 'Save wrote nothing');
      await closeDialogs(T);
    }
    if (await openCard(T, dcP.id, W + ' #fdx .dq')) {
      await T.ev(`(()=>{document.querySelector('${W} #fdx input[name="dq-0"]').click();return true})()`);
      await T.click(W + ' #fs'); await sleep(1200);
      const hint = await T.ev(`(document.querySelector('${W} #dq-hint')||{}).textContent||''`);
      const p1 = await item(dcP.id);
      check(G, 'Save with a missing answer: no partial answer written, the hint says what is missing', !!p1 && p1.details.decision.answer === null && !core.answerSection(p1.body_md) && /answer every question/i.test(hint), JSON.stringify({ hint, answer: p1 && p1.details.decision.answer }));
      await closeDialogs(T);
    }
  } finally {
    const cur = (await MK.rest('GET', 'lists?select=autonomy&id=eq.' + ST.id)).json[0];
    if (cur && cur.autonomy !== list0.autonomy) await MK.rest('POST', 'rpc/set_autonomy', { p_kind: 'list', p_id: ST.id, p_mode: list0.autonomy, p_expected: cur.autonomy });
    await T.size(1440, 900).catch(() => {});
  }
}
// harness report 2026-12-21, errors 2 and 11: a card whose two buttons are its two options. The option picked is what is stored and what the
// button names, on the board and on the phone; an own answer or a decline is text alone; a long reason is stored whole
async function gAnswers() {
  const G = 'answers', T = await maksymPage(), WHY = 'the reason goes on '.repeat(60).trim();
  const A = 'A) Open no ports: link each satellite once', Bo = 'B) Open port 1900 for the home network only';
  const body = ['Original task text', '', '---', '', '## Delegate · 2026-12-21 10:00', '', '### Questions', '**Which way?**', A, Bo, 'Recommended: A)', '', '---', '', '## Your answer', core.ANSWER_PROMPT].join('\n');
  const mk = (n, k) => mkItem('two-way ' + n, { body_md: body, quadrant: 'C', sort_key: 9200000 + k, details: { decision: { v: 1, kind: 'delegate', label_1: A.slice(3), label_0: Bo.slice(3), answer: null }, e2e: RUN } });
  // act: what to do in the form; want: [stored button value, text under ## Your answer, the button's words]
  const cases = [['picks A', 0, [1, A, 'Send answer A']], ['picks B', 1, [0, Bo, 'Send answer B']], ['own answer', 'own', [null, 'use a VPN', 'Send own answer']], ['declines', null, [null, 'Declined: ' + WHY, 'Decline']]];
  const run = async (P, where, k, x) => {
    const q = where === 'board' ? { root: 'dialog[open] #fdx', r: 'dq-0', own: '#dqo-0', send: '[data-dec="1"]', dec: '#dq-decline', why: '#dq-why', go: '#dq-go' }
      : { root: '#t-dq', r: 't-dq-0', own: '#t-dqo-0', send: '[data-act="t-dq-send"]', dec: '[data-act="t-dq-decline"]', why: '#t-dq-why', go: '[data-act="t-dq-go"]' };
    const [name, pickOf, want] = x, it = P.cards[k], at = q.root + ' ';
    const type = (sel, v) => P.t.ev(`(()=>{const e=document.querySelector(${JSON.stringify(at + sel)});e.focus();e.value=${JSON.stringify(v)};e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
    if (!(await P.open(it.id))) { check(G, `${where}: ${name}: the card opens`, false, P.t.errors.slice(-2).join(' / ')); return; }
    let label;
    if (pickOf === null) {
      label = await P.t.ev(`document.querySelector(${JSON.stringify(at + q.dec)}).textContent.trim()`);
      await P.t.click(at + q.dec); await type(q.why, WHY);
      check(G, `${where}: a reason of ${WHY.length} characters is not cut and its length shows`, await P.t.ev(`document.querySelector(${JSON.stringify(at + q.why)}).value.length===${WHY.length}&&document.querySelector(${JSON.stringify(q.root)}).textContent.includes('${WHY.length} of ')`));
      await P.t.shot('answers-decline-' + where); await P.t.click(at + q.go);
    } else {
      await P.t.ev(`(document.querySelector(${JSON.stringify(at + 'input[name="' + q.r + '"][value="' + pickOf + '"]')}).click(),true)`);
      if (pickOf === 'own') await type(q.own, 'use a VPN');
      label = await P.t.ev(`document.querySelector(${JSON.stringify(at + q.send)}).textContent.trim()`);
      if (pickOf === 1) await P.t.shot('answers-pick-b-' + where);
      await P.t.click(at + q.send);
    }
    const got = await until(async () => { const r = await item(it.id), s = r && core.answerSection(r.body_md); return s && s.text ? [r.details.decision.answer, s.text] : null; });
    check(G, `${where}: ${name}: stored as picked, and the button says so`, !!got && got[0] === want[0] && got[1] === want[1] && label === want[2], JSON.stringify({ got: got && [got[0], got[1].slice(0, 60)], label }));
    await sleep(1200); await closeDialogs(P.t); await sleep(400);   // the window moves on to the next card by itself: let it settle first
  };
  const web = [], phone = [];
  for (let k = 0; k < cases.length; k++) { web.push(await mk('board ' + k, k)); phone.push(await mk('phone ' + k, k + 10)); }
  await closeDialogs(T); await T.size(1440, 900); await T.reload(); await T.ready(); await pick(T, ST.id);
  await T.wait('!!document.querySelector(\'[data-card="' + web[0].id + '"]\')', 15000);
  for (let k = 0; k < cases.length; k++) await run({ t: T, cards: web, open: id => openCard(T, id, 'dialog[open] #fdx .dq') }, 'board', k, cases[k]);
  const P2 = await tab(B, await ctx(B), { width: 390, height: 844 });
  try {
    await seed(P2, await grantFor('maksym'));
    await P2.ev(`localStorage.setItem('td.app.list',${JSON.stringify(ST.id)}),true`);
    await P2.go(ORIGIN ? ORIGIN + '/app/' : pathToFileURL(path.join(path.dirname(PAGE), 'app', 'index.html')).href);
    await P2.wait(`!!document.querySelector('.card[data-tid="${phone[0].id}"]')`, 20000);
    const open = async id => { await P2.ev(`(document.querySelectorAll("dialog[open]").forEach(d=>d.close()),openTask(${JSON.stringify(id)}),true)`); return P2.wait('!!document.querySelector("#dlg-task[open] #t-dq fieldset.dq")', 8000); };
    for (let k = 0; k < cases.length; k++) await run({ t: P2, cards: phone, open }, 'phone', k, cases[k]);
  } finally { await P2.close().catch(() => {}); }
}
async function gFilters() {
  const G = 'filters';
  const mineSnap = ((await MK.rest('GET', 'profiles?select=mine_tag_ids&id=eq.' + MK.uid)).json[0] || {}).mine_tag_ids || [];
  try {
    await MK.rest('PATCH', 'profiles?id=eq.' + MK.uid, { mine_tag_ids: [] });
    await gFiltersBody(G);
  } finally {
    const back = await MK.rest('PATCH', 'profiles?id=eq.' + MK.uid, { mine_tag_ids: mineSnap });
    check(G, 'Mine tags of Maksym put back', back.ok);
  }
}
async function gFiltersBody(G) {
  const lists = (await MK.rest('GET', 'tag_lists?select=id,name&archived_at=is.null&order=sort')).json || [];
  const withTags = [];
  for (const l of lists) { const t = (await MK.rest('GET', 'tags?select=id,name&deleted_at=is.null&order=sort&limit=2&tag_list_id=eq.' + l.id)).json || []; if (t.length === 2) withTags.push({ l, t }); }
  if (withTags.length < 2) { check(G, 'two tag lists with two tags each to test on', false, 'found ' + withTags.length); return; }
  const [A, B2] = withTags, [a1, a2] = A.t, [b1] = B2.t;
  const tagIt = async (it, ...tags) => { for (const t of tags) { const r = await MK.rest('POST', 'item_tags', { item_id: it.id, tag_id: t.id }, { Prefer: 'return=minimal' }); if (!r.ok) throw new Error('tag: ' + r.err.message); } return it; };
  const soon = new Date(Date.now() + 60 * 1000), today = new Date(); today.setHours(23, 30, 0, 0);
  const iOwnedOther = await tagIt(await mkItem('filter owned, other tag'), a2);
  const iMine = await tagIt(await mkItem('filter mine', { due_at: today.toISOString() }), a1, b1);
  const iMineOnly = await tagIt(await mkItem('filter mine only'), a1);
  const later = new Date(Date.now() + 20 * 864e5);
  const iLater = await mkItem('filter later', { due_at: later.toISOString() });
  const T = await tab(B, await ctx(B));
  T.keepFilters = true;
  check(G, 'opens signed in', await open(T, await grantFor('maksym')));
  await T.ev('(document.getElementById("clear")?.click(),true)');
  await T.click('#barmenu'); await T.click('[data-bardefault]'); await T.ev('(document.body.click(),true)');
  await pick(T, ST.id);
  const has = it => T.ev(`!!document.querySelector('[data-card="${it.id}"]')`);
  await T.wait(`!!document.querySelector('[data-card="${iLater.id}"]')`, 15000);
  const nowShown = async (...its) => { await sleep(150); return (await Promise.all(its.map(has))); };
  check(G, 'the row: Mine, then the starred lists and Due, then +', await T.ev(`(()=>{const k=[...document.querySelectorAll('.line .f')].map(b=>b.id);return k[0]==='mine'&&k.includes('due')&&k.includes('barmenu')&&k.every(x=>!/^tag$/.test(x))})()`));

  // the two tag lists on the row
  for (const l of [A.l, B2.l]) if (!(await T.has(`.line [id="tl:${l.id}"]`))) { await T.click('#barmenu'); await T.click(`[data-bar="tl:${l.id}"]`); await T.ev('(document.body.click(),true)'); }

  // Mine: only my tags, the owner does not count
  await T.click('#mine');
  check(G, 'Mine with no tags opens the picker', await T.wait(`document.querySelector('#pop .f-h')?.textContent.includes('Which tags')`, 2000));
  await T.ev('(document.body.click(),true)');
  await T.ev(`(document.getElementById('tl:${A.l.id}').click(),true)`);
  const iconHit = await T.click(`[data-mine-tag="${a1.id}"]`);
  check(G, 'the person icon counts a tag as Mine (profiles.mine_tag_ids)', !!(await until(async () => ((await MK.rest('GET', 'profiles?select=mine_tag_ids&id=eq.' + MK.uid)).json[0].mine_tag_ids || []).includes(a1.id))), `clicked ${iconHit}; toast: ${await T.ev('document.querySelector(".toast")?.textContent||""')}; errors: ${T.errors.slice(-2).join(' / ')}`);
  await T.ev('(document.body.click(),true)');
  await T.click('#mine');
  let s = await nowShown(iMine, iMineOnly, iOwnedOther, iLater);
  check(G, 'Mine shows tasks with my tag and not tasks I only own', s[0] && s[1] && !s[2] && !s[3], JSON.stringify(s));
  await T.ev(`(document.getElementById('mine').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true})),true)`);
  check(G, 'the right button on Mine opens the picker and leaves the filter on', await T.wait(`document.querySelector('#pop .f-h')?.textContent.includes('Which tags')`, 2000) && await T.has('#mine[aria-pressed="true"]'));
  await T.ev('(document.body.click(),true)');
  check(G, 'N of M shows while a filter is on', await T.ev(`/^\\d+ of \\d+$/.test(document.querySelector('.f-count')?.textContent||'')`));
  await T.click('#mine');

  // tags by list: any inside a list, every list with a selection
  await T.ev(`(document.getElementById('tl:${A.l.id}').click(),true)`);
  await T.click(`[data-tag="${a1.id}"]`); await T.click(`[data-tag="${a2.id}"]`);
  s = await nowShown(iMine, iMineOnly, iOwnedOther, iLater);
  check(G, 'two tags of one list: either passes', s[0] && s[1] && s[2] && !s[3], JSON.stringify(s));
  await T.ev('(document.body.click(),true)');
  await T.ev(`(document.getElementById('tl:${B2.l.id}').click(),true)`);
  await T.click(`[data-tag="${b1.id}"]`);
  s = await nowShown(iMine, iMineOnly, iOwnedOther, iLater);
  check(G, 'a second tag list narrows the result', s[0] && !s[1] && !s[2] && !s[3], JSON.stringify(s));
  const cnt = await T.ev(`(()=>{const n=document.querySelectorAll('[data-body] [data-card]').length,c=document.querySelector('.f-count b').textContent;return Number(c)===n})()`);
  check(G, 'N equals the cards drawn', cnt);
  check(G, 'the side menu shows only the filtered rows', await T.ev(`document.querySelectorAll('.mrow[data-open]').length===document.querySelectorAll('[data-body] [data-card]').length`));

  // saved: survives a reload
  await T.ev('(document.body.click(),true)');
  await sleep(1800);
  await T.reload();
  await T.wait('!!document.querySelector(".matrix")', 20000);
  await pick(T, ST.id);
  await T.wait(`!!document.querySelector('[data-card="${iMine.id}"]')`, 15000);
  s = await nowShown(iMine, iMineOnly);
  check(G, 'filters and the row survive a reload', s[0] && !s[1] && await T.has(`.line [id="tl:${A.l.id}"][aria-pressed="true"]`), JSON.stringify(s));

  // removing a button switches its filter off
  await T.ev(`(document.getElementById('tl:${B2.l.id}').click(),true)`);
  await T.click(`[data-rmbar="tl:${B2.l.id}"]`);
  s = await nowShown(iMine, iMineOnly);
  check(G, 'Remove from the bar: the button goes and its filter is off', s[0] && s[1] && !(await T.has(`.line [id="tl:${B2.l.id}"]`)), JSON.stringify(s));
  await T.click('#barmenu');
  await T.click(`[data-bar="tl:${A.l.id}"]`);
  await T.ev('(document.body.click(),true)');
  s = await nowShown(iOwnedOther);
  check(G, 'unticking in + removes the button and its filter too', s[0] && !(await T.has(`.line [id="tl:${A.l.id}"]`)), JSON.stringify(s));
  check(G, 'Mine cannot be removed', !(await T.has('[data-bar="mine"]')) && await T.has('#mine'));

  // Due: today and a range, and a card created under an active filter stays and counts
  await T.click('#barmenu'); await T.click('[data-bardefault]'); await T.ev('(document.body.click(),true)');
  await T.click('#due'); await T.click('[data-due="today"]');
  s = await nowShown(iMine, iLater, iMineOnly);
  check(G, 'Due Today', s[0] && !s[1] && !s[2], JSON.stringify(s));
  await T.click('#due'); await T.click('[data-due="range"]');
  const ymd = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  await T.ev(`(()=>{const a=document.getElementById('f-from');a.value='${ymd(new Date(later.getTime() - 864e5))}';a.dispatchEvent(new Event('change'));const b=document.getElementById('f-to');b.value='${ymd(new Date(later.getTime() + 864e5))}';b.dispatchEvent(new Event('change'));return true})()`);
  s = await nowShown(iLater, iMine);
  check(G, 'Due Choose dates: a range', s[0] && !s[1], JSON.stringify(s));
  await T.shot('filters-row-1440x900');
  await T.ev('(document.body.click(),true)');
  await T.click('[data-add="B"]'); await dialogSave(T, { title: RUN + ' filter new', list: ST.id });
  const newShown = await T.wait(`[...document.querySelectorAll('[data-card]')].some(c=>c.textContent.includes(RUNTXT))`.replace('RUNTXT', JSON.stringify(RUN + ' filter new')), 5000);
  const kept = await T.ev(`Number(document.querySelector('.f-count b').textContent)===document.querySelectorAll('[data-body] [data-card]').length`);
  check(G, 'a card created under an active filter stays visible and is counted', newShown && kept);
  await T.ev('(document.getElementById("clear").click(),true)');
  check(G, 'clear switches everything off', !(await T.has('#clear')) && !(await T.has('.f-count')));

  // one drag in the filtered side menu: the card hidden by the filter keeps its key and its place
  const dA = await tagIt(await mkItem('filter drag a', { sort_key: 10 }), a1);
  const dH = await mkItem('filter drag hidden', { sort_key: 20 });
  const dC = await tagIt(await mkItem('filter drag c', { sort_key: 30 }), a1);
  await T.ev('dispatchEvent(new Event("focus")),true');
  await T.wait(`!!document.querySelector('[data-card="${dC.id}"]')&&!!document.querySelector('[data-card="${dH.id}"]')`, 15000);
  if (!(await T.has(`.line [id="tl:${A.l.id}"]`))) { await T.click('#barmenu'); await T.click(`[data-bar="tl:${A.l.id}"]`); await T.ev('(document.body.click(),true)'); }
  await T.ev(`(document.getElementById('tl:${A.l.id}').click(),true)`);
  await T.click(`[data-tag="${a1.id}"]`);
  await T.ev('(document.body.click(),true)');
  await sleep(200);
  check(G, 'the filtered side menu shows the tagged rows and not the hidden one', await T.has(`.mrow[data-open="${dC.id}"]`) && await T.has(`.mrow[data-open="${dA.id}"]`) && !(await T.has(`.mrow[data-open="${dH.id}"]`)));
  await T.ev(`(()=>{const src=document.querySelector('.mrow[data-open="${dC.id}"]'),dst=document.querySelector('.mrow[data-open="${dA.id}"]');const dt=new DataTransfer();const r=dst.getBoundingClientRect();
    const fire=(el,type,y)=>el.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:dt,clientX:r.left+10,clientY:y}));
    fire(src,'dragstart',0);fire(dst,'dragover',r.top+1);fire(dst,'drop',r.top+1);fire(src,'dragend',0);return true})()`);
  const dk = await until(async () => { const [x, y, h] = [await item(dA.id), await item(dC.id), await item(dH.id)]; return y.sort_key < x.sort_key && [y.sort_key, x.sort_key, h.sort_key]; });
  // its place, not its number: a quadrant whose keys are too close is renumbered on a drop (C.renumber), and other cards of the run sit in this quadrant
  check(G, 'a drag in the filtered side menu: the card moves, the hidden card keeps its place', !!dk && dk[0] < dk[1] && dk[1] < dk[2], JSON.stringify(dk));
  await T.ev('(document.getElementById("clear").click(),true)');

  // screens: the default row, an open tag list menu, the + menu and the Mine picker at both widths, no sideways scroll, no console errors
  await T.click('#barmenu'); await T.click('[data-bardefault]'); await T.ev('(document.body.click(),true)');
  const errs = T.errors.length;
  for (const [w, h] of [[1440, 900], [390, 844]]) {
    await T.size(w, h); await sleep(400);
    await T.shot(`filters-default-${w}x${h}`);
    check(G, `${w} wide: no sideways scroll`, await T.ev('document.documentElement.scrollWidth<=innerWidth'));
    const inside = `(()=>{const r=document.getElementById('pop').getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth})()`;
    if (!(await T.has(`.line [id="tl:${A.l.id}"]`))) { await T.click('#barmenu'); await T.click(`[data-bar="tl:${A.l.id}"]`); await T.ev('(document.body.click(),true)'); }
    await T.ev(`(document.getElementById('tl:${A.l.id}').click(),true)`); await sleep(200); await T.shot(`filters-list-menu-${w}x${h}`);
    check(G, `${w} wide: the tag list menu stays inside the window`, await T.ev(inside));
    await T.ev('(document.body.click(),true)');
    await T.click('#barmenu'); await sleep(200); await T.shot(`filters-plus-menu-${w}x${h}`);
    check(G, `${w} wide: the + menu stays inside the window`, await T.ev(inside));
    await T.click('[data-minepick]'); await sleep(200); await T.shot(`filters-mine-picker-${w}x${h}`);
    check(G, `${w} wide: the Mine picker stays inside the window`, await T.ev(`document.querySelector('#pop .f-h')?.textContent.includes('Which tags')`) && await T.ev(inside));
    await T.ev('(document.body.click(),true)');
    await T.click('#barmenu'); await T.click('[data-bardefault]'); await T.ev('(document.body.click(),true)');
  }
  // HomeOS #26 follow-up (Maksym 2026-12-20, "the Lists filter is not remembered"): the selection is the top-level key filterLists, it survives a
  // reload, and a write of another filter (another device, another tab) leaves it alone. cleanup() puts both keys back.
  const prefRow = async () => ((await MK.rest('GET', 'preferences?select=prefs&profile_id=eq.' + MK.uid + '&app=eq.tasksdashboard')).json || [])[0]?.prefs || {};
  await pick(T, 'all');
  await T.click('#lists'); await T.wait('!!document.querySelector("[data-flist=\\"' + ST.id + '\\"]")', 6000);
  if (await T.ev('document.querySelector("[data-flist=\\"' + ST.id + '\\"]").getAttribute("aria-pressed")!=="true"')) await T.click('[data-flist="' + ST.id + '"]');
  await T.ev('(document.body.click(),true)');
  const saved = await until(async () => { const r = await prefRow(); return Array.isArray(r.filterLists) && r.filterLists.includes(ST.id) ? r : null; }, 8000);
  check(G, 'Lists filter: the selection is saved as its own key filterLists, not inside filters', !!saved && !(saved.filters && 'lists' in saved.filters), JSON.stringify(saved ? { fl: saved.filterLists, f: saved.filters } : null).slice(0, 160));
  await mergeKeys(MK, { filters: Object.assign({}, (saved || {}).filters, { mine: false, due: 'any' }) });
  const flKept = await prefRow();
  check(G, 'Lists filter: a write of the other filters (another device) leaves filterLists alone', Array.isArray(flKept.filterLists) && flKept.filterLists.includes(ST.id), JSON.stringify(flKept.filterLists));
  await T.reload(); await T.ready();
  check(G, 'Lists filter: after a reload the button still names the chosen list', await T.ev('(()=>{const b=document.getElementById("lists");return !!b&&!/^Lists$/.test(b.textContent.trim())})()'), await T.ev('(document.getElementById("lists")||{}).textContent||""'));
  check(G, 'no console errors on these screens', T.errors.length === errs, T.errors.slice(errs).join(' / '));
  await T.close();
}

async function gLinks() {
  const G = 'links';
  const T = await tab(B, await ctx(B));
  await T.theme('light');
  check(G, 'opens signed in', await open(T, await grantFor('maksym')));
  const ready = await MK.rest('POST', 'rpc/unlink_items', { p_from: ST.id, p_to: ST.id, p_kind: 'parent' });
  if (!ready.ok && ready.status === 404) { skip(G, 'task links', 'rpc/unlink_items is missing: db/018 is not applied'); await T.close(); return; }
  const day = n => { const d = new Date(Date.now() + n * 864e5); d.setHours(12, 0, 0, 0); return d.toISOString(); };
  const par = await mkItem('links parent', { quadrant: 'A', start_at: day(0), due_at: day(9) });
  const k1 = await mkItem('links child one', { quadrant: 'A', start_at: day(0), due_at: day(3) });
  const k2 = await mkItem('links child two', { quadrant: 'B', start_at: day(2), due_at: day(6) });
  const k3 = await mkItem('links child three', { quadrant: 'A', start_at: day(4), due_at: day(8) });
  const L = (f, t, k) => MK.rest('POST', 'rpc/link_items', { p_from: f, p_to: t, p_kind: k });
  const rs = [await L(k2.id, k1.id, 'depends_on'), await L(k3.id, k2.id, 'depends_on'), await L(k3.id, par.id, 'parent'), await L(k2.id, par.id, 'parent')];
  check(G, 'rpc/link_items: two predecessors and two parents', rs.every(r => r.ok), rs.map(r => r.ok ? 'ok' : r.err.message).join(', '));
  const loop = await L(k1.id, k3.id, 'depends_on');
  check(G, 'rpc/link_items refuses a loop (22023, no titles in the text)', !loop.ok && /loop/.test(loop.err.message) && !loop.err.message.includes(RUN), loop.ok ? 'ok' : loop.err.message);
  await T.reload(); await T.ready(); await pick(T, ST.id);
  await T.wait(`!!document.querySelector('[data-card="${par.id}"]')`, 10000);
  // the task window: + Subtask by search, + Subtask by Create, a loop left out, Start and Priority
  await T.click(`[data-card="${par.id}"]`);
  check(G, 'the task window has Start and the Links block, no Priority (priority by position)', await T.wait('!!document.querySelector("dialog[open] #fsd")&&!document.querySelector("dialog[open] #fp")&&!!document.querySelector("dialog[open] #lk")', 5000));
  check(G, 'the window lists the stored subtasks (two), each with the subtask colour and glyph, and one row of add buttons: + Predecessor, + Next, + Subtask, + Parent', await T.ev(`(()=>{const c=[...document.querySelectorAll('#lk .lk-chip.lk-child[data-role=child]')];const b=[...document.querySelectorAll('#lk .lk-adds [data-lk-add]')];return c.length===2&&c.every(x=>x.querySelector('.lk-g').textContent==='↓')&&b.map(x=>x.dataset.lkAdd).join()==='pred,next,child,parent'&&new Set(b.map(x=>Math.round(x.getBoundingClientRect().top))).size===1&&getComputedStyle(c[0]).borderTopColor!==getComputedStyle(document.querySelector('#lk .lk-adds')).borderTopColor})()`));
  await T.shot('ui-links-window-1440x900-light');
  await T.click('#lk [data-lk-add=child]');
  await T.insert('#lk-q', 'links child one');
  check(G, 'the search finds the task by title words', await T.wait(`(document.querySelector('#lk-opts li[data-i="0"]')||{}).textContent?.includes('links child one')`, 4000));
  await T.key('Enter');
  check(G, 'Enter picks it: a chip under Subtasks, the box closed', await T.wait(`!!document.querySelector('#lk [data-lk-del="child|${k1.id}"]')&&!document.getElementById('lk-q')`, 3000));
  await T.click('#lk [data-lk-add=child]');
  await T.insert('#lk-q', `${RUN} links child new`);
  await T.wait('!!document.querySelector("#lk-opts li.create")', 3000);
  await T.click('#lk-opts li.create');
  check(G, 'Create adds a new subtask chip', await T.wait('!!document.querySelector("#lk .lk-chip.new")', 3000));
  await T.click('#lk [data-lk-add=parent]');
  await T.insert('#lk-q', 'links child');
  check(G, 'the parent search leaves out the subtasks (each would make a loop)', await T.wait('document.querySelectorAll("#lk-opts li[data-i]").length===0', 3000));
  await T.key('Escape');
  check(G, 'Escape closes the search box and keeps the window', await T.wait('!document.getElementById("lk-q")&&!!document.querySelector("dialog[open] #lk")', 3000));
  // tags round (1): Links shows the chips only (no "Waiting for" note, no "N subtasks still open" line)
  check(G, 'Links: chips only, no "Waiting for" note and no "subtasks still open" line (tags round)', await T.ev(`(()=>{const k=document.querySelector('dialog[open] #lk');return !!k&&!k.querySelector('.lk-wait,.lk-open')&&!/still open|Waiting for/i.test(k.textContent)&&k.querySelectorAll('.lk-chip').length>=2})()`));
  for (const [w, h] of [[1440, 900], [390, 844]]) { await T.size(w, h); await sleep(400); await T.shot(`links-window-maksym-${w}x${h}-light`); }
  await T.size(1440, 900);
  await T.ev(`(()=>{const e=document.getElementById('fsd');e.value='${day(1).slice(0, 10)}T09:00';e.dispatchEvent(new Event('input'));return true})()`);
  await T.click('dialog[open] #fs');
  await afterSave(T);
  const kids = await until(async () => { const r = await MK.rest('GET', `item_links?select=from_item&kind=eq.parent&removed_at=is.null&to_item=eq.${par.id}`); return r.ok && r.json.length === 4 ? r.json : null; });
  check(G, 'Save sends the links: four subtasks stored (two old, the picked one, the created one)', !!kids, kids ? '' : 'not 4');
  const nk = await until(async () => { const r = await MK.rest('GET', `items?select=id,quadrant,list_id&title=eq.${encodeURIComponent(RUN + ' links child new')}`); return r.ok && r.json.length ? r.json[0] : null; });
  check(G, 'the created subtask is in the same list and quadrant as its parent', !!nk && nk.list_id === ST.id && nk.quadrant === 'A');
  const ps = await item(par.id);
  check(G, 'Start is saved (start_at)', !!ps.start_at && new Date(ps.start_at).getDate() === new Date(day(1)).getDate(), ps.start_at);
  // tags round (1): child two waits for child one (open): its predecessor chip is .waiting with the title "Not done yet: this task
  // waits for it"; its parent chip is not
  await closeDialogs(T); await T.wait(`!!document.querySelector('[data-card="${k2.id}"]')`, 8000); await T.click(`[data-card="${k2.id}"]`);
  await T.wait('!!document.querySelector("dialog[open] #lk .lk-chip")', 5000);
  check(G, 'Links: an open predecessor\'s chip is amber (.waiting) with the title "Not done yet: this task waits for it"; the parent chip is not; no note (tags round)', await T.ev(`(()=>{const k=document.querySelector('dialog[open] #lk'),w=[...k.querySelectorAll('.lk-chip.waiting')];return w.length===1&&w[0].classList.contains('lk-pred')&&w[0].title==='Not done yet: this task waits for it'&&!k.querySelector('.lk-chip.lk-parent.waiting')&&!!k.querySelector('.lk-chip.lk-parent')&&!k.querySelector('.lk-wait,.lk-open')&&getComputedStyle(w[0]).borderTopStyle==='dashed'})()`));
  await T.ev('(document.querySelector("dialog[open] #lk")?.scrollIntoView({block:"center"}),true)'); await sleep(300); await T.shot('links-chips-1440x900-light');
  await closeDialogs(T);
  // the board: badges, then Group by parent
  // the badges need Waiting for and Subtask progress on and Tasks Grouping off, whatever the account stored (cleanup puts the preferences back);
  // set without a click, so the grouping confirm does not open
  await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.querySelector("dialog[open] #cl-save")', 4000);
  await T.ev("(()=>{const d=document.querySelector('dialog[open]');d.querySelector('[data-cl=waiting]').checked=true;d.querySelector('[data-cl=progress]').checked=true;d.querySelector('[data-cl=group]').checked=false;d.querySelector('#cl-save').click();return true})()");
  await T.wait(`!!document.querySelector('[data-card="${par.id}"] .tb.pg')`, 8000);
  check(G, 'badges: no P badge and the progress 0/4 on the parent, "Waiting for 1" on a task with an open predecessor', await T.ev(`(()=>{const p=document.querySelector('[data-card="${par.id}"]');const w=document.querySelector('[data-card="${k2.id}"] .tb.wt');return !p.querySelector('.tb.pr')&&p.querySelector('.tb.pg').textContent==='0/4'&&!!w&&w.querySelector('.wl').textContent.trim()==='Waiting for'&&w.textContent.endsWith('1')})()`));
  await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.querySelector("[data-cl=group]")', 4000);
  check(G, 'Card layout lists the three link switches (no Priority), grouping off by default', await T.ev(`['group','waiting','progress'].every(k=>!!document.querySelector('[data-cl='+k+']'))&&!document.querySelector('[data-cl=priority]')`) && core.CARD_LAYOUT_DEFAULTS.group === false); // the default, not the account's stored choice
  // Tasks Grouping (2026-10-29): the switch has the new name; a tick asks first, Cancel puts it back, Apply keeps it
  check(G, 'Card layout names the switch Tasks Grouping', await T.ev("document.querySelector('[data-cl=group]').closest('label').textContent.trim()==='Tasks Grouping'"));
  const g0 = await T.ev("document.querySelector('[data-cl=group]').checked");
  await T.click('[data-cl=group]');
  check(G, 'ticking or unticking Tasks Grouping opens a confirm that says the stored order changes on drags, with no way back', await T.wait('!!document.getElementById("grp-ok")', 3000) &&
    await T.ev(`/no automatic way back/.test(document.querySelector(".grp-ask").textContent)&&/Turn ${g0 ? 'off' : 'on'} Tasks Grouping/.test(document.querySelector(".grp-ask strong").textContent)`));
  for (const [w, h] of [[1440, 900], [390, 844]]) for (const theme of ['light', 'dark']) { await T.size(w, h); await T.theme(theme); await T.ev(`(document.documentElement.dataset.theme='${theme}',true)`); await sleep(350); await T.shot(`ui-grouping-confirm-${w}x${h}-${theme}`); }
  await T.size(1440, 900); await T.theme('light'); await T.ev("(document.documentElement.dataset.theme='light',true)");
  await T.click('#grp-cancel');
  check(G, 'Cancel puts the switch back', await T.wait(`!document.getElementById("grp-ok")&&document.querySelector("[data-cl=group]").checked===${g0}`, 3000));
  await T.click('[data-cl=group]'); await T.wait('!!document.getElementById("grp-ok")', 3000); await T.click('#grp-ok');
  check(G, 'Apply keeps the change', await T.wait(`!document.getElementById("grp-ok")&&document.querySelector("[data-cl=group]").checked===${!g0}`, 3000));
  await T.ev(`(document.querySelector('[data-cl=group]').checked=true,true)`); await T.click('#cl-save');
  await T.wait(`!!document.querySelector('[data-card="${k1.id}"].lk-kid')`, 5000);
  check(G, 'Group by parent: the parent first, its subtasks indented after it in Do', await T.ev(`(()=>{const ids=[...document.querySelectorAll('[data-body=A] [data-card]')].map(c=>c.dataset.card);const i=ids.indexOf('${par.id}');return i>=0&&ids.indexOf('${k1.id}')>i&&ids.indexOf('${k3.id}')>i&&document.querySelector('[data-card="${k3.id}"]').classList.contains('lk-kid')})()`));
  check(G, 'a subtask in another quadrant sits under a faded copy of its parent (not a card)', await T.ev(`(()=>{const g=document.querySelector('[data-body=B] .lk-ghost[data-open="${par.id}"]');const c=document.querySelector('[data-body=B] [data-card="${k2.id}"]');return !!g&&!!c&&c.classList.contains('lk-kid')&&!g.hasAttribute('data-card')&&(g.compareDocumentPosition(c)&4)>0})()`));
  // priority by position (2026-10-29): with grouping on, a drop lands where the board shows it and a parent takes its subtasks
  const gx = await mkItem('links drag x', { quadrant: 'A' });
  await T.ev('dispatchEvent(new Event("focus")),true'); await T.wait(`!!document.querySelector('[data-body=A] [data-card="${gx.id}"]')`, 8000);
  const drop = (src, dst, low) => T.ev(`(()=>{const a=document.querySelector('[data-card="'+${JSON.stringify(src)}+'"]'),b=document.querySelector('[data-card="'+${JSON.stringify(dst)}+'"]');const dt=new DataTransfer();const r=b.getBoundingClientRect();const y=${low ? 'r.bottom-3' : 'r.top+3'};
    const fire=(el,type)=>el.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:dt,clientX:r.left+20,clientY:y}));fire(a,'dragstart');fire(b,'dragover');fire(b,'drop');fire(a,'dragend');return true})()`);
  const keysOf = async ids => Object.fromEntries((await MK.rest('GET', 'items?select=id,sort_key&id=in.(' + ids.join(',') + ')')).json.map(r => [r.id, r.sort_key]));
  await drop(par.id, gx.id, true);
  const kp = await until(async () => { const k = await keysOf([par.id, k1.id, k3.id, gx.id]); return k[par.id] > k[gx.id] && k; });
  check(G, 'grouped drag: the parent dropped below a task moves there and its subtasks follow it (keys after it)', !!kp && kp[k1.id] > kp[par.id] && kp[k3.id] > kp[par.id], JSON.stringify(kp));
  await drop(gx.id, par.id, true);
  const kx = await until(async () => { const k = await keysOf([par.id, k1.id, k3.id, gx.id]); return k[gx.id] > k[par.id] && k; });
  check(G, 'grouped drag: a task dropped on a parent\'s lower half lands after its whole subtree, where the board shows it', !!kx && kx[gx.id] > kx[k1.id] && kx[gx.id] > kx[k3.id] &&
    await T.wait(`(()=>{const ids=[...document.querySelectorAll('[data-body=A] [data-card]')].map(c=>c.dataset.card);return ids.indexOf('${gx.id}')>ids.indexOf('${k1.id}')&&ids.indexOf('${gx.id}')>ids.indexOf('${k3.id}')})()`, 4000), JSON.stringify(kx));
  // the task deck (edit-nav plan, 2026-10-29): the band left / right of the window (between its top and bottom edge) switches task,
  // the bands above and below close it, a side with no neighbour closes; one modal for the whole session, no ‹ › buttons; unsaved
  // changes ask first (zones, bands, Esc); Alt+arrows; on a phone the edge tabs and a swipe on the header. Standard (default) first, then Coverflow
  const shown = async () => T.ev(`[...document.querySelectorAll('[data-body=A] [data-card]')].map(c=>c.dataset.card)`);
  const titleOf = id => T.ev(`document.querySelector('[data-card="${id}"]').getAttribute('aria-label')`);
  const openTitle = () => T.ev(`(document.querySelector('dialog[open] #ft')||{}).textContent||''`);
  const isOpen = async id => T.wait(`(document.querySelector('dialog[open] #ft')||{}).textContent===${JSON.stringify(await titleOf(id))}`, 4000);
  const zoneAt = z => T.ev(`(()=>{const r=document.querySelector('dialog[open] [data-zone=${z}]').getBoundingClientRect();return [Math.round(r.left+r.width/2),Math.round(r.top+r.height/2)]})()`);
  const press = async z => { const [x, y] = await zoneAt(z); await T.mouse(x, y); };
  const closed = () => T.wait('!document.querySelector("dialog[open]")', 3000);
  // the band above closes as the band below does, with no changes (Anastasiia, 2026-11-07: a click just above the window left it
  // open). On a short and a long card, the click 6 px above the card's top edge; the detail says what the point hits
  let longT = null;
  const topAt = () => T.ev(`(()=>{const d=document.querySelector('dialog[open]'),z=d.querySelector('[data-zone=top]').getBoundingClientRect(),c=d.querySelector('.tk-card').getBoundingClientRect();const at=(x,y)=>{const e=document.elementFromPoint(x,y);return e?(e.tagName+'.'+String(e.className||'').split(' ')[0]+(e.dataset&&e.dataset.zone?'['+e.dataset.zone+']':'')):null};const cx=Math.round(c.left+c.width/2),y=Math.max(1,Math.round(c.top-6));return {vh:innerHeight,zone:[Math.round(z.top),Math.round(z.bottom)],card:[Math.round(c.top),Math.round(c.bottom)],hit:at(cx,y),mid:at(cx,Math.round(z.top+z.height/2)),corner:at(Math.round(c.left+4),y),x:cx,y}})()`);
  const topBandCloses = async (mode, short) => {
    if (!longT) {
      longT = await mkItem('deck long', { quadrant: 'A', sort_key: 8000000, body_md: Array.from({ length: 80 }, (_, i) => 'Line ' + i + ' of a long description.').join('\n\n') });
      await T.ev('dispatchEvent(new Event("focus")),true'); await T.wait(`!!document.querySelector('[data-body=A] [data-card="${longT.id}"]')`, 8000);
    }
    for (const [w, h] of [[1440, 900], [1280, 720], [390, 844]]) {
      await T.size(w, h); await sleep(400);
      for (const [name, id] of [['short', short], ['long', longT.id]]) {
        await closeDialogs(T); await sleep(200);
        await T.click(`[data-card="${id}"]`); await T.wait('!!document.querySelector("dialog.tk-deck[open] #ft")', 5000); await sleep(450);
        const p = await topAt(); await T.mouse(p.x, p.y);
        const ok = await closed();
        if (!ok) p.ask = await T.ev('!!document.querySelector("dialog[open] .tk-ask")');
        check(G, `${mode} at ${w}x${h}, ${name} card: the band above is at least 68 px and a click just above the window closes it (no changes)`, ok && p.zone[1] - p.zone[0] >= 68 && p.card[0] - p.zone[1] >= -1, JSON.stringify(p));
      }
    }
    await closeDialogs(T); await T.size(1440, 900); await sleep(400);
  };
  // the run starts in Standard whatever Maksym chose (cleanup puts his preferences back): Card layout → Moving between tasks
  await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.querySelector("dialog[open] input[name=s-switch]")', 5000);
  await T.click('dialog[open] input[name=s-switch][value=standard]'); await T.click('#cl-save'); await T.wait('!document.querySelector("dialog[open]")', 3000); await sleep(300);
  let ids = await shown();
  await T.click(`[data-card="${ids[0]}"]`); await T.wait('!!document.querySelector("dialog.tk-deck[open] #ft")', 5000);
  // Standard is the default (prefs.taskSwitcher, Card layout): each side with a neighbour is a shadow over its whole zone, from
  // the card's edge (under its rounded edge) to the screen edge, darkest at the card, a big arrow near the card; no copies, no dots
  check(G, 'window at 1440 (Standard, the default): the next side is a shadow band beside the card with an arrow, the first card\'s left side is an empty close zone, "1 of n in A Do", no ‹ › buttons',
    await T.wait('!!document.querySelector("dialog[open] [data-zone=next][data-act=switch] .tk-g[data-nav=next]")', 3000) &&
    await T.ev(`(()=>{const d=document.querySelector('dialog[open]');return d.dataset.switcher==='standard'&&d.querySelector('[data-zone=prev]').dataset.act==='close'&&!d.querySelector('[data-zone=prev]').textContent.trim()&&!d.querySelector('.tk-nav')&&d.querySelector('#tk-pos').textContent==='1 of ${ids.length} in A Do'})()`),
    await T.text('dialog[open] #tk-pos'));
  await sleep(450); // the window's pop animation (scale) has ended
  const band = await T.ev(`(()=>{const d=document.querySelector('dialog[open]'),g=d.querySelector('.tk-g[data-nav=next]'),b=g.getBoundingClientRect(),c=d.querySelector('.tk-card').getBoundingClientRect(),v=g.querySelector('svg').getBoundingClientRect();return {left:Math.round(b.left-c.right),out:Math.round(b.right-c.right),dt:Math.round(b.top-c.top),db:Math.round(b.bottom-c.bottom),scr:Math.round(innerWidth-b.right),svg:Math.round(v.width),ax:Math.round(v.left+v.width/2-c.right),bg:/gradient/.test(getComputedStyle(g).backgroundImage),tl:(()=>{const k=d.querySelector('.tk-card'),p=document.createElement('i');p.style.color='var(--c)';k.append(p);const col=getComputedStyle(p).color;p.remove();return d.dataset.q==='A'&&getComputedStyle(k).backgroundImage.includes(col)})(),label:g.getAttribute('aria-label'),keys:g.getAttribute('aria-keyshortcuts'),pv:[...d.querySelectorAll('.tk-pv')].every(p=>p.hidden),dots:d.querySelector('.tk-dots').hidden}})()`);
  check(G, 'Standard: the shadow starts under the card\'s edge and reaches the screen edge, as tall as the card, a 40 px arrow near the card; aria-label "Next task: …", arrow shortcuts; no copies, no dots; the card\'s top line in the quadrant colour',
    band.left < 0 && Math.abs(band.scr) <= 1 && Math.abs(band.dt) <= 1 && Math.abs(band.db) <= 1 && band.svg === 40 && band.ax >= 30 && band.ax <= 80 && band.bg && band.tl &&
    /^Next task: /.test(band.label) && band.keys === 'ArrowRight Alt+ArrowRight Alt+PageDown' && band.pv && band.dots, JSON.stringify(band));
  await T.hover(720, 450); await sleep(400); await T.shot('std-1440x900-light'); await T.shot('ui-nav-1440x900-light');
  await T.theme('dark'); await T.ev("(document.documentElement.dataset.theme='dark',true)"); await sleep(350); await T.shot('std-1440x900-dark');
  await T.theme('light'); await T.ev("(document.documentElement.dataset.theme='light',true)"); await sleep(250);
  // a sampler for every frame: the same dialog node, never a frame without the modal, no close event while switching
  await T.ev(`(()=>{const d0=document.querySelector('dialog[open]');window.__nav={gaps:0,other:0,closes:0,frames:0,card:d0.querySelector('.tk-card'),turns:0};d0.addEventListener('close',()=>__nav.closes++);const f=()=>{const d=document.querySelector('dialog[open]');__nav.frames++;if(!d)__nav.gaps++;else if(d!==d0)__nav.other++;if(document.getAnimations().some(a=>a.id==='deck-move'))__nav.turns++;if(!__nav.stop)requestAnimationFrame(f)};requestAnimationFrame(f);return true})()`);
  // the pointer far out in the zone (not on the band): the whole zone is the hit area, the band darkens and its arrow nudges outward
  const [hx, hy] = await zoneAt('next'); await T.hover(hx, hy); await sleep(350); await T.shot('std-hover-next-1440x900-light'); await T.shot('ui-nav-hover-next-1440x900-light');
  check(G, 'Standard: hovering anywhere in the right zone darkens the band and moves its arrow outward', await T.ev(`(()=>{const g=document.querySelector('dialog[open] .tk-g[data-nav=next]');const m=new DOMMatrix(getComputedStyle(g.querySelector('svg')).transform);return +getComputedStyle(g,'::after').opacity>0.9&&m.m41>=3})()`));
  await press('next');
  check(G, 'a click in the zone right of the window opens the next card of the quadrant (shown order), "2 of n"', await isOpen(ids[1]) && await T.text('dialog[open] #tk-pos') === `2 of ${ids.length} in A Do`, await openTitle());
  await T.key('ArrowLeft', 1);
  check(G, 'Alt+← goes back', await isOpen(ids[0]), await openTitle());
  await T.ev("(document.querySelector('dialog[open] .tk-h').focus(),true)"); await T.key('ArrowRight');
  check(G, 'a plain → (focus outside the fields) goes on', await isOpen(ids[1]), await openTitle());
  await T.ev("(document.querySelector('dialog[open] #ft').focus(),true)"); await T.key('ArrowLeft'); await sleep(400);
  check(G, 'a plain ← while typing in the title moves the caret, not the window', await isOpen(ids[1]), await openTitle());
  await T.key('ArrowLeft', 1); await isOpen(ids[0]);
  await T.key('PageDown', 1);
  check(G, 'Alt+PageDown goes on', await isOpen(ids[1]), await openTitle());
  await press('prev'); await isOpen(ids[0]);
  const nav = await T.ev('(()=>{__nav.stop=true;const c=document.querySelector("dialog[open] .tk-card");return {gaps:__nav.gaps,other:__nav.other,closes:__nav.closes,frames:__nav.frames,turns:__nav.turns,sameCard:c===__nav.card}})()');
  check(G, 'switching keeps one modal: the same dialog node and card, no frame without it, no close event; Standard never turns the row', nav.gaps === 0 && nav.other === 0 && nav.closes === 0 && nav.frames > 10 && nav.sameCard && nav.turns === 0, JSON.stringify(nav));
  await T.ev("(document.querySelector('dialog[open] #fread')?.click(),true)");
  const fn = await T.ev(`(()=>{const r=document.querySelector('dialog[open] #fn').getBoundingClientRect();return [Math.round(r.left+20),Math.round(r.top+r.height/2)]})()`);
  await T.mouse(fn[0], fn[1], hx, hy); await sleep(400);
  check(G, 'a text selection dragged from the description into the right zone does not switch', await openTitle() === await titleOf(ids[0]), await openTitle());
  await T.ev("(()=>{const f=document.querySelector('dialog[open] #fn');f.textContent=f.textContent+' unsaved';return true})()");
  await press('top');
  check(G, 'unsaved changes: the band above asks first (Save and close, Discard and close, Stay)', await T.wait('!!document.querySelector("dialog[open] .tk-ask [data-ask=discard]")', 3000) &&
    await T.ev('[...document.querySelectorAll("dialog[open] .tk-ask [data-ask]")].map(b=>b.dataset.ask+":"+b.textContent).join()==="save:Save and close,discard:Discard and close,stay:Stay"'));
  await sleep(200); await T.shot('ui-nav-ask-close-1440x900-light');
  check(G, 'unsaved changes: the question is in view and on top (its middle is not covered by the button row), focus on its first button', await T.ev(`(()=>{const b=document.querySelector('dialog[open] .tk-ask'),r=b.getBoundingClientRect(),c=document.querySelector('dialog[open] .tk-card').getBoundingClientRect();const el=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return r.top>=c.top&&r.bottom<=c.bottom+1&&!!el&&b.contains(el)&&b.contains(document.activeElement)})()`));
  await T.click('dialog[open] .tk-ask [data-ask=stay]');
  await T.key('Escape');
  check(G, 'unsaved changes: Esc asks too, Stay keeps the window', await T.wait('!!document.querySelector("dialog[open] .tk-ask")', 3000) &&
    (await T.click('dialog[open] .tk-ask [data-ask=stay]'), await T.ev('!!document.querySelector("dialog[open]")&&!document.querySelector("dialog[open] .tk-ask")')));
  await press('next');
  check(G, 'unsaved changes: the zone right of it asks Save and go, Discard and go, Stay', await T.wait('!!document.querySelector("dialog[open] .tk-ask [data-ask=discard]")', 3000) &&
    await T.ev('[...document.querySelectorAll("dialog[open] .tk-ask [data-ask]")].map(b=>b.textContent).join()==="Save and go,Discard and go,Stay"'));
  await T.click('dialog[open] .tk-ask [data-ask=discard]');
  check(G, 'Discard and go opens the next card and saves nothing', await isOpen(ids[1]) &&
    !/unsaved/.test((await MK.rest('GET', 'items?select=body_md&id=eq.' + ids[0])).json[0].body_md || ''));
  await press('bottom');
  check(G, 'a click in the band below the window closes it', await closed());
  await topBandCloses('Standard', ids[1]);
  // the carousel follows the data (2026-11-07): a neighbour closed elsewhere (REST, as another person would) while the window is open
  // is no longer the next target or label; a click right of the window opens the one after it. The task is opened again after
  ids = await shown();
  if (ids.length >= 3) {
    await closeDialogs(T); await sleep(200);
    await T.click(`[data-card="${ids[0]}"]`); await isOpen(ids[0]); await sleep(300);
    const tt = Object.fromEntries((await MK.rest('GET', 'items?select=id,title&id=in.(' + ids[1] + ',' + ids[2] + ')')).json.map(r => [r.id, r.title]));
    const nextIs = id => `(document.querySelector('dialog[open] .tk-g[data-nav=next]')?.getAttribute('aria-label')||'').endsWith(' '+${JSON.stringify(tt[id] || '?')})`;
    const before = await T.ev(nextIs(ids[1]));
    await MK.rest('PATCH', 'items?id=eq.' + ids[1], { status: 'done' });
    await T.ev('dispatchEvent(new Event("focus")),true');
    const skipped = await T.wait(nextIs(ids[2]), 10000);
    check(G, 'a neighbour closed elsewhere while the window is open is no longer the next target (the neighbours are computed again)', before && skipped, await T.ev(`document.querySelector('dialog[open] .tk-g[data-nav=next]')?.getAttribute('aria-label')||''`));
    await press('next');
    check(G, 'a click right of the window then opens the task after the closed one', await isOpen(ids[2]), await openTitle());
    await closeDialogs(T); await sleep(200);
    await MK.rest('PATCH', 'items?id=eq.' + ids[1], { status: 'open' });
    await T.ev('dispatchEvent(new Event("focus")),true'); await T.wait(`!!document.querySelector('[data-body=A] [data-card="${ids[1]}"]')`, 8000);
  } else skip(G, 'a neighbour closed elsewhere is skipped', 'fewer than 3 tasks in A');
  // to the end of the board by Alt+→ (the window moves A Do → B Plan → C Delegate → D Eliminate): on the way, the last task of one
  // quadrant leads to the first task of the next non-empty one; at the very end the right side is a close zone
  ids = await shown(); await sleep(300);
  await T.click(`[data-card="${ids[0]}"]`); await T.wait('!!document.querySelector("dialog[open] #ft")', 5000);
  const where = () => T.ev('(document.querySelector("dialog[open] #tk-pos")?.textContent||"")');
  let crossed = null;
  for (let i = 0; i < 40 && await T.ev('document.querySelector("dialog[open] [data-zone=next]")?.dataset.act==="switch"'); i++) {
    const a = await where(); await T.key('ArrowRight', 1); await sleep(250); const b = await where();
    if (!crossed && /^(\d+) of \1 in A /.test(a) && / in [BCD] /.test(b)) crossed = [a, b];
  }
  const qs = await T.ev('[..."BCD"].filter(q=>document.querySelector("[data-body="+q+"] [data-card]"))');
  check(G, 'across quadrants: after the last task in A Do, Alt+→ opens the first task of the next non-empty quadrant ("1 of n in B Plan")', !qs.length || (!!crossed && /^1 of \d+ in [BCD] /.test(crossed[1])), JSON.stringify(crossed) + ' ' + qs.join(''));
  check(G, 'the last task of the board: its right side is an empty close zone with no band, a click there closes', await T.ev('!document.querySelector("dialog[open] [data-zone=next]").textContent.trim()&&!document.querySelector("dialog[open] .tk-g[data-nav=next]")') &&
    (await press('next'), await closed()), await T.ev('JSON.stringify([document.querySelector("dialog[open] #tk-pos")?.textContent,document.querySelector("dialog[open] [data-zone=next]")?.textContent,!!document.querySelector("dialog[open]")])') + ' ' + ids.length);
  await T.size(390, 844); await sleep(500);
  await T.click(`[data-card="${ids[0]}"]`); await T.wait('!!document.querySelector("dialog[open] #ft")', 5000); await sleep(400);
  check(G, 'window at 390: the next card is an edge tab at the screen edge (24 px wide, 44 px or taller, the band\'s ink and arrow), it moves on', await T.ev(`(()=>{const g=document.querySelector('dialog[open] .tk-g[data-nav=next]'),r=g.getBoundingClientRect();return r.width<=30&&r.height>=44&&r.right>=innerWidth-1&&!!g.querySelector('svg')&&g.querySelector('svg').getBoundingClientRect().width>8})()`) &&
    (await T.click('dialog[open] .tk-g[data-nav=next]'), await isOpen(ids[1])));
  const hd = await T.ev(`(()=>{const r=document.querySelector('dialog[open] .tk-head').getBoundingClientRect();return [Math.round(r.left+40),Math.round(r.top+r.height/2)]})()`);
  await T.swipe(hd[0], hd[1], 140);
  check(G, 'window at 390: a swipe right on the header goes back', await isOpen(ids[0]), await openTitle());
  await sleep(300); await T.shot('std-390x844-light'); await T.shot('ui-nav-390x844-light');
  for (const theme of ['dark']) { await T.theme(theme); await T.ev(`(document.documentElement.dataset.theme='${theme}',true)`); await sleep(300); await T.shot(`ui-nav-390x844-${theme}`); await T.size(1440, 900); await sleep(500); await T.shot(`ui-nav-1440x900-${theme}`); await T.theme('light'); await T.ev("(document.documentElement.dataset.theme='light',true)"); }
  check(G, 'no ‹ › buttons anywhere in the window', await T.ev('!document.querySelector("dialog[open] .tk-nav")'));
  await T.size(1440, 900); await closeDialogs(T); await sleep(300);
  await T.click('[data-add="A"]'); await T.wait('!!document.querySelector("dialog[open] #ft")', 4000);
  await press('prev');
  check(G, 'a new task: a click beside the window closes it', await closed());
  // Coverflow (the other choice): Card layout → Moving between tasks, saved in prefs (taskSwitcher), read when a window opens
  const savedSwitcher = async v => !!(await until(async () => { const r = await MK.rest('GET', 'preferences?select=prefs&profile_id=eq.' + MK.uid + '&app=eq.tasksdashboard'); return r.ok && r.json[0] && (r.json[0].prefs.taskSwitcher || 'standard') === v; }, 8000));
  const pickSwitcher = async v => {
    await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.querySelector("dialog[open] input[name=s-switch]")', 5000);
    await T.click(`dialog[open] input[name=s-switch][value=${v}]`); await sleep(150);
    if (v === 'coverflow') await T.shot('settings-switcher-1440x900-light');
    await T.click('#cl-save'); await T.wait('!document.querySelector("dialog[open]")', 3000);
  };
  await T.click('#profile'); await T.click('[data-menu=cardlayout]');
  check(G, 'Card layout: "Moving between tasks" with Standard (chosen) and Coverflow carousel', await T.wait('!!document.querySelector("dialog[open] input[name=s-switch]")', 5000) &&
    await T.ev(`(()=>{const f=document.querySelector('dialog[open] .s-switch');return /Moving between tasks/.test(f.querySelector('legend').textContent)&&[...f.querySelectorAll('label')].map(l=>l.textContent.trim()).join()==='Standard,Coverflow carousel'&&f.querySelector('input[value=standard]').checked})()`));
  await closeDialogs(T); await sleep(200);
  await pickSwitcher('coverflow');
  check(G, 'Card layout: Coverflow carousel is saved to the preferences row (taskSwitcher)', await savedSwitcher('coverflow'));
  ids = await shown(); await sleep(300);
  await T.click(`[data-card="${ids[0]}"]`); await T.wait('!!document.querySelector("dialog.tk-deck[open] #ft")', 5000);
  check(G, 'Coverflow at 1440: the whole window of the next task is a read-only copy beside the card (inert, aria-hidden, no ids, same title), set aside by a transform; no previous copy at the first card; no band',
    await T.wait('document.querySelector("dialog[open]").dataset.switcher==="coverflow"', 3000) &&
    await T.ev(`(()=>{const d=document.querySelector('dialog[open]'),p=d.querySelector('.tk-pv[data-side=next]'),q=d.querySelector('.tk-pv[data-side=prev]');const want=document.querySelector('[data-card="${ids[1]}"]').getAttribute('aria-label');return !!p&&!p.hidden&&p.inert&&p.getAttribute('aria-hidden')==='true'&&!p.querySelector('[id]')&&!!p.querySelector('.tagbox')&&p.querySelector('.rt.one').textContent===want&&getComputedStyle(p).transform!=='none'&&q.hidden&&p.dataset.q==='A'&&getComputedStyle(d.querySelector('.tk-g[data-nav=next] .chev')).display==='none'})()`));
  const far = ids[Math.min(2, ids.length - 1)], farN = ids.indexOf(far) + 1;
  check(G, 'Coverflow: dots under the window, buttons "Go to task k of n: …", the current one aria-current, at most 9, below the card',
    await T.ev(`(()=>{const d=document.querySelector('dialog[open]'),b=[...d.querySelectorAll('.tk-dots .tk-dot')],c=d.querySelector('.tk-card').getBoundingClientRect(),r=d.querySelector('.tk-dots').getBoundingClientRect();return b.length===Math.min(9,${ids.length})&&b[0].getAttribute('aria-current')==='true'&&b.filter(x=>x.getAttribute('aria-current')==='true').length===1&&/^Go to task 1 of ${ids.length}: /.test(b[0].getAttribute('aria-label'))&&r.top>=c.bottom-1&&r.top<c.bottom+24})()`));
  await T.hover(720, 450); await sleep(450); await T.shot('coverflow-1440x900-light');
  await T.send('Animation.enable');
  await T.send('Animation.setPlaybackRate', { playbackRate: 0.02 });
  await press('next'); await sleep(300);
  const mid = await T.ev(`(()=>{const a=document.getAnimations().filter(x=>x.id==='deck-move');a.forEach(x=>{x.pause();x.currentTime=x.effect.getTiming().duration*0.35});return a.length})()`);
  await T.hover(720, 20); await sleep(150); await T.shot('coverflow-midswitch');
  await T.send('Animation.setPlaybackRate', { playbackRate: 1 });
  await T.ev(`(document.getAnimations().filter(x=>x.id==='deck-move').forEach(x=>x.finish()),true)`);
  check(G, 'Coverflow: a click right of the window turns the row (copy in, card out, previous copy away), then the next task is the window', mid >= 3 && await isOpen(ids[1]) && await T.ev('!document.querySelector("dialog[open].is-moving")'), String(mid));
  await T.key('ArrowLeft', 1); await isOpen(ids[0]); await sleep(400);
  const dxy = await T.ev(`(()=>{const r=document.querySelector('dialog[open] .tk-dot[data-dot="${far}"]').getBoundingClientRect();return [Math.round(r.left+r.width/2),Math.round(r.top+r.height/2)]})()`);
  await T.mouse(dxy[0], dxy[1]);
  check(G, 'Coverflow: a dot click goes to that task ("k of n"), its dot becomes the current one, the window stays open', await isOpen(far) && await T.text('dialog[open] #tk-pos') === `${farN} of ${ids.length} in A Do` &&
    await T.ev(`document.querySelector('dialog[open] .tk-dot[data-dot="${far}"]').getAttribute('aria-current')==='true'`), await openTitle());
  await closeDialogs(T); await sleep(300);
  await topBandCloses('Coverflow', ids[1]);
  // back to Standard (the default; cleanup puts the person's own prefs back as well)
  await pickSwitcher('standard');
  await T.click(`[data-card="${ids[0]}"]`); await T.wait('!!document.querySelector("dialog.tk-deck[open] #ft")', 5000);
  check(G, 'Card layout: back to Standard, saved, and the next window opens in Standard', await savedSwitcher('standard') && await T.ev('document.querySelector("dialog[open]").dataset.switcher==="standard"&&document.querySelector("dialog[open] .tk-dots").hidden'));
  await closeDialogs(T); await sleep(200);
  for (const theme of ['light', 'dark']) {
    await T.theme(theme);
    await T.ev(`(document.documentElement.dataset.theme='${theme}',true)`);
    for (const [w, h] of [[1440, 900], [390, 844]]) { await T.size(w, h); await sleep(500); await T.shot(`links-board-maksym-${w}x${h}-${theme}`); }
  }
  await T.size(390, 844); await sleep(300);
  check(G, 'no card is wider than itself at 390 px (grouped)', await T.ev(`[...document.querySelectorAll('[data-card],.lk-ghost')].every(c=>c.scrollWidth<=c.clientWidth+1)`));
  await T.size(1440, 900); await T.theme('light');
  // the Timeline
  await T.click('#profile'); await T.click('[data-menu=timeline]');
  check(G, 'Timeline: one row per task, the subtasks after their parent and indented', await T.wait(`!!document.querySelector('.tl-row[data-tl="${par.id}"]')`, 5000) &&
    await T.ev(`(()=>{const ids=[...document.querySelectorAll('.tl-row')].map(r=>r.dataset.tl);const i=ids.indexOf('${par.id}');const ind=id=>+getComputedStyle(document.querySelector('.tl-row[data-tl="'+id+'"] .tl-name')).getPropertyValue('--ind');return i>=0&&ids.indexOf('${k1.id}')>i&&ids.indexOf('${k2.id}')>i&&ind('${k1.id}')===ind('${par.id}')+1&&new Set(ids).size===ids.length})()`));
  check(G, 'Timeline: an arrow per predecessor link in view, the one that starts too early dashed red', await T.ev(`(()=>{const p=[...document.querySelectorAll('.tl-links > path')];return p.length>=2&&p.filter(x=>x.classList.contains('late')).length>=1})()`));
  check(G, 'Timeline: the parent has a span over its tree', await T.has(`.tl-row[data-tl="${par.id}"] .tl-sum`));
  for (const theme of ['light', 'dark']) {
    await T.theme(theme);
    await T.ev(`(document.documentElement.dataset.theme='${theme}',true)`);
    for (const [w, h] of [[1440, 900], [390, 844]]) { await T.size(w, h); await sleep(500); await T.shot(`links-timeline-maksym-${w}x${h}-${theme}`); }
  }
  await T.size(390, 844); await sleep(300);
  check(G, 'Timeline at 390 px: the page does not scroll sideways (the day track scrolls inside)', await T.ev('document.documentElement.scrollWidth<=innerWidth+1'));
  await T.size(1440, 900); await T.theme('light');
  await T.click(`[data-tlcol="${par.id}"]`);
  check(G, 'Timeline: the chevron folds the parent (its subtasks and their arrows go)', await T.wait(`!document.querySelector('.tl-row[data-tl="${k1.id}"]')&&document.querySelector('[data-tlcol="${par.id}"]').getAttribute('aria-expanded')==='false'`, 3000));
  await T.click(`[data-tlcol="${par.id}"]`);
  // 200 rows: one bulk insert in _selftest (soft-deleted by cleanup), 20 parents of 9 subtasks each
  const many = [...Array(200)].map((_, i) => ({ list_id: ST.id, category: 'task', title: `${RUN} links bulk ${i}`, quadrant: 'D', sort_key: 500000 + i, start_at: day(i % 9), due_at: day(i % 9 + 2) }));
  const bulk = await MK.rest('POST', 'items', many, { Prefer: 'return=representation' });
  if (bulk.ok) {
    const ids = bulk.json.map(r => r.id);
    for (let p = 0; p < 20; p++) for (let c = 1; c < 10; c++) await L(ids[p * 10 + c], ids[p * 10], 'parent');
    for (let p = 0; p < 20; p++) await L(ids[p * 10 + 2], ids[p * 10 + 1], 'depends_on');
    await T.reload(); await T.ready(); await pick(T, ST.id); await T.click('#profile'); await T.click('[data-menu=timeline]');
    await T.wait(`document.querySelectorAll('.tl-row').length>=200`, 10000);
    await T.click('#tl-today'); await sleep(300);
    const ms = await T.ev('window.tdTimelineMs||0'), n = await T.ev(`document.querySelectorAll('.tl-row').length`);
    timelineTimes.push({ rows: n, ms: Math.round(ms) });
    check(G, `Timeline: ${n} rows drawn in under 100 ms (render to bind, td:tl-render)`, n >= 200 && ms > 0 && ms < 100, Math.round(ms) + ' ms');
  } else skip(G, 'Timeline with 200 rows', 'bulk insert failed: ' + bulk.err.message);
  await T.click('[data-view=matrix]');
  // Card layout back to the person's own (prefs are put back in cleanup too)
  await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.querySelector("[data-cl=group]")', 4000);
  await T.ev(`(document.querySelector('[data-cl=group]').checked=false,true)`); await T.click('#cl-save');
  check(G, 'no console errors', !T.errors.length, T.errors.slice(0, 2).join(' / '));
  await T.close();
}

// round 3, A5-A7 (Maksym's page): a test tag list through the Tags window (create, a tag, rename, delete = archive, Archived tags
// read only with Restore); in the task window (P1) a closed group, the search, the chevron and its saved state, Alt+Up and drag on
// two test tag lists; Alt+arrows move a side-menu row into the next quadrant; a first share of a test list to Anastasiia joins her at
// once with a note, Maksym's open Share window drops her after her Leave. Everything is archived.
async function gUiTags(G, T) {
  const name = `${RUN} tags`;
  await T.click('#profile'); await T.click('[data-menu=tags]'); await T.wait('!!document.getElementById("tgl-new")', 5000);
  await T.insert('#tgl-new', name); await T.click('#tgl-add');
  const tl = await until(async () => (await MK.rest('GET', 'tag_lists?select=id,name,archived_at&name=eq.' + encodeURIComponent(name))).json[0]);
  if (tl) testTagLists.push(tl);
  check(G, 'Tags: Create list makes a tag list (create_tag_list) and shows its tray', !!tl && await T.wait(`!!document.querySelector('dialog[open] .tgl[data-tgl="${tl && tl.id}"]')`, 5000));
  if (!tl) return;
  await T.click(`[data-tl-addtag="${tl.id}"]`); await T.insert('dialog[open] .tgm-body input.tag-new', 'e2e-a');
  await T.ev('document.querySelector("dialog[open] .tgm-body input.tag-new").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})),true');
  const tag = await until(async () => (await MK.rest('GET', `tags?select=id,name&tag_list_id=eq.${tl.id}&deleted_at=is.null`)).json[0]);
  check(G, 'Tags: + in a tray adds a tag to that tag list', !!tag && await T.wait(`!!document.querySelector('dialog[open] .tgl[data-tgl="${tl.id}"] [data-tag-menu]')`, 5000));
  await T.click(`dialog[open] [data-tag-menu="${tag && tag.id}"]`);
  check(G, 'Tags: a tag opens its menu (Rename, Move to list, Count as Mine, Delete)', await T.wait('!!document.querySelector("dialog[open] .tgm-menu [data-m=mine]")', 3000) &&
    await T.ev('!!document.querySelector("dialog[open] .tgm-menu [data-m=rename]")&&!!document.querySelector("dialog[open] .tgm-menu [data-m=delete]")&&!!document.querySelector("dialog[open] .tgm-menu [data-m=move]")'));
  await T.shot('ui-tags-menu-maksym-1440x900');
  await T.ev('document.querySelector("dialog[open] .tgm-menu")?.remove(),true');
  // tags round (5): a double-click on a tag renames it in place (the single click's menu waits ~250 ms and does not open); Enter saves
  let tn = 'e2e-a';
  if (tag) {
    await T.ev(`(()=>{const b=document.querySelector('dialog[open] [data-tag-menu="${tag.id}"]'),o=d=>({bubbles:true,cancelable:true,detail:d});b.dispatchEvent(new MouseEvent('click',o(1)));b.dispatchEvent(new MouseEvent('click',o(2)));b.dispatchEvent(new MouseEvent('dblclick',o(2)));return true})()`);
    const inPlace = await T.wait('document.activeElement?.matches("dialog[open] .tgm-body input.tag-new")', 2000);
    await sleep(400);
    const noMenu = await T.ev('!document.querySelector("dialog[open] .tgm-menu")');
    await T.ev(`(()=>{const i=document.activeElement;i.value='e2e-r';i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));return true})()`);
    const renamed = await until(async () => (await MK.rest('GET', `tags?select=name&id=eq.${tag.id}`)).json[0]?.name === 'e2e-r');
    check(G, 'Tags: a double-click on a tag renames it in place (no menu after the clicks); Enter saves the new name', inPlace && noMenu && !!renamed && await T.wait(`document.querySelector('dialog[open] [data-tag-menu="${tag.id}"]')?.textContent==='e2e-r'`, 3000),
      JSON.stringify({ inPlace, noMenu, renamed: !!renamed }));
    if (renamed) tn = 'e2e-r';
  }
  await T.ev(`(()=>{const i=document.querySelector('dialog[open] [data-tgl-name="${tl.id}"]');i.value=${JSON.stringify(name + ' 2')};i.dispatchEvent(new Event('change'));return true})()`);
  check(G, 'Tags: renaming a tray renames the tag list', !!(await until(async () => (await MK.rest('GET', 'tag_lists?select=id&name=eq.' + encodeURIComponent(name + ' 2'))).json[0])));
  tl.name = name + ' 2';
  // a second test tag list, right after the first, for the moves in the task window (U3)
  await T.insert('#tgl-new', `${RUN} tags b`); await T.click('#tgl-add');
  const bl = await until(async () => (await MK.rest('GET', 'tag_lists?select=id,name,sort&name=eq.' + encodeURIComponent(`${RUN} tags b`))).json[0]);
  if (bl) testTagLists.push(bl);
  await closeDialogs(T);
  // round 3 P1 (U3, U6, U7): the task window. The test tag list is not used on the task: it starts closed as one row
  const it = await mkItem('tags header');
  await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(1200);
  const G1 = `dialog[open] .tgg[data-tgg="${tl.id}"]`, GB = `dialog[open] .tgg[data-tgg="${bl && bl.id}"]`;
  check(G, 'task window: the test task opens with the test tag list among its groups', await openCard(T, it.id, G1), await T.ev('document.querySelector("dialog[open]")?.className||"no dialog"'));
  check(G, 'task window: a tag list that is not a favourite starts closed: one row "name · 1" and a chevron, no chips (tags round)', await T.ev(`(()=>{const g=document.querySelector('${G1}');return !!g&&g.classList.contains('shut')&&!g.querySelector('.tagchip')&&g.querySelector('[data-tgg-open]').getAttribute('aria-expanded')==='false'&&/· 1$/.test(g.querySelector('.tgg-k').textContent)&&g.getBoundingClientRect().height<=48})()`));
  // tags round: only my favourites start open (prefs tagListFavs, restored after the run; Maksym's are Assignee and My tags)
  // (a row from before the tags round is migrated by the page on load and saved: read the stored row once it has tagListOrderV 2)
  const rp = async () => (await MK.rest('GET', 'preferences?select=prefs&profile_id=eq.' + MK.uid + '&app=eq.tasksdashboard')).json?.[0]?.prefs || null;
  const favs0 = core.prefsFromRow(await until(async () => { const p = await rp(); return p && p.tagListOrderV === core.TAG_LIST_ORDER_V ? p : null; }, 8000) || await rp()).tagListFavs;
  const grpState = await T.ev(`[...document.querySelectorAll('dialog[open] .tgg[data-tgg]')].map(g=>[g.dataset.tgg,!g.classList.contains('shut')])`);
  check(G, `task window: my ${favs0.length} favourite tag list(s) start open, every other list closed (tags round)`, grpState.length > 0 && grpState.every(([id, open]) => open === favs0.includes(id)) && favs0.some(id => grpState.some(g => g[0] === id)),
    grpState.map(g => (g[1] ? '+' : '-') + (favs0.includes(g[0]) ? '*' : '')).join(''));
  await T.insert('dialog[open] #tg-q', tn);
  check(G, 'task window: the search shows only matching chips, across groups, closed ones included (U6)', await T.wait(`(()=>{const c=[...document.querySelectorAll('dialog[open] .tagbox .tagchip')];return c.length>0&&c.every(b=>b.textContent.includes(${JSON.stringify(tn)}))&&!!document.querySelector('dialog[open] .tagchip[data-t="${tag && tag.id}"]')})()`, 3000));
  await T.shot('ui-task-search-maksym-1440x900');
  await T.key('Enter');
  check(G, 'task window: Enter in the search picks the first hit; the window stays open (U6)', await T.wait(`!!document.querySelector('dialog[open]')&&document.querySelector('dialog[open] .tagchip[data-t="${tag && tag.id}"]')?.getAttribute('aria-pressed')==='true'`, 3000));
  await T.key('Escape');
  check(G, 'task window: Escape clears the search, the window stays, the picked tag\'s list stays open (U6)', await T.wait(`!!document.querySelector('dialog[open]')&&document.querySelector('dialog[open] #tg-q').value===''&&!document.querySelector('${G1}').classList.contains('shut')&&document.querySelector('dialog[open] .tagchip[data-t="${tag && tag.id}"]')?.getAttribute('aria-pressed')==='true'`, 3000));
  await T.click(`${G1} [data-tgg-open]`);
  const closed = await T.ev(`document.querySelector('${G1}').classList.contains('shut')`);
  await T.click(`${G1} [data-tgg-open]`);
  await sleep(1500);
  const pc = (await MK.rest('GET', 'preferences?select=prefs&profile_id=eq.' + MK.uid + '&app=eq.tasksdashboard')).json?.[0]?.prefs || {};
  check(G, 'task window: the chevron closes and opens a list within the window only (no tagListsOpen saved, favourites unchanged) (tags round)', closed && await T.ev(`!document.querySelector('${G1}').classList.contains('shut')`) &&
    pc.tagListsOpen === undefined && canon(pc.tagListFavs || []) === canon(favs0), JSON.stringify({ closed, tagListsOpen: pc.tagListsOpen !== undefined, favs: (pc.tagListFavs || []).length }));
  // U3: Alt+Up on the second list's chevron puts it above the first (tag_lists.sort, the order of the Tags window); only those two change
  const sorts = async () => Object.fromEntries((await MK.rest('GET', 'tag_lists?select=id,sort&archived_at=is.null&owner_id=eq.' + MK.uid)).json.map(r => [r.id, r.sort]));
  const s0 = await sorts();
  if (bl) {
    await T.ev(`document.querySelector('${GB} [data-tgg-open]').focus()`); await T.key('ArrowUp', 1);
    const s1 = await until(async () => { const s = await sorts(); return s[bl.id] < s[tl.id] ? s : null; });
    // tags round: the move writes my one order (prefs tagListOrder) and tag_lists.sort of my own live lists in their relative place
    // in it (C.tagListOwnSorts); lists whose sort already followed that order keep it
    const ord = await until(async () => { const p = (await MK.rest('GET', 'preferences?select=prefs&profile_id=eq.' + MK.uid + '&app=eq.tasksdashboard')).json?.[0]?.prefs; const o = p && p.tagListOrder || []; return o.indexOf(bl.id) >= 0 && o.indexOf(bl.id) < o.indexOf(tl.id) ? o : null; });
    const s2 = s1 && await until(async () => { const s = await sorts(); const own = (ord || []).filter(id => s[id] !== undefined); return own.every((id, i) => !i || s[own[i - 1]] < s[id]) ? s : null; }, 5000);
    const same = !!s2;
    check(G, 'task window: Alt+Up moves my tag list up: my order (prefs tagListOrder) and tag_lists.sort of my own lists follow it (U3, tags round)', !!s1 && !!ord && same && await T.wait(`(()=>{const a=[...document.querySelectorAll('dialog[open] .tgg[data-tgg]')].map(g=>g.dataset.tgg);return a.indexOf('${bl.id}')===a.indexOf('${tl.id}')-1})()`, 3000),
      s1 ? `${s0[tl.id]},${s0[bl.id]} → ${s1[tl.id]},${s1[bl.id]}` : 'no change');
    await T.ev(`(()=>{const dt=new DataTransfer(),g=document.querySelector('${G1} [data-tgg-grip]'),t=document.querySelector('${GB}'),r=t.getBoundingClientRect(),o={bubbles:true,cancelable:true,dataTransfer:dt,clientX:r.left+20,clientY:r.top+2};g.dispatchEvent(new DragEvent('dragstart',o));t.dispatchEvent(new DragEvent('dragover',o));t.dispatchEvent(new DragEvent('drop',o));g.dispatchEvent(new DragEvent('dragend',o));return true})()`);
    check(G, 'task window: dragging a list by its grip onto another moves it back above (U3)', !!(await until(async () => { const s = await sorts(); return s[tl.id] < s[bl.id]; })));
  } else skip(G, 'task window: moving tag lists (U3)', 'the second test tag list was not made');
  await T.click('dialog[open] #fs');
  await afterSave(T);
  check(G, 'task window: Save writes the tag (item_tags)', !!(await until(async () => (await MK.rest('GET', `item_tags?select=tag_id&item_id=eq.${it.id}&tag_id=eq.${tag && tag.id}&removed_at=is.null`)).json[0])));
  // tags round: the next task opens both test lists closed again (the chevron is the window's own; neither is a favourite)
  const it2 = await mkItem('tags open');
  await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(1200);
  await closeDialogs(T); await openCard(T, it2.id, G1);
  check(G, 'task window: the next task opens the list I opened with the chevron closed again, the other test list closed too (tags round)', await T.wait(`!!document.querySelector('${G1}.shut')&&!!document.querySelector('${GB}.shut')`, 5000));
  for (const [w, h] of [[1440, 900], [390, 844]]) { await T.size(w, h); await sleep(400); await T.shot(`ui-task-groups-maksym-${w}x${h}`); }
  await T.size(1440, 900); await closeDialogs(T);
  // tags round: favourites and one free order with a shared tag list; Card layout's tag filter; share by name
  if (bl) await gTagsFavs(G, T, tl, bl); else skip(G, 'tags round: favourites and order', 'the second test tag list was not made');
  await gCardFilter(G, T, tl, tag);
  await gShareByName(G, T);
  // Delete list = archive: its chip leaves the card; Archived tags shows it read only with Restore
  await T.click('#profile'); await T.click('[data-menu=tags]'); await T.wait(`!!document.querySelector('dialog[open] [data-tl-del="${tl.id}"]')`, 5000);
  await T.click(`dialog[open] [data-tl-del="${tl.id}"]`); await T.wait('!!document.getElementById("cf-ok")', 3000); await T.click('#cf-ok');
  check(G, 'Tags: Delete list archives the tag list (set_tag_list_archived)', !!(await until(async () => (await MK.rest('GET', `tag_lists?select=id&id=eq.${tl.id}&archived_at=not.is.null`)).json[0])));
  await closeDialogs(T); await sleep(300);
  check(G, 'its tags leave the cards', await T.ev(`![...document.querySelectorAll('[data-card="${it.id}"] .tagtxt')].some(x=>x.textContent===${JSON.stringify(tn)})`));
  await T.click('#profile'); await T.click('[data-menu=tags]'); await T.wait('!!document.getElementById("tgm-switch")', 5000); await T.click('#tgm-switch');
  check(G, 'Archived tags: the list read only (chips disabled, no rename) with Restore', await T.wait(`!!document.querySelector('dialog[open] [data-tl-restore="${tl.id}"]')`, 5000) &&
    await T.ev(`[...document.querySelectorAll('dialog[open] .tgl[data-tgl="${tl.id}"] .tagchip')].every(b=>b.disabled) && !document.querySelector('dialog[open] [data-tgl-name="${tl.id}"]')`));
  for (const [w, h] of [[1440, 900], [390, 844]]) { await T.size(w, h); await sleep(400); await T.shot(`ui-tags-archived-maksym-${w}x${h}`); }
  await T.size(1440, 900);
  await T.click(`dialog[open] [data-tl-restore="${tl.id}"]`);
  check(G, 'Restore brings the tag list back', !!(await until(async () => (await MK.rest('GET', `tag_lists?select=id&id=eq.${tl.id}&archived_at=is.null`)).json[0])));
  await closeDialogs(T);
  // side menu: Alt+Down past the end of Plan moves the row into Delegate (C), like a card drag
  const mv = await mkItem('menu move', { quadrant: 'B' });
  await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(1200); await pick(T, ST.id);
  if (await T.wait(`!!document.querySelector('.mrow[data-open="${mv.id}"]')`, 6000)) {
    for (let i = 0; i < 40 && (await T.ev(`document.querySelector('.mrow[data-open="${mv.id}"]')?.dataset.mq`)) === 'B'; i++) {
      await T.ev(`document.querySelector('.mrow[data-open="${mv.id}"]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',altKey:true,bubbles:true})),true`); await sleep(150);
    }
    check(G, 'side menu: Alt+Down past the end of Plan moves the row into Delegate (stored quadrant C)', !!(await until(async () => (await MK.rest('GET', `items?select=id&id=eq.${mv.id}&quadrant=eq.C`)).json[0])));
  } else skip(G, 'side menu: Alt+arrows', 'the Plan group is collapsed in the preferences');
  // first share without Accept (db/012): a test list to Anastasiia joins her at once; her note offers Keep, Leave, Block; Leave ends it
  const sl = await mkList(MK, `${RUN} shared`, true);
  const sh = await MK.rest('POST', 'rpc/share_list', { p_list: sl.id, p_email: env.TASKSDB_ANASTASIIA_EMAIL, p_role: 'viewer', p_join: true });
  check(G, 'first share: share_list with p_join answers ok', sh.ok, sh.ok ? '' : sh.err.message);
  // F2: Maksym's Share window of that list, open while Anastasiia leaves, drops her without a click (read on every tick while open)
  await T.reload(); await T.ready();
  await T.click('#profile'); await T.click('[data-menu=sharing]'); await T.wait(`!!document.querySelector('dialog[open] [data-share-list="${sl.id}"]')`, 5000);
  await T.click(`dialog[open] [data-share-list="${sl.id}"]`);
  const shareShows = await T.wait(`!!document.querySelector('#sh-people [data-remove="${AN.uid}"]')`, 8000);
  const A = await tab(B, await ctx(B)); await A.theme('dark');
  await open(A, await grantFor('anastasiia'));
  const seen = await A.wait(`[...document.querySelectorAll('#notices .ntc p')].some(p=>p.textContent.includes(${JSON.stringify(sl.name)}))`, 10000);
  check(G, 'first share: Anastasiia joined without Accept and sees "… shared the list … with you" with Keep, Leave and Block', seen &&
    await A.ev('!!document.querySelector("#notices [data-ntc=seen]")&&!!document.querySelector("#notices [data-ntc=leave]")&&!!document.querySelector("#notices [data-ntc=block]")') && await A.has(`.lists [data-list="${sl.id}"], #more`));
  for (const [w, h] of [[1440, 900], [390, 844]]) { await A.size(w, h); await sleep(400); await A.shot(`ui-notice-anastasiia-${w}x${h}-dark`); }
  if (seen) {
    await A.ev(`[...document.querySelectorAll('#notices .ntc')].find(n=>n.textContent.includes(${JSON.stringify(sl.name)})).querySelector('[data-ntc=leave]').click(),true`);
    check(G, 'first share: Leave takes the list away and closes the note', !!(await until(async () => !(await AN.rest('GET', `list_members?select=list_id&list_id=eq.${sl.id}&profile_id=eq.${AN.uid}`)).json.length)) &&
      await A.wait(`![...document.querySelectorAll('#notices .ntc p')].some(p=>p.textContent.includes(${JSON.stringify(sl.name)}))`, 5000));
    const t0 = Date.now(), gone = await T.wait(`!!document.getElementById('sh-people')&&!document.querySelector('#sh-people [data-remove="${AN.uid}"]')`, 15000);
    check(G, 'Share window: it showed Anastasiia; after she leaves it drops her while open, no click (F2)', shareShows && gone, gone ? `${Math.round((Date.now() - t0) / 1000)} s` : 'still shown');
  } else skip(G, 'Share window refresh (F2)', 'the first-share note did not show');
  await closeDialogs(T);
  check(G, 'anastasiia (notice page): no console errors', !A.errors.length, A.errors.slice(0, 2).join(' / '));
  await A.close();
}

// tags round (3)-(4), V11: Anastasiia's test tag list shared to Maksym by id (share_tag_list_with, db/022). In the Tags window ★ on a
// test list and on the shared one (prefs tagListFavs); the shared list dragged between my two test lists (prefs tagListOrder v2,
// my own tag_lists.sort in the same relative order). The task window opens exactly the favourites, in that order, also after a
// reload; the chevron is the window's own; unstar closes. Undone in cleanup (membership removed, the tag list archived, prefs and
// sorts put back)
async function gTagsFavs(G, T, tl, bl) {
  const readP = async () => (await MK.rest('GET', 'preferences?select=prefs&profile_id=eq.' + MK.uid + '&app=eq.tasksdashboard')).json?.[0]?.prefs || null;
  const sn = `${RUN} shared tags`;
  const cr = await AN.rest('POST', 'rpc/create_tag_list', { p_name: sn });
  const sl = cr.ok ? (Array.isArray(cr.json) ? cr.json[0] : cr.json) : null;
  if (!sl || !sl.id) { skip(G, 'tags round: a shared tag list among my own', 'create_tag_list as anastasiia failed: ' + (cr.err ? cr.err.message : 'no id')); return; }
  const S = sl.id;
  tagUndo.push(async () => {
    for (const n of (await MK.rest('GET', `shared_notices?select=id&tag_list_id=eq.${S}&seen_at=is.null`)).json || []) await MK.rest('POST', 'rpc/answer_shared_notice', { p_notice: n.id, p_action: 'seen' });
    await AN.rest('DELETE', `tag_list_members?tag_list_id=eq.${S}&profile_id=eq.${MK.uid}`);
    const left = (await AN.rest('GET', `tag_list_members?select=profile_id&tag_list_id=eq.${S}&profile_id=eq.${MK.uid}`)).json;
    const a = await AN.rest('POST', 'rpc/set_tag_list_archived', { p_tag_list: S, p_archived: true });
    rows.push(`| cleanup | Anastasiia's test tag list ${sn}: Maksym removed (read back), list archived | ${a.ok && left && !left.length ? 'pass' : 'FAIL'} | ${a.ok ? '' : a.err.message} |`);
    leftovers.push(`archived test tag list ${sn} (Anastasiia's)`);
  });
  await AN.rest('POST', 'tags', { tag_list_id: S, name: 'e2e-s', sort: 1 });
  const sh = await AN.rest('POST', 'rpc/share_tag_list_with', { p_tag_list: S, p_profile: MK.uid, p_role: 'viewer' });
  const joined = await until(async () => ((await MK.rest('GET', `tag_list_members?select=role&tag_list_id=eq.${S}&profile_id=eq.${MK.uid}`)).json || [])[0], 6000);
  check(G, 'tags round: Anastasiia shares a test tag list with Maksym by id (share_tag_list_with answers {"ok": true}; Maksym a viewer at once)', sh.ok && !!sh.json && sh.json.ok === true && !!joined && joined.role === 'viewer', sh.ok ? JSON.stringify(sh.json) : sh.err.message);
  if (!joined) return;
  const sSort = async () => (await MK.rest('GET', `tag_lists?select=sort&id=eq.${S}`)).json?.[0]?.sort;
  const sSort0 = await sSort();
  await closeDialogs(T); await T.reload(); await T.ready(); await T.theme('light'); await T.ev("(document.documentElement.dataset.theme='light',true)");
  const openTagsW = async () => { await closeDialogs(T); await T.click('#profile'); await T.click('[data-menu=tags]'); return T.wait(`!!document.querySelector('dialog[open] .tgl[data-tgl="${S}"]')`, 8000); };
  const tagsDom = () => T.ev(`[...document.querySelectorAll('dialog[open] .tgl[data-tgl]')].map(s=>s.dataset.tgl)`);
  const trio = o => { const a = o.indexOf(tl.id), b = o.indexOf(S), c = o.indexOf(bl.id); return a >= 0 && b === a + 1 && c === b + 1; };
  check(G, 'Tags window: the shared tag list shows with a grip and a ★ toggle', await openTagsW() && await T.ev(`!!document.querySelector('dialog[open] .tgl[data-tgl="${S}"] .tgl-grip[data-grip]')&&!!document.querySelector('dialog[open] [data-fav="${S}"][aria-pressed]')`));
  // ★ on my test list and on the shared one
  for (const id of [tl.id, S]) if (await T.ev(`document.querySelector('dialog[open] [data-fav="${id}"]')?.getAttribute('aria-pressed')==='false'`)) { await T.click(`dialog[open] [data-fav="${id}"]`); await sleep(250); }
  const fv = await until(async () => { const f = ((await readP()) || {}).tagListFavs || []; return f.includes(tl.id) && f.includes(S) ? f : null; });
  check(G, 'Tags window: ★ on two lists (mine and the shared one): both pressed, saved in prefs tagListFavs', !!fv && await T.ev(`[${JSON.stringify(tl.id)},${JSON.stringify(S)}].every(id=>document.querySelector('dialog[open] [data-fav="'+id+'"]').getAttribute('aria-pressed')==='true')`), fv ? fv.length + ' favourites' : 'not saved');
  for (const [w, h] of [[1440, 900], [390, 844]]) { await T.size(w, h); await sleep(400); await T.ev(`(document.querySelector('dialog[open] .tgl[data-tgl="${S}"]')?.scrollIntoView({block:'center'}),true)`); await sleep(150); await T.shot(`tags-favs-${w}x${h}-light`); }
  await T.size(1440, 900); await sleep(300);
  // drag the shared list by its grip onto the upper half of my second test list: it lands between my two test lists
  const before = await tagsDom();
  await T.ev(`(()=>{const dt=new DataTransfer(),g=document.querySelector('dialog[open] [data-grip="${S}"]'),t=document.querySelector('dialog[open] .tgl[data-tgl="${bl.id}"]');t.scrollIntoView({block:'center'});const r=t.getBoundingClientRect(),o={bubbles:true,cancelable:true,dataTransfer:dt,clientX:r.left+20,clientY:r.top+2};g.dispatchEvent(new DragEvent('dragstart',o));t.dispatchEvent(new DragEvent('dragover',o));t.dispatchEvent(new DragEvent('drop',o));g.dispatchEvent(new DragEvent('dragend',o));return true})()`);
  const po = await until(async () => { const p = await readP(); return p && trio(p.tagListOrder || []) ? p : null; });
  check(G, 'Tags window: the shared list dragged by its grip between my two test lists lands there, on screen and in prefs tagListOrder (v2)', !!po && po.tagListOrderV === 2 && trio(await tagsDom()) && !trio(before), po ? `order of ${po.tagListOrder.length} lists` : 'not saved; before ' + before.indexOf(S) + '/' + before.length);
  const so = await until(async () => { const s = Object.fromEntries(((await MK.rest('GET', `tag_lists?select=id,sort&id=in.(${tl.id},${bl.id})`)).json || []).map(r => [r.id, r.sort])); return s[tl.id] < s[bl.id] ? s : null; }, 6000);
  check(G, 'Tags window: my own lists keep tag_lists.sort in that relative order; the shared list\'s sort is not written', !!so && await sSort() === sSort0, JSON.stringify(so));
  await T.ev(`(document.querySelector('dialog[open] .tgl[data-tgl="${S}"]')?.scrollIntoView({block:'center'}),true)`); await sleep(200);
  await T.shot('tags-window-1440x900-light');
  // the task window: exactly the favourites open, in the Tags window's order
  await closeDialogs(T);
  const it3 = await mkItem('tags favourites');
  await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(1200); await pick(T, ST.id);
  const openTask = async () => { await closeDialogs(T); return openCard(T, it3.id, `dialog[open] .tgg[data-tgg="${S}"]`); };
  const twState = () => T.ev(`[...document.querySelectorAll('dialog[open] .tgg[data-tgg]')].map(g=>({id:g.dataset.tgg,open:!g.classList.contains('shut'),star:!!g.querySelector('.tgg-h .star')}))`);
  const favOk = (s, f) => s.length > 0 && s.every(g => g.open === f.includes(g.id) && g.star === f.includes(g.id));
  const sh3 = s => s.map(g => (g.open ? '+' : '-') + (g.star ? '*' : '')).join('');
  // Card layout v3 (core taskTagListOrder): the task window shows my ★ lists first, then the others, each part in the Tags window's order
  const twOrder = (s, f) => { const ids = s.map(g => g.id), o = (po && po.tagListOrder) || [], fav = new Set(f || []), at = id => { const i = o.indexOf(id); return i < 0 ? Infinity : i; };
    const want = ids.map((id, i) => ({ id, i })).sort((a, b) => (fav.has(b.id) - fav.has(a.id)) || (at(a.id) - at(b.id)) || (a.i - b.i)).map(x => x.id);
    return !!po && ids.join() === want.join() && ids.indexOf(tl.id) >= 0 && ids.indexOf(tl.id) < ids.indexOf(S) && ids.indexOf(S) < ids.indexOf(bl.id); };
  await openTask();
  let st = await twState();
  check(G, 'task window: both ★ lists (mine and the shared one) open with ★ on their heads, every other list closed (V11)', !!fv && favOk(st, fv) && !!st.find(g => g.id === S)?.open && !!st.find(g => g.id === tl.id)?.open && !st.find(g => g.id === bl.id)?.open, sh3(st));
  check(G, 'task window: ★ lists first, then the others, each part in the Tags window order (my first test list, the shared one, my second)', twOrder(st, fv), sh3(st));
  await T.theme('dark'); await T.ev("(document.documentElement.dataset.theme='dark',true)"); await sleep(350);
  await T.ev(`(document.querySelector('dialog[open] .tgg[data-tgg="${S}"]')?.scrollIntoView({block:'center'}),true)`); await sleep(150);
  await T.shot('tagpick-favs-1440x900-dark');
  await T.click(`dialog[open] .tgg[data-tgg="${bl.id}"] [data-tgg-open]`);
  check(G, 'task window: the chevron opens a closed list in this window', await T.wait(`!document.querySelector('dialog[open] .tgg[data-tgg="${bl.id}"]').classList.contains('shut')`, 2000));
  await T.ev(`(document.querySelector('dialog[open] .tgg[data-tgg="${bl.id}"]')?.scrollIntoView({block:'center'}),true)`); await sleep(150);
  await T.shot('tagpick-open-1440x900-dark');
  await T.theme('light'); await T.ev("(document.documentElement.dataset.theme='light',true)");
  // after a reload: the same order in both windows, the same favourites open, the list opened by the chevron closed again
  await closeDialogs(T); await sleep(1500); await T.reload(); await T.ready(); await pick(T, ST.id);
  await openTask(); st = await twState();
  check(G, 'after a reload: the task window keeps the order and opens the ★ lists only (the chevron-opened list is closed again) (V11)', twOrder(st, fv) && !!fv && favOk(st, fv), sh3(st));
  check(G, 'after a reload: the Tags window keeps the shared list between my two test lists, every tray open', await openTagsW() && trio(await tagsDom()) && await T.ev('!document.querySelector("dialog[open] .tgl.shut")'));
  // unstar the shared list: it starts closed in the next task window
  await T.click(`dialog[open] [data-fav="${S}"]`);
  const fv2 = await until(async () => { const f = ((await readP()) || {}).tagListFavs || []; return !f.includes(S) && f.includes(tl.id) ? f : null; });
  await openTask(); st = await twState();
  const sg = st.find(g => g.id === S), tg = st.find(g => g.id === tl.id);
  check(G, 'unstar: the shared list starts closed (no ★) in the next task window; my starred test list still open', !!fv2 && !!sg && !sg.open && !sg.star && !!tg && tg.open, sh3(st));
  await closeDialogs(T);
}

// tags round (6), V6: Card layout "Only from these tag lists" with My tags unticked: none of its tags on cards or in the Coverflow
// previews; another person's list is labelled "name — owner". Items in _selftest carry an existing My tags tag (nothing is written
// to My tags) and the run's test tag. Card layout and the switcher come back with the prefs in cleanup; set back here too
async function gCardFilter(G, T, tl, tag) {
  const dfl = (await MK.rest('GET', `tag_lists?select=id,name&is_default=eq.true&owner_id=eq.${MK.uid}&archived_at=is.null`)).json?.[0];
  const mt = dfl ? (await MK.rest('GET', `tags?select=id,name&tag_list_id=eq.${dfl.id}&deleted_at=is.null&order=sort&limit=1`)).json?.[0] : null;
  if (!mt || !tag) { skip(G, 'Card layout filter with My tags unticked (V6)', !dfl ? 'no landing tag list' : !mt ? 'My tags has no tag to put on a test item' : 'no test tag'); return; }
  const tName = (await MK.rest('GET', `tags?select=name&id=eq.${tag.id}`)).json?.[0]?.name || tag.name;
  const a = await mkItem('card filter a', { quadrant: 'A', sort_key: 1 }), b = await mkItem('card filter b', { quadrant: 'A', sort_key: 2 }), c = await mkItem('card filter c', { quadrant: 'A', sort_key: 3 });
  const ins = await MK.rest('POST', 'item_tags', [{ item_id: b.id, tag_id: mt.id }, { item_id: b.id, tag_id: tag.id }], { Prefer: 'return=minimal' });
  if (!ins.ok) { skip(G, 'Card layout filter with My tags unticked (V6)', 'item_tags insert failed: ' + ins.err.message); return; }
  const is = (n, x) => `(${x}===${JSON.stringify(n)}||${x}.startsWith(${JSON.stringify(n + ' ')}))`;
  const has = (list, n) => list.some(x => x === n || x.startsWith(n + ' '));
  await closeDialogs(T); await T.reload(); await T.ready(); await pick(T, ST.id);
  await T.wait(`!!document.querySelector('[data-card="${b.id}"]')`, 8000);
  // Card layout: Only from these tag lists, every offered list ticked but My tags; another person's list says whose it is
  await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.querySelector("dialog[open] [data-cl-list]")', 5000);
  const lab = await T.ev(`(()=>{const r={};document.querySelectorAll('dialog[open] [data-cl-list]').forEach(b=>{r[b.dataset.clList]=b.closest('label').textContent.trim()});return r})()`);
  const others = ((await MK.rest('GET', `tag_lists?select=id,name,owner_id&archived_at=is.null&owner_id=neq.${MK.uid}`)).json || []).filter(l => lab[l.id]);
  check(G, `Card layout: another person's tag list is labelled "name — owner", mine without (${others.length} of others' lists shown)`, others.every(l => lab[l.id].startsWith(l.name) && /— \S/.test(lab[l.id])) &&
    Object.keys(lab).filter(id => !others.some(l => l.id === id)).every(id => !lab[id].includes('—')), others.map(l => lab[l.id]).join(' / ').slice(0, 150));
  await T.ev(`(()=>{const d=document.querySelector('dialog[open]'),r=d.querySelector('input[name=cl-tags][value=lists]');r.checked=true;r.dispatchEvent(new Event('change',{bubbles:true}));d.querySelectorAll('[data-cl-list]').forEach(x=>{x.disabled=false;x.checked=x.dataset.clList!==${JSON.stringify(dfl.id)}});d.querySelector('#cl-save').click();return true})()`);
  await T.wait('!document.querySelector("dialog[open]")', 3000);
  const cardOk = await T.wait(`(()=>{const t=[...document.querySelectorAll('[data-card="${b.id}"] .tagtxt')].map(x=>x.textContent.trim());return t.some(x=>${is(tName, 'x')})&&!t.some(x=>${is(mt.name, 'x')})})()`, 5000);
  check(G, 'Card layout filter, My tags unticked: the card shows the test tag and no tag from My tags (V6)', cardOk, await T.ev(`[...document.querySelectorAll('[data-card="${b.id}"] .tagtxt')].length+' tags on the card'`));
  await T.ev(`(document.querySelector('[data-card="${b.id}"]')?.scrollIntoView({block:'center'}),true)`); await sleep(300);
  await T.shot('cardlayout-filter-1440x900-light');
  // the Coverflow previews follow the same filter (cardTags)
  const setSwitcher = async v => { await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.querySelector("dialog[open] input[name=s-switch]")', 5000); await T.click(`dialog[open] input[name=s-switch][value=${v}]`); await T.click('#cl-save'); await T.wait('!document.querySelector("dialog[open]")', 3000); await sleep(300); };
  await setSwitcher('coverflow');
  const pv = async id => { await closeDialogs(T); await sleep(200); await T.click(`[data-card="${id}"]`); await T.wait('!!document.querySelector("dialog.tk-deck[open] #ft")', 5000); await sleep(600);
    return T.ev(`(()=>{const p=document.querySelector('dialog[open] .tk-pv[data-id="${b.id}"]:not([hidden])');return p?[...p.querySelectorAll('.pv-tag')].map(x=>x.textContent.trim()):null})()`); };
  let pt = await pv(a.id); if (!pt) pt = await pv(c.id);
  check(G, 'Card layout filter, My tags unticked: the Coverflow preview of the card shows the test tag and no tag from My tags (V6)', !!pt && has(pt, tName) && !has(pt, mt.name), pt ? pt.length + ' tags in the preview' : 'no preview of the card');
  await T.hover(720, 450); await sleep(300); await T.shot('cardlayout-filter-preview-1440x900-light');
  await closeDialogs(T);
  await setSwitcher('standard');
  await T.click('#profile'); await T.click('[data-menu=cardlayout]'); await T.wait('!!document.querySelector("dialog[open] input[name=cl-tags]")', 5000);
  await T.ev(`(()=>{const d=document.querySelector('dialog[open]');d.querySelector('input[name=cl-tags][value=all]').checked=true;d.querySelector('#cl-save').click();return true})()`);
  await T.wait('!document.querySelector("dialog[open]")', 3000);
}

// tags round (2), V4: the Share window's one box "Name or email" suggests whitelisted people by name (rpc/shareable_profiles, db/022:
// never an email); arrows and Enter pick; Share shares by id (share_list_with); text that is neither gives the error; people
// already on the list are left out. On a test list the run makes; the membership is removed in cleanup and read back there
async function gShareByName(G, T) {
  const pp = await MK.rest('POST', 'rpc/shareable_profiles', {});
  const an = pp.ok ? pp.json.find(p => p.id === AN.uid) : null;
  check(G, 'rpc/shareable_profiles as Maksym: id and display name only (no email), Anastasiia listed, never me', pp.ok && !!an && pp.json.every(p => Object.keys(p).sort().join() === 'display_name,id' && p.id !== MK.uid && !String(p.display_name).includes('@')), pp.ok ? `${pp.json.length} row(s)` : pp.err.message);
  if (!an || !an.display_name) return;
  const l = await mkList(MK, `${RUN} by name`, true);
  tagUndo.push(async () => {
    for (const n of (await AN.rest('GET', `shared_notices?select=id&list_id=eq.${l.id}&seen_at=is.null`)).json || []) await AN.rest('POST', 'rpc/answer_shared_notice', { p_notice: n.id, p_action: 'seen' });
    await MK.rest('DELETE', `list_members?list_id=eq.${l.id}&profile_id=eq.${AN.uid}`);
    const left = (await MK.rest('GET', `list_members?select=profile_id&list_id=eq.${l.id}&profile_id=eq.${AN.uid}`)).json;
    rows.push(`| cleanup | share by name: Anastasiia's membership of ${l.slug} removed (read back ${left ? left.length : 'n/a'} rows) | ${left && !left.length ? 'pass' : 'FAIL'} | |`);
  });
  await closeDialogs(T); await T.reload(); await T.ready(); await T.theme('light');
  await T.click('#profile'); await T.click('[data-menu=sharing]'); await T.wait(`!!document.querySelector('dialog[open] [data-share-list="${l.id}"]')`, 8000);
  await T.click(`dialog[open] [data-share-list="${l.id}"]`);
  const box = await T.wait('!!document.getElementById("sh-email")', 5000);
  check(G, 'Share window: one box "Name or email", a combobox (aria-controls sh-opts)', box && await T.ev(`(()=>{const e=document.getElementById('sh-email');return e.getAttribute('role')==='combobox'&&e.getAttribute('aria-controls')==='sh-opts'&&/Name or email/.test(e.closest('label').textContent)})()`));
  if (!box) return;
  const setBox = v => T.ev(`(()=>{const e=document.getElementById('sh-email');e.value=${JSON.stringify(v)};e.dispatchEvent(new Event('input'));e.focus();return true})()`);
  const q = an.display_name.slice(0, 3);
  await T.wait('!document.querySelector("#sh-people")?.textContent.includes("Loading")', 5000); await sleep(600); // shareable_profiles answered
  await T.insert('#sh-email', q);
  const sug = await T.wait(`[...document.querySelectorAll('#sh-opts li[role=option]')].length>0&&!document.getElementById('sh-opts').hidden`, 5000)
    ? await T.ev(`(()=>{const e=document.getElementById('sh-email'),o=[...document.querySelectorAll('#sh-opts li[role=option]')];return {names:o.map(x=>x.textContent),ids:o.map(x=>x.id),exp:e.getAttribute('aria-expanded'),act:e.getAttribute('aria-activedescendant')}})()`) : null;
  check(G, `Share window: typing "${q}" suggests the person by name (options sh-o<i>, aria-expanded, aria-activedescendant), never an email`, !!sug && sug.names.includes(an.display_name) && sug.names.every(n => !n.includes('@')) && sug.ids[0] === 'sh-o0' && sug.exp === 'true' && sug.act === 'sh-o0', JSON.stringify(sug && { n: sug.names.length, exp: sug.exp, act: sug.act }));
  for (const [w, h] of [[1440, 900], [390, 844]]) { await T.size(w, h); await sleep(400); await T.shot(`share-name-${w}x${h}-light`); }
  await T.size(1440, 900); await sleep(300);
  const shares = () => T.requests.filter(u => /rpc\/share_list/.test(u)).length, s0 = shares();
  await setBox(''); await T.insert('#sh-email', 'zz no such person'); await T.click('#sh-go');
  check(G, 'Share window: text that is neither a name from the list nor an email gives "Pick a name from the list or enter an email"; nothing is sent', await T.wait(`document.getElementById('sh-e').textContent==='Pick a name from the list or enter an email'`, 3000) && shares() === s0);
  await setBox(''); await T.insert('#sh-email', q); await T.wait('!document.getElementById("sh-opts").hidden', 3000);
  const idx = await T.ev(`[...document.querySelectorAll('#sh-opts li[role=option]')].findIndex(x=>x.textContent===${JSON.stringify(an.display_name)})`);
  for (let i = 0; i < idx; i++) await T.key('ArrowDown');
  await T.key('Enter');
  const pickedOk = await T.wait(`document.getElementById('sh-email').value===${JSON.stringify(an.display_name)}&&document.getElementById('sh-opts').hidden`, 2000);
  await T.click('#sh-go');
  const toastOk = await T.wait(`(document.querySelector('.toast span')||{}).textContent===${JSON.stringify('Shared with ' + an.display_name + ' as Viewer')}`, 6000);
  const mem = await until(async () => ((await MK.rest('GET', `list_members?select=role&list_id=eq.${l.id}&profile_id=eq.${AN.uid}`)).json || [])[0], 6000);
  check(G, 'Share window: arrows and Enter pick the name, Share shares by id (share_list_with): toast "Shared with … as Viewer", the member read back as a viewer', pickedOk && toastOk && mem?.role === 'viewer' && T.requests.some(u => /rpc\/share_list_with/.test(u)),
    JSON.stringify({ pickedOk, toastOk, role: mem && mem.role, err: await T.text('#sh-e') }));
  await T.wait(`(document.getElementById('sh-people')?.textContent||'').includes(${JSON.stringify(an.display_name)})`, 5000);
  await setBox(''); await T.insert('#sh-email', q); await sleep(800);
  check(G, 'Share window: a person already on the list is not suggested again', await T.ev(`![...document.querySelectorAll('#sh-opts li[role=option]')].some(x=>x.textContent===${JSON.stringify(an.display_name)})`));
  await closeDialogs(T);
}

async function gSmoke() {
  const G = 'smoke', T = await tab(B, await ctx(B));
  check(G, 'opens signed in from ' + (ORIGIN || path.basename(path.dirname(PAGE))), await open(T, await grantFor('maksym')));
  const lists = (await MK.rest('GET', 'lists?select=id,name&archived_at=is.null')).json;
  const items = (await MK.getAll('items?select=list_id&deleted_at=is.null&status=not.in.(done,cancelled)')).json;
  const chips = await T.ev(`Object.fromEntries([...document.querySelectorAll('.lists [data-list]')].map(b=>[b.dataset.list,+b.querySelector('.n').textContent]))`);
  check(G, 'chip counts equal REST counts', lists.every(l => chips[l.id] === undefined || chips[l.id] === items.filter(i => i.list_id === l.id).length), JSON.stringify(Object.values(chips)));
  check(G, 'four quadrants render', await T.ev('document.querySelectorAll("section.q").length===4'));
  await T.shot('smoke-maksym-1440x900');
  check(G, onlyHosts(), !strayHosts(T.hosts, SUPA, ORIGIN).length, [...T.hosts].join(', '));
  check(G, 'no console errors', !T.errors.length, T.errors.slice(0, 2).join(' / '));
  await T.close();
}

// ---- guests (multi-user, db/009-011): guest logins from the env (TASKSDB_GUEST_A_*, TASKSDB_GUEST_B_*), Maksym as the household side.
// A missing login skips its checks (named in the report), never fails. Guests only ever see test lists this group makes; the
// household's tags never reach a guest (the tag-list share goes from the guest to Maksym). Every step is undone in cleanup().
const guestUndo = [];
const closeDialogs = T => T.ev('document.querySelectorAll("dialog[open]").forEach(d=>d.close()),true');
// a card in _selftest opened in its task window; a card the poll has not brought yet gets one reload. ready: what the open window must show
async function openCard(T, id, ready) {
  for (let i = 0; i < 2; i++) {
    if (i) { await closeDialogs(T); await T.reload(); await T.ready(); }
    await pick(T, ST.id);
    if (await T.wait(`!!document.querySelector('[data-card="${id}"]')`, 8000)) { await T.click(`[data-card="${id}"]`); if (await T.wait(`!!document.querySelector(${JSON.stringify(ready)})`, 5000)) return true; }
  }
  return false;
}
const rpcOf = async (c, fn, body) => { const r = await c.rest('POST', 'rpc/' + fn, body || {}); return r.ok ? r.json : null; };
async function mkList(c, name, own) {
  const r = await c.rest('POST', 'rpc/create_list', { p_name: name, p_shared: false });
  if (!r.ok) throw new Error('create_list failed: ' + r.err.message);
  const l = (await c.rest('GET', 'lists?select=id,slug,name&id=eq.' + r.json)).json[0];
  if (own) testLists.push(l); // Maksym's: archived by cleanup() with its items
  return l;
}
// everything a login can read that matters for isolation (guests have few rows: one page is enough)
async function snapshotOf(c) {
  const g = async p => { const r = await c.rest('GET', p); return r.ok ? r.json : null; };
  return { lists: await g('lists?select=id,slug,owner_id'), items: await g('items?select=id,list_id&deleted_at=is.null'), categories: await g('categories?select=slug'),
    profiles: await g('profiles?select=id,handle'), tagLists: await g('tag_lists?select=id,owner_id'), tags: await g('tags?select=id,tag_list_id,name&deleted_at=is.null'),
    itemTags: await g('item_tags?select=item_id,tag_id&removed_at=is.null') };
}
// leaks of a guest: anything outside its own lists and tag lists plus the ones it accepted (extra)
async function leaksOf(c, extra) {
  const s = await snapshotOf(c);
  const failed = Object.keys(s).filter(k => !s[k]);
  if (failed.length) return ['read failed: ' + failed.join(', ')];
  return guestLeaks(s, { uid: c.uid, lists: s.lists.filter(l => l.owner_id === c.uid).map(l => l.id).concat([...extra.lists]),
    tagLists: s.tagLists.filter(t => t.owner_id === c.uid).map(t => t.id).concat([...extra.tagLists]) });
}
// the Share dialog of a list from its chip menu, or of my Default from Account menu, Tags
async function openListShare(T, listId) {
  await closeDialogs(T); await T.ev('dispatchEvent(new Event("focus")),true'); await sleep(1200);
  await pick(T, listId);
  await T.click('#listmenu'); await T.wait('!!document.querySelector("#pop [data-share-list]")', 5000); await T.click('#pop [data-share-list]');
  return T.wait('!!document.getElementById("sh-email")', 8000);
}
async function shareInDialog(T, email, role) {
  await T.ev('document.getElementById("sh-email").value="";document.getElementById("sh-e").textContent="";true');
  await T.insert('#sh-email', email);
  await T.ev(`document.getElementById('sh-role').value=${JSON.stringify(role)};document.getElementById('sh-go').click();true`);
}
async function openSharingMenu(T, inviteId) {
  await closeDialogs(T); await T.ev('dispatchEvent(new Event("focus")),true');
  await T.wait(`INVITES.some(i=>i.id===${JSON.stringify(inviteId)})`, 10000);
  await T.click('#profile'); await T.wait('!!document.querySelector("[data-menu=sharing]")', 5000); await T.click('[data-menu=sharing]');
  return T.wait(`!!document.querySelector('[data-accept="${inviteId}"]')`, 8000);
}
const guestCheck = async (G, who, c, extra, what) => { const l = await leaksOf(c, extra); check(G, `${who}: ${what}`, !l.length, l.slice(0, 6).join(', ')); };
async function loginGuest(G, handle, label) {
  const c = await connect(env, handle, { core, via: 'script:e2e', runId: RUN }); clients.push(c);
  const p = (await c.rest('GET', 'profiles?select=id,is_household&id=eq.' + c.uid)).json;
  const ok = Array.isArray(p) && p[0] && p[0].is_household === false;
  check(G, `${label} is a guest login (is_household false)`, ok, ok ? '' : 'stopped: not a guest login');
  return ok ? c : null;
}

async function gGuests() {
  const G = 'guests', M = await maksymPage();
  const [ga, gb] = guestLogins(env);
  // owner side, no guest needed: my own address is refused; an address nobody has shows as pending; Revoke withdraws it
  const L1 = await mkList(MK, 'Guests e2e ' + RUN, true);
  const it1 = (await MK.rest('POST', 'items', { list_id: L1.id, category: 'task', title: `${RUN} guest sees this`, quadrant: 'B' }, { Prefer: 'return=representation' })).json[0];
  const mDef = ((await MK.rest('GET', `tag_lists?select=id&is_default=eq.true&owner_id=eq.${MK.uid}`)).json || [])[0];
  const mTag = mDef && ((await MK.rest('GET', `tags?select=id,name&deleted_at=is.null&limit=1&tag_list_id=eq.${mDef.id}`)).json || [])[0];
  if (mTag) await MK.rest('POST', 'item_tags', { item_id: it1.id, tag_id: mTag.id });
  check(G, 'owner: the Share dialog opens from the list chip menu', await openListShare(M, L1.id));
  await shareInDialog(M, MK.session.user.email, 'viewer');
  check(G, 'owner: sharing with my own address is refused in the dialog', await M.wait('(document.getElementById("sh-e")||{}).textContent.length>0', 8000), await M.text('#sh-e'));
  const nobody = `${RUN}-nobody@example.invalid`;
  await shareInDialog(M, nobody, 'viewer');
  const people = async (c, id) => (await rpcOf(c, 'list_people', { p_list: id })) || [];
  const pending = await until(async () => (await people(MK, L1.id)).find(p => p.state === 'pending' && p.email === nobody));
  check(G, 'owner: an invitation by email shows as pending (Viewer); nothing is sent', !!pending && pending.role === 'viewer');
  check(G, 'owner: the Share dialog lists it with Revoke', !!pending && await M.wait(`!!document.querySelector('#sh-people [data-revoke="${pending.invite_id}"]')`, 8000));
  await M.shot('guests-share-dialog-maksym-1440x900');
  check(G, 'a household member who is not on the list sees nobody on it (list_people)', (await people(AN, L1.id)).length === 0);
  if (pending) await M.click(`#sh-people [data-revoke="${pending.invite_id}"]`);
  check(G, 'owner: Revoke withdraws the invitation', await until(async () => !(await people(MK, L1.id)).some(p => p.email === nobody)));
  await closeDialogs(M);

  if (ga.missing.length) {
    skip(G, 'guest A: isolation, a first share joins at once with a note (Keep), no household tags, tag-list share to Maksym, decline and block, removal, a re-share needs Accept (both widths)', 'env missing: ' + ga.missing.join(', '));
    skip(G, 'guest A and guest B: list share through the UI (first share joins, a re-share needs Accept), tags only after the Default is shared, removal gives 0 rows', 'needs guest A and guest B');
    return;
  }
  const A = await loginGuest(G, 'guest-a', 'guest A');
  if (!A) return;
  const aEmail = A.session.user.email, xA = { lists: new Set(), tagLists: new Set() };
  const aDef = ((await A.rest('GET', `tag_lists?select=id,name&is_default=eq.true&owner_id=eq.${A.uid}`)).json || [])[0];
  const s0 = await snapshotOf(A);
  check(G, 'guest A: has its own lists (My tasks) and a Default tag list', !!aDef && (s0.lists || []).some(l => l.owner_id === A.uid), `lists ${(s0.lists || []).length}, live tags ${(s0.tags || []).length}`);
  await guestCheck(G, 'guest A', A, xA, 'reads no household list, item, category, profile or tag');
  const AP = await tab(B, await ctx(B));
  check(G, 'guest A: opens signed in from ' + where(), await open(AP, await grantFor('guest-a')));
  check(G, 'guest A: the page holds only its own lists and tags, task and reminder categories, nobody else\'s name',
    await AP.ev(`LISTS.every(l=>l.owner_id===me.id) && Object.values(TAG).every(t=>(TAG_LISTS[t.tag_list_id]||{}).owner_id===me.id) && Object.keys(CATS).every(c=>c==='task'||c==='reminder') && Object.keys(NAMES).every(id=>id===me.id)`));
  for (const [w, h] of [[1440, 900], [390, 844]]) { await AP.size(w, h); await sleep(600); await AP.shot(`guests-a-board-${w}x${h}`); }
  await AP.size(1440, 900);

  // round 3 (db/012): the Share dialog sends p_join, so Maksym's first share of L1 with A joins A at once, with a one-time note
  await openListShare(M, L1.id); await shareInDialog(M, aEmail, 'viewer');
  xA.lists.add(L1.id);
  guestUndo.push(() => MK.rest('DELETE', `list_members?list_id=eq.${L1.id}&profile_id=eq.${A.uid}`));
  guestUndo.push(async () => { for (const p of await people(MK, L1.id)) if (p.state === 'pending') await rpcOf(MK, 'revoke_invite', { p_invite: p.invite_id }); });
  check(G, 'guest A: a first share joins at once (no Accept): the list and its item', await until(async () => ((await A.rest('GET', 'items?select=id&list_id=eq.' + L1.id)).json || []).length === 1));
  check(G, 'owner: the Share dialog\'s people list A as a member (Viewer), not pending', (await people(MK, L1.id)).some(p => p.state === 'member' && p.profile_id === A.uid && p.role === 'viewer'));
  check(G, 'guest A: no invitation to accept for it', !((await rpcOf(A, 'my_invitations')) || []).some(i => i.target_name === L1.name));
  const n1 = await until(async () => ((await A.rest('GET', `shared_notices?select=id,seen_at&list_id=eq.${L1.id}&seen_at=is.null`)).json || [])[0]);
  check(G, 'guest A: a one-time note in shared_notices', !!n1);
  await closeDialogs(AP); await AP.ev('dispatchEvent(new Event("focus")),true');
  check(G, 'guest A: the page shows the note with Keep, Leave and Block', !!n1 && await AP.wait(`!!document.querySelector('#notices [data-notice="${n1.id}"] [data-ntc=leave]') && !!document.querySelector('#notices [data-notice="${n1.id}"] [data-ntc=block]')`, 10000));
  await AP.shot('guests-a-notice-1440x900');
  if (n1) await AP.click(`#notices [data-notice="${n1.id}"] [data-ntc=seen]`);
  check(G, 'guest A: Keep marks the note seen and keeps the list', !!n1 && await until(async () => !!((await A.rest('GET', 'shared_notices?select=seen_at&id=eq.' + n1.id)).json || [{}])[0].seen_at) && ((await A.rest('GET', 'lists?select=id&id=eq.' + L1.id)).json || []).length === 1);
  check(G, 'guest A: none of Maksym\'s tags on the shared item', ((await A.rest('GET', 'item_tags?select=tag_id&item_id=eq.' + it1.id)).json || [1]).length === 0, mTag ? 'the item carries one of his tags' : 'Maksym has no tag to put on it');
  await guestCheck(G, 'guest A', A, xA, 'after the share: still no household row, only the shared list added');
  check(G, 'guest A: names visible = Maksym only (visible_profiles)', JSON.stringify(((await rpcOf(A, 'visible_profiles')) || []).map(p => p.id)) === JSON.stringify([MK.uid]));
  await closeDialogs(AP); await AP.ev('dispatchEvent(new Event("focus")),true');
  check(G, 'guest A: the list shows, read only (Viewer), with no tag of Maksym on the page', await AP.wait(`!!document.querySelector('[data-list="${L1.id}"]')`, 10000) &&
    await AP.ev(`Object.values(TAG).every(t=>(TAG_LISTS[t.tag_list_id]||{}).owner_id===me.id) && !document.querySelector('[data-done="${it1.id}"]')`));

  // A shares A's Default with Maksym (never the other way): Maksym sees A's tags only after Accept, then leaves
  const aTagName = (RUN + '-a').slice(0, 40);
  await closeDialogs(AP); await AP.click('#profile'); await AP.click('[data-menu=tags]'); await AP.wait('!!document.getElementById("tg-new")', 8000);
  await AP.insert('#tg-new', aTagName); await AP.click('#tg-add');
  const aTag = await until(async () => ((await A.rest('GET', `tags?select=id,name&deleted_at=is.null&name=eq.${encodeURIComponent(aTagName)}&tag_list_id=eq.${aDef.id}`)).json || [])[0]);
  if (aTag) guestUndo.push(() => A.rest('PATCH', 'tags?id=eq.' + aTag.id, { deleted_at: new Date().toISOString() }));
  check(G, 'guest A: a new tag from Account menu, Tags lands in A\'s Default', !!aTag);
  await AP.wait(`!!document.querySelector('[data-share-tags="${aDef.id}"]')`, 8000); await AP.click(`[data-share-tags="${aDef.id}"]`);
  await AP.wait('!!document.getElementById("sh-email")', 8000); await shareInDialog(AP, MK.session.user.email, 'viewer');
  guestUndo.push(async () => { await rpcOf(MK, 'leave_tag_list', { p_tag_list: aDef.id }); for (const p of (await rpcOf(A, 'tag_list_people', { p_tag_list: aDef.id })) || []) if (p.state === 'pending') await rpcOf(A, 'revoke_invite', { p_invite: p.invite_id }); });
  const joinedTags = async () => ((await MK.rest('GET', 'tag_lists?select=id&id=eq.' + aDef.id)).json || []).length === 1;
  const inv2 = await until(async () => ((await rpcOf(MK, 'my_invitations')) || []).find(i => i.kind === 'tag_list' && i.target_name === aDef.name) || (await joinedTags() ? 'joined' : null));
  if (inv2 && inv2 !== 'joined') {
    check(G, 'Maksym: a re-share of A\'s Default (left in an earlier run) is an invitation: none of A\'s tags before Accept', ((await MK.rest('GET', 'tags?select=id&tag_list_id=eq.' + aDef.id)).json || [1]).length === 0);
    check(G, 'Maksym: Accept in Account menu, Sharing', await openSharingMenu(M, inv2.id));
    await M.click(`[data-accept="${inv2.id}"]`);
  } else check(G, 'Maksym: a first share of A\'s Default joins at once (no Accept)', inv2 === 'joined');
  check(G, 'Maksym: A\'s tags are readable', await until(async () => ((await MK.rest('GET', 'tags?select=name&deleted_at=is.null&tag_list_id=eq.' + aDef.id)).json || []).some(t => t.name === aTagName)));
  await closeDialogs(M); await M.ev('dispatchEvent(new Event("focus")),true'); await sleep(1500);
  await M.click('#profile'); await M.click('[data-menu=tags]');
  check(G, 'Maksym: Account menu, Tags lists A\'s Default under Shared with me', await M.wait(`!!document.querySelector('[data-tl-leave="${aDef.id}"]') && document.querySelector('dialog[open]').textContent.includes(${JSON.stringify(aTagName)})`, 8000));
  await M.shot('guests-maksym-tags-shared-1440x900');
  await guestCheck(G, 'guest A', A, xA, 'sharing its Default gives it nothing of Maksym\'s');
  await M.click(`[data-tl-leave="${aDef.id}"]`); await M.wait('!!document.getElementById("cf-ok")', 5000); await M.click('#cf-ok');
  check(G, 'Maksym: Leave takes A\'s tags away again', await until(async () => ((await MK.rest('GET', 'tags?select=id&tag_list_id=eq.' + aDef.id)).json || [1]).length === 0));
  await closeDialogs(M);

  // decline and block a second invitation (the 3-argument share_list keeps the invitation flow): A sees nothing more from Maksym
  const L2 = await mkList(MK, 'Guests e2e block ' + RUN, true);
  await rpcOf(MK, 'share_list', { p_list: L2.id, p_email: aEmail, p_role: 'viewer' });
  const inv3 = await until(async () => ((await rpcOf(A, 'my_invitations')) || []).find(i => i.target_name === L2.name));
  guestUndo.push(async () => { await A.rest('DELETE', `invite_blocks?profile_id=eq.${A.uid}&blocked_id=eq.${MK.uid}`); for (const p of await people(MK, L2.id)) if (p.state === 'pending') await rpcOf(MK, 'revoke_invite', { p_invite: p.invite_id }); });
  check(G, 'guest A: Decline and block asks first', !!inv3 && await openSharingMenu(AP, inv3.id) && (await AP.click(`[data-block="${inv3.id}"]`), await AP.wait('!!document.getElementById("cf-ok")', 5000)));
  await AP.click('#cf-ok');
  check(G, 'guest A: the block is stored (invite_blocks, own row)', await until(async () => ((await A.rest('GET', `invite_blocks?select=blocked_id&profile_id=eq.${A.uid}`)).json || []).some(b => b.blocked_id === MK.uid)));
  check(G, 'Maksym: the declined invitation still reads "pending" (S4)', (await people(MK, L2.id)).some(p => p.state === 'pending' && p.email === aEmail.toLowerCase()));
  const again = await rpcOf(MK, 'share_list', { p_list: L2.id, p_email: aEmail, p_role: 'editor' });
  check(G, 'Maksym: inviting again answers the same; guest A sees no invitation and nothing of the list', !!again && again.ok === true && !((await rpcOf(A, 'my_invitations')) || []).some(i => i.target_name === L2.name) && ((await A.rest('GET', 'lists?select=id&id=eq.' + L2.id)).json || [1]).length === 0);
  await A.rest('DELETE', `invite_blocks?profile_id=eq.${A.uid}&blocked_id=eq.${MK.uid}`);
  check(G, 'guest A: may delete its own block (admin-free unblock over REST)', ((await A.rest('GET', `invite_blocks?select=blocked_id&profile_id=eq.${A.uid}`)).json || [1]).every(b => b.blocked_id !== MK.uid));

  // Maksym removes A from L1 in the Share dialog: 0 rows for A
  await openListShare(M, L1.id);
  check(G, 'owner: the Share dialog lists A as a member with Remove', await M.wait(`!!document.querySelector('#sh-people [data-remove="${A.uid}"]')`, 8000));
  await M.click(`#sh-people [data-remove="${A.uid}"]`);
  xA.lists.delete(L1.id);
  check(G, 'guest A: after removal, 0 rows of the list and its items', await until(async () => ((await A.rest('GET', 'lists?select=id&id=eq.' + L1.id)).json || [1]).length === 0 && ((await A.rest('GET', 'items?select=id&list_id=eq.' + L1.id)).json || [1]).length === 0));
  // a re-share after removal is an invitation again (an earlier one exists): nothing of the list before Accept; cleanup revokes it
  await closeDialogs(M); await openListShare(M, L1.id); await shareInDialog(M, aEmail, 'viewer');
  const inv4 = await until(async () => ((await rpcOf(A, 'my_invitations')) || []).find(i => i.kind === 'list' && i.target_name === L1.name));
  check(G, 'guest A: a re-share after removal needs Accept (an invitation); nothing of the list before it', !!inv4 && ((await A.rest('GET', 'lists?select=id&id=eq.' + L1.id)).json || [1]).length === 0);
  await closeDialogs(M);
  await guestCheck(G, 'guest A', A, xA, 'at the end: only its own rows');
  await closeDialogs(AP); await AP.ev('dispatchEvent(new Event("focus")),true');
  check(G, 'guest A: the list leaves the page', await AP.wait(`!document.querySelector('[data-list="${L1.id}"]') && LISTS.every(l=>l.owner_id===me.id)`, 10000));
  check(G, `guest A: ${onlyHosts()}`, !strayHosts(AP.hosts, SUPA, ORIGIN).length, [...AP.hosts].join(', '));
  check(G, 'guest A: no console errors', !AP.errors.length, AP.errors.slice(0, 2).join(' / '));
  await AP.close();

  // A ↔ B: two guests never meet except through a share A makes in the UI
  if (gb.missing.length) {
    skip(G, 'guest A and guest B: list share through the UI, nothing before Accept, tags only after the Default is shared, removal gives 0 rows', 'env missing: ' + gb.missing.join(', '));
    return;
  }
  const Bc = await loginGuest(G, 'guest-b', 'guest B');
  if (!Bc) return;
  const bEmail = Bc.session.user.email, xB = { lists: new Set(), tagLists: new Set() };
  await guestCheck(G, 'guest B', Bc, xB, 'reads nothing of A or the household');
  // one list for every run (slug guests-e2e-a), restored here and archived again by cleanup: guest_lists_total stays untouched
  let LA = ((await A.rest('GET', `lists?select=id,slug,name,archived_at&slug=eq.guests-e2e-a&owner_id=eq.${A.uid}`)).json || [])[0];
  if (LA && LA.archived_at) await A.rest('PATCH', 'lists?id=eq.' + LA.id, { archived_at: null });
  if (!LA) { const r = await A.rest('POST', 'rpc/create_list', { p_name: 'Guests e2e A', p_slug: 'guests-e2e-a', p_shared: false }); if (!r.ok) throw new Error('create_list failed: ' + r.err.message); LA = { id: r.json, slug: 'guests-e2e-a', name: 'Guests e2e A' }; }
  guestUndo.push(async () => { await A.rest('PATCH', `items?list_id=eq.${LA.id}&deleted_at=is.null`, { deleted_at: new Date().toISOString() }); await A.rest('PATCH', 'lists?id=eq.' + LA.id, { archived_at: new Date().toISOString() }); });
  const itA = (await A.rest('POST', 'items', { list_id: LA.id, category: 'task', title: `${RUN} A to B`, quadrant: 'B' }, { Prefer: 'return=representation' })).json[0];
  if (aTag) await A.rest('POST', 'item_tags', { item_id: itA.id, tag_id: aTag.id });
  const AP2 = await tab(B, await ctx(B));
  await open(AP2, await grantFor('guest-a'));
  await openListShare(AP2, LA.id); await shareInDialog(AP2, bEmail, 'viewer');
  // a first share joins B at once; B had an invitation for this list in an earlier run, so then it is one again and needs Accept
  guestUndo.push(async () => { for (const p of await people(A, LA.id)) if (p.state === 'pending') await rpcOf(A, 'revoke_invite', { p_invite: p.invite_id }); });
  guestUndo.push(() => A.rest('DELETE', `list_members?list_id=eq.${LA.id}&profile_id=eq.${Bc.uid}`));
  const BP = await tab(B, await ctx(B), { width: 390, height: 844 });
  check(G, 'guest B: opens signed in at 390×844', await open(BP, await grantFor('guest-b')));
  const invB = await until(async () => ((await rpcOf(Bc, 'my_invitations')) || []).find(i => i.target_name === LA.name) || (((await Bc.rest('GET', 'lists?select=id&id=eq.' + LA.id)).json || []).length ? 'joined' : null));
  if (invB && invB !== 'joined') {
    check(G, 'guest B: a re-share of A\'s list is an invitation; before Accept nothing of the list', ((await Bc.rest('GET', 'items?select=id&list_id=eq.' + LA.id)).json || [1]).length === 0 && ((await Bc.rest('GET', 'lists?select=id&id=eq.' + LA.id)).json || [1]).length === 0);
    check(G, 'guest B: Accept in Account menu, Sharing', await openSharingMenu(BP, invB.id));
    await BP.click(`[data-accept="${invB.id}"]`);
  } else check(G, 'guest B: A\'s first share joins B at once (no Accept)', invB === 'joined');
  xB.lists.add(LA.id);
  check(G, 'guest B: A\'s list and item, and none of A\'s tags', await until(async () => ((await Bc.rest('GET', 'items?select=id&deleted_at=is.null&list_id=eq.' + LA.id)).json || []).length === 1) && ((await Bc.rest('GET', 'item_tags?select=tag_id&item_id=eq.' + itA.id)).json || [1]).length === 0);
  await guestCheck(G, 'guest B', Bc, xB, 'only A\'s shared list added');
  await rpcOf(A, 'share_tag_list', { p_tag_list: aDef.id, p_email: bEmail, p_role: 'viewer', p_join: true });
  const invBt = await until(async () => ((await rpcOf(Bc, 'my_invitations')) || []).find(i => i.kind === 'tag_list') || (((await Bc.rest('GET', 'tag_lists?select=id&id=eq.' + aDef.id)).json || []).length ? 'joined' : null));
  guestUndo.push(() => rpcOf(Bc, 'leave_tag_list', { p_tag_list: aDef.id }));
  if (invBt && invBt !== 'joined') await rpcOf(Bc, 'accept_invite', { p_invite: invBt.id });
  xB.tagLists.add(aDef.id);
  check(G, 'guest B: A\'s tag shows on the shared item once A\'s Default is shared', !aTag || await until(async () => ((await Bc.rest('GET', 'item_tags?select=tag_id&removed_at=is.null&item_id=eq.' + itA.id)).json || []).some(x => x.tag_id === aTag.id)));
  await guestCheck(G, 'guest B', Bc, xB, 'still no household row');
  await closeDialogs(BP); await BP.ev('dispatchEvent(new Event("focus")),true'); await BP.wait(`!!document.querySelector('[data-list="${LA.id}"]')`, 10000);
  for (const [w, h] of [[390, 844], [1440, 900]]) { await BP.size(w, h); await sleep(600); await BP.shot(`guests-b-board-${w}x${h}`); }
  await A.rest('DELETE', `list_members?list_id=eq.${LA.id}&profile_id=eq.${Bc.uid}`);
  await rpcOf(Bc, 'leave_tag_list', { p_tag_list: aDef.id });
  check(G, 'guest B: after A removes B, 0 rows of the list, its items and A\'s tags', ((await Bc.rest('GET', 'items?select=id&list_id=eq.' + LA.id)).json || [1]).length === 0 && ((await Bc.rest('GET', 'tags?select=id&tag_list_id=eq.' + aDef.id)).json || [1]).length === 0);
  check(G, 'guest B: no console errors', !BP.errors.length, BP.errors.slice(0, 2).join(' / '));
  await BP.close(); await AP2.close();
}

// ---- request: the public sign-in page (signin.html at /signin; /request is a 301 alias on the host) ----
// Every state, with Supabase Auth and the two RPCs answered by Fetch interception: nothing reaches the database and no login is
// needed. Without --url the page is served from 127.0.0.1 (Google sign-in needs an http(s) origin) with the deploy's CSP for
// signin.html, so a second inline script or a stray host shows up as a security error. A let-in login goes on to `next`
// (/board/ or /app/), which the local server answers with a stub page.
const REQ_EMAIL = 'stranger@example.invalid';
const REQ_AT = '2026-10-28T21:41:00.000Z', REQ_DECIDED = '2026-10-29T08:05:00.000Z';
const reqDir = () => path.dirname(PAGE);
// the host the page talks to: the config next to the page (the same values the deploy publishes)
function reqSupaHost() {
  const box = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(reqDir(), 'config', 'tasksdashboard.config.js'), 'utf8'), box, { timeout: 1000 });
  return new URL(box.window.TD_CONFIG.supabaseUrl).host;
}
function serveRequestPage(supa) {
  const html = fs.readFileSync(path.join(reqDir(), 'signin.html'), 'utf8');
  const hashes = [...html.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script\s*>/gi)].filter(m => !/\ssrc\s*=/i.test(m[1] || ''))
    .map(m => `'sha256-${crypto.createHash('sha256').update(m[2].replace(/\r\n?/g, '\n'), 'utf8').digest('base64')}'`);
  const csp = `default-src 'none'; script-src 'self' ${hashes.join(' ')}; style-src 'unsafe-inline'; img-src 'self' data:; connect-src https://${supa}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`;
  const stub = path.join(OUT, 'signin-next-stub.html');
  fs.writeFileSync(stub, '<!doctype html><title>stub</title><p>next page</p>');
  const files = { '/signin': ['signin.html', 'text/html; charset=utf-8'], '/signin.html': ['signin.html', 'text/html; charset=utf-8'],
    '/board/': [stub, 'text/html; charset=utf-8'], '/app/': [stub, 'text/html; charset=utf-8'],
    '/config/tasksdashboard.config.js': [path.join('config', 'tasksdashboard.config.js'), 'text/javascript; charset=utf-8'] };
  const srv = http.createServer((q, r) => {
    const f = files[new URL(q.url, 'http://x').pathname];
    if (!f) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { 'Content-Type': f[1], 'Content-Security-Policy': csp, 'Cache-Control': 'no-store' });
    r.end(fs.readFileSync(path.isAbsolute(f[0]) ? f[0] : path.join(reqDir(), f[0])));
  });
  return new Promise(res => srv.listen(0, '127.0.0.1', () => res({ srv, origin: 'http://127.0.0.1:' + srv.address().port, scripts: hashes.length })));
}
// S: { back, token(), mine(), request(), hold, calls } - each answer is [status, body]; body undefined = empty
async function stubRequestApi(T, S, supa) {
  await T.send('Fetch.enable', { patterns: fetchPatterns(`https://${supa}/*`) });
  T.paused = async p => {
    const cors = [{ name: 'Access-Control-Allow-Origin', value: '*' }];
    if (p.request.method === 'OPTIONS') return T.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 204, body: '', responseHeaders: cors.concat([
      { name: 'Access-Control-Allow-Methods', value: 'GET,POST,OPTIONS' }, { name: 'Access-Control-Allow-Headers', value: 'apikey,authorization,content-type' }, { name: 'Access-Control-Max-Age', value: '0' }]) }).catch(() => {});
    const reply = ([status, body], extra = []) => T.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: status,
      responseHeaders: cors.concat(body === undefined ? [] : [{ name: 'Content-Type', value: 'application/json' }], extra),
      ...(body === undefined ? {} : { body: Buffer.from(JSON.stringify(body)).toString('base64') }) }).catch(() => {});
    const u = new URL(p.request.url), h = p.request.headers || {};
    S.calls.push({ path: u.pathname, search: u.search, body: p.request.postData || '', bearer: h.Authorization || h.authorization || '', apikey: !!(h.apikey || h.Apikey) });
    if (u.pathname === '/auth/v1/authorize') { S.authorize = u; return reply([302], [{ name: 'Location', value: S.back + '?code=e2e-code' }]); }
    if (u.pathname === '/auth/v1/token') return reply(S.token());
    if (u.pathname === '/auth/v1/logout') return reply([204]);
    if (u.pathname === '/rest/v1/rpc/my_access_request') return reply(S.mine());
    if (u.pathname === '/rest/v1/rpc/request_access') { if (S.hold) await S.hold; return reply(S.request()); }
    return reply([404, { message: 'not stubbed in e2e' }]);
  };
}
// the local time the page prints (same machine, same zone)
const reqLocal = t => { const d = new Date(t), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
async function reqShots(T, G, name) {
  const wide = [];
  for (const theme of ['light', 'dark']) {
    await T.theme(theme);
    for (const [w, h] of [[1440, 900], [390, 844]]) {
      await T.size(w, h); await sleep(250);
      await T.shot(`request-${name}-${theme}-${w}x${h}`);
      if (w === 390 && !(await T.ev('document.documentElement.scrollWidth<=innerWidth'))) wide.push(theme + ' ' + await T.ev('document.documentElement.scrollWidth'));
    }
  }
  await T.theme('light'); await T.size(1440, 900);
  check(G, `${name}: screenshots at 1440x900 and 390x844, light and dark; no horizontal scroll at 390 px`, !wide.length, wide.join(', '));
}
async function gRequest() {
  const G = 'request';
  const supa = reqSupaHost();
  const local = ORIGIN ? null : await serveRequestPage(supa);
  const base = ORIGIN || local.origin, page = base + '/signin';
  const at = p => `location.pathname===${JSON.stringify(p)}`;
  const is = s => `document.getElementById("app")?.dataset.state===${JSON.stringify(s)}`;
  const T = await tab(B, await ctx(B));
  const pending = { id: '00000000-0000-4000-8000-00000000a001', status: 'pending', email: REQ_EMAIL, requested_at: REQ_AT, decided_at: null };
  const grant = { access_token: 'e2e-access', refresh_token: 'e2e-refresh', token_type: 'bearer', expires_in: 3600, user: { id: '00000000-0000-4000-8000-0000000000e2', email: REQ_EMAIL } };
  const rpcs = () => S.calls.filter(c => c.path.startsWith('/rest/v1/rpc/')).map(c => c.path.slice(13));
  const S = { back: page, calls: [], hold: null, token: () => [200, grant], mine: () => [200, []], request: () => [200, pending] };
  // my_access_request answers none until request_access ran, then the pending row
  const fresh = () => { let made = false; S.mine = () => [200, made ? [pending] : []]; S.request = () => { made = true; return [200, pending]; }; };
  const signIn = async () => { S.calls.length = 0; await T.click('[data-act=google]'); };
  try {
    await stubRequestApi(T, S, supa);
    await T.go(page);
    check(G, 'signed out: Sign in, an enabled Continue with Google and a /privacy link', await T.wait(is('signedout')) && await T.ev('!document.querySelector("[data-act=google]").disabled') && await T.ev('!!document.querySelector("#app a[href=\'/privacy\']")'));
    if (local) check(G, 'the page has exactly one inline script, and it runs under the deploy\'s CSP', local.scripts === 1 && !T.errors.length, T.errors.slice(0, 2).join(' / '));
    await T.theme('dark'); await sleep(150);
    check(G, 'dark: the system theme switches the page to the dark tokens', (await T.ev('getComputedStyle(document.documentElement).getPropertyValue("--bg").trim()')).toUpperCase() === '#05060C');
    await T.theme('light');
    await reqShots(T, G, 'signed-out');

    // sign in; request_access is held so the sending state can be photographed
    fresh();
    let release; S.hold = new Promise(r => { release = r; });
    await signIn();
    const sending = await T.wait(is('sending'), 15000);
    const a = S.authorize;
    check(G, 'Continue with Google: /auth/v1/authorize with provider google, redirect_to exactly /signin and an s256 challenge',
      !!a && a.searchParams.get('provider') === 'google' && a.searchParams.get('redirect_to') === page && a.searchParams.get('code_challenge_method') === 's256' && /^[A-Za-z0-9_-]{43}$/.test(a.searchParams.get('code_challenge') || ''),
      a ? 'redirect_to ' + a.searchParams.get('redirect_to') : 'no authorize request');
    const tok = S.calls.find(c => c.path === '/auth/v1/token');
    let body = {}; try { body = JSON.parse(tok ? tok.body : '{}'); } catch (e) {}
    check(G, 'the code is swapped with grant_type=pkce and the verifier, and leaves the address bar', !!tok && /grant_type=pkce/.test(tok.search) && body.auth_code === 'e2e-code' && /^[A-Za-z0-9_-]{43,128}$/.test(body.code_verifier || '') && await T.ev('location.search===""&&location.pathname==="/signin"'));
    check(G, 'sending: shown while request_access is on its way', sending);
    await reqShots(T, G, 'sending');
    release(); S.hold = null;
    const sent = await T.wait(is('sent'), 15000);
    const txt = await T.text('#app');
    check(G, 'sent: the coffee break, "Your request is sent. We\'ll let you in soon." and the request time', sent && await T.has('#app svg.coffee') && txt.includes('Your request is sent. We\'ll let you in soon.') && txt.includes(reqLocal(REQ_AT)) && txt.includes(REQ_EMAIL), txt.slice(0, 120));
    check(G, 'sent: my_access_request, request_access, my_access_request, each with the user\'s token and the publishable key',
      rpcs().join() === 'my_access_request,request_access,my_access_request,my_telegram_link' && S.calls.filter(c => c.path.startsWith('/rest/')).every(c => c.bearer === 'Bearer e2e-access' && c.apikey), rpcs().join());
    check(G, 'no board data is read (only auth and the two access RPCs)', S.calls.every(c => /^\/auth\/v1\/(authorize|token|logout)$/.test(c.path) || /^\/rest\/v1\/rpc\/(my_access_request|request_access|my_telegram_link)$/.test(c.path)), S.calls.map(c => c.path).join(' '));
    await reqShots(T, G, 'sent');

    // a reload keeps the session (this tab) and writes nothing
    S.calls.length = 0; S.mine = () => [200, [pending]];
    await T.reload();
    check(G, 'reload: the pending request again, without a second request_access', await T.wait(is('sent')) && rpcs().join() === 'my_access_request,my_telegram_link', rpcs().join());

    S.mine = () => [200, Object.assign({}, pending, { status: 'approved', decided_at: REQ_DECIDED })];
    await T.reload();
    check(G, 'approved (a row, not an array): forwarded to /board/ with location.replace (no next given)', await T.wait(at('/board/'), 15000));
    await T.go(page + '?next=/app/');
    check(G, 'approved, opened with ?next=/app/: forwarded to /app/', await T.wait(at('/app/'), 15000));
    await T.go(page + '?next=' + encodeURIComponent('//evil.example'));
    check(G, 'approved, opened with ?next=//evil.example: forwarded to /board/ only', await T.wait(at('/board/'), 15000));

    S.mine = () => [200, [Object.assign({}, pending, { status: 'declined', decided_at: REQ_DECIDED })]];
    await T.go(page);
    check(G, 'declined: Request declined with the decision time', await T.wait(is('declined')) && (await T.text('#app')).includes(reqLocal(REQ_DECIDED)));
    await reqShots(T, G, 'declined');

    // Use another account: logout, the tab forgets the session
    S.calls.length = 0;
    await T.click('[data-act=signout]');
    check(G, 'Use another account: signed out, logout sent, the session gone from this tab', await T.wait(is('signedout')) && await until(async () => S.calls.some(c => c.path === '/auth/v1/logout'), 5000) && await T.ev('sessionStorage.getItem("td.request.auth")===null'));

    // the caps of db/015 (54000): try later
    S.mine = () => [200, []]; S.request = () => [400, { code: '54000', message: 'access requests are capped', details: null, hint: null }];
    await signIn();
    check(G, 'cap reached (54000): Try again later', await T.wait(is('cap'), 15000) && /Try again tomorrow/.test(await T.text('#app')));
    await reqShots(T, G, 'cap');

    // db/015 answers null when there is no request; a household member is refused with 22023
    await T.click('[data-act=signout]'); await T.wait(is('signedout'));
    S.mine = () => [200, null]; S.request = () => [400, { code: '22023', message: 'household members already have access', details: null, hint: null }];
    await signIn();
    check(G, 'a household member (22023 "already have access", my_access_request null): forwarded to /board/', await T.wait(at('/board/'), 15000) && rpcs().join() === 'my_access_request,request_access', rpcs().join());

    // a server error, then Try again (the forwarded tab still holds its session: forget it first)
    await T.ev('sessionStorage.clear(),true');
    await T.go(page); await T.wait(is('signedout'));
    S.request = () => [500, { code: 'XX000', message: 'e2e server error' }];
    await signIn();
    check(G, 'error: the server\'s message and Try again', await T.wait(is('error'), 15000) && (await T.text('#app .msg')).includes('e2e server error') && await T.has('[data-act=retry]'));
    await reqShots(T, G, 'error');
    fresh();
    await T.click('[data-act=retry]');
    check(G, 'Try again: the request goes through and shows as sent', await T.wait(is('sent'), 15000));

    // refusals on the way back from Google
    await T.click('[data-act=signout]'); await T.wait(is('signedout'));
    await T.go(page + '?error=access_denied&error_description=The+user+cancelled+the+sign-in');
    check(G, 'Google cancelled: signed out with the reason, the address cleaned', await T.wait(is('signedout')) && /cancelled/.test(await T.text('#app .msg')) && await T.ev('location.search===""'));
    await T.go(page + '?error=server_error&error_code=unexpected_failure&error_description=TasksDashboard+is+full+right+now');
    check(G, 'the sign-up cap of the hook: Try again later with its message', await T.wait(is('cap')) && /full right now/.test(await T.text('#app')));
    await T.go(page + '?code=stale-code');
    check(G, 'a code without a verifier in this tab: signed out, sign-in expired', await T.wait(is('signedout')) && /expired/.test(await T.text('#app .msg')));

    check(G, 'no console errors or CSP violations', !T.errors.length, T.errors.slice(0, 2).join(' / '));
    const hosts = [...T.hosts].filter(h => h !== supa && h !== new URL(base).host);
    check(G, `only ${supa} and the page origin are contacted`, !hosts.length, hosts.join(', '));
  } finally {
    await unintercept(T).catch(() => {});
    if (!ORIGIN) {
      // file://: no origin to come back to, so the button is off and the page says where to open it
      try {
        await T.go(pathToFileURL(path.join(reqDir(), 'signin.html')).href);
        check(G, 'file://: Continue with Google is off, with the https hint', await T.wait(is('signedout')) && await T.ev('document.querySelector("[data-act=google]").disabled') && /https address/.test(await T.text('#app')));
      } catch (e) { check(G, 'file:// page opens', false, e.message); }
    }
    await T.close().catch(() => {});
    if (local) local.srv.close();
  }
}

const t0 = Date.now();
try {
  await setup();
  B = await launch();
  const run = { auth: gAuth, data: gData, sync: gSync, archive: gArchive, errors: gErrors, ui: gUi, filters: gFilters, lists: gLists, searchrow: gSearchRow, appfilters: gAppFilters, links: gLinks, card: gCard, harness: gHarness, answers: gAnswers, guests: gGuests, request: gRequest, smoke: gSmoke };
  // errors creates the Cyrillic list that data moves an item into, so errors runs before data when both are asked for
  const order = ['smoke', 'auth', 'errors', 'data', 'sync', 'archive', 'ui', 'filters', 'lists', 'searchrow', 'appfilters', 'links', 'card', 'harness', 'answers', 'guests', 'request'].filter(g => want.includes(g));
  for (const g of order) {
    try { await run[g](); } catch (e) { check(g, 'group ran to the end', false, e.message); }
  }
} catch (e) {
  check('setup', 'setup', false, e.message);
} finally {
  // the browser goes first: an open page saving its preferences late would undo the restore in cleanup
  if (B) { B.close(); await sleep(800); }
  try { await cleanup(); } catch (e) { leftovers.push('cleanup failed: ' + e.message); }
  for (const c of clients.reverse()) await c.close();
  const report = ['# TasksDashboard e2e', '', `Run \`${RUN}\`, ${new Date().toISOString()}, ${Math.round((Date.now() - t0) / 1000)} s. Page \`${ORIGIN ? ORIGIN + PAGE_PATH + (ACCESS ? '` (Access service token)' : '`') : PAGE + '`'}. Groups: ${want.join(', ')}. Logins from the env file; no values printed.`, '',
    `**${pass} of ${pass + fail} passed${skipped ? `, ${skipped} skipped` : ''}.**`, '', '| Group | Check | Result | Note |', '|---|---|---|---|', ...rows, '', '## Leftovers', '', ...(leftovers.length ? leftovers.map(x => '- ' + x) : ['- none']), '',
    ...(reviewApiTimes.length ? ['## Review API (rpc/review_report)', '', '| Login | ms | rows | weeks |', '|---|---|---|---|', ...reviewApiTimes.map(k => `| ${k.who} | ${k.ms} | ${k.rows} | ${k.weeks} |`), ''] : []),
    ...(timelineTimes.length ? ['## Timeline render (td:tl-render)', '', '| rows | ms |', '|---|---|', ...timelineTimes.map(k => `| ${k.rows} | ${k.ms} |`), ''] : []),
    ...(kpiTimes.length ? ['## KPI read', '', '| Login | ms | items | events | lists | via |', '|---|---|---|---|---|---|', ...kpiTimes.map(k => `| ${k.who} | ${k.ms} | ${k.items} | ${k.events} | ${k.lists} | ${k.via} |`), ''] : []),
    'Screenshots: the `*.png` files next to this report.'].join('\n');
  fs.writeFileSync(path.join(OUT, 'e2e-report.md'), report + '\n');
  console.log(`${pass} of ${pass + fail} passed${skipped ? `, ${skipped} skipped` : ''}; report ${path.join(OUT, 'e2e-report.md')}`);
  process.exitCode = fail ? 1 : 0;
}
