# Tesla Fleet API setup

Fleet Telemetry requires a registered Fleet API application, a virtual key on each car, and a publicly reachable server. Tesla's developer docs (developer.tesla.com) are the authority. This page covers the steps in the order ROAM needs them.

## 1. Register the application

1. Create an app at developer.tesla.com. Note the **client ID** and **client secret**.
2. Use a domain you control as the app's domain. The car will fetch your public key from it.
3. Request the scopes `openid offline_access vehicle_device_data vehicle_location vehicle_cmds`. Location streaming needs `vehicle_location`, and the navigation fallback needs `vehicle_cmds`.

## 2. Keys and certificates

```bash
TELEMETRY_HOSTNAME=telemetry.yourdomain.com scripts/gen-certs.sh
```

* Host `infra/certs/com.tesla.3p.public-key.pem` at
  `https://<app-domain>/.well-known/appspecific/com.tesla.3p.public-key.pem`.
  ROAM serves that path if your app domain points at it through an HTTPS reverse proxy. Any static host works too.
* `TELEMETRY_HOSTNAME` needs a DNS A/AAAA record pointing at the machine running `docker compose`, with TCP 443 open. Don't put a TLS-terminating proxy or HTTP load balancer in front of it: the car must complete mutual TLS with fleet-telemetry itself. If 443 is already in use, pick another port and set `TELEMETRY_PORT` (and the compose port mapping) to match.
* If the fleet-telemetry container can't read `server.key`, `chown` it to the container's user. The script creates keys as mode 600.

## 3. Partner registration

Register your domain with the Fleet API once per region, using a partner token (client-credentials grant):

```bash
TOKEN=$(curl -s -X POST https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token \
  -d grant_type=client_credentials -d client_id=$TESLA_CLIENT_ID -d client_secret=$TESLA_CLIENT_SECRET \
  -d "scope=openid vehicle_device_data vehicle_cmds vehicle_location" \
  -d audience=https://fleet-api.prd.na.vn.cloud.tesla.com | jq -r .access_token)

curl -X POST https://fleet-api.prd.na.vn.cloud.tesla.com/api/1/partner_accounts \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"domain":"yourdomain.com"}'
```

## 4. User authorization

Run the OAuth authorization-code flow once for the car owner's Tesla account. Put the resulting **refresh token** in `TESLA_REFRESH_TOKEN`. Tesla rotates refresh tokens on every use; ROAM saves the newest one to `$DATA_DIR/tesla-token.json`, and that copy takes precedence from then on.

## 5. Pair the virtual key

On the phone with the Tesla app, open `https://tesla.com/_ak/<app-domain>` and approve. `npm run cli -- telemetry:status <VIN>` should then show `key_paired: true`.

## 6. Streaming

* With `TELEMETRY_LIFECYCLE=per_tour` (the default), ROAM configures streaming when a tour starts and removes it at the end.
* With `persistent`, run `npm run cli -- telemetry:configure <VIN>` once.

The car applies the config the next time it's awake. Watch for `synced: true` in `telemetry:status`, then a `telemetry.connectivity` log line from ROAM. On firmware 2023.38+, the car shows a location-sharing icon while streaming.

If `limit_reached` is true, the car already has 5 streaming apps. Remove one in the Tesla app before ROAM can stream.

## Troubleshooting

| Symptom | Check |
|---|---|
| `synced` stays false | Car asleep: run `npm run cli -- wake <VIN>`. Also check the firmware version and that the key is paired. |
| Synced, but no fixes | Is TCP 443 reachable from the internet? Does the cert SAN match `TELEMETRY_HOSTNAME`? Check fleet-telemetry logs and `telemetry:status` errors. |
| Fixes arrive, but nothing triggers | `GET /sessions/<VIN>`: is the tour `active`? Compare `distanceToNextStopM` with the fence radius plus 45 m. |
| Grok says nothing | ROAM logs `grok.webhook.rejected` with the status code. See [GROK_AUTOMATION.md](GROK_AUTOMATION.md). |
