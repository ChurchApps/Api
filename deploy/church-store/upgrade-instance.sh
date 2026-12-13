# Appended to the temporary instance's user data with four single-purpose parameters.
set -euo pipefail
trap 'shutdown -h now' EXIT
install -d /opt/church-upgrade /mnt/church-data
cd /opt/church-upgrade
curl -fsS --retry 4 --retry-all-errors --max-time 90 "$url" -o app.tgz
echo "$sha  app.tgz" | sha256sum --check -
tar -xzf app.tgz
chmod 0755 node
chmod 0644 store.cjs lifecycle.cjs s3-backup.cjs upgrade.cjs layout.json
./node -e 'require("./upgrade.cjs"); require("./layout.json")'
signal_status() {
  curl -fsS --retry 4 --max-time 10 -X PUT --data-binary ok "$1"
}
signal_status "$ready"
for _ in {1..450}; do
  disk=$(lsblk -dnpo NAME,SERIAL | awk -v id="$serial" '$2 == id {print $1}')
  if test -b "$disk"; then break; fi
  sleep 2
done
test -b "$disk"
test "$(blkid -s TYPE -o value "$disk")" = xfs
mount -o nodev,nosuid,noexec "$disk" /mnt/church-data
mountpoint -q /mnt/church-data
./node upgrade.cjs
sync
umount /mnt/church-data
signal_status "$done_url"
