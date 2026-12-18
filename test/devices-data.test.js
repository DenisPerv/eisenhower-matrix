// devices/devices-data.js, the rules of the devices page (/devices/, HomeOS #203), on the example data of HomeOS #205 (devices/example/example.json).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const DD = require(path.join(__dirname, '..', 'devices', 'devices-data.js'));

const EX = DD.expandExample(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'devices', 'example', 'example.json'), 'utf8')));
const NOW = DD.exampleNow(EX);
const dev = (id) => EX.devices.find((d) => d.id === id);
const rows = (list, id, m) => list.filter((r) => r.device_id === id && r.metric === m);
const ser = (id, m, range) => DD.series(rows(EX.readings, id, m), rows(EX.readings_hourly, id, m), dev(id), m, range, NOW);
const H = 3600000;

test('example: compact file expands to the #205 table shapes', () => {
  assert.equal(EX.devices.length, 8);
  assert.ok(EX.readings.length > 20000 && EX.readings_hourly.length > 10000);
  assert.deepEqual(Object.keys(EX.readings[0]).sort(), ['device_id', 'measured_at', 'metric', 'unit', 'value']);
  assert.deepEqual(Object.keys(EX.readings_hourly[0]).sort(), ['device_id', 'energy_delta', 'hour', 'max', 'mean', 'metric', 'min', 'n']);
  assert.ok(fs.statSync(path.join(__dirname, '..', 'devices', 'example', 'example.json')).size < 2e6);
});

test('group: by room by default keys, by type after the switch; inactive devices left out', () => {
  const rooms = DD.group(EX.devices, 'room').map((g) => g.key).sort();
  assert.deepEqual(rooms, ['bedroom', 'curly', 'living', 'max']);
  const types = DD.group(EX.devices, 'type');
  assert.deepEqual(types.map((g) => g.label).sort(), ['Heater', 'Power socket', 'Power socket (switch)', 'Sensor']);
  assert.equal(types.find((g) => g.key === 'plug_metering').devices.length, 4);
  assert.equal(DD.group([{ id: 1, name: 'a', room: 'x', active: false }], 'room').length, 0);
});

test('offline: device 6 (silent since 2026-12-11) is offline, the others are not; 3x interval rule', () => {
  assert.equal(DD.isOffline(dev(6), NOW), true);
  for (const d of EX.devices.filter((d) => d.id !== 6)) assert.equal(DD.isOffline(d, NOW), false, d.name);
  const d = { last_seen_at: new Date(NOW - 14 * 60000).toISOString(), interval_s: 300 };
  assert.equal(DD.isOffline(d, NOW), false);
  assert.equal(DD.isOffline({ ...d, last_seen_at: new Date(NOW - 16 * 60000).toISOString() }, NOW), true);
  assert.equal(DD.isOffline({ interval_s: 300 }, NOW), true);
});

test('latest and metrics: every value of a device; Nose has temperature and humidity', () => {
  assert.deepEqual(DD.metricsOf(EX.readings, EX.readings_hourly, 3), ['temperature_c', 'humidity_pct']);
  assert.deepEqual(DD.metricsOf(EX.readings, [], 1), ['temperature_c', 'power_w', 'energy_kwh']);
  const l = DD.latest(EX.readings, 1);
  assert.equal(l.temperature_c.at, Date.parse('2026-12-15T23:30:00Z'));
  assert.equal(DD.format('temperature_c', 20.04), '20.0 °C');
  assert.equal(DD.format('on', 1), 'On');
  assert.equal(DD.format('power_w', null), '–');
});

test('series: day, week, month and year all have data for every value of the example devices', () => {
  for (const d of EX.devices) for (const m of DD.metricsOf(EX.readings, EX.readings_hourly, d.id))
    for (const r of ['day', 'week', 'month', 'year']) {
      const s = ser(d.id, m, r);
      if (d.id === 6 && r === 'day') { assert.equal(s.empty, true); continue; }   // silent for the last 5 days
      assert.equal(s.empty, false, `${d.name} ${m} ${r}`);
    }
});

function breaksAround(s, t) { return s.segments.some((sg, i) => i && s.segments[i - 1].at(-1).t <= t && sg[0].t >= t); }

