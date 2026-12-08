#!/usr/bin/env bash
# Generates everything ROAM's stack needs, into infra/certs/:
#
#   ca.crt / ca.key                 Private CA. ca.crt goes in the vehicle's
#                                   fleet_telemetry_config ("ca") so the car
#                                   trusts your server.
#   server.fullchain.crt / .key     fleet-telemetry's TLS cert for
#                                   $TELEMETRY_HOSTNAME (the car connects here
#                                   with its own Tesla-issued client cert: mTLS).
#   proxy.crt / proxy.key           TLS cert for tesla-http-proxy inside docker.
#   tesla-private-key.pem           Your app's command-signing key (keep secret).
#   com.tesla.3p.public-key.pem     Its public half. Host it at
#                                   https://<app-domain>/.well-known/appspecific/com.tesla.3p.public-key.pem
#
# Usage: TELEMETRY_HOSTNAME=telemetry.example.com scripts/gen-certs.sh
set -euo pipefail

HOST="${TELEMETRY_HOSTNAME:?set TELEMETRY_HOSTNAME to the public DNS name of your fleet-telemetry server}"
OUT="${CERT_DIR:-$(cd "$(dirname "$0")/.." && pwd)/infra/certs}"
mkdir -p "$OUT"
cd "$OUT"
umask 077

ec_key() { openssl ecparam -name prime256v1 -genkey -noout -out "$1"; }

leaf() { # name, CN, SAN
  ec_key "$1.key"
  openssl req -new -key "$1.key" -subj "/CN=$2" -out "$1.csr"
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\nkeyUsage=digitalSignature\nbasicConstraints=CA:FALSE\n' "$3" > "$1.ext"
  openssl x509 -req -in "$1.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -days 825 -sha256 -extfile "$1.ext" -out "$1.crt" 2>/dev/null
  rm -f "$1.csr" "$1.ext"
}

if [[ ! -f ca.key ]]; then
  ec_key ca.key
  openssl req -x509 -new -key ca.key -sha256 -days 3650 -subj "/CN=ROAM Telemetry CA" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -out ca.crt
  echo "created CA"
fi

leaf server "$HOST" "DNS:$HOST"
cat server.crt ca.crt > server.fullchain.crt
echo "created fleet-telemetry server cert for $HOST"

leaf proxy tesla-http-proxy "DNS:tesla-http-proxy,DNS:localhost,IP:127.0.0.1"
echo "created tesla-http-proxy cert"

if [[ ! -f tesla-private-key.pem ]]; then
  ec_key tesla-private-key.pem
  openssl ec -in tesla-private-key.pem -pubout -out com.tesla.3p.public-key.pem 2>/dev/null
  echo "created Tesla app key pair (back up tesla-private-key.pem; losing it means re-pairing every car)"
fi

chmod 644 ca.crt server.fullchain.crt server.crt proxy.crt com.tesla.3p.public-key.pem
chmod 600 ./*.key tesla-private-key.pem 2>/dev/null || true
openssl verify -CAfile ca.crt server.crt proxy.crt
