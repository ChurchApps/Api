# Disposable roleless worker. Its only outbound operations use bounded, one-use S3 keys.
set -euo pipefail
umask 077
shutdown -h +20
install -d -m 0755 /opt/canary
cd /opt/canary
curl -fs --proto '=https' --retry 5 --retry-all-errors --max-time 120 "$url" -o bundle.tgz
echo "$sha  bundle.tgz" |sha256sum --status --check -
tar --no-same-owner --no-same-permissions -xzf bundle.tgz
rm bundle.tgz
useradd --system --no-create-home --shell /sbin/nologin church-store
install -d -m 0700 -o church-store -g church-store /var/lib/church-store
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
  -subj /CN=worker.prod.internal -addext subjectAltName=DNS:worker.prod.internal \
  -addext extendedKeyUsage=serverAuth -keyout server.key -out server.pem
chmod 755 node
chmod 644 ./*.cjs layout.json
chgrp church-store server.key server.pem client.pem
chmod 0640 server.key server.pem client.pem
cat > /etc/systemd/system/canary.service <<UNIT
[Unit]
After=network-online.target
[Service]
User=church-store
Group=church-store
WorkingDirectory=/opt/canary
Environment=STORE_TLS_DIR=/opt/canary
Environment=STORE_LAYOUT=/opt/canary/layout.json
Environment=STORE_RELEASE=$release
Environment=STORE_BACKUP_INTERVAL_MS=5000
Environment=STORE_BACKUP_KEEP=8
Environment=PORT=443
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
ExecStart=/opt/canary/node /opt/canary/store.cjs
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/church-store
PrivateTmp=true
UNIT
chmod 644 /etc/systemd/system/canary.service
systemctl daemon-reload
systemctl start canary
# The upload process cannot read root files. Its URLs allow conditional PUT only.
chown church-store uploads.json
runuser -u church-store -- ./node uploads.cjs
