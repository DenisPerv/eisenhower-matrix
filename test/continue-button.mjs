// Page test for homeos-tasks#208: a click on Continue in Claude that opens nothing (no protocol handler, the window keeps focus)
// shows a toast with the reason and a Copy command button within 2 s; a task with no session gets no button.
// node test/continue-button.mjs [--url <board url>]   (default: the local server on port 8788, path /board/)
// No sign-in, no secret: fixture tasks are built by the page's own core (TDCore.continueLink) and clicked in the signed-out page, so the page's click listener runs. Exit 0 when every check passes.
// The browser is found from the environment's program folders (Chrome, then Edge), or from --browser <exe>.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const URL_ = arg('--url', 'http://localhost:8788/board/');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SID = '5168303d-609e-4627-bad9-78d02d71674a';

function findBrowser() {
  const own = arg('--browser');
  const env = k => process.env[k] || '';
  const c = [own,
    env('ProgramFiles') && path.join(env('ProgramFiles'), 'Google', 'Chrome', 'Application', 'chrome.exe'),
    env('ProgramFiles(x86)') && path.join(env('ProgramFiles(x86)'), 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    env('LOCALAPPDATA') && path.join(env('LOCALAPPDATA'), 'Google', 'Chrome', 'Application', 'chrome.exe')];
  return c.find(p => p && fs.existsSync(p));
}

const checks = []; let failed = 0;
const check = (what, ok, note) => { if (!ok) failed++; checks.push(`${ok ? 'pass' : 'FAIL'} ${what}${note ? ' (' + note + ')' : ''}`); console.log(checks[checks.length - 1]); };

const exe = findBrowser();
if (!exe) { console.log('FAIL no Chrome or Edge found (pass --browser <exe>)'); process.exit(1); }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cont-'));
const proc = spawn(exe, ['--headless=new', '--user-data-dir=' + dir, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank'], { stdio: 'ignore', windowsHide: true });
const portFile = path.join(dir, 'DevToolsActivePort');
for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('DevTools connection failed')); });
let id = 0; const waiting = new Map();
ws.onmessage = m => { const msg = JSON.parse(m.data); if (msg.id && waiting.has(msg.id)) { const w = waiting.get(msg.id); waiting.delete(msg.id); msg.error ? w.rej(new Error(msg.error.message)) : w.res(msg.result); } };
const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; waiting.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });

try {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  const ev = async expr => { const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text); return r.result.value; };
  await s('Page.enable'); await s('Runtime.enable');
  await s('Page.navigate', { url: URL_ });
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) { await sleep(150); try { ready = await ev(`typeof TDCore === 'object' && typeof TDCore.continueFeedback === 'function' && document.readyState === 'complete'`); } catch (e) {} }
  check('page loads with the core helper', ready, URL_);
  const withS = `{ num: 207, ai: { sessions: [{ role: 'plan', session_id: '${SID}' }, { role: 'do', session_id: '${SID}' }] } }`;
  const src = await (await fetch(URL_)).text();
  const html = await ev(`(() => { const c = TDCore.continueLink(${withS}, 'homeos-tasks'); return c ? '<a class="fref fcont" href="' + c.href + '" data-cmd="' + c.command + '">' : ''; })()`);
  check('task with a session gets the button with data-cmd', src.includes(`data-cmd="' + esc(c.command)`) && html.includes('data-cmd="claude --resume ' + SID + ' --fork-session"'));
  check('tooltip names the real installer path', (await ev('TDCore.CONTINUE_INSTALL')) === 'HomeOS-TasksBoardHarness/tools/install-continue-handler.ps1' && src.includes("run ' + C.CONTINUE_INSTALL + ' once") && !src.includes('tools/continue/install-continue-handler.ps1 once'));
  check('task with no session gets no button', (await ev(`TDCore.continueLink({ num: 1, ai: { sessions: [] } }, 'homeos-tasks')`)) === null && (await ev(`TDCore.continueLink({ num: 2 }, 'homeos-tasks')`)) === null && src.includes("if (!c) return '';"));
  // the protocol launch opens nothing and the window keeps focus: the silent case of #207
  await ev(`(() => { const w = document.createElement('div'); w.id = 'cont-fixture'; w.innerHTML = ${JSON.stringify(html)} + 'Continue in Claude</a>'; document.body.append(w); const a = w.querySelector('a.fcont'); a.addEventListener('click', e => e.preventDefault()); a.click(); return true; })()`);
  const t0 = Date.now(); let toast = null;
  while (Date.now() - t0 < 2000 && !toast) { await sleep(100); toast = await ev(`(() => { const t = document.querySelector('.toast.cont-toast'); return t ? { text: t.textContent, copy: !!t.querySelector('button.cont-copy') } : null; })()`); }
  check('toast with the reason within 2 s', !!toast && /Nothing opened on this computer/.test(toast.text) && toast.text.includes('install-continue-handler.ps1'), toast ? (Date.now() - t0) + ' ms' : 'no toast');
  check('toast has a Copy command button', !!toast && toast.copy);
} catch (e) { check('run', false, e.message.split('\n')[0]); }
finally { try { ws.close(); } catch (e) {} try { proc.kill(); } catch (e) {} setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} }, 1500); }
console.log(`${checks.length - failed}/${checks.length} pass`);
process.exitCode = failed ? 1 : 0;