test('gaps: device 3 (2026-11-28 02:00, 10 h), device 1 (2026-12-05 13:00, 2 h), device 5 (2026-12-10 20:00, 6 h) are breaks, never zero, never joined', () => {
  const s3 = ser(3, 'temperature_c', 'month');
  assert.ok(breaksAround(s3, Date.parse('2026-11-28T06:00:00Z')), 'device 3 month');
  const s3w = DD.series(rows(EX.readings, 3, 'temperature_c'), [], dev(3), 'temperature_c', 'week', Date.parse('2026-12-01T00:00:00Z'));
  assert.ok(breaksAround(s3w, Date.parse('2026-11-28T06:00:00Z')), 'device 3 week');
  const s1 = DD.series(rows(EX.readings, 1, 'temperature_c'), [], dev(1), 'temperature_c', 'day', Date.parse('2026-12-06T00:00:00Z'));
  assert.ok(breaksAround(s1, Date.parse('2026-12-05T14:00:00Z')), 'device 1 day');
  const s5 = ser(5, 'power_w', 'week');
  assert.ok(breaksAround(s5, Date.parse('2026-12-10T23:00:00Z')), 'device 5 week');
  for (const s of [s3, s3w, s1, s5]) for (const sg of s.segments) for (const p of sg) assert.notEqual(p.v, null);
  // a day with no gap is one segment
  assert.equal(ser(2, 'temperature_c', 'day').segments.length, 1);
});

test('segments: a step over 2x the normal one cuts the line', () => {
  const pts = [0, 1, 2, 5, 6].map((t) => ({ t: t * H, v: 1 }));
  assert.deepEqual(DD.segments(pts, H).map((s) => s.length), [3, 2]);
});

test('energy: daily kWh bars; the counter reset of device 4 (2026-12-03 12:00) gives no negative and no spike', () => {
  const s = ser(4, 'energy_kwh', 'month');
  assert.equal(s.kind, 'bars'); assert.equal(s.unit, 'kWh'); assert.equal(s.step, 24 * H);
  assert.ok(s.bars.length >= 28);
  for (const b of s.bars) assert.ok(b.v >= 0, 'no negative');
  const vals = s.bars.map((b) => b.v).sort((a, b) => a - b), med = vals[Math.floor(vals.length / 2)];
  const reset = s.bars.find((b) => b.t === Date.parse('2026-12-03T00:00:00Z'));
  assert.ok(reset && reset.v < med * 3, `reset day ${reset && reset.v} vs median ${med}`);
  assert.equal(DD.counterDelta(10, 12), 2); assert.equal(DD.counterDelta(500, 0.3), 0.3);
  const day = ser(4, 'energy_kwh', 'day');
  assert.equal(day.step, H); assert.ok(day.bars.every((b) => b.v >= 0));
  const year = ser(1, 'energy_kwh', 'year');
  assert.ok(year.bars.length >= 55, 'two months of example data as daily bars');
});

test('storeMode: unset -> example; url without anonKey -> example with the reason; url + anonKey -> store with its own key', () => {
  const base = { supabaseUrl: 'https://x.supabase.co', publishableKey: 'pk' };
  assert.equal(DD.storeMode(base).mode, 'example');
  const n = DD.storeMode({ ...base, devicesStore: { url: 'https://y.supabase.co' } });
  assert.equal(n.mode, 'example'); assert.match(n.reason, /anonKey/);
  const m = DD.storeMode({ ...base, devicesStore: { url: 'https://y.supabase.co/', anonKey: 'ak' } });
  assert.deepEqual(m, { mode: 'store', url: 'https://y.supabase.co', key: 'ak', schema: 'public' });
});

