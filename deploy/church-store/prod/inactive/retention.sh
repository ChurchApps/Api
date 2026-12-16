# Only run over the authenticated private worker tunnel. No changes to the service or live DBs.
set -euo pipefail
umask 077
[[ $operation == retention-audit || $operation == retention-prune ]]
root=/var/lib/church-store
systemctl is-active --quiet church-store.service
mountpoint -q "$root"
dev=$(findmnt -n -o SOURCE --target "$root")
[[ -b $dev && $(lsblk -dn -o TYPE "$dev") == disk && $(lsblk -dn -o SERIAL "$dev") == "$serial" ]]
service=/etc/systemd/system/church-store.service
grep -Fxq 'Environment=STORE_ROLLING_BUCKET=api-prod-church-rolling-428019619026-us-east-2' "$service"
grep -Fxq 'Environment=STORE_BACKUP_STAGE=production' "$service"
grep -Fxq 'Environment=STORE_CANONICAL_CREATE=true' "$service"
tmp=$(mktemp -d /tmp/church-retention.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
printf '%s' "$archive" | base64 -d > "$tmp/retention.tgz"
echo "$expected  $tmp/retention.tgz" | sha256sum -c --status -
tar --no-same-owner --no-same-permissions -xzf "$tmp/retention.tgz" -C "$tmp" paired.json lifecycle.cjs s3-backup.cjs retention.cjs
chgrp church-store "$tmp" "$tmp"/*.cjs "$tmp/paired.json"
chmod 750 "$tmp"
chmod 640 "$tmp"/*.cjs "$tmp/paired.json"
runuser -u church-store -- nice -n 15 /opt/church-store/node "$tmp/retention.cjs" "$operation"
df -BM --output=size,used,avail "$root" |tail -1 |awk '{print "Capacity, used, free:",$1,$2,$3}'
systemctl is-active --quiet church-store.service
