#!/bin/bash
set -euo pipefail
umask 077
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
  -subj /CN=worker.prod.internal -addext subjectAltName=DNS:worker.prod.internal \
  -addext extendedKeyUsage=serverAuth -keyout server.key -out server.pem
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
  -subj /CN=probe.prod.internal -addext extendedKeyUsage=clientAuth -keyout client.key -out client.pem