test('loadStore: reads devices, readings and readings_hourly read-only and pages through them (mocked REST with the #205 shapes)', async () => {
  const seen = [];
  const tables = { devices: EX.devices, readings: EX.readings.slice(0, 2500), readings_hourly: EX.readings_hourly.slice(0, 10), automation_rules: [{ name: 'r' }], automation_runs: [], agent_heartbeat: [{ agent: 'a', seen_at: '2026-12-16T00:00:00Z' }] };
  const get = async (p) => {
    seen.push(p);
    const t = p.split('?')[0], q = new URLSearchParams(p.split('?')[1]);
    if (!q.has('limit')) return tables[t];
    const lim = +q.get('limit'), off = +q.get('offset');
    return tables[t].slice(off, off + lim);
  };
  const d = await DD.loadStore(get, '2026-12-16T00:00:00.000Z');
  assert.equal(d.devices.length, 8); assert.equal(d.readings.length, 2500); assert.equal(d.readings_hourly.length, 10);
  assert.ok(seen.every((p) => /^(devices|readings|readings_hourly|automation_rules|automation_runs|agent_heartbeat)\?select=/.test(p)));
  assert.equal(d.rules.length, 1); assert.equal(d.heartbeat.length, 1); assert.deepEqual(d.runs, []);
  assert.ok(seen.some((p) => p.includes('offset=2000')));
  assert.equal(DD.latest(d.readings, 1).temperature_c != null, true);
});

// ---------- dashboard plan 2026-12-17: All time, automations, heartbeat, commands ----------
const T = (iso) => Date.parse(iso);

test('All time: starts at the day of the oldest hourly row, daily buckets, nothing dropped', () => {
  const h = rows(EX.readings_hourly, 1, 'temperature_c');
  const oldest = Math.min(...h.map((r) => Date.parse(r.hour)));
  const s = ser(1, 'temperature_c', 'all');
  assert.equal(s.kind, 'line'); assert.equal(s.step, 24 * H);
  assert.equal(s.from, Math.floor(oldest / (24 * H)) * 24 * H);
  const pts = s.segments.flat();
  assert.ok(pts.length >= ser(1, 'temperature_c', 'year').segments.flat().length);
  assert.ok(pts[0].t - s.from < 24 * H);
  assert.equal(DD.allFrom([], [], 5 * 24 * H + 7), 5 * 24 * H);
});

test('days: daily, mon-fri, weekends, lists and wrapping ranges', () => {
  assert.ok(DD.dayMatches('daily', 0));
  assert.ok(DD.dayMatches('mon-fri', 3)); assert.ok(!DD.dayMatches('mon-fri', 6));
  assert.ok(DD.dayMatches('weekends', 0)); assert.ok(DD.dayMatches('sat,sun', 6)); assert.ok(!DD.dayMatches('sat,sun', 1));
  assert.ok(DD.dayMatches('fri-mon', 0)); assert.ok(!DD.dayMatches('fri-mon', 3));
});

test('next rule per device: Lisbon wall time, weekday rule skips the weekend, DST-safe, disabled rules ignored', () => {
  const heater = { id: 7, name: 'Heater Max', source_device_id: 'abc', type: 'heater' };
  const rules = [
    { name: 'workday', at: '07:00', days: 'mon-fri', devices: ['Heater Max'], actions: [{ do: 'set', device: 'Heater Max', props: { mode: 'comfort' } }] },
    { name: 'off', at: '06:00', days: 'daily', enabled: false, devices: ['Heater Max'], actions: [] },
    { name: 'other', at: '05:00', days: 'daily', devices: ['Plug 4'], actions: [] },
    { name: 'by id', at: '23:30', days: 'daily', devices: [], actions: [{ do: 'switch', device: 'abc', on: false }] }
  ];
  // Friday 2026-12-18 08:00 Lisbon (UTC in winter) -> the next is 'by id' at 23:30 today
  let n = DD.nextRuleFor(rules, heater, T('2026-12-18T08:00:00Z'));
  assert.equal(n.rule.name, 'by id'); assert.equal(n.at, T('2026-12-18T23:30:00Z'));
  // Saturday 2026-12-19 23:45 -> 'by id' Sunday 23:30, the workday rule waits for Monday
  n = DD.nextRuleFor(rules.slice(0, 1), heater, T('2026-12-19T23:45:00Z'));
  assert.equal(n.at, T('2026-12-21T07:00:00Z'));
  // summer: 07:00 Lisbon is 06:00 UTC
  assert.equal(DD.nextRun(rules[0], T('2026-07-01T03:00:00Z')), T('2026-07-01T06:00:00Z'));
  assert.equal(DD.nextRuleFor(rules, { id: 9, name: 'Lamp' }, T('2026-12-18T08:00:00Z')), null);
  assert.equal(DD.actionText(rules[0].actions[0]), 'Heater Max → mode comfort');
  assert.equal(DD.actionText({ do: 'switch', device: 'Plug 4', on: true }), 'Plug 4 → on');
});

