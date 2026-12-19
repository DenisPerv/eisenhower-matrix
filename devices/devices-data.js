/* The household devices page (/devices/, HomeOS #203): the pure data rules, no DOM and no system clock (now is a parameter).
   Store shape: HomeOS-VoiceSatellites/DevicesCollector/sql/001_devices_store.sql - tables devices, readings, readings_hourly.
   Loaded by the page as a plain script (window.DevicesData) and by test/devices-data.test.js through require. */
(function (root) {
  'use strict';
  var H = 3600000, D = 24 * H;

  var TYPE_LABEL = { hub: 'Hub', heater: 'Heater', sensor: 'Sensor', plug_metering: 'Power socket', plug_switch: 'Power socket (switch)', lamp: 'Lamp' };
  var ROOM_LABEL = { living: 'Living room', bedroom: 'Bedroom', kitchen: 'Kitchen', max: "Max's room", curly: "Curly's room" };
  var METRIC = {
    temperature_c: { label: 'Temperature', unit: '°C', digits: 1 },
    setpoint_c: { label: 'Target', unit: '°C', digits: 1 },
    valve_pct: { label: 'Valve opening', unit: '%', digits: 0 },
    heating: { label: 'Heating', unit: '', digits: 0, bool: true },
    ch2o_mg_m3: { label: 'Formaldehyde (CH₂O)', unit: 'mg/m³', digits: 3 },
    voc_ppm: { label: 'VOC', unit: 'ppm', digits: 2 },
    current_ma: { label: 'Current', unit: 'mA', digits: 0 },
    target_c: { label: 'Target', unit: '°C', digits: 1 },
    target_temp_c: { label: 'Target', unit: '°C', digits: 1 },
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
  var RANGES = { day: { ms: D, bucket: 0 }, week: { ms: 7 * D, bucket: H }, month: { ms: 30 * D, bucket: 6 * H }, year: { ms: 365 * D, bucket: D }, all: { ms: Infinity, bucket: D } };
  var TARGET_METRICS = ['setpoint_c', 'target_c', 'target_temp_c', 'temp_set_c'];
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
    }).sort(function (a, b) { return (by === 'type' ? (a.key === 'hub') - (b.key === 'hub') : 0) || a.label.localeCompare(b.label); });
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
    var R = RANGES[range] || RANGES.day, from = R.ms === Infinity ? allFrom(raw, hourly, now) : now - R.ms, info = metricInfo(metric);
    if (R.ms === Infinity) R = { ms: now - from, bucket: allBucket(from, now) };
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

  // All time: from the start of the day of the oldest row (raw or hourly), daily buckets of readings_hourly
  function allFrom(raw, hourly, now) {
    var t = now;
    (hourly || []).forEach(function (h) { var x = ms(h.hour); if (x < t) t = x; });
    (raw || []).forEach(function (r) { var x = ms(r.measured_at); if (x < t) t = x; });
    return Math.floor(t / D) * D;
  }

  // All time adapts its bucket to the span: up to 3 days hourly, up to 3 weeks 6-hourly, longer daily
  function allBucket(from, now) { var span = now - from; return span <= 3 * D ? H : span <= 21 * D ? 6 * H : D; }

  /* time axis ticks for [from, to] in Lisbon time: a step that gives at most max ticks, each { t, label }; labels show
     hours on short spans, day/month on medium ones, month and year on long ones (never the same label twice) */
  var TICK_STEPS = [H, 2 * H, 3 * H, 6 * H, 12 * H, D, 2 * D, 7 * D, 14 * D, 30 * D, 91 * D, 182 * D, 365 * D];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function timeTicks(from, to, max) {
    max = max || 7;
    var span = Math.max(H, to - from), step = TICK_STEPS.filter(function (x) { return span / x <= max; })[0] || 365 * D, out = [], seen = {};
    var t0 = step < D ? Math.ceil(from / step) * step : atLocal(from + D - 1, 0, 0);
    for (var t = t0, i = 0; t <= to && i < 400; i++) {
      var p = local(t), label;
      if (step < D) label = (p.h < 10 ? '0' : '') + p.h + ':' + (p.min < 10 ? '0' : '') + p.min + (p.h === 0 && p.min === 0 ? ' ' + p.d + '/' + p.m : '');
      else if (step < 30 * D) label = p.d + ' ' + MONTHS[p.m - 1];
      else label = MONTHS[p.m - 1] + ' ' + String(p.y).slice(2);
      if ((step < D || !seen[label]) && t >= from) { out.push({ t: t, label: label }); seen[label] = true; }
      if (step < D) t += step;
      else if (step >= 30 * D) { var months = Math.round(step / (30 * D)); t = atLocal(Date.UTC(p.y, p.m - 1 + months, 1, 12), 0, 0); }
      else t = atLocal(t + step + 12 * H, 0, 0);
    }
    return out;
  }

  // y range of a chart: temperatures read on a fixed 15-30 °C scale, widened when data goes outside; grid every 1 °C up to a 16° span, else 2
  function yScale(metric, lo, hi) {
    if (metric === 'temperature_c' || TARGET_METRICS.indexOf(metric) >= 0) {
      var a = Math.min(15, Math.floor(lo)), b = Math.max(30, Math.ceil(hi)), st = b - a <= 16 ? 1 : 2;
      a = Math.floor(a / st) * st; b = Math.ceil(b / st) * st;
      var ticks = []; for (var v = a; v <= b; v += st) ticks.push(v);
      return { lo: a, hi: b, ticks: ticks, labelEvery: st === 1 ? 2 : 1 };
    }
    return null;
  }

  /* typical day: for each label, the mean of every hourly value at each Lisbon hour of day (0-23), over hourly rows
     (raw rows grouped by hour where no stored hour exists). Returns { label: { hours: [mean|null x24], days: n, first, last } } */
  function dayProfile(groups) {
    var out = {};
    Object.keys(groups).forEach(function (k) {
      var g = groups[k], hours = {}, sum = [], n = [], days = {}, first = null, last = null;
      (g.hourly || []).forEach(function (h) { hours[ms(h.hour)] = h.mean; });
      toHourly(g.raw || []).forEach(function (h) { if (hours[h.hour] == null) hours[h.hour] = h.mean; });
      Object.keys(hours).forEach(function (t) {
        t = Number(t); var p = local(t), v = hours[t];
        if (v == null || isNaN(v)) return;
        sum[p.h] = (sum[p.h] || 0) + v; n[p.h] = (n[p.h] || 0) + 1; days[p.y + '-' + p.m + '-' + p.d] = true;
        if (first == null || t < first) first = t; if (last == null || t > last) last = t;
      });
      var hs = []; for (var i = 0; i < 24; i++) hs.push(n[i] ? sum[i] / n[i] : null);
      out[k] = { hours: hs, days: Object.keys(days).length, first: first, last: last };
    });
    return out;
  }

  // a socket's energy estimated from its power: kWh per bucket = the sum of hourly mean watts / 1000 (one hour each)
  function energyFromPower(rawPower, hourlyPower, size, from, now) {
    var hours = {};
    (hourlyPower || []).forEach(function (h) { hours[ms(h.hour)] = h.mean; });
    toHourly(rawPower || []).forEach(function (h) { if (hours[h.hour] == null) hours[h.hour] = h.mean; });
    var b = {};
    Object.keys(hours).forEach(function (t) { t = Number(t); if (t < from - size || t > now) return; var k = Math.floor(t / size) * size; b[k] = (b[k] || 0) + Math.max(0, hours[t]) / 1000; });
    return Object.keys(b).map(function (k) { return { t: Number(k), v: b[k] }; }).sort(function (a, c) { return a.t - c.t; });
  }

  // too little to draw: fewer than 2 points, or for energy (a counter) fewer than 2 non-zero values - all zeros means nothing measured yet
  function tooFew(points, metric) {
    var vals = (points || []).map(function (p) { return typeof p === 'number' ? p : p.v; }).filter(function (v) { return v != null && !isNaN(v); });
    if (vals.length < 2) return true;
    return (metric === 'energy_kwh' || metric === 'energy') && vals.filter(function (v) { return Math.abs(v) > 1e-9; }).length < 2;
  }
  // the points of a series (bars or line points), flat
  function flatPoints(s) { return s.kind === 'bars' ? s.bars : s.segments.reduce(function (a, sg) { return a.concat(sg); }, []); }
  // the number of drawn points of a series (bars or line points)
  function pointCount(s) { return s.kind === 'bars' ? s.bars.length : s.segments.reduce(function (a, sg) { return a + sg.length; }, 0); }

  // a chart heading: "Temperature (°C)", "Formaldehyde (CH₂O, mg/m³)", "Switched on"
  function heading(metric) {
    var m = metricInfo(metric);
    if (!m.unit) return m.label;
    return /\)$/.test(m.label) ? m.label.slice(0, -1) + ', ' + m.unit + ')' : m.label + ' (' + m.unit + ')';
  }

  // ---------- Statistics builder (2026-12-18; one line per device, devices-stats 2026-12-19) ----------
  // every preset draws one line per device: an average of several devices hides what each one does
  var PRESETS = {
    comfort: { label: 'Room comfort', metrics: ['temperature_c', 'setpoint_c', 'humidity_pct'], pick: 'device', agg: 'avg', compare: 'device' },
    heating: { label: 'Heating effort', metrics: ['valve_pct'], pick: 'device', types: ['heater'], agg: 'avg', compare: 'device' },
    air: { label: 'Air quality', metrics: ['co2_ppm', 'voc_ppm', 'ch2o_mg_m3'], pick: 'device', agg: 'avg', compare: 'device' },
    energy: { label: 'Energy', metrics: ['energy_kwh'], pick: 'device', types: ['plug_metering', 'plug_switch'], agg: 'sum', bucket: 'day', compare: 'device' }
  };
  // compare = what one line is: each device, the average of a room or a type, or one average of everything chosen
  var AGGS = ['avg', 'min', 'max', 'sum'], BUCKETS = ['auto', 'hour', 'day', 'week', 'month'], COMPARES = ['device', 'room', 'type', 'none'];
  var COLOURS = 8;
  // do any of these devices have a room? (Tuya gives none; rooms come from the collector's config.json devices{})
  function hasRooms(devs) { return (devs || []).some(function (x) { return !!x.room; }); }
  // a device's colour 1..COLOURS: its place among the active devices by id, so it is the same on every chart and every selection
  function deviceColour(devices, id) {
    var ids = (devices || []).filter(function (x) { return x.active !== false; }).map(function (x) { return x.id; }).sort(function (a, b) { return a - b; });
    var i = ids.indexOf(id); return (i < 0 ? 0 : i) % COLOURS + 1;
  }
  var BRANGES = { day: D, week: 7 * D, month: 30 * D, year: 365 * D };
  // the metrics that have any row, in METRIC order
  function availableMetrics(d) {
    var seen = {}; (d.readings || []).concat(d.readings_hourly || []).forEach(function (r) { seen[r.metric] = true; });
    var order = Object.keys(METRIC);
    return Object.keys(seen).sort(function (a, b) { var i = order.indexOf(a), j = order.indexOf(b); return (i < 0 ? 99 : i) - (j < 0 ? 99 : j) || a.localeCompare(b); });
  }
  // a default selection, or a preset applied to the devices there are
  function builderDefaults(d, presetName) {
    var p = PRESETS[presetName] || PRESETS.comfort, avail = availableMetrics(d);
    var devs = (d.devices || []).filter(function (x) { return x.active !== false && (!p.types || p.types.indexOf(x.type) >= 0); });
    var metrics = p.metrics.filter(function (m) { return avail.indexOf(m) >= 0; });
    devs = devs.filter(function (x) { return metrics.some(function (m) { return hasMetric(d, x.id, m); }); });
    return { preset: PRESETS[presetName] ? presetName : 'comfort', metrics: metrics.length ? metrics : avail.slice(0, 1), pick: p.pick, devices: devs.map(function (x) { return x.id; }), agg: p.agg, bucket: p.bucket || 'auto', compare: p.compare, range: 'week', from: null, to: null };
  }
  function hasMetric(d, id, m) { return (d.readings || []).some(function (r) { return r.device_id === id && r.metric === m; }) || (d.readings_hourly || []).some(function (r) { return r.device_id === id && r.metric === m; }); }
  // keep a stored or URL selection valid against today's data (unknown metrics, devices and values dropped)
  function cleanSelection(sel, d) {
    var def = builderDefaults(d, sel && sel.preset), avail = availableMetrics(d), ids = (d.devices || []).map(function (x) { return x.id; });
    sel = sel || {};
    var out = {
      preset: PRESETS[sel.preset] ? sel.preset : (sel.preset === 'custom' ? 'custom' : def.preset),
      metrics: (sel.metrics || []).filter(function (m) { return avail.indexOf(m) >= 0; }),
      pick: ['room', 'type', 'device'].indexOf(sel.pick) >= 0 ? sel.pick : def.pick,
      devices: (sel.devices || []).map(Number).filter(function (id) { return ids.indexOf(id) >= 0; }),
      agg: AGGS.indexOf(sel.agg) >= 0 ? sel.agg : def.agg, bucket: BUCKETS.indexOf(sel.bucket) >= 0 ? sel.bucket : 'auto',
      compare: COMPARES.indexOf(sel.compare) >= 0 ? sel.compare : def.compare,
      range: BRANGES[sel.range] || sel.range === 'all' || sel.range === 'custom' ? sel.range : 'week',
      from: sel.from || null, to: sel.to || null
    };
    if (!out.metrics.length) out.metrics = def.metrics;
    if (!sel.devices) out.devices = def.devices;
    // grouping by room is meaningless without rooms: every device would fall into one "No room" average
    var chosen = (d.devices || []).filter(function (x) { return out.devices.indexOf(x.id) >= 0; });
    if (out.compare === 'room' && !hasRooms(chosen)) out.compare = 'device';
    if (out.pick === 'room' && !hasRooms(d.devices)) out.pick = 'device';
    return out;
  }
  // the period of a selection: { from, to }; custom from/to are Lisbon dates "YYYY-MM-DD" (to inclusive)
  function period(sel, d, now) {
    if (sel.range === 'custom' && sel.from) {
      var f = dateStart(sel.from), t = sel.to ? dateStart(sel.to) + D : now;
      if (!isNaN(f) && !isNaN(t) && t > f) return { from: f, to: Math.min(t, now) };
    }
    if (sel.range === 'all' || sel.range === 'custom') return { from: allFrom(d.readings, d.readings_hourly, now), to: now };
    return { from: now - (BRANGES[sel.range] || BRANGES.week), to: now };
  }
  function dateStart(iso) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '')); return m ? atLocal(Date.UTC(+m[1], +m[2] - 1, +m[3], 12), 0, 0) : NaN; }
  // auto bucket by span: up to 8 days hourly, up to 3 months daily, up to a year weekly, longer monthly
  function autoBucket(span) { return span <= 8 * D ? 'hour' : span <= 92 * D ? 'day' : span <= 400 * D ? 'week' : 'month'; }
  // the start of the Lisbon bucket an instant falls in
  function bucketStart(t, b) {
    if (b === 'hour') return Math.floor(t / H) * H;
    var day = atLocal(t, 0, 0);
    if (b === 'day') return day;
    var p = local(t);
    if (b === 'week') return atLocal(day - ((p.dow + 6) % 7) * D + 12 * H, 0, 0);
    return atLocal(Date.UTC(p.y, p.m - 1, 1, 12), 0, 0);
  }
  var BUCKET_MS = { hour: H, day: D, week: 7 * D, month: 31 * D };
  // hourly values of one device and metric: { hourStart: { mean, min, max, delta } } (stored hours win; raw rows fill the rest)
  function hourValues(d, id, metric) {
    var out = {}, raw = [];
    (d.readings_hourly || []).forEach(function (h) { if (h.device_id === id && h.metric === metric) out[ms(h.hour)] = { mean: h.mean, min: h.min, max: h.max, delta: h.energy_delta }; });
    (d.readings || []).forEach(function (r) { if (r.device_id === id && r.metric === metric && r.value != null) raw.push(r); });
    toHourly(raw).forEach(function (h) { if (!out[h.hour]) out[h.hour] = { mean: h.mean, min: h.min, max: h.max, delta: h.energy_delta }; });
    return out;
  }
  function groupKey(dev, compare) { return compare === 'room' ? roomLabel(dev.room) : compare === 'type' ? typeLabel(dev.type) : compare === 'device' ? dev.name : 'All selected'; }
  // one value of an hour for an aggregation: energy counts its increase; sum of others adds the means
  function hourVal(h, metric, agg) { return metric === 'energy_kwh' ? (h.delta == null ? null : Math.max(0, h.delta)) : agg === 'min' ? h.min : agg === 'max' ? h.max : h.mean; }
  function combine(vals, agg) {
    if (!vals.length) return null;
    if (agg === 'sum') return vals.reduce(function (a, b) { return a + b; }, 0);
    if (agg === 'min') return Math.min.apply(null, vals);
    if (agg === 'max') return Math.max.apply(null, vals);
    return vals.reduce(function (a, b) { return a + b; }, 0) / vals.length;
  }
  /* The builder's result for a selection:
     { from, to, bucket, step, compare, lines: [{ metric, group, label, unit, step, colour, deviceId, target, segments: [[{ t, v }]] }],
       summary: [{ metric, total, rows: [{ group, colour, deviceId, current, avg, min, max, prev, change, n }], all: { current, avg, min, max, prev, change, n } }] }
     One line per device (compare 'device'), per room or type average ('room', 'type'), or one average ('none'). Colours follow the device
     (deviceColour), or the group's place for room/type/none lines. agg applies within a bucket across the hours (and the devices of a
     group); energy is always a sum of increases. The summary has one row per line, never a mix of devices unless the line is one. */
  function aggregate(d, sel, now) {
    var per = period(sel, d, now), span = per.to - per.from, b = sel.bucket && sel.bucket !== 'auto' ? sel.bucket : autoBucket(span);
    var devs = (d.devices || []).filter(function (x) { return (sel.devices || []).indexOf(x.id) >= 0; });
    var compare = COMPARES.indexOf(sel.compare) >= 0 ? sel.compare : 'device';
    var lines = [], summary = [], groupOrder = [];
    (sel.metrics || []).forEach(function (metric) {
      var total = metric === 'energy_kwh', agg = total ? 'sum' : sel.agg, info = metricInfo(metric), groups = {}, all = [], prevAll = [], latestAll = [];
      devs.forEach(function (dev) {
        var hv = hourValues(d, dev.id, metric), keys = Object.keys(hv);
        if (!keys.length) return;
        var g = groupKey(dev, compare), G = groups[g] = groups[g] || { b: {}, all: [], prev: [], latest: [], devs: [] };
        G.devs.push(dev.id);
        keys.forEach(function (k) {
          var t = Number(k), v = hourVal(hv[k], metric, agg);
          if (v == null || isNaN(v)) return;
          if (t >= per.from - H && t < per.to) { var bs = bucketStart(t, b); (G.b[bs] = G.b[bs] || []).push(v); G.all.push(v); all.push(v); }
          else if (t >= per.from - span && t < per.from) { G.prev.push(v); prevAll.push(v); }
        });
        var last = latest(d.readings, dev.id)[metric];
        if (last) { G.latest.push(last.value); latestAll.push(last.value); }
      });
      var rows = [], names = Object.keys(groups).sort(function (x, y) { return x.localeCompare(y); });
      names.forEach(function (g) {
        var G = groups[g], single = compare === 'device' && G.devs.length === 1;
        if (!single && groupOrder.indexOf(g) < 0) groupOrder.push(g);
        var colour = single ? deviceColour(d.devices, G.devs[0]) : groupOrder.indexOf(g) % COLOURS + 1;
        var pts = Object.keys(G.b).map(function (k) { return { t: Number(k) + (b === 'hour' ? 0 : BUCKET_MS[b] / 2), v: combine(G.b[k], total ? 'sum' : agg === 'sum' ? 'avg' : agg) }; })
          .filter(function (p) { return p.v != null && (total || (p.t >= per.from && p.t <= per.to)); }).sort(function (x, y) { return x.t - y.t; });
        lines.push({ metric: metric, group: g, label: compare === 'none' ? info.label : g, unit: info.unit, step: BUCKET_MS[b], colour: colour,
          deviceId: single ? G.devs[0] : null, devices: G.devs.slice(), target: TARGET_METRICS.indexOf(metric) >= 0, segments: segments(pts, BUCKET_MS[b], b === 'month' ? 1.2 : 1.5) });
        rows.push(stats(G.all, G.prev, G.latest, total, { group: g, colour: colour, deviceId: single ? G.devs[0] : null }));
      });
      summary.push({ metric: metric, total: total, rows: rows, all: stats(all, prevAll, latestAll, total, { group: 'All' }) });
    });
    return { from: per.from, to: per.to, bucket: b, step: BUCKET_MS[b], compare: compare, lines: lines, summary: summary };
  }
  // the numbers of one summary row: now (mean of the latest values), average, lowest, highest, previous period and its change; energy: totals
  function stats(vals, prevVals, latestVals, total, o) {
    o.total = total; o.n = vals.length;
    o.current = latestVals.length && !total ? combine(latestVals, 'avg') : null;
    o.avg = vals.length ? combine(vals, total ? 'sum' : 'avg') : null;
    o.prev = prevVals.length ? combine(prevVals, total ? 'sum' : 'avg') : null;
    o.min = vals.length && !total ? Math.min.apply(null, vals) : null;
    o.max = vals.length && !total ? Math.max.apply(null, vals) : null;
    o.change = o.avg != null && o.prev != null ? o.avg - o.prev : null;
    return o;
  }
  /* charts of a result: one per value (small multiples on the same time axis; different values never share an axis).
     A target (setpoint) joins the temperature chart, dashed in its device's colour; alone it gets its own chart. [{ unit, metrics, lines }] */
  function chartsByMetric(res) {
    var by = {}, order = [], hasTemp = res.lines.some(function (l) { return l.metric === 'temperature_c'; });
    res.lines.forEach(function (l) {
      var k = l.target && hasTemp ? 'temperature_c' : l.metric;
      if (!by[k]) { by[k] = { unit: l.unit, metrics: [], lines: [] }; order.push(k); }
      if (by[k].metrics.indexOf(l.metric) < 0) by[k].metrics.push(l.metric);
      by[k].lines.push(l);
    });
    return order.map(function (k) { var c = by[k]; c.lines.sort(function (a, b) { return a.group.localeCompare(b.group) || a.target - b.target; }); return c; });
  }
  /* the spans where none of the lines has data (the whole collector was off), longer than factor x step, inside [from, to]:
     [{ from, to }]. Gaps of one device alone are breaks in its line, not a span. */
  function noDataSpans(lines, step, from, to, factor) {
    var ts = [], f = factor || 1.5;
    (lines || []).forEach(function (l) { l.segments.forEach(function (sg) { sg.forEach(function (p) { ts.push(p.t); }); }); });
    ts.sort(function (a, b) { return a - b; });
    var out = [];
    for (var i = 1; i < ts.length; i++) if (ts[i] - ts[i - 1] > f * step) out.push({ from: Math.max(from, ts[i - 1]), to: Math.min(to, ts[i]) });
    return out;
  }
  // every line's value at (or nearest to, within half a step) time t: [{ line, v, t }] sorted by value, highest first
  function valuesAt(lines, t, step) {
    var out = [];
    (lines || []).forEach(function (l) {
      var best = null, bd = Infinity;
      l.segments.forEach(function (sg) { sg.forEach(function (p) { var dd = Math.abs(p.t - t); if (dd < bd) { bd = dd; best = p; } }); });
      if (best && bd <= (step || H) / 2 + 1) out.push({ line: l, v: best.v, t: best.t });
    });
    return out.sort(function (a, b) { return b.v - a.v; });
  }
  // charts of a result: one per unit and size (small multiples; ppm of CO₂ and of VOC differ 1000x); [{ unit, metrics, lines }]
  function chartsByUnit(res) {
    var by = {}, order = [];
    var mag = {}; res.lines.forEach(function (l) { l.segments.forEach(function (sg) { sg.forEach(function (p) { mag[l.metric] = Math.max(mag[l.metric] || 0, Math.abs(p.v)); }); }); });
    res.lines.forEach(function (l) { var k = (l.unit || l.metric) + '|' + Math.floor(Math.log10(Math.max(1e-6, mag[l.metric] || 1)) / 2); if (!by[k]) { by[k] = { unit: l.unit, metrics: [], lines: [] }; order.push(k); } if (by[k].metrics.indexOf(l.metric) < 0) by[k].metrics.push(l.metric); by[k].lines.push(l); });
    return order.map(function (k) { return by[k]; });
  }

  // ---------- remembered choices, per signed-in person (localStorage td.devices.prefs.<email>) ----------
  function prefsKey(email) { return 'td.devices.prefs.' + String(email || 'example').toLowerCase(); }
  /* HomeOS wave 5 #4: the choices also live in the person's TasksDashboardDB preferences row app 'devices' (db/054 merge_preferences,
     by key); localStorage is the offline cache. The top-level keys that differ from what was last sent or read: { patch, remove } */
  function prefsPatch(base, next) {
    var b = base && typeof base === 'object' ? base : null, n = next && typeof next === 'object' ? next : {}, patch = {}, remove = [];
    Object.keys(n).forEach(function (k) { if (!b || JSON.stringify(b[k]) !== JSON.stringify(n[k])) patch[k] = n[k]; });
    if (b) Object.keys(b).forEach(function (k) { if (!(k in n)) remove.push(k); });
    return { patch: patch, remove: remove, empty: !Object.keys(patch).length && !remove.length };
  }
  /* the effective choices: stored ones, then the address wins where it names a value.
     hash params: tab, by, range (device page), preset, metrics (a,b), devices (1,2), pick, agg, bucket, compare, srange, from, to */
  function mergePrefs(stored, params) {
    var s = stored && typeof stored === 'object' ? JSON.parse(JSON.stringify(stored)) : {}, p = params || {}, b = s.builder = s.builder || {};
    if (p.tab === 'stats' || p.tab === 'automations' || p.tab === 'devices') s.tab = p.tab;
    if (p.by === 'room' || p.by === 'type') s.by = p.by;
    if (RANGES[p.range]) s.range = p.range;
    if (p.preset) { b.preset = p.preset; if (PRESETS[p.preset]) { delete b.metrics; delete b.devices; delete b.agg; delete b.compare; delete b.pick; delete b.bucket; } }
    if (p.metrics) b.metrics = p.metrics.split(',').filter(Boolean);
    if (p.devices) b.devices = p.devices.split(',').filter(Boolean).map(Number);
    ['pick', 'agg', 'bucket', 'compare', 'from', 'to'].forEach(function (k) { if (p[k]) b[k] = p[k]; });
    if (p.srange) b.range = p.srange;
    return s;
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

  /* The setting devicesStore in config/tasksdashboard.config.js: { url, anonKey, schema } - the homeos-devices project and its public anon key.
     The page signs in there with Google on its own (td.devices.auth). Returns { mode: 'example' | 'store', reason, url, key, schema }. */
  function storeMode(cfg) {
    var s = cfg && cfg.devicesStore;
    if (!s || !s.url) return { mode: 'example', reason: 'no store is set yet (setting devicesStore)' };
    if (!s.anonKey) return { mode: 'example', reason: 'the store has no public key in the config (devicesStore.anonKey)' };
    return { mode: 'store', url: String(s.url).replace(/\/+$/, ''), key: s.anonKey, schema: s.schema || 'public' };
  }

  // the REST reads of the store (read only), for a fetch-like get(path) that returns parsed JSON. since: ISO time of the oldest raw row wanted
  function storePaths(nowIso, rawDays) {
    var since = new Date(Date.parse(nowIso) - (rawDays || 30) * D).toISOString(), yr = new Date(Date.parse(nowIso) - 366 * D).toISOString();
    return {
      devices: 'devices?select=id,source_device_id,name,type,room,interval_s,active,last_seen_at&order=name',
      rules: 'automation_rules?select=name,at,days,enabled,actions,devices,updated_at&order=at',
      runs: 'automation_runs?select=id,rule,started_at,finished_at,ok,error&started_at=gte.' + encodeURIComponent(new Date(Date.parse(nowIso) - 32 * D).toISOString()) + '&order=started_at',
      heartbeat: 'agent_heartbeat?select=agent,host,seen_at',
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
    return Promise.all([readAll(get, p.devices), readAll(get, p.readings), readAll(get, p.hourly), readAll(get, p.rules), readAll(get, p.runs), get(p.heartbeat)]).then(function (r) {
      return { meta: null, devices: r[0], readings: r[1], readings_hourly: r[2], rules: r[3], runs: r[4], heartbeat: r[5] || [] };
    });
  }

  // ---------- automations, heartbeat, commands (dashboard plan 2026-12-17) ----------
  var TZ = 'Europe/Lisbon', DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  // local (Lisbon) parts of an instant
  function local(t) {
    var o = {};
    new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
      .formatToParts(new Date(t)).forEach(function (p) { o[p.type] = p.value; });
    return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour, min: +o.minute, dow: DAYS.indexOf(String(o.weekday).slice(0, 3).toLowerCase()) };
  }
  // the instant of a Lisbon wall time on the Lisbon day of t (DST-safe: corrects by the offset found)
  function atLocal(t, hh, mm) {
    var p = local(t), guess = Date.UTC(p.y, p.m - 1, p.d, hh, mm);
    for (var i = 0; i < 2; i++) { var q = local(guess); guess += ((hh - q.h) * 60 + (mm - q.min)) * 60000 + (q.d !== p.d ? (q.d > p.d || q.m > p.m ? -D : D) : 0); }
    return guess;
  }
  // "daily", "mon-fri", "weekends", "sat,sun", "mon" -> does it run on weekday dow (0 = Sunday)
  function dayMatches(days, dow) {
    var s = String(days || 'daily').toLowerCase().replace(/\s+/g, '');
    if (s === 'daily' || s === 'everyday' || s === '*' || s === '') return true;
    if (s === 'weekdays') s = 'mon-fri'; if (s === 'weekends') s = 'sat,sun';
    return s.split(',').some(function (part) {
      var r = part.split('-'), a = DAYS.indexOf(r[0].slice(0, 3)), b = r[1] ? DAYS.indexOf(r[1].slice(0, 3)) : a;
      if (a < 0 || b < 0) return false;
      return a <= b ? dow >= a && dow <= b : dow >= a || dow <= b;
    });
  }
  function parseAt(at) { var m = /^(\d{1,2}):(\d{2})$/.exec(String(at || '').trim()); return m ? { h: +m[1], m: +m[2] } : null; }
  // does a rule touch this device? rule.devices holds names or source ids; actions[].device too
  function ruleTouches(rule, dev) {
    var keys = [dev.name, dev.source_device_id, String(dev.id)].filter(Boolean).map(function (x) { return String(x).toLowerCase(); });
    var list = (rule.devices || []).concat((rule.actions || []).map(function (a) { return a && a.device; }));
    return list.some(function (x) { return x != null && keys.indexOf(String(x).toLowerCase()) >= 0; });
  }
  // the next time (>= now) an enabled rule runs, within 8 days, or null
  function nextRun(rule, now) {
    var at = parseAt(rule.at);
    if (!at || rule.enabled === false) return null;
    for (var i = 0; i < 8; i++) {
      var day = now + i * D, t = atLocal(day, at.h, at.m);
      if (t >= now && dayMatches(rule.days, local(day).dow)) return t;
    }
    return null;
  }
  // the next rule for a device: { rule, at } or null
  function nextRuleFor(rules, dev, now) {
    var best = null;
    (rules || []).forEach(function (r) { if (!ruleTouches(r, dev)) return; var t = nextRun(r, now); if (t != null && (!best || t < best.at)) best = { rule: r, at: t }; });
    return best;
  }
  /* today's timeline (Lisbon day of now): one item per enabled rule that runs today
     { rule, at, state: 'done' | 'failed' | 'running' | 'scheduled' | 'not reported', run } sorted by time */
  function todayTimeline(rules, runs, now) {
    var dow = local(now).dow, start = atLocal(now, 0, 0), end = start + D + H;
    return (rules || []).filter(function (r) { return r.enabled !== false && parseAt(r.at) && dayMatches(r.days, dow); }).map(function (r) {
      var a = parseAt(r.at), t = atLocal(now, a.h, a.m), run = null;
      (runs || []).forEach(function (x) { var s = ms(x.started_at); if (x.rule === r.name && s >= start && s < end && (!run || s > ms(run.started_at))) run = x; });
      var state = run ? (run.ok === true ? 'done' : run.ok === false ? 'failed' : 'running') : (t > now ? 'scheduled' : 'not reported');
      return { rule: r, at: t, state: state, run: run };
    }).sort(function (a, b) { return a.at - b.at; });
  }
  // one action as words: "Heater Curly -> comfort", "Plug 4 -> on", "target 20 °C"
  function actionText(a) {
    if (!a) return '';
    var what = a.on != null ? (a.on ? 'on' : 'off') : a.props ? Object.keys(a.props).map(function (k) { return k + ' ' + a.props[k]; }).join(', ') : a.s != null ? 'wait ' + a.s + ' s' : '';
    return (a.device ? a.device + ' → ' : '') + (a.do && !a.props && a.on == null ? a.do + (what ? ' ' + what : '') : what || a.do || '');
  }
  // the agent's state from agent_heartbeat rows: { online, seen } (offline after 60 s)
  var HEARTBEAT_S = 60;
  function heartbeatState(beats, now) {
    var seen = null, host = null;
    (beats || []).forEach(function (b) { var t = ms(b.seen_at); if (!isNaN(t) && (seen == null || t > seen)) { seen = t; host = b.host || null; } });
    return { online: seen != null && now - seen <= HEARTBEAT_S * 1000, seen: seen, host: host };
  }
  var MODES = ['standby', 'antifrost', 'eco', 'comfort', 'auto', 'on'];
  function isHeater(dev) { return dev && dev.type === 'heater'; }
  function isPlug(dev) { return dev && /^plug/.test(String(dev.type || '')); }
  // the same allow-list as device_commands' CHECK and the agent (R7): null when fine, else why not
  function validateCommand(dev, action, value) {
    if (!dev || dev.id == null) return 'unknown device';
    if (action === 'switch') return isPlug(dev) ? (typeof value === 'boolean' ? null : 'on/off must be true or false') : 'only a power socket can be switched here';
    if (!isHeater(dev)) return 'only a heater has a mode and a target';
    if (action === 'set_mode') return MODES.indexOf(value) >= 0 ? null : 'unknown mode';
    if (action === 'set_temp') return typeof value === 'number' && isFinite(value) && value >= 5 && value <= 35 && (value * 2) % 1 === 0 ? null : 'target must be 5-35 °C in steps of 0.5';
    return 'unknown action';
  }
  var FINAL = ['done', 'failed', 'expired', 'refused'];
  function commandFinal(status) { return FINAL.indexOf(status) >= 0; }
  // hour x day heat map of one device+metric: { days: [dayStart], cells: { 'day|hour': mean } , min, max }
  function heatmap(hourly, raw, days, now) {
    var hours = {}, out = { days: [], cells: {}, min: Infinity, max: -Infinity };
    (hourly || []).forEach(function (h) { hours[ms(h.hour)] = h.mean; });
    toHourly(raw || []).forEach(function (h) { if (hours[h.hour] == null) hours[h.hour] = h.mean; });
    var today = atLocal(now, 0, 0);
    for (var i = days - 1; i >= 0; i--) out.days.push(atLocal(today - i * D + 12 * H, 0, 0));
    Object.keys(hours).forEach(function (k) {
      var t = Number(k), p = local(t), ds = atLocal(t, 0, 0);
      if (out.days.indexOf(ds) < 0) return;
      out.cells[ds + '|' + p.h] = hours[k];
      out.min = Math.min(out.min, hours[k]); out.max = Math.max(out.max, hours[k]);
    });
    return out;
  }

  var api = { TYPE_LABEL: TYPE_LABEL, METRIC: METRIC, RANGES: RANGES, OFFLINE_FACTOR: OFFLINE_FACTOR, isOffline: isOffline, group: group, latest: latest, metricsOf: metricsOf,
    format: format, metricInfo: metricInfo, typeLabel: typeLabel, roomLabel: roomLabel, toHourly: toHourly, segments: segments, series: series, counterDelta: counterDelta,
    expandExample: expandExample, exampleNow: exampleNow, storeMode: storeMode, storePaths: storePaths, readAll: readAll, loadStore: loadStore,
    TARGET_METRICS: TARGET_METRICS, allFrom: allFrom, local: local, atLocal: atLocal, dayMatches: dayMatches, ruleTouches: ruleTouches, nextRun: nextRun, nextRuleFor: nextRuleFor,
    todayTimeline: todayTimeline, actionText: actionText, HEARTBEAT_S: HEARTBEAT_S, heartbeatState: heartbeatState, MODES: MODES, isHeater: isHeater, isPlug: isPlug,
    validateCommand: validateCommand, commandFinal: commandFinal, heatmap: heatmap,
    allBucket: allBucket, timeTicks: timeTicks, heading: heading, PRESETS: PRESETS, AGGS: AGGS, BUCKETS: BUCKETS, COMPARES: COMPARES, availableMetrics: availableMetrics,
    builderDefaults: builderDefaults, cleanSelection: cleanSelection, period: period, autoBucket: autoBucket, bucketStart: bucketStart, hourValues: hourValues, aggregate: aggregate,
    chartsByUnit: chartsByUnit, chartsByMetric: chartsByMetric, noDataSpans: noDataSpans, valuesAt: valuesAt, deviceColour: deviceColour, hasRooms: hasRooms, COLOURS: COLOURS, prefsKey: prefsKey, prefsPatch: prefsPatch, mergePrefs: mergePrefs, hasMetric: hasMetric, yScale: yScale, dayProfile: dayProfile, energyFromPower: energyFromPower, pointCount: pointCount, tooFew: tooFew, flatPoints: flatPoints };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DevicesData = api;
})(typeof window !== 'undefined' ? window : this);
