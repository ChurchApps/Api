# The runner prepends short-lived, single-object S3 URLs. No role or API credentials.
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
bash certificates.sh
chgrp church-store server.pem server.key client.pem client.key
chmod 0640 server.pem server.key client.pem client.key
cat >/etc/systemd/system/church-store.service <<UNIT
[Unit]
RequiresMountsFor=$data
ConditionPathIsMountPoint=$data
[Service]
User=church-store
Group=church-store
WorkingDirectory=/opt/church-store
Environment=HOST=127.0.0.1
Environment=STORE_DIR=$data
Environment=STORE_RELEASE=$release
Environment=STORE_TLS_DIR=/opt/church-store
Environment=STORE_LAYOUT=/opt/church-store/layout.json
Environment=STORE_CONTROL=$data/restore.sock
ExecStart=/opt/church-store/node /opt/church-store/store.cjs
Restart=on-failure
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$data
PrivateTmp=true
[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/church-store.service
systemctl daemon-reload
systemctl enable --now church-store
runuser -u church-store -- env STORE_DIR="$data" STORE_RELEASE="$release" ./node fixture.cjs create
put "@$data/stage-backup.sqlite" "$snapshot_url"
put "@$data/stage.json" "$receipt_url"
# Run once on the next boot, then leave the verified instance stopped.
{
  echo '#!/bin/bash'
  echo 'set -euo pipefail'
  declare -f put
  printf 'result_url=%q\nrelease=%q\ndata=%q\nboot=%q\n' "$result_url" "$release" "$data" "$(cat /proc/sys/kernel/random/boot_id)"
  cat <<'VERIFY'
trap 'put "restart failure at line $LINENO" "$result_url" || true; shutdown -h now' ERR
cd /opt/church-store
test "$boot" != "$(cat /proc/sys/kernel/random/boot_id)"
mountpoint -q "$data"
runuser -u church-store -- env STORE_DIR="$data" STORE_RELEASE="$release" ./node fixture.cjs verify
systemctl disable verify-church-store.service
rm -f /root/verify-church-store client.key
put "$release" "$result_url"
shutdown -h now
VERIFY
} >/root/verify-church-store
cat >/etc/systemd/system/verify-church-store.service <<'UNIT'
[Unit]
Wants=network-online.target church-store.service
After=network-online.target church-store.service
[Service]
Type=oneshot
ExecStart=/bin/bash /root/verify-church-store
[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/verify-church-store.service
systemctl daemon-reload
systemctl enable verify-church-store.service
sync
shutdown -r now