test('today timeline: done / failed / scheduled / not reported, runs of other days ignored', () => {
  const now = T('2026-12-17T12:00:00Z');   // Thursday
  const rules = [
    { name: 'a', at: '07:00', days: 'daily', actions: [] }, { name: 'b', at: '08:00', days: 'mon-fri', actions: [] },
    { name: 'c', at: '09:00', days: 'daily', actions: [] }, { name: 'd', at: '18:00', days: 'daily', actions: [] },
    { name: 'w', at: '10:00', days: 'weekends', actions: [] }, { name: 'x', at: '11:00', days: 'daily', enabled: false, actions: [] }
  ];
  const runs = [
    { rule: 'a', started_at: '2026-12-17T07:00:02Z', ok: true }, { rule: 'b', started_at: '2026-12-17T08:00:01Z', ok: false, error: 'timeout' },
    { rule: 'c', started_at: '2026-12-16T09:00:00Z', ok: true }
  ];
  const tl = DD.todayTimeline(rules, runs, now);
  assert.deepEqual(tl.map((i) => i.rule.name + ':' + i.state), ['a:done', 'b:failed', 'c:not reported', 'd:scheduled']);
  assert.deepEqual(DD.todayTimeline(rules, [], now).map((i) => i.state), ['not reported', 'not reported', 'not reported', 'scheduled']);
});

test('heartbeat: online within 60 s, offline after, never seen', () => {
  const now = T('2026-12-17T12:00:00Z');
  assert.deepEqual(DD.heartbeatState([{ seen_at: '2026-12-17T11:59:30Z' }], now), { online: true, seen: T('2026-12-17T11:59:30Z') });
  assert.equal(DD.heartbeatState([{ seen_at: '2026-12-17T11:58:59Z' }, { seen_at: '2026-12-17T11:50:00Z' }], now).online, false);
  assert.deepEqual(DD.heartbeatState([], now), { online: false, seen: null });
});

test('command validation: the allow-list of R7 (plug on/off; heater mode from the set, target 5-35 step 0.5)', () => {
  const plug = { id: 4, type: 'plug_metering' }, heater = { id: 7, type: 'heater' }, sensor = { id: 2, type: 'sensor' };
  assert.equal(DD.validateCommand(plug, 'switch', true), null);
  assert.match(DD.validateCommand(plug, 'switch', 'on'), /true or false/);
  assert.match(DD.validateCommand(heater, 'switch', true), /power socket/);
  assert.match(DD.validateCommand(plug, 'set_temp', 20), /heater/);
  assert.equal(DD.validateCommand(heater, 'set_mode', 'comfort'), null);
  assert.match(DD.validateCommand(heater, 'set_mode', 'turbo'), /mode/);
  for (const ok of [5, 20.5, 35]) assert.equal(DD.validateCommand(heater, 'set_temp', ok), null);
  for (const bad of [4.5, 35.5, 20.3, NaN, '20']) assert.match(DD.validateCommand(heater, 'set_temp', bad), /5-35/);
  assert.match(DD.validateCommand(sensor, 'set_mode', 'eco'), /heater/);
  assert.match(DD.validateCommand(null, 'switch', true), /unknown device/);
  assert.equal(DD.commandFinal('pending'), false); assert.equal(DD.commandFinal('expired'), true);
});

test('heat map: 30 Lisbon days x 24 hours of the hourly means, min and max', () => {
  const hm = DD.heatmap(rows(EX.readings_hourly, 1, 'temperature_c'), rows(EX.readings, 1, 'temperature_c'), 30, NOW);
  assert.equal(hm.days.length, 30);
  assert.ok(Object.keys(hm.cells).length > 24 * 20);
  assert.ok(hm.min < hm.max);
  Object.keys(hm.cells).forEach((k) => { const [d, h] = k.split('|').map(Number); assert.ok(hm.days.includes(d) && h >= 0 && h < 24); });
});

