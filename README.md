# ROAM

**A self-driving tour guide for Tesla, narrated by Grok.**

ROAM streams a car's live location over Tesla **Fleet Telemetry** to a self-hosted mutual-TLS server, runs geofence detection around Austin landmarks, and fires a signed webhook into a **Grok Automation** each time the car reaches one. Each webhook carries the full tour context: current landmark, verified facts, the next address and a music cue. Grok narrates the landmark, uses its navigation tool to send the next stop to the car's maps, and plays the song. The tour moves from stop to stop without the driver touching the screen.

```
 Tesla ──mTLS WebSocket──▶ fleet-telemetry ──MQTT──▶ ROAM ──signed webhook──▶ Grok Automation
 (Location every 10 s)     (Tesla's server,           geofence +                narrate · navigate · play
                            on your public host)      tour state                 │
   ▲                                                                              │
   └─────────────────────────── next destination via Grok's navigation tool ◀────┘
```

## Why it's built this way

| Constraint | What ROAM does |
|---|---|
| Fleet Telemetry needs a **publicly reachable mTLS server** | Runs Tesla's own [`fleet-telemetry`](https://github.com/teslamotors/fleet-telemetry) on raw TCP :443 with a private CA (`scripts/gen-certs.sh`). It handles the vehicle's client certificate and decodes the protobuf, then hands JSON to ROAM over an internal MQTT broker. |
| **Location every 10 s** (≈150 ft of slop at city speed) | Each fence radius gets a 45 m slop allowance. ROAM tests the **segment between consecutive fixes**, so a car that drives through a fence between two samples still triggers. It also **dead-reckons 20 s ahead** so narration starts as the landmark comes into view, not after you've passed it. Hysteresis stops boundary chatter. The test suite drives the full tour at 10–45 mph with seeded GPS noise; every stop triggers once, in order. |
| **Grok has no state between triggers** | Every webhook is self-contained: persona, tour progress (visited, skipped, remaining), the landmark's narration angle and facts, the next stop's address and coordinates, and the music cue. All of it is rendered as one instruction block (`message`) and repeated as structured `actions`. |
| **5 streaming apps per vehicle** | Before starting a tour ROAM checks `limit_reached` and the config response's `skipped_vehicles.max_configs`, and fails with a clear message instead of a silent no-data tour. |
| **Pay-per-signal billing** | ROAM streams **only `Location`** and derives speed and heading from consecutive fixes. With `TELEMETRY_LIFECYCLE=per_tour` (the default) it configures streaming when a tour starts and deletes the config when the tour ends. A 2-hour tour is about 720 signals (`npm run cli -- estimate`). |
| **Location-sharing icon on the car screen** (firmware 2023.38+) | Because of `per_tour`, the icon only shows while a tour is running. |
| **Car must be awake** | ROAM wakes the car at tour start, tracks fleet-telemetry connectivity events, flags a session `stale` after 45 s of silence, and (opt-in, rate-limited) wakes it again. Short gaps of up to 60 s are bridged by segment detection; longer gaps are never interpolated. |
| Grok unreachable mid-tour | `NAV_FALLBACK=on_failure` sends the next stop to the car directly via the Fleet API's `navigation_gps_request`, so the route keeps going even when the narration doesn't. |

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quick start (no car needed)

```bash
npm install
npm run check                                  # typecheck + tests
npm run cli -- simulate austin-classic         # drive the tour with synthetic 10 s fixes
npm run cli -- simulate austin-classic --messages   # ...and print exactly what Grok receives
```

To send the simulated tour to a real Grok automation, set `GROK_WEBHOOK_URL` and `GROK_WEBHOOK_SECRET`, then add `--live`. To test the signing alone, run `npm run cli -- grok:test austin-classic`.

## Running it for real

