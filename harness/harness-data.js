// Eisenhower Harness page: pure helpers between the server's run model (scripts/runs.js readRun) and the page (harness.js).
// No network and no document of their own (gateControl is handed its element factory), so test/harness-data.test.js runs them in Node. Nothing here invents a value: a fact the run did not record stays null.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.HarnessData = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const LIVE_STATES = ["running", "starting"];
  const KIND_KEYS = ["input", "output", "cache_read", "cache_write"];

  // A session's tokens over every model, its subagents' included, with the dollars of each kind.
  function tokOf(stats) {
    const t = { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0, cost: (stats && stats.cost) || 0, c_input: 0, c_output: 0, c_cache_read: 0, c_cache_write: 0, c_web: 0 };
    for (const m of Object.values((stats && stats.by_model) || {})) {
      t.input += m.input; t.output += m.output; t.cache_read += m.cache_read; t.cache_write += m.write_5m + m.write_1h; t.requests += m.requests;
      const k = m.cost_by_kind || {};
      t.c_input += k.input || 0; t.c_output += k.output || 0; t.c_cache_read += k.cache_read || 0; t.c_cache_write += k.cache_write || 0; t.c_web += k.web_search || 0;
    }
    return t;
  }

  // The list of a mother from her name when the record has none: mother-<slug>, mother-<slug>-2.
  const listOfMother = (name) => name.replace(/^mother-/, "").replace(/-\d+$/, "");
  // "2026-11-05--13-19" as a time: the fallback for a master with no transcript.
  const tsTime = (ts) => { const m = /^(\d{4}-\d\d-\d\d)--(\d\d)-(\d\d)/.exec(ts); return m ? new Date(`${m[1]}T${m[2]}:${m[3]}:00`).toISOString() : null; };

  // What the three controls offer for a session: the table in the plan and docs/eisenhower-agent-framework.md.
  function controlsFor(state, role, sessionId, task) {
    const sid = UUID.test(sessionId || "") ? sessionId : null;
    const running = LIVE_STATES.includes(state);
    const worker = role !== "master" && state !== "unknown";
    const hint = !worker ? null : state === "stopped" || state === "taken-over" ? "spawn.js release" : ["failed", "timeout", "lost", "stuck"].includes(state) ? "spawn.js takeover" : null;
    return {
      stop: !!sid && worker && running,
      continue_headless: !!sid && worker && ["stopped", "taken-over", "failed", "timeout", "lost", "stuck"].includes(state),
      // W4-7: the two buttons of spawn.js takeover and release (harness-actions.js SESSION_ACTIONS, db/031 action check); takeover stops a
      // running one first, release gives a paused one's task back to the board
      takeover: !!sid && worker && ["running", "starting", "stopped", "failed", "timeout", "lost", "stuck"].includes(state),
      release: !!sid && worker && ["stopped", "taken-over"].includes(state),
      continue_in_claude: sid && task && (role === "do" || role === "plan") ? continueUrl(sid, task) : null,
      copy: sid ? `claude --resume ${sid} --fork-session` : null,
      hint,
    };
  }
  const continueUrl = (sid, ref) => `homeos-claude://continue?sid=${encodeURIComponent(sid)}&ref=${encodeURIComponent(ref)}`;

  // Pure: running total of a session at time t, from its [ms, dollars] points.
  function spendAt(spend, t) {
    let lo = 0, hi = (spend || []).length - 1, v = 0;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (spend[mid][0] <= t) { v = spend[mid][1]; lo = mid + 1; } else hi = mid - 1; }
    return v;
  }

  // Pure: a task's state at time t from its history; before its first sighting, that first state.
  function stateAt(hist, t, fallback) {
    if (!hist || !hist.length) return fallback;
    let v = hist[0].state;
    for (const h of hist) { if (Date.parse(h.at) <= t) v = h.state; else break; }
    return v;
  }

  // W3-7 (C14): which device made a file and why. Writers (lib/outputs.js meta) put YAML front matter on a .md file and a _meta key
  // in a .json record: device, person of the device, run id, session and role, task gid, purpose. The page shows the device and purpose;
  // it never renders the block itself. Pure; a file without the block gives meta null and its text unchanged.
  const META_KEYS = { device: "device", host: "device", person: "person", device_person: "person", run: "run", run_id: "run", session: "session",
    role: "role", task: "task", task_gid: "task", gid: "task", purpose: "purpose", written_at: "at", at: "at" };
  function normMeta(m) {
    if (!m || typeof m !== "object" || Array.isArray(m)) return null;
    const out = {};
    for (const [k, v] of Object.entries(m)) { const key = META_KEYS[String(k).toLowerCase()]; if (key && v != null && String(v).trim() && out[key] == null) out[key] = String(v).trim().slice(0, 200); }
    return Object.keys(out).length ? out : null;
  }
  const FRONT = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
  function fileMeta(text) {
    if (text == null) return { meta: null, body: text };
    const t = String(text), m = FRONT.exec(t);
    if (!m) return { meta: null, body: t };
    const raw = {};
    for (const line of m[1].split(/\r?\n/)) { const kv = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/.exec(line); if (kv) raw[kv[1]] = kv[2].replace(/^(["'])(.*)\1$/, "$2"); }
    const meta = normMeta(raw);
    return meta ? { meta, body: t.slice(m[0].length).replace(/^\s*\r?\n/, "") } : { meta: null, body: t };   // a block with none of the keys is not ours: left as it is
  }
  const jsonMeta = (obj) => (obj && typeof obj === "object" ? normMeta(obj._meta) : null);
  // The first of several metas for each key: the record's own block first, then the files'.
  function pickMeta(...ms) { const out = {}; for (const m of ms) if (m) for (const [k, v] of Object.entries(m)) if (out[k] == null) out[k] = v; return Object.keys(out).length ? out : null; }
  // "Made on <device> (<person>) · <purpose>", or null when nothing was recorded.
  function metaLine(m, lead = "Made on") {
    if (!m || (!m.device && !m.purpose)) return null;
    return [m.device ? `${lead} ${m.device}${m.person ? ` (${m.person})` : ""}` : null, m.purpose || null].filter(Boolean).join(" · ");
  }
  const REPORT_KIND = /^(DONE|CANNOT|STOPPED|HAND OFF)/;
  // A report whose text may carry front matter: the body, its kind and first line from the body, the block as meta.
  function reportWithMeta(r) {
    if (!r || r.text == null) return r || null;
    const { meta, body } = fileMeta(r.text);
    const own = normMeta(r.meta);
    if (!meta) return own ? { ...r, meta: own } : r;
    const trimmed = String(body).trim(), first = trimmed.split(/\r?\n/)[0] || "";
    return { ...r, text: trimmed, first: r.kind ? r.first : first, kind: r.kind || (REPORT_KIND.exec(first) || [])[1] || null, meta: pickMeta(own, meta) };
  }

  // The run as the page uses it. Restarted mothers of a list become rows of the first one's block; a successor master stays a master.
  function toHarness(run) {
    const out = run.sessions.map((s) => {
      const bf = fileMeta(s.brief), report = reportWithMeta(s.report);
      const meta = pickMeta(normMeta(s.meta), normMeta(s._meta), bf.meta, report && report.meta);
      const running = LIVE_STATES.includes(s.state);
      const started = s.started_at || (s.stats && s.stats.first_at) || null;
      const ended = running ? null : s.ended_at || (s.stats && s.stats.last_at) || started;
      const list = s.list || (s.role === "mother" ? listOfMother(s.name) : null);
      return { name: s.name, role: s.role, parent: s.parent, started_by: s.parent, state: s.state, task: s.task, tasks: s.tasks || [], goal: s.goal, title: s.title, model: s.model, list,
        started_at: started, ended_at: ended, session_id: s.session_id, resume: s.resume, attempt: s.attempt || 0, result_of: s.result_of || [], mode: s.mode || null, effective: s.effective || null, why: Array.isArray(s.why) ? s.why : [], permission_denials: s.permission_denials == null ? null : s.permission_denials,
        active: (s.stats && s.stats.active) || [], tok: tokOf(s.stats), own_requests: s.stats ? s.stats.requests : 0, sub_requests: s.stats ? s.stats.subagent_requests : 0,
        tools: s.stats ? s.stats.tools : null, context: s.stats ? s.stats.context : null, spend: (s.stats && s.stats.spend) || [], by_model: (s.stats && s.stats.by_model) || {},
        no_price: (s.stats && s.stats.no_price) || [], agents: (s.stats && s.stats.agents) || [], report: report || null, brief: bf.body || null,
        meta, device: (meta && meta.device) || s.device || null, purpose: (meta && meta.purpose) || null, files: { record: pickMeta(normMeta(s.meta), normMeta(s._meta)), brief: pickMeta(normMeta(s.brief_meta), bf.meta, normMeta(s.files_meta && s.files_meta.brief)), report: (report && report.meta) || normMeta(s.files_meta && s.files_meta.report) || null },   // W4-8: runs.js gives a stripped file's block in files_meta
        transcript_missing: !s.stats, cost_usd: s.cost_usd || null, restart_of: null, controls: controlsFor(s.state, s.role, s.session_id, s.task) };
    });
    const master = out.find((s) => s.name === "master");
    const firstKid = out.filter((s) => s.started_at).map((s) => s.started_at).sort()[0];
    if (master && !master.started_at) master.started_at = firstKid || tsTime(run.ts);
    for (const s of out) if (!s.started_at) s.started_at = master.started_at;
    if (master && !LIVE_STATES.includes(master.state) && !master.ended_at) master.ended_at = master.started_at;

    const first = {}, rename = {};
    for (const s of out.filter((x) => x.role === "mother").sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)))) {
      if (!first[s.list]) first[s.list] = s.name; else { s.restart_of = first[s.list]; rename[s.name] = first[s.list]; }
    }
    for (const s of out) if (rename[s.parent]) s.parent = rename[s.parent];
    for (const s of out) if (rename[s.name]) s.parent = rename[s.name];
    // A session with no list of its own belongs to its mother's.
    const byName = Object.fromEntries(out.map((s) => [s.name, s]));
    for (const s of out) if (!s.list && byName[s.parent] && byName[s.parent].role === "mother") s.list = byName[s.parent].list;

    const history = {};
    for (const h of run.board_history || []) (history[h.ref] = history[h.ref] || []).push(h);
    const tasks = (run.tasks || []).map((t) => ({ ...t, state: t.state === "other" && (t.why_not || []).some((w) => /^held by/.test(w)) ? "held" : t.state, hist: history[t.ref] || [] }));
    const list_names = {};
    for (const t of tasks) if (t.list && !list_names[t.list]) list_names[t.list] = String(t.ref).replace(/\s*#\d+$/, "").replace(/^HomeOS - /, "");

    const escalations = (run.escalations || []).map((e) => {
      const t = Date.parse(e.at), td = e.decision ? Date.parse(e.decision.at) : e.applied ? Date.parse(e.applied.at) : null;
      const ef = fileMeta(e.text), df = e.decision ? fileMeta(e.decision.text) : null, af = e.applied ? fileMeta(e.applied.text) : null;
      const dec = e.decision ? { ...e.decision, text: df.body } : e.applied ? { ...e.applied, text: af.body } : null;
      const cause = (String(ef.body).split(/\r?\n/).find((l) => l.trim() && !/^Task: #\d+\b/.test(l)) || "").replace(/^#+\s*/, "").trim();
      return { key: e.file, list: e.list, n: String(e.num), t: td && t > td ? td - 60000 : t, td, fixed: !!(td && t > td), origin: e.origin, mother: first[e.list] || e.mother, cause,
        raw: ef.body, decision: dec ? dec.text : null, applied: e.decision && e.applied ? af.body : null, by: dec && /master-/.test(dec.text) ? "the master" : "not recorded",
        card: e.card && typeof e.card === "object" ? e.card : null, device: e.device || (e.card && e.card.device) || null, gid: e.gid || null,
        meta: pickMeta(normMeta(e.meta), ef.meta), decision_meta: e.decision ? pickMeta(normMeta(e.decision.meta), df.meta) : e.applied ? pickMeta(normMeta(e.applied.meta), af.meta) : null };
    }).sort((a, b) => a.t - b.t);

    const dr = fileMeta(run.day_report);
    return { ts: run.ts, live: !run.unclosed && out.some((s) => LIVE_STATES.includes(s.state)), unclosed: !!run.unclosed, offline: !!run.offline, start: run.start, stop: run.stop, stopped_at: run.stopped_at, usage: run.usage || [], usage_start: run.usage_start,
      decisions: run.decisions || [], master_decisions: run.master_decisions || [], mother_decisions: run.mother_decisions || {}, escalations, tasks, day: run.day, planned: run.planned || {},
      wakes: run.wakes, links: (run.links || []).map((l) => (l && l.meta ? { ...l, meta: normMeta(l.meta) } : l)), prices: run.prices || {}, board_at: run.board ? run.board.at : null, suspects: run.board ? run.board.suspects || [] : [],
      counts: run.counts || null, day_report: dr.body == null ? null : dr.body, day_report_meta: pickMeta(normMeta(run.day_report_meta), dr.meta), tokens_md: run.tokens_md, sessions: out, list_names };
  }

  // W4-6 "Waiting for you": the open Delegate cards, one entry each. board: rows the reader could read from the board (transport cards():
  // { id, gid, num, title, list_id, list_slug, list_name, status, delegate: ai.delegate, decision: details.decision, body_md }), so a card
  // raised on a PC that is silent now still shows; board.loaded true means the board answered. esc: the opened run's escalations (toHarness),
  // whose card (escalate-<list>-<n>.json) adds what the board row lacks (device, session) and stands in for the board when it cannot be read.
  // Every field is taken on its own: a missing or withheld one stays null and the rest still shows. Nothing is invented.
  const str = (v, n = 4000) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : null);
  const arr = (v) => (Array.isArray(v) ? v : []);
  function recommendOf(body) {
    const m = /^\s*(?:\*\*)?Recommended:?(?:\*\*)?\s*(.+)$/im.exec(String(body || ""));
    return m ? m[1].replace(/\*\*/g, "").trim().slice(0, 600) : null;
  }
  function cardEntry(d, extra) {
    d = d && typeof d === "object" ? d : {};
    const opts = arr(d.options).map((o) => (typeof o === "string" ? { label: o } : o && typeof o === "object" ? { label: str(o.label, 300), done_by: str(o.done_by, 20), effect: str(o.effect, 300), question: o.question || null } : null)).filter((o) => o && o.label);
    const tried = arr(d.tried).map((t) => (typeof t === "string" ? { step: t } : t && typeof t === "object" ? { step: str(t.step, 300), outcome: str(t.outcome, 120), error: str(t.error, 400), at: str(t.at, 40) } : null)).filter((t) => t && (t.step || t.outcome));
    const need = d.need && typeof d.need === "object" ? Object.keys(d.need).filter((k) => str(d.need[k])).map((k) => k + ": " + str(d.need[k], 300)) : [];
    return Object.assign({ cannot: str(d.cannot, 300), reason: str(d.reason, 1000), summary: str(d.summary, 600), question: str(d.question, 2000), options: opts,
      recommend: str(d.recommend, 600), cls: str(d.class, 12), rule_id: str(d.rule_id, 80), effective_mode: str(d.effective_mode, 40), blocker: str(d.blocker, 20), stopped: str(d.stopped, 600),
      facts: arr(d.facts).map((x) => str(x, 600)).filter(Boolean), tried, need, device: str(d.device, 60) || str(d.host, 60), session: str(d.session, 120), asked_at: str(d.at, 40), yesno: !!d.yesno }, extra);
  }
  // a check card's "## What was done" and "## How to check it" (ai.check.card_body) as the entry's summary and facts
  function checkOf(body) {
    const s = String(body || ""), sec = (h) => { const m = new RegExp("(?:^|\\n)## " + h + "[^\\n]*\\n([\\s\\S]*?)(?=\\n## |$)").exec(s); return m ? m[1].trim() : ""; };
    const done = sec("What was done"), how = sec("How to check it");
    return { question: "Check the result: Accept, or Needs changes with what to change.", summary: done ? done.replace(/\s+/g, " ").slice(0, 600) : null,
      facts: how ? how.split("\n").map((l) => l.replace(/^[-*]\s+/, "").trim()).filter(Boolean).slice(0, 8) : [] };
  }
  // waits(row): optional, whether the person still owes the newest answer (the transport's core personWaits, the board's label rule)
  function waitingCards(board, esc, waits) {
    const out = [], seen = {}, byKey = {};
    const key = (list, n) => String(list || "") + "#" + String(n == null ? "" : n);
    for (const e of esc || []) if (e && e.card) byKey[key(e.list, e.n)] = e;
    for (const r of arr(board && board.rows ? board.rows : board)) {
      // #26 follow-up: the board's Delegate quadrant: an open Delegate card, an open check card, or another open task stored in C
      const dec = r && r.decision && typeof r.decision === "object" ? r.decision : null;
      const check = !!dec && dec.kind === "check" && dec.answer !== 0 && dec.answer !== 1;
      const card = !!(r && r.delegate && r.delegate.card === true && !r.delegate.returned_at);
      if (!r || !(check || card || r.quadrant === "C")) continue;
      if (typeof waits === "function" && !waits(r)) continue;   // answered (or an older round): no longer waiting, as on the board
      const k = key(r.list_slug, r.num), e = byKey[k], c = e && !check ? cardEntry(e.card, {}) : null;
      const x = cardEntry(check ? checkOf(r.check_body) : card ? r.delegate : {}, { kind: check ? "check" : card ? "delegate" : "task", key: k, source: "board", id: r.id || null, gid: r.gid != null ? String(r.gid) : null, num: r.num, list: r.list_slug || null, list_name: r.list_name || null, title: str(r.title, 300) });
      if (!x.recommend) x.recommend = recommendOf(r.body_md);
      if (c) for (const f of ["device", "session", "rule_id", "cls", "effective_mode", "recommend", "question", "cannot", "summary"]) if (!x[f] && c[f]) x[f] = c[f];
      if (c) for (const f of ["facts", "tried", "options", "need"]) if (!x[f].length && c[f].length) x[f] = c[f];
      if (!check && r.decision && r.decision.label_1 && !x.options.length) x.options = [{ label: str(r.decision.label_1, 80) }, { label: str(r.decision.label_0, 80) }].filter((o) => o.label);
      x.esc = e ? e.key : null;
      seen[k] = 1; out.push(x);
    }
    const boardRead = !!(board && board.loaded);
    for (const e of esc || []) {
      const k = e ? key(e.list, e.n) : "";
      if (!e || !e.card || seen[k] || e.decision || boardRead) continue;   // the board answered: a card it does not list is answered
      const t = e.card.task || {};
      out.push(cardEntry(e.card, { key: k, source: "run", id: t.id || null, gid: e.gid || (t.gid != null ? String(t.gid) : null), num: Number(e.n), list: e.list, list_name: null, title: str(t.title, 300), esc: e.key }));
    }
    return out.sort((a, b) => String(a.asked_at || "").localeCompare(String(b.asked_at || "")));
  }

  // #26 follow-up (Maksym, 2026-12-20): only the cards of lists switched on (Configurations, Per list, On). on: [slug] read fresh by the
  // transport (listsOn), or null when it could not be read: then every card shows. A card with no list shows too (nothing to judge it by).
  function waitingOn(cards, on) {
    const all = arr(cards);
    if (!Array.isArray(on)) return { shown: all, hidden: 0, filtered: false };
    const shown = all.filter((c) => !c.list || on.includes(c.list));
    return { shown, hidden: all.length - shown.length, filtered: true };
  }

  // W4-8a, Annex P Q10: the one health sentence. counts: the run's counts (doctor, stalls); cards: open cards waiting for the person;
  // fresh: { at, fail_at, fail, silent } from the transport (the device's last push, its error, a silent PC); live: stalls count only while
  // the day runs (a closed day's stalls are history). hm: ms -> "HH:MM". { text, problems, needs }: "Harness ok · data from 12:41" or
  // "2 problems, 1 needs you · data from 12:41 · last push failed 12:43".
  function healthLine({ counts, cards = 0, fresh = null, live = false, hm = (ms) => new Date(ms).toISOString().slice(11, 16) } = {}) {
    const c = counts || {}, f = fresh || {};
    const doc = c.doctor && c.doctor.ok === false ? Math.max(1, (c.doctor.problems || []).filter((p) => p.level === "fail").length) : 0;
    const problems = doc + (live && c.stalls ? c.stalls.n || 0 : 0) + (f.fail ? 1 : 0) + (f.silent ? 1 : 0);
    const head = !problems && !cards ? "Harness ok" : [problems ? problems + " problem" + (problems === 1 ? "" : "s") : null, cards ? cards + " need" + (cards === 1 ? "s" : "") + " you" : null].filter(Boolean).join(", ");
    const parts = [head];
    if (f.at != null && Number.isFinite(f.at)) parts.push("data from " + hm(f.at));
    if (f.fail) parts.push("last push failed" + (f.fail_at != null && Number.isFinite(f.fail_at) ? " " + hm(f.fail_at) : ""));
    return { text: parts.join(" · "), problems, needs: cards, head };
  }

  // A control the page cannot carry out now (the web copy, #45 decision 5): greyed, not disabled, so it keeps hover and keyboard focus; a click
  // does nothing; "Not available on the web page" and the reason show on hover and focus (CSS .gw), in the title and through aria-describedby.
  // node: the control, its click handler already set. verdict: { ok:false, why } or anything else (then the node is returned as it is).
  // make: document.createElement. uid: a stable part of the hint's id. Every text goes through textContent.
  const LOCAL_HINT = "Not available on the web page";
  function gateControl(node, verdict, make, uid) {
    if (!verdict || verdict.ok !== false) return node;
    const why = String(verdict.why || "").slice(0, 200);
    node.setAttribute("aria-disabled", "true");
    node.classList.add("greyed");
    if (node.tagName === "A") { node.removeAttribute("href"); node.setAttribute("role", "link"); }
    node.tabIndex = 0;
    node.setAttribute("title", why ? `${LOCAL_HINT}\n${why}` : LOCAL_HINT);
    node.onclick = (e) => { if (e && e.preventDefault) e.preventDefault(); return false; };
    const hint = make("span");
    hint.className = "ghint";
    hint.id = `gh-${String(uid).replace(/[^a-z0-9_-]/gi, "_")}`;
    hint.setAttribute("role", "tooltip");
    const head = make("b");
    head.textContent = LOCAL_HINT;
    hint.appendChild(head);
    if (why) { const line = make("span"); line.textContent = why; hint.appendChild(line); }
    node.setAttribute("aria-describedby", hint.id);
    const wrap = make("span");
    wrap.className = "gw";
    wrap.appendChild(node);
    wrap.appendChild(hint);
    return wrap;
  }

  return { KIND_KEYS, LOCAL_HINT, healthLine, waitingCards, waitingOn, recommendOf, cardEntry, fileMeta, jsonMeta, normMeta, pickMeta, metaLine, reportWithMeta, tokOf, listOfMother, controlsFor, continueUrl, spendAt, stateAt, toHarness, gateControl };
});
