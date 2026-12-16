# Run on a disposable maintenance instance with only a CLONE of the OS disk.
set -euo pipefail
umask 077
trap 'shutdown -h now' EXIT
report() { curl -fsS --proto "=https" --tlsv1.2 --max-time 15 --retry 3 -X PUT --data-binary "$1" "$status_url"; }
trap 'report "failed at line $LINENO" || true' ERR
# Keep the large Node binary, SQLite WAL and sort files on the disposable
# encrypted boot disk. A small host may mount /tmp on a limited tmpfs.
cd "$(mktemp -d /var/lib/worker-test.XXXXXXXX)"
export TMPDIR=$PWD
curl -fsS --proto "=https" --tlsv1.2 --retry 4 --retry-all-errors --max-time 120 "$url" -o bundle.tgz
echo "$sha  bundle.tgz" | sha256sum --check -
# Rehearse on the disposable instance before opening the OS clone. No
# credentials, certificates or production data are copied into this directory.
mkdir rehearsal
tar --no-same-owner --no-same-permissions -xzf bundle.tgz -C rehearsal node layout.json store.cjs lifecycle.cjs s3-backup.cjs automatic.cjs archive.cjs rehearsal.cjs
if (cd rehearsal && chmod 755 node && timeout 100 ./node rehearsal.cjs) >rehearsal.log 2>&1; then
  grep -q '^Automatic schema rehearsal passed' rehearsal.log
else
  rc=$?
  phase=$(sed -nE 's/^Automatic schema rehearsal failed (fixture|concurrent-write|idle-upgrade|restore|startup)$/\1/p' rehearsal.log | head -1)
  counters=$(sed -nE 's/^Rehearsal counters (([0-9]{1,8} ){6}[0-9]{1,8})$/\1/p' rehearsal.log | tail -1)
  worker=$(sed -nE 's/^Worker failure counters (([0-9]{1,8} ){3}[0-9]{1,8})$/\1/p' rehearsal.log | tail -1)
  report "rehearsal ${phase:-startup} exit $rc counters ${counters:-0 0 0 0 0 0 0} worker ${worker:-0 0 0 0}"
  exit 1
fi
udevadm settle
for _ in {1..120}; do
  disk=$(lsblk -dnpo NAME,SERIAL | awk -v id="$serial" '$2==id { print $1 }')
  if test -b "$disk"; then break; fi
  sleep 2
done
udevadm settle
test -b "$disk"
part=$(lsblk -lnpo NAME,FSTYPE "$disk" | awk '$2=="xfs" { print $1 }')
test -b "$part"
mkdir root
mount -t xfs -o nouuid,nodev,nosuid,noexec "$part" root
test -f root/etc/systemd/system/church-store.service
test -f root/usr/bin/aws
/usr/bin/aws s3api put-object --generate-cli-skeleton | grep '"IfNoneMatch"'
dest=root/opt/church-store
test -f "$dest/store.cjs"
tar --no-same-owner --no-same-permissions -xzf bundle.tgz -C "$dest"
rm -f "$dest/rehearsal.cjs"
chmod 755 "$dest/node"
chmod 644 "$dest"/*.cjs "$dest/layout.json"
# Only public certificates travel via the installer status object or bundle.
group=$(awk -F: '$1=="church-store" {print $3}' root/etc/group)
[[ $group =~ ^[0-9]+$ ]]
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
  -subj /CN=worker.demo.internal -addext subjectAltName=DNS:worker.demo.internal \
  -addext extendedKeyUsage=serverAuth -keyout "$dest/server.key" -out "$dest/server.pem"
chgrp "$group" "$dest/server.key" "$dest/server.pem" "$dest/client.pem"
chmod 0640 "$dest/server.key" "$dest/server.pem" "$dest/client.pem"
cp "$dest/server.pem" public.pem
install -d -m 0755 root/etc/systemd/system/church-store.service.d
cat >root/etc/systemd/system/church-store.service.d/worker.conf <<UNIT
[Service]
Environment=STORE_TLS_DIR=/opt/church-store
Environment=STORE_LAYOUT=/opt/church-store/layout.json
Environment=STORE_CONTROL=/var/lib/church-store/restore.sock
Environment=STORE_S3_BUCKET=$backups
Environment=STORE_ROLLING_BUCKET=$rolling
Environment=STORE_BACKUP_STAGE=demo
Environment=STORE_INDEX_PHASE=all
Environment=STORE_UPGRADE_START_MS=3000
Environment=STORE_UPGRADE_INTERVAL_MS=5000
Environment=STORE_UPGRADE_IDLE_MS=5000
Environment=STORE_BACKUP_KEEP=1
Environment=STORE_BACKUP_INTERVAL_MS=900000
Environment=STORE_RELEASE=$release
Environment=AWS_REGION=us-east-2
UNIT
chmod 0644 root/etc/systemd/system/church-store.service.d/worker.conf
sync
umount root
report @public.pem
