# ROAM architecture

## Data flow

```
┌────────────┐  mTLS WebSocket (car presents Tesla client cert;   ┌──────────────────┐
│  Tesla     │  verifies our server against "ca" in its config)  │ fleet-telemetry  │
│  vehicle   │ ─────────────────────────────────────────────────▶│ (Tesla, Go)      │ :443 public
└────────────┘  protobuf records: Location every 10 s            └────────┬─────────┘
      ▲                                                                   │ JSON, MQTT
      │                                                                   ▼
      │                                                          ┌──────────────────┐
      │                                                          │ mosquitto        │ internal only
      │                                                          └────────┬─────────┘
      │                                                                   │ telemetry/<VIN>/v/Location
      │                                                                   │ telemetry/<VIN>/connectivity
      │                                                                   ▼
      │      ┌────────────────────────────── ROAM ───────────────────────────────────────┐
      │      │ MqttTelemetrySource → GeofenceTracker → TourEngine → payload → webhook   │
      │      │                         (per VIN)       (persisted)   builder   client   │
      │      │                                                                           │
      │      │ RoamApp: per-VIN serial dispatch queue · nav fallback · streaming         │
      │      │          lifecycle (config / delete) · stale-telemetry monitor · wake      │
      │      └──────────────┬───────────────────────────────────────────┬────────────────┘
      │                     │ signed Fleet API calls                    │ Standard Webhooks
      │                     ▼                                           ▼ (HMAC-SHA256)
      │            ┌──────────────────┐                        ┌──────────────────┐
      │            │ tesla-http-proxy │──▶ Tesla Fleet API     │ Grok Automation  │
      │            └──────────────────┘   (config, wake,       │ webhook trigger  │
      │                                    nav fallback)       └────────┬─────────┘
      │                                                                 │ narrate · navigate · music
      └─────────────────────────────────────────────────────────────────┘
```

### Why use Tesla's fleet-telemetry server instead of terminating mTLS in ROAM?

The vehicle protocol uses a WebSocket over mutual TLS, Tesla-issued client certificates, and a flatbuffers envelope around protobuf records. The schema changes with firmware. Tesla publishes and maintains the reference server, so ROAM runs it unmodified and consumes its decoded output. That keeps vehicle-protocol churn out of ROAM. ROAM still owns the TLS material (private CA, server certificate), and the vehicle is pinned to that CA through the `ca` field of its telemetry config.

MQTT was chosen from fleet-telemetry's dispatchers (Kafka, Kinesis, Pub/Sub, ZMQ, MQTT) because it is the lightest to self-host. Adding another source means implementing `TelemetrySource` (`src/telemetry/types.ts`).

## Geofencing with 10-second samples

At 30 mph a car covers about 134 m (440 ft) between Location samples, and each sample can be off by about 45 m (150 ft). A naive "is the point inside the circle?" check misses small landmarks, and a big radius fires too early or chatters at the edge. `GeofenceTracker` (`src/geofence.ts`) combines four techniques:

1. **Slop allowance:** the enter radius is the fence radius plus `GEOFENCE_SLOP_M` (45 m).
2. **Segment crossing:** if neither fix is inside but the straight line between them passes within the enter radius, that counts as an entry (`detection: "segment"`). This is skipped across gaps longer than 60 s, for example after the car slept.
3. **Predictive approach:** using speed and heading (derived from consecutive fixes, or from the VehicleSpeed/GpsHeading signals if you pay for them), the car is projected `GEOFENCE_LEAD_SECONDS` (20 s) ahead. If that path enters the fence, an `approach` fires with an ETA to the fence edge. Grok needs a few seconds to begin speaking, so triggering on approach puts the narration about where the landmark comes into view.
4. **Hysteresis:** the exit radius is the enter radius plus 60 m, so jitter at the boundary produces one enter and one exit.

Fixes with non-increasing timestamps (duplicates, out of order) and fixes implying more than 70 m/s (GPS glitches) are dropped.

### Tour rules on top of the geofence

