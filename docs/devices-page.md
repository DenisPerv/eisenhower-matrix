# Devices page (`/devices/`)

A private page on the app host that shows every household smart device and its measurements over a long time (HomeOS #203). It reads the store that the HomeOS devices collector writes (`HomeOS-VoiceSatellites/DevicesCollector`, schema `sql/001_devices_store.sql`: tables `devices`, `readings`, `readings_hourly`). Read only: no device control.

## What it shows

| View | Content |
|---|---|
| Overview (`/devices/`, `#by=room` or `#by=type`) | one card per device, grouped by room (default) or by device type; current values with units and "Last seen"; a device silent for more than 3x its `interval_s` is greyed with "Offline · last seen <time>" and shows no current value. No charts here (decision note rule 1). The choice is kept in the address and in `localStorage td.devices.by` |
| Device (`#device=<id>&range=day|week|month|year`) | one chart per value the device measures. Day: raw readings. Week: hourly buckets; Month: 6-hour buckets; Year: daily buckets - each with an average line and a lowest-to-highest band. A gap (no reading for more than 2x the normal step, or a missing bucket) is a break in the line, never zero and never joined. Energy (`energy_kwh`, a counter) is shown as kWh per hour (Day) or per day (others) from the counter's increases; a fall is a counter reset and never gives a negative or a spike. Hover shows the value; "Show as table" lists them |

Times are shown in Europe/Lisbon. Version 1 leaves out device control, a wall-tablet view, alerts and special dashboards (`references/SmartHome/devices-dashboard-decision.md` in HomeOS, "Update 2026-12-16").

## Files

| File | What |
|---|---|
| `devices/index.html` | the page; no inline script; loads `devices-data.js` then `devices.js` |
| `devices/devices-data.js` | the pure rules (grouping, offline, series, gaps, energy, store mode, REST reads); tested by `test/devices-data.test.js` |
| `devices/devices.js` | sign-in, loading, rendering (own SVG charts, no library) |
| `devices/devices.css` | light and dark tokens |
| `devices/example/example.json` | made-up example data (#205's files in compact form, ~0.8 MB), rebuilt by `node tools/devices-example.mjs <DevicesCollector/example folder>` |

## Privacy and sign-in

The page uses the board's session (`td.auth`), like `/harness/`. Signed out on the hosted app it goes to `/signin?next=/devices/` and renders nothing (`signin.html` allows `/devices/` as `next`); on localhost it says to sign in on the board first. Sensor data can show when nobody is home, so the page is never published anywhere else. Its CSP (`docs/deployment/2-deploy.md`): scripts and styles from this origin only, `connect-src 'self'` (the example file) and the Supabase URL.

## The setting `devicesStore`

In `config/tasksdashboard.config.js`:

```js
devicesStore: { url: "https://<project-ref>.supabase.co", schema: "public" },
```

- **Unset** (today): the page shows the example data with the banner "Example data - not your devices" on every view.
- **Set to the app's own Supabase project** (`url` equal to `supabaseUrl`): the page reads `devices`, the last 30 days of `readings` and the last year of `readings_hourly` with the signed-in person's token; RLS (`readers` table of the store schema) decides what they see. The banner is gone; no code change.
- **Set to another Supabase project**: the board's session does not reach it, so the page stays on example data and the banner says why. Cross-project sign-in is not built.

`deploy-pages.js` refuses any other key inside `devicesStore` (no key or secret goes in the config).

## Switch off

Delete the `devices/` folder from the release (the deploy ships the page only when `devices/index.html` exists), or remove `devicesStore` to go back to example data.

## Troubleshooting

| Symptom | Cause |
|---|---|
| "Not signed in…" on localhost | sign in on `/board/` in the same browser, reload |
| Banner stays after setting the store | `url` differs from `supabaseUrl` (another project), or the deployed config is old |
| "the store answered HTTP 401/403" | the signed-in person is not in the store's `readers` table |
| A device always offline | `interval_s` too small for how often the collector writes, or the collector is stopped |
