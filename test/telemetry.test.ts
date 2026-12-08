import assert from 'node:assert/strict';
import { test } from 'node:test';
import { silentLogger } from '../src/log.ts';
import { MqttTelemetrySource } from '../src/telemetry/mqtt.ts';
import { parseConnectivity, parseLocation, parseNumber, parseTimestamp } from '../src/telemetry/parse.ts';
import type { ConnectivityEvent, Fix } from '../src/telemetry/types.ts';

test('parseLocation accepts the shapes fleet-telemetry emits', () => {
  const want = { lat: 30.2747, lon: -97.7404 };
  assert.deepEqual(parseLocation({ latitude: 30.2747, longitude: -97.7404 }), want);
  assert.deepEqual(parseLocation({ locationValue: { latitude: 30.2747, longitude: -97.7404 } }), want);
  assert.deepEqual(parseLocation({ value: { Latitude: '30.2747', Longitude: '-97.7404' } }), want);
  assert.deepEqual(parseLocation('30.2747,-97.7404'), want);
  assert.equal(parseLocation({ latitude: 0, longitude: 0 }), null);
  assert.equal(parseLocation({ latitude: 200, longitude: 0 }), null);
  assert.equal(parseLocation('invalid'), null);
});

test('parseNumber / parseTimestamp / parseConnectivity', () => {
  assert.equal(parseNumber(31.5), 31.5);
  assert.equal(parseNumber('31.5'), 31.5);
  assert.equal(parseNumber({ value: { doubleValue: 12 } }), 12);
  assert.equal(parseTimestamp({ createdAt: '2026-12-07T20:00:00Z' }), Date.parse('2026-12-07T20:00:00Z'));
  assert.equal(parseTimestamp({ CreatedAt: 1765137600 }), 1765137600000);
  assert.deepEqual(parseConnectivity({ ConnectionId: 'c1', Status: 'DISCONNECTED' }).status, 'disconnected');
  assert.deepEqual(parseConnectivity({ Status: 'CONNECTED' }).status, 'connected');
});

test('MQTT routing: combines speed/heading with the next Location fix', () => {
  const src = new MqttTelemetrySource({ url: 'mqtt://x', topicBase: 'telemetry', speedUnit: 'mph', logger: silentLogger });
  const fixes: Fix[] = [];
  const conn: ConnectivityEvent[] = [];
  const h = { onFix: (f: Fix) => fixes.push(f), onConnectivity: (c: ConnectivityEvent) => conn.push(c) };
  src.route('telemetry/VIN123/v/VehicleSpeed', '30', h);
  src.route('telemetry/VIN123/v/GpsHeading', '450', h);
  src.route('telemetry/VIN123/v/Location', JSON.stringify({ latitude: 30.27, longitude: -97.74 }), h);
  src.route('telemetry/VIN123/v/Odometer', '1000', h);
  src.route('telemetry/VIN123/connectivity', JSON.stringify({ ConnectionId: 'x', Status: 'CONNECTED' }), h);
  assert.equal(fixes.length, 1);
  assert.equal(fixes[0]!.vin, 'VIN123');
  assert.ok(Math.abs(fixes[0]!.speedMps! - 13.4112) < 1e-6);
  assert.equal(fixes[0]!.headingDeg, 90);
  assert.equal(conn[0]?.status, 'connected');
});

test('MQTT routing works with a nested topic base', () => {
  const src = new MqttTelemetrySource({ url: 'mqtt://x', topicBase: 'roam/tesla', speedUnit: 'kph', logger: silentLogger });
  const fixes: Fix[] = [];
  src.route('roam/tesla/VIN9/v/Location', JSON.stringify({ latitude: 30.1, longitude: -97.1 }), { onFix: (f) => fixes.push(f) });
  assert.equal(fixes[0]?.vin, 'VIN9');
});
