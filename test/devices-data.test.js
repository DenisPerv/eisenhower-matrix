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

test('storeMode: unset -> example; set in the app project -> store, no code change; another project -> example with the reason', () => {
  const base = { supabaseUrl: 'https://x.supabase.co', publishableKey: 'pk' };
  assert.equal(DD.storeMode(base).mode, 'example');
  const m = DD.storeMode({ ...base, devicesStore: { url: 'https://x.supabase.co/' } });
  assert.deepEqual(m, { mode: 'store', url: 'https://x.supabase.co', key: 'pk', schema: 'public' });
  const f = DD.storeMode({ ...base, devicesStore: { url: 'https://y.supabase.co' } });
  assert.equal(f.mode, 'example'); assert.match(f.reason, /another Supabase project/);
});

test('loadStore: reads devices, readings and readings_hourly read-only and pages through them (mocked REST with the #205 shapes)', async () => {
  const seen = [];
  const tables = { devices: EX.devices, readings: EX.readings.slice(0, 2500), readings_hourly: EX.readings_hourly.slice(0, 10) };
  const get = async (p) => {
    seen.push(p);
    const t = p.split('?')[0], q = new URLSearchParams(p.split('?')[1]);
    const lim = +q.get('limit'), off = +q.get('offset');
    return tables[t].slice(off, off + lim);
  };
  const d = await DD.loadStore(get, '2026-12-16T00:00:00.000Z');
  assert.equal(d.devices.length, 8); assert.equal(d.readings.length, 2500); assert.equal(d.readings_hourly.length, 10);
  assert.ok(seen.every((p) => /^(devices|readings|readings_hourly)\?select=/.test(p)));
  assert.ok(seen.some((p) => p.includes('offset=2000')));
  assert.equal(DD.latest(d.readings, 1).temperature_c != null, true);
});
