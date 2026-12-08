import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '../log.ts';

/**
 * Thin Tesla Fleet API client covering what ROAM needs:
 *  - Fleet Telemetry configuration (create / read / delete / errors)
 *  - wake_up and vehicle state (telemetry only streams while the car is awake)
 *  - navigation commands, used as a fallback if Grok can't be reached
 *
 * Signed requests (fleet_telemetry_config create and vehicle commands on
 * cars that use the Vehicle Command Protocol) go through Tesla's
 * vehicle-command HTTP proxy (`tesla-http-proxy`), which holds the app's
 * private key and signs them. Everything else goes straight to the Fleet API.
 * Set NODE_EXTRA_CA_CERTS to the proxy's certificate so Node trusts it.
 */

export interface TeslaClientOptions {
  /** Regional Fleet API base, e.g. https://fleet-api.prd.na.vn.cloud.tesla.com */
  baseUrl: string;
  /** tesla-http-proxy base, e.g. https://tesla-http-proxy:4443 */
  proxyUrl?: string;
  tokenUrl: string;
  clientId?: string;
  clientSecret?: string;
  /** Static access token (dev). Otherwise the refresh token flow is used. */
  accessToken?: string;
  refreshToken?: string;
  /** Tesla rotates refresh tokens on every use; the newest one is persisted here. */
  tokenFile: string;
  logger: Logger;
  fetch?: typeof fetch;
}

export interface FleetTelemetryFieldConfig {
  interval_seconds: number;
  minimum_delta?: number;
  resend_interval_seconds?: number;
}

export interface FleetTelemetryConfig {
  hostname: string;
  port: number;
  ca: string;
  fields: Record<string, FleetTelemetryFieldConfig>;
  alert_types?: string[];
  /** Expiry, epoch seconds. */
  exp: number;
  prefer_typed?: boolean;
}

export interface TelemetryConfigStatus {
  synced?: boolean;
  config?: Partial<FleetTelemetryConfig> | null;
  /** True when the car already has the maximum number of streaming apps (5). */
  limit_reached?: boolean;
  key_paired?: boolean;
}

