// Builds devices/example/example.json for the devices page (/devices/, HomeOS #203) from the example data of HomeOS #205
// (HomeOS-VoiceSatellites/DevicesCollector/example/devices-example.json and readings-example.json, 5.2 MB) in a compact form (~1 MB):
// the same rows, numbers instead of repeated names and times. devices-data.js expandExample turns it back into table rows.
//   node tools/devices-example.mjs <folder with the two #205 files> [out file]
import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2];
if (!dir) { console.error("usage: node tools/devices-example.mjs <DevicesCollector/example folder> [out]"); process.exit(2); }
const out = process.argv[3] || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "devices", "example", "example.json");
const dev = JSON.parse(fs.readFileSync(path.join(dir, "devices-example.json"), "utf8"));
const rd = JSON.parse(fs.readFileSync(path.join(dir, "readings-example.json"), "utf8"));

const metrics = [], units = [];
const mi = (m, u) => { let i = metrics.indexOf(m); if (i < 0) { metrics.push(m); units.push(u || ""); i = metrics.length - 1; } return i; };
const t0 = Date.parse(dev.meta.period.from);
const unitOf = {};
for (const r of rd.readings) unitOf[r.metric] = r.unit;
const r4 = (v) => (v == null ? null : Math.round(v * 1000) / 1000);
const readings = rd.readings.map((r) => [r.device_id, mi(r.metric, r.unit), r4(r.value), Math.round((Date.parse(r.measured_at) - t0) / 60000)]);
const hourly = rd.readings_hourly.map((h) => [h.device_id, mi(h.metric, unitOf[h.metric]), Math.round((Date.parse(h.hour) - t0) / 3600000), r4(h.min), r4(h.max), r4(h.mean), h.n, r4(h.energy_delta)]);
const body = { meta: dev.meta, devices: dev.devices, metrics, units, t0: dev.meta.period.from, readings, hourly };
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(body));
console.log(`${out}: ${readings.length} readings, ${hourly.length} hourly rows, ${fs.statSync(out).size} bytes`);
