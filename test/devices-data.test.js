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
  assert.deepEqual(DD.heartbeatState([{ seen_at: '2026-12-17T11:59:30Z', host: 'PC-A' }, { seen_at: '2026-12-17T11:50:00Z', host: 'PC-B' }], now), { online: true, seen: T('2026-12-17T11:59:30Z'), host: 'PC-A' });
  assert.equal(DD.heartbeatState([{ seen_at: '2026-12-17T11:58:59Z' }, { seen_at: '2026-12-17T11:50:00Z' }], now).online, false);
  assert.deepEqual(DD.heartbeatState([], now), { online: false, seen: null, host: null });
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

// ---------- 2026-12-18: hub last, labels, statistics builder, remembered filters ----------
test('group by type: the Hub comes after every other type', () => {
  const devs = [{ id: 1, name: 'Gateway', type: 'hub' }, { id: 2, name: 'H', type: 'heater' }, { id: 3, name: 'S', type: 'sensor' }, { id: 4, name: 'P', type: 'plug_metering' }];
  const g = DD.group(devs, 'type').map((x) => x.label);
  assert.equal(g[g.length - 1], 'Hub'); assert.deepEqual(g.slice(0, -1), ['Heater', 'Power socket', 'Sensor']);
  assert.equal(DD.group(devs, 'room').length, 1);
});

test('labels: every metric the store has reads in words with its unit', () => {
  assert.equal(DD.heading('ch2o_mg_m3'), 'Formaldehyde (CH₂O, mg/m³)');
  assert.equal(DD.heading('voc_ppm'), 'VOC (ppm)'); assert.equal(DD.heading('current_ma'), 'Current (mA)');
  assert.equal(DD.heading('valve_pct'), 'Valve opening (%)'); assert.equal(DD.heading('setpoint_c'), 'Target (°C)');
  for (const m of ['on', 'heating', 'temperature_c', 'humidity_pct', 'co2_ppm', 'power_w', 'voltage_v', 'energy_kwh']) assert.doesNotMatch(DD.heading(m), /_/);
});

function store() {
  const now = T('2026-12-18T12:00:00Z'), hourly = [], readings = [];
  const devices = [
    { id: 1, name: 'Heater A', type: 'heater', room: 'bedroom' }, { id: 2, name: 'Heater B', type: 'heater', room: 'bedroom' },
    { id: 3, name: 'Heater C', type: 'heater', room: 'living' }, { id: 4, name: 'Plug', type: 'plug_metering', room: null }, { id: 5, name: 'Hub', type: 'hub' }
  ];
  for (let i = 1; i <= 14 * 24; i++) {
    const hour = new Date(now - i * H).toISOString();
    hourly.push({ device_id: 1, metric: 'temperature_c', hour, min: 17, max: 19, mean: 18, n: 4 });
    hourly.push({ device_id: 2, metric: 'temperature_c', hour, min: 19, max: 21, mean: 20, n: 4 });
    hourly.push({ device_id: 3, metric: 'temperature_c', hour, min: 21, max: 23, mean: 22, n: 4 });
    hourly.push({ device_id: 4, metric: 'energy_kwh', hour, min: 0, max: 0, mean: 0, n: 4, energy_delta: 0.1 });
  }
  readings.push({ device_id: 1, metric: 'temperature_c', value: 18.5, measured_at: new Date(now - 60000).toISOString() });
  return { now, d: { devices, readings, readings_hourly: hourly } };
}

test('builder: average per room per day, none = one combined line, min and max, energy summed per day', () => {
  const { now, d } = store();
  const sel = DD.cleanSelection({ metrics: ['temperature_c'], devices: [1, 2, 3], agg: 'avg', bucket: 'day', compare: 'room', range: 'week' }, d);
  const r = DD.aggregate(d, sel, now);
  assert.equal(r.bucket, 'day');
  assert.deepEqual(r.lines.map((l) => l.group), ['Bedroom', 'Living room']);
  const bed = r.lines[0].segments.flat(); assert.ok(bed.length >= 6); assert.ok(bed.every((p) => p.v === 19));
  assert.ok(r.lines[1].segments.flat().every((p) => p.v === 22));
  const one = DD.aggregate(d, { ...sel, compare: 'none' }, now); assert.equal(one.lines.length, 1); assert.ok(Math.abs(one.lines[0].segments.flat()[2].v - 20) < 1e-9);
  assert.ok(DD.aggregate(d, { ...sel, agg: 'min' }, now).lines[0].segments.flat().every((p) => p.v === 17));
  assert.ok(DD.aggregate(d, { ...sel, agg: 'max' }, now).lines[1].segments.flat().every((p) => p.v === 23));
  const sm = r.summary[0].all; assert.equal(sm.min, 18); assert.equal(sm.max, 22); assert.ok(Math.abs(sm.avg - 20) < 1e-9); assert.equal(sm.current, 18.5); assert.equal(sm.change, 0);
  const e = DD.aggregate(d, DD.cleanSelection({ metrics: ['energy_kwh'], devices: [4], agg: 'avg', bucket: 'day', compare: 'device', range: 'week' }, d), now);
  const full = e.lines[0].segments.flat().filter((p) => Math.abs(p.v - 2.4) < 1e-9); assert.ok(full.length >= 5, 'a full day is 24 x 0.1 kWh');
  assert.ok(e.summary[0].total); assert.ok(Math.abs(e.summary[0].all.avg - 16.8) < 0.2); assert.equal(e.summary[0].rows.length, 1);
});

