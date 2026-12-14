# The runner prepends short-lived, single-object S3 URLs. No API credentials.
set -euo pipefail
umask 077
put() {
  curl -fs --proto '=https' --tlsv1.2 --retry 3 --max-time 60 -X PUT \
    -H 'x-amz-server-side-encryption: AES256' -H 'If-None-Match: *' --data-binary "$1" "$2"
}
trap 'put "bootstrap failure at line $LINENO" "$result_url" || true; shutdown -h now' ERR
install -d -m 0755 /opt/church-store
cd /opt/church-store
curl -fs --proto '=https' --tlsv1.2 --retry 4 --retry-all-errors --max-time 120 "$url" -o app.tgz
echo "$sha  app.tgz" | sha256sum --status --check -
tar --no-same-owner --no-same-permissions -xzf app.tgz
rm app.tgz
chmod 755 node
chmod 644 ./*.cjs layout.json
udevadm settle
# Only this new instance's blank 16 GiB EBS disk, never a supplied volume.
mapfile -t disks < <(lsblk -bdnpo NAME,TYPE,SIZE | awk '$2=="disk" && $3==17179869184 {print $1}')
if [[ ${#disks[@]} != 1 || ! -b ${disks[0]} ]] || blkid "${disks[0]}" >/dev/null; then false; fi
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
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
  -subj /CN=worker.prod.internal -addext subjectAltName=DNS:worker.prod.internal \
  -addext extendedKeyUsage=serverAuth -keyout server.key -out server.pem
chmod 755 node
chmod 644 ./*.cjs layout.json
chgrp church-store server.key server.pem client.pem
chmod 0640 server.key server.pem client.pem
cat > /etc/systemd/system/church-store.service <<UNIT
[Unit]
After=network-online.target
RequiresMountsFor=/var/lib/church-store
[Service]
User=church-store
Group=church-store
WorkingDirectory=/opt/church-store
Environment=STORE_TLS_DIR=/opt/church-store
Environment=STORE_LAYOUT=/opt/church-store/layout.json
Environment=STORE_RELEASE=$release
Restart=always
RestartSec=5
Environment=STORE_SINGLE_PILOT=2ZSd14aDYE4
Environment=STORE_S3_BUCKET=$bucket
Environment=STORE_BACKUP_STAGE=production
Environment=STORE_ROLLING_BUCKET=api-prod-church-rolling-428019619026-us-east-2
Environment=STORE_BACKUP_INTERVAL_MS=900000
Environment=STORE_BACKUP_KEEP=8
Environment=PORT=443
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
ExecStart=/opt/church-store/node /opt/church-store/store.cjs
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/church-store
PrivateTmp=true
[Install]
WantedBy=multi-user.target
UNIT
chmod 644 /etc/systemd/system/church-store.service
systemctl daemon-reload
test -x /usr/bin/aws
systemctl enable --now church-store.service
put @server.pem "$result_url"
