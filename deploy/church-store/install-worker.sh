# Run on a disposable maintenance instance with only a CLONE of the OS disk.
set -euo pipefail
trap 'shutdown -h now' EXIT
report() { curl -fsS --max-time 15 --retry 3 -X PUT --data-binary "$1" "$status_url"; }
trap 'report "failed at line $LINENO" || true' ERR
cd "$(mktemp -d)"
curl -fsS --retry 4 --retry-all-errors --max-time 120 "$url" -o bundle.tgz
echo "$sha  bundle.tgz" | sha256sum --check -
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
tar xzf bundle.tgz -C "$dest"
chmod 755 "$dest/node"
chmod 644 "$dest"/*.cjs "$dest/layout.json"
install -d root/etc/systemd/system/church-store.service.d
cat >root/etc/systemd/system/church-store.service.d/worker.conf <<UNIT
[Service]
Environment=STORE_LAYOUT=/opt/church-store/layout.json
Environment=STORE_CONTROL=/var/lib/church-store/restore.sock
Environment=STORE_S3_BUCKET=$backups
Environment=STORE_RELEASE=$release
Environment=AWS_REGION=us-east-2
UNIT
sync
umount root
report ready