test('builder: auto bucket by range, Lisbon week starts on Monday, custom dates, units become small multiples', () => {
  assert.equal(DD.autoBucket(24 * H), 'hour'); assert.equal(DD.autoBucket(30 * 24 * H), 'day'); assert.equal(DD.autoBucket(365 * 24 * H), 'week'); assert.equal(DD.autoBucket(800 * 24 * H), 'month');
  assert.equal(DD.bucketStart(T('2026-12-18T15:00:00Z'), 'week'), T('2026-12-14T00:00:00Z'));
  assert.equal(DD.bucketStart(T('2026-07-15T15:00:00Z'), 'month'), T('2026-06-30T23:00:00Z'));
  const { now, d } = store();
  const p = DD.period({ range: 'custom', from: '2026-12-10', to: '2026-12-12' }, d, now);
  assert.equal(p.from, T('2026-12-10T00:00:00Z')); assert.equal(p.to, T('2026-12-13T00:00:00Z'));
  const r = DD.aggregate(d, DD.cleanSelection({ metrics: ['temperature_c', 'energy_kwh'], devices: [1, 4], compare: 'device', range: 'week' }, d), now);
  assert.deepEqual(DD.chartsByUnit(r).map((c) => c.unit), ['°C', 'kWh']);
});

test('presets pick the metrics and devices that have data', () => {
  const { d } = store();
  const c = DD.builderDefaults(d, 'comfort'); assert.deepEqual(c.metrics, ['temperature_c']); assert.deepEqual(c.devices, [1, 2, 3]); assert.equal(c.compare, 'device');
  const e = DD.builderDefaults(d, 'energy'); assert.deepEqual(e.devices, [4]); assert.equal(e.agg, 'sum');
  assert.deepEqual(Object.keys(DD.PRESETS), ['comfort', 'heating', 'air', 'energy']);
});

test('remembered filters: stored per person, restored, cleaned against the data, and the address wins', () => {
  assert.equal(DD.prefsKey('Anna@Example.com'), 'td.devices.prefs.anna@example.com'); assert.equal(DD.prefsKey(null), 'td.devices.prefs.example');
  const stored = { tab: 'stats', by: 'type', range: 'month', builder: { preset: 'custom', metrics: ['temperature_c'], devices: [1, 3], pick: 'device', agg: 'max', bucket: 'week', compare: 'none', range: 'all' } };
  const back = JSON.parse(JSON.stringify(DD.mergePrefs(stored, {})));
  assert.deepEqual(back, stored, 'nothing in the address: the stored filters come back unchanged');
  const { d } = store();
  const sel = DD.cleanSelection(back.builder, d);
  assert.deepEqual([sel.metrics, sel.devices, sel.pick, sel.agg, sel.bucket, sel.compare, sel.range], [['temperature_c'], [1, 3], 'device', 'max', 'week', 'none', 'all']);
  const url = DD.mergePrefs(stored, { by: 'room', metrics: 'energy_kwh', devices: '4', agg: 'sum', srange: 'week', tab: 'stats' });
  assert.equal(url.by, 'room'); assert.deepEqual(url.builder.metrics, ['energy_kwh']); assert.deepEqual(url.builder.devices, [4]); assert.equal(url.builder.agg, 'sum'); assert.equal(url.builder.range, 'week');
  assert.equal(stored.by, 'type', 'the stored object is not changed in place');
  const gone = DD.cleanSelection({ metrics: ['nope'], devices: [99], agg: 'bad', range: 'bad' }, d);
  assert.deepEqual(gone.metrics, ['temperature_c']); assert.deepEqual(gone.devices, []); assert.equal(gone.agg, 'avg'); assert.equal(gone.range, 'week');
  const pre = DD.mergePrefs(stored, { preset: 'energy' }); assert.equal(pre.builder.preset, 'energy'); assert.equal(pre.builder.metrics, undefined);
});