1. **Tesla developer setup**: app registration, partner account, virtual key, OAuth. See [docs/TESLA_SETUP.md](docs/TESLA_SETUP.md).
2. **Certificates:** `TELEMETRY_HOSTNAME=telemetry.yourdomain.com scripts/gen-certs.sh`
3. **Grok automation** with a webhook trigger. See [docs/GROK_AUTOMATION.md](docs/GROK_AUTOMATION.md).
4. **Configure:** `cp .env.example .env` and fill it in.
5. **Run:** `docker compose up -d`. Port 443 must reach the host directly, with no HTTP load balancer in front.
6. **Start a tour:**
   ```bash
   curl -X POST localhost:8080/sessions -H "Authorization: Bearer $ADMIN_TOKEN" \
        -d '{"vin":"5YJ...","tourId":"austin-classic"}'
   ```

### Admin API

All routes except the first two require `Authorization: Bearer $ADMIN_TOKEN`.

| Route | |
|---|---|
| `GET /healthz` | Liveness |
| `GET /.well-known/appspecific/com.tesla.3p.public-key.pem` | Your app's public key, if this server is on your app domain |
| `GET /tours` · `GET /tours/:id` · `GET /tours/:id/estimate?hours=2` | Tours and Fleet API cost estimate |
| `POST /sessions` `{vin, tourId}` | Start a tour (checks the 5-app limit, configures streaming, wakes the car, sends the intro trigger) |
| `GET /sessions` · `GET /sessions/:vin` | Progress, telemetry health, trigger history and delivery status |
| `POST /sessions/:vin/skip` | Skip the current stop; Grok routes to the next one |
| `POST /sessions/:vin/replay` | Re-send the last trigger (for example, if Grok was mid-conversation) |
| `POST /sessions/:vin/stop` | End the tour and stop streaming |
| `POST /ingest/fix`, `POST /simulate` | Dev only (`ALLOW_HTTP_INGEST=true`) |

### CLI

```
npm run cli -- tours:validate
npm run cli -- simulate <tourId> [--speed 25] [--jitter 45] [--dwell 60] [--live] [--messages]
npm run cli -- grok:test <tourId>
npm run cli -- estimate [--hours 2]
npm run cli -- telemetry:configure <VIN...>    # persistent lifecycle
npm run cli -- telemetry:status <VIN>          # synced? limit_reached? key_paired? errors
npm run cli -- telemetry:delete <VIN>
npm run cli -- wake <VIN>
```

## Writing tours

Tours are JSON files in `tours/`, validated at startup ([schema](src/tours/schema.ts)). Each stop has a geofence (lat/lon and radius), an optional separate `navigate` target (for example, a parking lot), a narration **angle** plus a list of **verified facts**, and an optional music cue. Grok writes the actual words, and the fact list keeps it from inventing history. `driveBys` are short asides along the way that never change navigation. `defaults.trigger` chooses whether narration fires on predicted approach (the default) or on actual entry.

The included [`austin-classic`](tours/austin-classic.json) tour covers the Texas Capitol, Treaty Oak, Mount Bonnell, Barton Springs, South Congress, and ACL Live with the Willie Nelson statue, plus drive-bys of the Stevie Ray Vaughan statue and the Congress Avenue bat bridge.

## Project layout

```
src/
  geo.ts              geodesy: distance, bearing, segment/circle tests
  geofence.ts         per-vehicle geofence tracker (slop, segment crossing, prediction, hysteresis)
  tour-engine.ts      tour state machine and persistence
  grok/payload.ts     self-contained Grok payload + rendered instruction message
  grok/webhook.ts     Standard Webhooks signing, retries
  telemetry/          MQTT source (fleet-telemetry), parsers, simulator
  tesla/              Fleet API client, telemetry config builder, cost estimator
  app.ts              orchestration: dispatch queue, nav fallback, streaming lifecycle, wake monitor
  server.ts, cli.ts   admin API and CLI
infra/                fleet-telemetry and mosquitto config; certs (generated, git-ignored)
tours/                tour definitions
docs/                 architecture, Tesla and Grok setup, sample payload
```

Runs on Node ≥ 22.18 (native TypeScript type stripping, no build step).