* Only the stops still ahead are armed. Visited stops never retrigger.
* The **current target stop** fires on approach or entry.
* A **later stop** fires only on an actual entry. The driver went off-script, so the stops in between are marked `skipped`. A predicted approach alone never discards stops.
* **Drive-bys** fire at most once each, and never within `DRIVEBY_QUIET_SECONDS` (75 s) of another trigger, so Grok isn't interrupted mid-story. They tell Grok to keep the current navigation.
* The final stop's trigger also carries the tour finale and an `end_navigation` action.

### Verified behaviour

`test/simulation.test.ts` drives the whole Austin tour at 10, 25, 35 and 45 mph, with 20 random-noise seeds each (45 m jitter, 10 s samples). Every stop triggers exactly once and in order, with no skips, in all 80 runs.

## Grok payload design

Grok Automations start each run fresh, so every webhook is a complete briefing (`src/grok/payload.ts`, example in [sample-payload.json](sample-payload.json)):

* `message`: one plain-language instruction block covering who Grok is, what just happened, numbered actions (narrate, navigate, music), tour state, style and safety. This works even if the automation only forwards the raw body text to Grok.
* `actions[]`: the same steps as structured data (`narrate`, `navigate`, `keep_navigation`, `end_navigation`, `music`), for automations that template on JSON.
* `tour`, `current_landmark`, `next_stop`, `music_cue`, `vehicle`: full context. The VIN is reduced to its last 4 characters, because Grok doesn't need the rest.

Narration is an angle plus a list of facts, not a script. Grok writes the words, and the fact list keeps it from inventing dates and numbers.

## Delivery

* Signing uses the **Standard Webhooks** scheme that Grok verifies: `webhook-id`, `webhook-timestamp`, and `webhook-signature: v1,<base64 HMAC-SHA256>`. The code is tested against the Standard Webhooks reference vector.
* `202` means accepted. `400`, `401` and `413` are permanent failures. `429`, `5xx` and network errors are retried with exponential backoff (honouring `Retry-After`), up to 5 attempts. Each attempt is re-signed with a fresh timestamp, because Grok rejects timestamps more than 5 minutes old. Retries keep the same `webhook-id`, while `/replay` uses a new one.
* Triggers for a single car are dispatched strictly in order, through one queue per VIN.
* With `NAV_FALLBACK=on_failure`, if delivery ultimately fails ROAM sends the next stop to the car itself (`navigation_gps_request` through tesla-http-proxy).

## Vehicle lifecycle and cost

* **Streaming config:** `buildTelemetryConfig` requests `Location` at 10 s, plus any `TELEMETRY_EXTRA_FIELDS`, with `prefer_typed` on and an expiry. The create call must be signed, so it goes through tesla-http-proxy.
* **per_tour** (default): at tour start ROAM checks `key_paired` and `limit_reached`, creates the config, and wakes the car. When the tour completes or stops, it deletes the config. Billing and the on-screen location-sharing icon are limited to tours.
* **persistent:** configure once with the CLI. This suits a dedicated tour vehicle.
* **5-app cap:** caught both from `limit_reached` on the config read and from `skipped_vehicles.max_configs` on the create.
* **Awake:** connectivity events and fix age feed `telemetry` health (`waiting`, `live`, `stale` or `disconnected`) on each session. With `AUTO_WAKE=true`, a stale session wakes the car at most once every 5 minutes.
* **Cost:** `estimateTourCost` uses Tesla's published rates as defaults, overridable via env. A 2-hour Location-only tour is about 720 signals, a few cents including the wake.

## Persistence

Sessions are stored as JSON with atomic replace in `$DATA_DIR/sessions.json`. A restart mid-tour resumes at the correct stop. Geofence trackers rebuild from the next fixes; at worst, one approach is detected as an entry instead. Tesla's rotated refresh token is kept in `$DATA_DIR/tesla-token.json` (mode 600).

## Security notes

* Only fleet-telemetry is exposed publicly. Mosquitto and tesla-http-proxy stay on the compose network, and the admin API binds to localhost and requires a bearer token (compared in constant time).
* Full VINs are never logged (`…last6`) and never sent to Grok (`last4`).
* `tesla-private-key.pem` signs commands to every paired car, so treat it like a root credential.
