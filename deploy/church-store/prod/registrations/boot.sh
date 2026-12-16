# The runner prepends short-lived URLs for the bootstrap artifact and certificate.
set -Eeuo pipefail
umask 077
put() {
  curl -fs --proto '=https' --tlsv1.2 --retry 3 --max-time 60 -X PUT \
    -H 'x-amz-server-side-encryption: AES256' -H 'If-None-Match: *' --data-binary "$1" "$2"
}
trap 'trap - ERR; put "bootstrap failure at line $LINENO" "$result_url" || true; shutdown -h now' ERR
install -d -m 0755 /opt/church-store
cd /opt/church-store
curl -fs --proto '=https' --tlsv1.2 --retry 4 --retry-all-errors --max-time 120 "$url" -o app.tgz
echo "$sha  app.tgz" | sha256sum --status --check -
tar --no-same-owner --no-same-permissions -xzf app.tgz
rm app.tgz
chmod 0755 node
chmod 0644 ./*.cjs layout.json

udevadm settle
# Only the new instance's blank 64 GiB EBS disk may be initialized.
mapfile -t disks < <(lsblk -bdnpo NAME,TYPE,SIZE | awk '$2=="disk" && $3==68719476736 {print $1}')
[[ ${#disks[@]} == 1 && -b ${disks[0]} ]]
[[ -z $(wipefs --noheadings --output TYPE "${disks[0]}") ]]
mkfs.xfs "${disks[0]}" >/dev/null
uuid=$(blkid -s UUID -o value "${disks[0]}")
test -n "$uuid"
data=/var/lib/church-store
mkdir -p "$data"
echo "UUID=$uuid $data xfs defaults,nodev,nosuid,noexec 0 2" >>/etc/fstab
mount "$data"
mountpoint -q "$data"
useradd --system --no-create-home --shell /sbin/nologin church-store
chown church-store:church-store "$data"
chmod 0700 "$data"

openssl verify -purpose sslclient -CAfile client.pem client.pem
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
  -subj /CN=registrations.prod.internal -addext subjectAltName=DNS:registrations.prod.internal \
  -addext extendedKeyUsage=serverAuth -keyout server.key -out server.pem
chgrp church-store server.key server.pem client.pem
chmod 0640 server.key server.pem client.pem
cat > /etc/systemd/system/church-store.service <<UNIT
[Unit]
Wants=network-online.target
After=network-online.target
RequiresMountsFor=/var/lib/church-store
[Service]
User=church-store
Group=church-store
WorkingDirectory=/opt/church-store
Environment=STORE_TLS_DIR=/opt/church-store
Environment=STORE_LAYOUT=/opt/church-store/layout.json
Environment=STORE_RELEASE=$release
Environment=STORE_CANONICAL_CREATE=true
Environment=STORE_S3_BUCKET=$bucket
Environment=STORE_BACKUP_STAGE=production
Environment=STORE_ROLLING_BUCKET=api-prod-church-rolling-428019619026-us-east-2
Environment=STORE_BACKUP_INTERVAL_MS=900000
Environment=STORE_BACKUP_KEEP=1
Environment=PORT=443
Restart=always
RestartSec=5
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
ExecStartPre=/usr/bin/mountpoint -q /var/lib/church-store
ExecStart=/opt/church-store/node /opt/church-store/store.cjs
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/church-store
PrivateTmp=true
[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/church-store.service
systemctl daemon-reload
test -x /usr/bin/aws
systemctl enable --now church-store.service
systemctl is-active --quiet church-store.service
put @server.pem "$result_url"
