# Devices page (`/devices/`)

A private page on the app host that shows every household smart device, its measurements over a long time, the voice server's automations (view only) and lets a household person switch a socket or set a heater (HomeOS #203; devices dashboard plan 2026-12-17). It reads the homeos-devices Supabase project that the HomeOS devices collector and agent write (`HomeOS-VoiceSatellites/DevicesCollector`, schema `sql/001_devices_store.sql` and `sql/002_dashboard.sql`).

## What it shows

| View | Content |
|---|---|
| Devices tab (`/devices/`, `#by=room` or `#by=type`) | one card per device, grouped by room (default) or type; current values, a 24 h sparkline, "Last seen"; a heater shows "now X °C · target Y °C"; a device silent for more than 3x its `interval_s` is greyed "Offline · last seen <time>". Choice kept in the address and `localStorage td.devices.by` |
| Statistics tab (`#tab=stats`) | a **chart builder** that draws **one line per device** by default (devices-stats 2026-12-19). Presets: Room comfort (temperature, target, humidity), Heating effort (valve opening of heaters), Air quality (CO₂, VOC, CH₂O), Energy (sockets, kWh per day); every preset draws each device. Then: **Values** (only metrics that have data), **Devices** chosen one by one, by type, or by room when at least one device has a room (All / None; a dashed chip is partly chosen; with one line per device each chip shows its line colour), **Lines** each device (default) / average per room (only when a chosen device has a room) / average per type / one average, **Aggregate** average / lowest / highest / sum (energy is always the sum of the counter's increases), **Per** auto / hour / day / week / month (auto: up to 8 days hourly, up to 3 months daily, up to a year weekly, longer monthly; Lisbon weeks start on Monday), **Time range** day / week / month / year / all time / custom dates. **One chart per value** (small multiples on the same time axis; values never share an axis); a heater's target is a dashed line in its device's colour on the temperature chart. A device has the **same colour** on every chart (`deviceColour`: its place among the active devices by id, 8 colours, then they repeat, and the chart says so). The legend entries are buttons that hide or show a line (not remembered). Hover lists every line's value at that time, highest first. Under each chart a **table, one row per line**: now, average, lowest, highest (of the per-bucket values), change against the previous period of the same length; energy: total, previous total, change, and an "All chosen" total row. **Gaps**: a device's missing data breaks its line; a span where no chosen device has data is a grey band "no data" (the collector was off). With temperature chosen, **A typical day** follows, one line per device in its colour |
| Automations tab (`#tab=automations`) | **view only**, a permanent banner "View only. Schedules are changed on the voice server (config.toml)". Today's timeline from `automation_rules` + `automation_runs` (done / failed / scheduled / run not reported), a table of all rules with links to their devices and the last run; "Runs not reported yet" when the voice server wrote none. No input, toggle or edit button |
| Device (`#device=<id>&range=day|week|month|year|all`) | one chart per value. Day: raw readings; Week: hourly; Month: 6-hour; Year: daily buckets; All time: from the oldest row, buckets that fit the span (up to 3 days hourly, up to 3 weeks 6-hourly, longer daily). The time axis adapts its ticks to the span (hours, day and month, or month and year); lines and bands are clipped to the plot. A chart with fewer than 2 points says "Collecting since <date>; data appears once the agent runs." A socket whose energy counter has too little history shows energy estimated from its power (hourly mean W / 1000), labelled "estimated from power". Average line plus lowest-to-highest band; gaps are breaks. Energy as kWh per hour/day from counter increases. Heaters: the target (`target_c`) is a dashed line on the temperature chart. Triangles under the axis mark automation runs that touch the device (red when failed). Block "Automations for this device" with the next run of each rule |
| Control (device page only; heaters and sockets) | socket: Switch on / Switch off; heater: mode (standby, antifrost, eco, comfort, auto, on) and target 5-35 °C in steps of 0.5. A confirm, then an insert into `device_commands`, then its status every 2 s: pending → running → done / failed / expired / refused (stops after 2.5 min). Shows "The next automation for this device: <rule> at <time> may change this". When `agent_heartbeat` is older than 60 s: "Agent offline since <time> - commands wait and expire after 2 min". The page checks the allow-list before sending (`validateCommand`), the table's CHECK and the agent check it again (R7) |

The header has **Voice satellites ↗**, the voice server's own page (https://homeos-voice.maximdenisuk034.workers.dev/), opened in a new tab. Grouped by type, the Hub comes last. Every value has a label in words with its unit ("Formaldehyde (CH₂O, mg/m³)", "VOC (ppm)", "Current (mA)", "Valve opening (%)").

**Rooms.** Smart Life returns no room, so every device starts with none and room choices are hidden. A room comes only from the collector's `config.json` (`devices: { "<Tuya device id>": { "room": "bedroom" } }`, `HomeOS-VoiceSatellites/DevicesCollector`) and reaches the store on the agent's next start (restart it with HomeOS `node scripts/restart-service.js devices-agent`). A filter remembered as "by room" falls back to one line per device while the chosen devices have no room.

**Remembered filters.** The last choices of each person are kept in `localStorage td.devices.prefs.<email>` (`example` on example data): the active tab, the Devices grouping, the device-page range and every builder filter (preset, values, devices, how they were chosen, aggregate, per, compare by, range, custom dates). A visit restores them; an address with its own values (`#by=type`, `#tab=stats&preset=air`, `&metrics=co2_ppm,voc_ppm&devices=6&agg=max&srange=month`) wins and is remembered. Stored filters are checked against today's data: a value or device that no longer exists is dropped.

Times are shown in Europe/Lisbon. Out of scope: a wall-tablet view, alerts, editing automations.

## Files

| File | What |
|---|---|
| `devices/index.html` | the page; no inline script; loads `devices-data.js` then `devices.js` |
| `devices/devices-data.js` | the pure rules (grouping, offline, series, gaps, energy, All time, store mode, REST reads, rule days and next run, today's timeline, heartbeat, command allow-list, heat map); tested by `test/devices-data.test.js` |
| `devices/devices.js` | Google sign-in to homeos-devices, loading, tabs, control, rendering (own SVG charts, no library) |
| `devices/devices.css` | light and dark tokens |
| `devices/example/example.json` | made-up example data (#205's files in compact form, ~0.8 MB), rebuilt by `node tools/devices-example.mjs <DevicesCollector/example folder>` |

## Privacy and sign-in

The page has its **own** session for homeos-devices, not the board's: **Sign in with Google** goes to `<store>/auth/v1/authorize?provider=google&redirect_to=<this page>`; Supabase returns the tokens in the address fragment, the page removes them from the address and keeps them in `localStorage td.devices.auth` (access token, refresh token, expiry, email) and refreshes them a minute before they expire (Web Lock `td.devices.refresh`). Google only, no password field. Then `rpc/is_person`: false (a Google account not in `allowed_people`) shows "No access for <email>" and nothing else. "Sign out" in the header clears the key. The store must allow the page's address as a redirect (Supabase Auth URL configuration: `https://<app host>/devices/**`, `http://localhost:8788/devices/**`).

Sensor data can show when nobody is home, so the page is never published anywhere else. Its CSP (`docs/deployment/2-deploy.md`, built by HomeOS `scripts/tasksdb/deploy-pages.js`): scripts and styles from this origin only, `connect-src 'self'` (the example file), the board's Supabase URL and the devices store's origin.

## The setting `devicesStore`

In `config/tasksdashboard.config.js`:

```js
devicesStore: { url: "https://<project-ref>.supabase.co", anonKey: "<the store's public anon key>", schema: "public" },
```

- **Unset, or no `anonKey`**: example data with the banner "Example data - not your devices" on every view; control is off.
- **Set**: every view reads the store (`devices`, 30 days of `readings`, a year of `readings_hourly`, `automation_rules`, 32 days of `automation_runs`, `agent_heartbeat`); RLS (`is_person()`) decides what a person sees; a person may only insert a pending command.
- `deploy-pages.js` accepts only `url`, `anonKey` and `schema`, and `anonKey` only as a JWT whose role is `anon` (a service or secret key is refused). The anon key is public; RLS is what protects the data.

## Switch off

Delete the `devices/` folder from the release (the deploy ships the page only when `devices/index.html` exists), or remove `devicesStore` to go back to example data (control goes off with it).

## Troubleshooting

| Symptom | Cause |
|---|---|
| "Sign in with Google" comes back to the same screen | the page address is not in the store's allowed redirects, or the Google provider is off in homeos-devices |
| "No access for <email>" | that email is not in `allowed_people` (seeded live by a person) |
| Control: "Agent offline since …" | the devices agent is not running; commands expire after 2 min |
| A command ends "refused" | the agent's allow-list said no (unknown device, value out of range) |
| Automations empty or "run not reported" | the voice server has not written its rules or runs to the store |
| Banner stays after setting the store | `anonKey` missing, or the deployed config is old |
| "the store answered HTTP 401/403" | the session expired and could not be refreshed: sign out and in again |
| Statistics show a hole of hours or days for every device | the collector was not running; Tuya keeps hourly statistics, so `node collector.js --backfill 3d --config config.json` (in `DevicesCollector`, `--dry-run` first) fills `readings_hourly` again (idempotent) |
| A device always offline | `interval_s` too small for how often the collector writes, or the collector is stopped |