test('small multiples: the same unit at very different sizes gets its own chart', () => {
  const line = (metric, unit, v) => ({ metric, unit, label: metric, group: 'g', segments: [[{ t: 1, v }, { t: 2, v }]] });
  const c = DD.chartsByUnit({ lines: [line('co2_ppm', 'ppm', 400), line('voc_ppm', 'ppm', 0.1), line('temperature_c', '°C', 20), line('setpoint_c', '°C', 21)] });
  assert.deepEqual(c.map((x) => x.metrics.join('+')), ['co2_ppm', 'voc_ppm', 'temperature_c+setpoint_c']);
});

test('too few to draw: under 2 points; energy that is all zeros or has under 2 non-zero values', () => {
  assert.ok(DD.tooFew([], 'temperature_c')); assert.ok(DD.tooFew([{ t: 1, v: 20 }], 'temperature_c'));
  assert.ok(!DD.tooFew([{ v: 0 }, { v: 0 }], 'valve_pct'), 'a closed valve is a real 0');
  assert.ok(DD.tooFew([{ v: 0 }, { v: 0 }, { v: 0 }], 'energy_kwh'));
  assert.ok(DD.tooFew([0, 0.4, 0], 'energy_kwh'));
  assert.ok(!DD.tooFew([0, 0.4, 0.2], 'energy_kwh'));
  assert.deepEqual(DD.flatPoints({ kind: 'line', segments: [[{ v: 1 }], [{ v: 2 }]] }).map((p) => p.v), [1, 2]);
  assert.deepEqual(DD.flatPoints({ kind: 'bars', bars: [{ v: 3 }] }).map((p) => p.v), [3]);
});

// devices-stats 2026-12-19: Maksym's screenshot - Temperature of 4 heaters and the Nose, no rooms, Compare by Room, gave one averaged line "No room"
function noRooms() {
  const now = T('2026-12-18T12:00:00Z'), hourly = [], readings = [];
  const names = ['Heater Bedroom', 'Heater Curly', 'Heater Living', 'Heater Max', 'Nose'];
  const devices = names.map((name, i) => ({ id: i + 1, name, type: i < 4 ? 'heater' : 'sensor', room: null }));
  for (let i = 1; i <= 14 * 24; i++) {
    const hour = new Date(now - i * H).toISOString();
    devices.forEach((d) => {
      hourly.push({ device_id: d.id, metric: 'temperature_c', hour, min: 15 + d.id, max: 17 + d.id, mean: 16 + d.id, n: 4 });
      if (d.type === 'heater') hourly.push({ device_id: d.id, metric: 'setpoint_c', hour, min: 20, max: 20, mean: 20, n: 4 });
    });
  }
  devices.forEach((d) => readings.push({ device_id: d.id, metric: 'temperature_c', value: 16.5 + d.id, measured_at: new Date(now - 60000).toISOString() }));
  return { now, d: { devices, readings, readings_hourly: hourly } };
}

test('statistics: 5 devices without rooms and a stored "Compare by Room" -> one line and one summary row per device, never "No room"', () => {
  const { now, d } = noRooms();
  const sel = DD.cleanSelection({ metrics: ['temperature_c'], devices: [1, 2, 3, 4, 5], pick: 'room', agg: 'avg', compare: 'room', range: 'week' }, d);
  assert.equal(sel.compare, 'device'); assert.equal(sel.pick, 'device');
  const r = DD.aggregate(d, sel, now);
  assert.deepEqual(r.lines.map((l) => l.label), ['Heater Bedroom', 'Heater Curly', 'Heater Living', 'Heater Max', 'Nose']);
  assert.ok(r.lines.every((l) => !/No room/.test(l.label)));
  assert.deepEqual(r.lines.map((l) => l.segments.flat()[0].v), [17, 18, 19, 20, 21], 'each line is its own device, not an average');
  const rows = r.summary[0].rows;
  assert.equal(rows.length, 5); assert.deepEqual(rows.map((x) => x.current), [17.5, 18.5, 19.5, 20.5, 21.5]);
  assert.deepEqual(rows.map((x) => [x.min, x.max]), [[17, 17], [18, 18], [19, 19], [20, 20], [21, 21]]);
  assert.equal(r.summary[0].all.n, rows.reduce((a, x) => a + x.n, 0));
});