// ---------- review fixes 2026-12-18: axis, All time buckets, 15-30 °C scale, typical day, energy from power ----------
test('time ticks adapt to the span and never repeat a date label', () => {
  const now = T('2026-12-18T12:00:00Z');
  const short = DD.timeTicks(now - 2.5 * 24 * H, now, 7).map((k) => k.label);
  assert.ok(short.some((l) => /^00:00 17\/12$/.test(l)) && short.includes('12:00'));
  const mid = DD.timeTicks(now - 40 * 24 * H, now, 7).map((k) => k.label);
  assert.equal(new Set(mid).size, mid.length); assert.ok(mid.every((l) => /^\d{1,2} [A-Z][a-z]{2}$/.test(l)));
  const long = DD.timeTicks(now - 400 * 24 * H, now, 7).map((k) => k.label);
  assert.equal(new Set(long).size, long.length); assert.ok(long.length >= 3);
  const ticks = DD.timeTicks(now - 5 * 24 * H, now, 7);
  assert.ok(ticks.every((k, i) => i === 0 || k.t > ticks[i - 1].t));
});

test('All time: bucket hourly up to 3 days, 6-hourly up to 3 weeks, daily beyond; short history is not one jump', () => {
  assert.equal(DD.allBucket(0, 2 * 24 * H), H); assert.equal(DD.allBucket(0, 10 * 24 * H), 6 * H); assert.equal(DD.allBucket(0, 60 * 24 * H), 24 * H);
  const now = T('2026-12-18T12:00:00Z'), hourly = [];
  for (let i = 48; i > 0; i--) hourly.push({ hour: new Date(now - i * H).toISOString(), min: 18, max: 20, mean: 19, n: 4 });
  const s = DD.series([], hourly, { interval_s: 300 }, 'temperature_c', 'all', now);
  assert.equal(s.step, H); assert.ok(DD.pointCount(s) >= 40); assert.equal(s.segments.length, 1);
});

test('temperature scale: 15-30 °C, widened past the data, grid every 1 °C (labels every 2)', () => {
  assert.deepEqual([DD.yScale('temperature_c', 18, 21).lo, DD.yScale('temperature_c', 18, 21).hi], [15, 30]);
  const w = DD.yScale('temperature_c', 12.3, 31.2); assert.ok(w.lo <= 12 && w.hi >= 32);
  assert.equal(DD.yScale('temperature_c', 18, 21).ticks.length, 16);
  assert.equal(DD.yScale('power_w', 0, 100), null);
});

test('typical day: mean per Lisbon hour of day, only days with data counted', () => {
  const base = T('2026-12-16T00:00:00Z'), hourly = [];
  for (let d = 0; d < 2; d++) for (let h = 0; h < 24; h++) hourly.push({ hour: new Date(base + d * 24 * H + h * H).toISOString(), mean: 15 + h / 2 + d, min: 0, max: 0, n: 1 });
  const p = DD.dayProfile({ Bedroom: { hourly, raw: [] } }).Bedroom;
  assert.equal(p.days, 2); assert.equal(p.hours.length, 24); assert.equal(p.hours[0], 15.5); assert.equal(p.hours[10], 20.5);
  assert.deepEqual(DD.dayProfile({ x: { hourly: [], raw: [] } }).x.days, 0);
});

test('energy from power: hourly mean watts summed per day as kWh; pointCount', () => {
  const now = T('2026-12-18T12:00:00Z'), hourly = [];
  for (let i = 36; i > 0; i--) hourly.push({ hour: new Date(now - i * H).toISOString(), mean: 100, min: 100, max: 100, n: 1 });
  const bars = DD.energyFromPower([], hourly, 24 * H, now - 3 * 24 * H, now);
  assert.ok(bars.length >= 2); assert.ok(Math.abs(bars.reduce((a, b) => a + b.v, 0) - 3.6) < 1e-9);
  assert.equal(DD.pointCount({ kind: 'bars', bars: [1, 2] }), 2); assert.equal(DD.pointCount({ kind: 'line', segments: [[1], [2, 3]] }), 3);
});
