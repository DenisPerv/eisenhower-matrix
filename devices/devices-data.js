/* The household devices page (/devices/, HomeOS #203): the pure data rules, no DOM and no system clock (now is a parameter).
   Store shape: HomeOS-VoiceSatellites/DevicesCollector/sql/001_devices_store.sql - tables devices, readings, readings_hourly.
   Loaded by the page as a plain script (window.DevicesData) and by test/devices-data.test.js through require. */
(function (root) {
  'use strict';
  var H = 3600000, D = 24 * H;

  var TYPE_LABEL = { heater: 'Heater', sensor: 'Sensor', plug_metering: 'Power socket', plug_switch: 'Power socket (switch)', lamp: 'Lamp' };
  var ROOM_LABEL = { living: 'Living room', bedroom: 'Bedroom', kitchen: 'Kitchen', max: "Max's room", curly: "Curly's room" };
  var METRIC = {
    temperature_c: { label: 'Temperature', unit: '°C', digits: 1 },
    humidity_pct: { label: 'Humidity', unit: '%', digits: 0 },
    power_w: { label: 'Power', unit: 'W', digits: 0 },
    energy_kwh: { label: 'Energy', unit: 'kWh', digits: 2, counter: true },
    on: { label: 'Switched on', unit: '', digits: 0, bool: true },
    co2_ppm: { label: 'CO₂', unit: 'ppm', digits: 0 },
    pm25_ugm3: { label: 'PM2.5', unit: 'µg/m³', digits: 0 },
    voc_ppb: { label: 'VOC', unit: 'ppb', digits: 0 },
    voltage_v: { label: 'Voltage', unit: 'V', digits: 0 },
    current_a: { label: 'Current', unit: 'A', digits: 2 },
    battery_pct: { label: 'Battery', unit: '%', digits: 0 }
  };
  var RANGES = { day: { ms: D, bucket: 0 }, week: { ms: 7 * D, bucket: H }, month: { ms: 30 * D, bucket: 6 * H }, year: { ms: 365 * D, bucket: D } };
  var OFFLINE_FACTOR = 3;

  function title(s) { s = String(s || '').replace(/_/g, ' '); return s.charAt(0).toUpperCase() + s.slice(1); }
  function typeLabel(t) { return TYPE_LABEL[t] || title(t || 'Other'); }
  function roomLabel(r) { return ROOM_LABEL[r] || (r ? title(r) : 'No room'); }
  function metricInfo(m) { return METRIC[m] || { label: title(m), unit: '', digits: 1 }; }
  var ms = function (t) { return typeof t === 'number' ? t : Date.parse(t); };

  // a device is offline when nothing came for OFFLINE_FACTOR times its interval (rule 2 of the decision note)
  function isOffline(dev, now) {
    var t = dev && dev.last_seen_at ? ms(dev.last_seen_at) : NaN;
    if (isNaN(t)) return true;
    return now - t > OFFLINE_FACTOR * Math.max(60, dev.interval_s || 300) * 1000;
  }

  // [{ key, label, devices }] sorted by label; by: 'room' | 'type'
  function group(devices, by) {
    var g = {};
    (devices || []).filter(function (d) { return d.active !== false; }).forEach(function (d) {
      var k = by === 'type' ? (d.type || 'other') : (d.room || '');
      (g[k] = g[k] || []).push(d);
    });
    return Object.keys(g).map(function (k) {
      return { key: k, label: by === 'type' ? typeLabel(k) : roomLabel(k), devices: g[k].sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); }) };
    }).sort(function (a, b) { return a.label.localeCompare(b.label); });
  }

  // the newest reading per metric of one device: { metric: { value, unit, at } }
  function latest(readings, deviceId) {
    var out = {};
    (readings || []).forEach(function (r) {
      if (r.device_id !== deviceId) return;
      var t = ms(r.measured_at), o = out[r.metric];
      if (!o || t > o.at) out[r.metric] = { value: r.value, unit: r.unit, at: t };
    });
    return out;
  }
  function metricsOf(readings, hourly, deviceId) {
    var seen = {};
    (readings || []).concat(hourly || []).forEach(function (r) { if (r.device_id === deviceId) seen[r.metric] = true; });
    var order = Object.keys(METRIC);
    return Object.keys(seen).sort(function (a, b) { var i = order.indexOf(a), j = order.indexOf(b); return (i < 0 ? 99 : i) - (j < 0 ? 99 : j) || a.localeCompare(b); });
  }

  function format(metric, value) {
    var m = metricInfo(metric);
    if (value == null || isNaN(value)) return '–';
    if (m.bool) return value >= 0.5 ? 'On' : 'Off';
    return Number(value).toFixed(m.digits) + (m.unit ? ' ' + m.unit : '');
  }

  // sum of the increases of a counter between t0 and t1; a fall is a counter reset: the new value counts from 0 (store rule, 001 line 52)
  function counterDelta(prev, cur) { return cur >= prev ? cur - prev : cur; }

  // raw readings of one device and metric -> hourly rows { hour, min, max, mean, n, energy_delta }, as the collector's retention does
  function toHourly(rows) {
    var by = {}, sorted = rows.slice().sort(function (a, b) { return ms(a.measured_at) - ms(b.measured_at); }), prev = null;
    sorted.forEach(function (r) {
      var t = ms(r.measured_at), h = Math.floor(t / H) * H, b = by[h];
      if (!b) b = by[h] = { hour: h, min: r.value, max: r.value, sum: 0, n: 0, energy_delta: 0 };
      b.min = Math.min(b.min, r.value); b.max = Math.max(b.max, r.value); b.sum += r.value; b.n++;
      if (prev != null) b.energy_delta += counterDelta(prev, r.value);
      prev = r.value;
    });
    return Object.keys(by).map(function (k) { var b = by[k]; return { hour: b.hour, min: b.min, max: b.max, mean: b.sum / b.n, n: b.n, energy_delta: b.energy_delta }; })
      .sort(function (a, b) { return a.hour - b.hour; });
  }

  function median(xs) { if (!xs.length) return 0; var s = xs.slice().sort(function (a, b) { return a - b; }); return s[Math.floor(s.length / 2)]; }

  // cut points into segments where the step to the next point is more than twice the normal step (rule 3: a gap is a break, never zero, never joined)
  // factor: 2 for raw readings; 1.5 for buckets (a missing bucket is a gap)
  function segments(points, step, factor) {
    var out = [], cur = [], f = factor || 2;
    points.forEach(function (p, i) {
      if (i && p.t - points[i - 1].t > f * step) { out.push(cur); cur = []; }
      cur.push(p);
    });
    if (cur.length) out.push(cur);
    return out;
  }

  /* The series of one device and metric for a range.
     raw: readings rows of that device+metric, hourly: readings_hourly rows of that device+metric, dev: its devices row.
     Returns { kind: 'line' | 'bars', step, segments: [[{ t, v, min, max }]], bars: [{ t, v }], from, to, empty } */
  function series(raw, hourly, dev, metric, range, now) {
    var R = RANGES[range] || RANGES.day, from = now - R.ms, info = metricInfo(metric);
    raw = (raw || []).filter(function (r) { return r.value != null; });
    var rawIn = raw.filter(function (r) { var t = ms(r.measured_at); return t >= from && t <= now; });
    // hourly source: the stored hourly rows plus the raw rows grouped by hour where no stored hour exists
    var hours = {}, hr = (hourly || []).map(function (h) { return { hour: ms(h.hour), min: h.min, max: h.max, mean: h.mean, n: h.n, energy_delta: h.energy_delta }; });
    hr.forEach(function (h) { hours[h.hour] = h; });
    toHourly(raw).forEach(function (h) { if (!hours[h.hour]) hours[h.hour] = h; });
    var hourRows = Object.keys(hours).map(function (k) { return hours[k]; }).filter(function (h) { return h.hour >= from - H && h.hour <= now; }).sort(function (a, b) { return a.hour - b.hour; });

    if (info.counter) {   // energy: kWh per hour (day range) or per day (others), from the counter's increases
      var size = range === 'day' ? H : D, bars = {};
      if (range === 'day') {
        var prev = null;
        rawIn.slice().sort(function (a, b) { return ms(a.measured_at) - ms(b.measured_at); }).forEach(function (r) {
          var t = ms(r.measured_at), k = Math.floor(t / size) * size;
          if (prev != null) bars[k] = (bars[k] || 0) + counterDelta(prev, r.value);
          prev = r.value;
        });
      } else {
        hourRows.forEach(function (h) { if (h.energy_delta == null) return; var k = Math.floor(h.hour / size) * size; bars[k] = (bars[k] || 0) + h.energy_delta; });
      }
      var list = Object.keys(bars).map(function (k) { return { t: Number(k), v: Math.max(0, bars[k]) }; }).filter(function (b) { return b.t >= from - size; }).sort(function (a, b) { return a.t - b.t; });
      return { kind: 'bars', step: size, bars: list, segments: [], from: from, to: now, empty: !list.length, unit: 'kWh' };
    }

    var pts, step;
    if (!R.bucket) {
      pts = rawIn.map(function (r) { return { t: ms(r.measured_at), v: r.value }; }).sort(function (a, b) { return a.t - b.t; });
      var gaps = []; for (var i = 1; i < pts.length; i++) gaps.push(pts[i].t - pts[i - 1].t);
      step = Math.max((dev && dev.interval_s ? dev.interval_s : 300) * 1000, median(gaps));
    } else {
      var b = {};
      hourRows.forEach(function (h) {
        var k = Math.floor(h.hour / R.bucket) * R.bucket, x = b[k];
        if (!x) x = b[k] = { t: k, min: h.min, max: h.max, sum: 0, n: 0 };
        x.min = Math.min(x.min, h.min); x.max = Math.max(x.max, h.max); x.sum += h.mean * (h.n || 1); x.n += (h.n || 1);
      });
      pts = Object.keys(b).map(function (k) { var x = b[k]; return { t: x.t + R.bucket / 2, v: x.sum / x.n, min: x.min, max: x.max }; }).filter(function (p) { return p.t >= from; }).sort(function (a, c) { return a.t - c.t; });
      step = R.bucket;
    }
    return { kind: 'line', step: step, segments: segments(pts, step, R.bucket ? 1.5 : 2), bars: [], from: from, to: now, empty: !pts.length, unit: info.unit };
  }

  // the example file (devices/example/example.json) is compact: { meta, devices, metrics: [name], units: [unit], t0, readings: [[device, metricIdx, value, minutesFromT0]], hourly: [[device, metricIdx, hourFromT0, min, max, mean, n, energy_delta]] }
  // the example's "now": the newest last_seen_at of its devices (the end of the example period)
  function exampleNow(d) { return Math.max.apply(null, d.devices.map(function (x) { return Date.parse(x.last_seen_at) || 0; })); }
  function expandExample(x) {
    var t0 = Date.parse(x.t0);
    return {
      meta: x.meta, devices: x.devices,
      readings: x.readings.map(function (r) { return { device_id: r[0], metric: x.metrics[r[1]], unit: x.units[r[1]], value: r[2], measured_at: new Date(t0 + r[3] * 60000).toISOString() }; }),
      readings_hourly: x.hourly.map(function (r) { return { device_id: r[0], metric: x.metrics[r[1]], hour: new Date(t0 + r[2] * H).toISOString(), min: r[3], max: r[4], mean: r[5], n: r[6], energy_delta: r[7] }; })
    };
  }

  /* The setting devicesStore in config/tasksdashboard.config.js: { url, schema } (the publishable key is the app's own when url is the app's
     Supabase project, else publishableKey). Returns { mode: 'example' | 'store', reason, url, key, schema }. */
  function storeMode(cfg) {
    var s = cfg && cfg.devicesStore;
    if (!s || !s.url) return { mode: 'example', reason: 'no store is set yet (setting devicesStore)' };
    var url = String(s.url).replace(/\/+$/, ''), app = String(cfg.supabaseUrl || '').replace(/\/+$/, '');
    if (url !== app) return { mode: 'example', reason: 'the store is in another Supabase project; the board sign-in does not reach it' };
    return { mode: 'store', url: url, key: s.publishableKey || cfg.publishableKey, schema: s.schema || 'public' };
  }

  // the REST reads of the store (read only), for a fetch-like get(path) that returns parsed JSON. since: ISO time of the oldest raw row wanted
  function storePaths(nowIso, rawDays) {
    var since = new Date(Date.parse(nowIso) - (rawDays || 30) * D).toISOString(), yr = new Date(Date.parse(nowIso) - 366 * D).toISOString();
    return {
      devices: 'devices?select=id,name,type,room,interval_s,active,last_seen_at&order=name',
      readings: 'readings?select=device_id,metric,value,unit,measured_at&measured_at=gte.' + encodeURIComponent(since) + '&order=measured_at',
      hourly: 'readings_hourly?select=device_id,metric,hour,min,max,mean,n,energy_delta&hour=gte.' + encodeURIComponent(yr) + '&order=hour'
    };
  }
  // pages through a PostgREST select (max rows per call is the server's; 1000 by default)
  function readAll(get, path, page) {
    page = page || 1000;
    var out = [];
    function next(off) {
      return get(path + '&limit=' + page + '&offset=' + off).then(function (rows) {
        rows = rows || []; out = out.concat(rows);
        return rows.length === page ? next(off + page) : out;
      });
    }
    return next(0);
  }
  function loadStore(get, nowIso) {
    var p = storePaths(nowIso);
    return Promise.all([readAll(get, p.devices), readAll(get, p.readings), readAll(get, p.hourly)]).then(function (r) {
      return { meta: null, devices: r[0], readings: r[1], readings_hourly: r[2] };
    });
  }

  var api = { TYPE_LABEL: TYPE_LABEL, METRIC: METRIC, RANGES: RANGES, OFFLINE_FACTOR: OFFLINE_FACTOR, isOffline: isOffline, group: group, latest: latest, metricsOf: metricsOf,
    format: format, metricInfo: metricInfo, typeLabel: typeLabel, roomLabel: roomLabel, toHourly: toHourly, segments: segments, series: series, counterDelta: counterDelta,
    expandExample: expandExample, exampleNow: exampleNow, storeMode: storeMode, storePaths: storePaths, readAll: readAll, loadStore: loadStore };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DevicesData = api;
})(typeof window !== 'undefined' ? window : this);