test('statistics: type grouping and one average still exist; with rooms, one line per room', () => {
  const { now, d } = noRooms();
  const base = { metrics: ['temperature_c'], devices: [1, 2, 3, 4, 5], agg: 'avg', range: 'week' };
  assert.deepEqual(DD.aggregate(d, DD.cleanSelection({ ...base, compare: 'type' }, d), now).lines.map((l) => l.label), ['Heater', 'Sensor']);
  assert.equal(DD.aggregate(d, DD.cleanSelection({ ...base, compare: 'none' }, d), now).lines.length, 1);
  const { d: withRooms, now: n2 } = store();
  const sel = DD.cleanSelection({ metrics: ['temperature_c'], devices: [1, 2, 3], compare: 'room', range: 'week' }, withRooms);
  assert.equal(sel.compare, 'room'); assert.deepEqual(DD.aggregate(withRooms, sel, n2).lines.map((l) => l.label), ['Bedroom', 'Living room']);
  assert.ok(!DD.hasRooms(d.devices)); assert.ok(DD.hasRooms(withRooms.devices));
});

test('statistics: a device keeps its colour on every chart and in every selection; targets join the temperature chart', () => {
  const { now, d } = noRooms();
  const r = DD.aggregate(d, DD.cleanSelection({ metrics: ['temperature_c', 'setpoint_c'], devices: [1, 2, 3, 4, 5], compare: 'device', range: 'week' }, d), now);
  const col = (metric, id) => r.lines.find((l) => l.metric === metric && l.deviceId === id).colour;
  for (let id = 1; id <= 4; id++) assert.equal(col('temperature_c', id), col('setpoint_c', id));
  assert.equal(new Set([1, 2, 3, 4, 5].map((id) => col('temperature_c', id))).size, 5, 'five devices, five colours');
  const only4 = DD.aggregate(d, DD.cleanSelection({ metrics: ['temperature_c'], devices: [4], compare: 'device', range: 'week' }, d), now);
  assert.equal(only4.lines[0].colour, col('temperature_c', 4), 'the same colour when chosen alone');
  assert.equal(DD.deviceColour(d.devices, 1), 1); assert.equal(DD.deviceColour([...Array(10)].map((_, i) => ({ id: i + 1 })), 9), 1, 'colours wrap after 8');
  const charts = DD.chartsByMetric(r);
  assert.equal(charts.length, 1); assert.deepEqual(charts[0].metrics, ['temperature_c', 'setpoint_c']); assert.equal(charts[0].lines.filter((l) => l.target).length, 4);
  const alone = DD.chartsByMetric(DD.aggregate(d, DD.cleanSelection({ metrics: ['setpoint_c'], devices: [1], compare: 'device', range: 'week' }, d), now));
  assert.deepEqual(alone.map((c) => c.metrics), [['setpoint_c']]);
});

test('statistics: a span with no data from any device is a no-data span; one silent device is not', () => {
  const step = H, line = (pts) => ({ segments: [pts.map((t) => ({ t: t * H, v: 1 }))] });
  assert.deepEqual(DD.noDataSpans([line([0, 1, 2, 10, 11]), line([0, 1, 2, 3, 10])], step, 0, 20 * H), [{ from: 3 * H, to: 10 * H }]);
  assert.deepEqual(DD.noDataSpans([line([0, 1, 2, 3, 4]), line([0, 4])], step, 0, 20 * H), []);
  const at = DD.valuesAt([{ segments: [[{ t: 0, v: 18 }, { t: H, v: 19 }]] }, { segments: [[{ t: H, v: 21 }]] }], H + 60000, H);
  assert.deepEqual(at.map((x) => x.v), [21, 19]);
});

// HomeOS wave 5 #4: the choices go to preferences app devices by key
test('devices prefsPatch: only the changed top-level keys; removed keys named; nothing known yet = everything', () => {
  assert.deepEqual(DD.prefsPatch({ tab: 'stats', by: 'room' }, { tab: 'devices', by: 'room' }), { patch: { tab: 'devices' }, remove: [], empty: false });
  assert.deepEqual(DD.prefsPatch({ tab: 'stats', range: 'day' }, { tab: 'stats' }).remove, ['range']);
  assert.equal(DD.prefsPatch({ builder: { a: 1 } }, { builder: { a: 1 } }).empty, true);
  assert.deepEqual(DD.prefsPatch(null, { tab: 'stats' }).patch, { tab: 'stats' });
});