export class TeslaApiError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string, what: string) {
    super(`Tesla API ${what} failed: HTTP ${status} ${body.slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
  /** 408 = vehicle asleep/unreachable. */
  get vehicleUnavailable(): boolean {
    return this.status === 408;
  }
}

interface TokenState {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
}

export class TeslaFleetClient {
  private readonly o: TeslaClientOptions;
  private token: TokenState = {};
  private loaded = false;
  private refreshing?: Promise<string>;
  private readonly fetch: typeof fetch;

  constructor(options: TeslaClientOptions) {
    this.o = options;
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  get configured(): boolean {
    return Boolean(this.o.accessToken || this.o.refreshToken);
  }

  get canSign(): boolean {
    return Boolean(this.o.proxyUrl);
  }

  // --- Vehicle state ---------------------------------------------------

  async getVehicle(vin: string): Promise<{ state: string; [k: string]: unknown }> {
    return this.call('GET', `/api/1/vehicles/${vin}`, { what: 'vehicle' });
  }

  async wakeUp(vin: string): Promise<{ state: string }> {
    return this.call('POST', `/api/1/vehicles/${vin}/wake_up`, { what: 'wake_up' });
  }

  /** Wake the car and poll until it reports online (wakes are billed; don't loop this). */
  async wakeAndWait(vin: string, timeoutMs = 60_000, pollMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let res = await this.wakeUp(vin);
    while (res.state !== 'online' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollMs));
      res = await this.getVehicle(vin);
    }
    return res.state === 'online';
  }

  // --- Fleet Telemetry ---------------------------------------------------

  async createTelemetryConfig(vins: string[], config: FleetTelemetryConfig): Promise<{ updated_vehicles?: number; skipped_vehicles?: Record<string, string[]> }> {
    if (!this.o.proxyUrl) throw new Error('TESLA_COMMAND_PROXY_URL is required to sign fleet_telemetry_config requests');
    return this.call('POST', '/api/1/vehicles/fleet_telemetry_config', {
      what: 'fleet_telemetry_config create',
      body: { vins, config },
      viaProxy: true,
    });
  }

  async getTelemetryConfig(vin: string): Promise<TelemetryConfigStatus> {
    return this.call('GET', `/api/1/vehicles/${vin}/fleet_telemetry_config`, { what: 'fleet_telemetry_config' });
  }

  async deleteTelemetryConfig(vin: string): Promise<unknown> {
    return this.call('DELETE', `/api/1/vehicles/${vin}/fleet_telemetry_config`, { what: 'fleet_telemetry_config delete' });
  }

  async getTelemetryErrors(vin: string): Promise<unknown> {
    return this.call('GET', `/api/1/vehicles/${vin}/fleet_telemetry_errors`, { what: 'fleet_telemetry_errors' });
  }

  // --- Navigation (fallback path) ---------------------------------------

  async navigateToCoordinates(vin: string, lat: number, lon: number): Promise<unknown> {
    return this.call('POST', `/api/1/vehicles/${vin}/command/navigation_gps_request`, {
      what: 'navigation_gps_request',
      body: { lat, lon, order: 0 },
      viaProxy: this.canSign,
    });
  }

  async shareAddress(vin: string, address: string, locale = 'en-US'): Promise<unknown> {
    return this.call('POST', `/api/1/vehicles/${vin}/command/navigation_request`, {
      what: 'navigation_request',
      body: { type: 'share_ext_content_raw', value: { 'android.intent.extra.TEXT': address }, locale, timestamp_ms: Date.now() },
      viaProxy: this.canSign,
    });
  }

  // --- Plumbing ----------------------------------------------------------

  private async call<T>(
    method: string,
    pathname: string,
    opts: { what: string; body?: unknown; viaProxy?: boolean },
  ): Promise<T> {
    const base = opts.viaProxy && this.o.proxyUrl ? this.o.proxyUrl : this.o.baseUrl;
    const doFetch = async (token: string) =>
      this.fetch(new URL(pathname, base), {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });

    let res = await doFetch(await this.accessToken());
    if (res.status === 401 && this.o.refreshToken) {
      res = await doFetch(await this.accessToken(true));
    }
    const text = await res.text();
    if (!res.ok) throw new TeslaApiError(res.status, text, opts.what);
    const json = text ? (JSON.parse(text) as { response?: T }) : {};
    return (json.response ?? json) as T;
  }

  private async accessToken(forceRefresh = false): Promise<string> {
    if (this.o.accessToken && !this.o.refreshToken) return this.o.accessToken;
    await this.loadToken();
    const fresh = this.token.accessToken && this.token.expiresAt && this.token.expiresAt - Date.now() > 60_000;
    if (fresh && !forceRefresh) return this.token.accessToken!;
    this.refreshing ??= this.refresh().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    const refreshToken = this.token.refreshToken ?? this.o.refreshToken;
    if (!refreshToken || !this.o.clientId) throw new Error('Tesla OAuth not configured (TESLA_CLIENT_ID / TESLA_REFRESH_TOKEN)');
    const form = new URLSearchParams({ grant_type: 'refresh_token', client_id: this.o.clientId, refresh_token: refreshToken });
    if (this.o.clientSecret) form.set('client_secret', this.o.clientSecret);
    const res = await this.fetch(this.o.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new TeslaApiError(res.status, text, 'token refresh');
    const j = JSON.parse(text) as { access_token: string; refresh_token?: string; expires_in?: number };
    this.token = {
      accessToken: j.access_token,
      refreshToken: j.refresh_token ?? refreshToken,
      expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000,
    };
    await this.saveToken();
    this.o.logger.info('tesla.token_refreshed', { expiresInS: j.expires_in });
    return j.access_token;
  }

  private async loadToken(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      this.token = JSON.parse(await readFile(this.o.tokenFile, 'utf8')) as TokenState;
    } catch {
      this.token = {};
    }
  }

  private async saveToken(): Promise<void> {
    await mkdir(path.dirname(this.o.tokenFile), { recursive: true });
    const tmp = `${this.o.tokenFile}.tmp`;
    await writeFile(tmp, JSON.stringify(this.token), { mode: 0o600 });
    await rename(tmp, this.o.tokenFile);
  }
}
