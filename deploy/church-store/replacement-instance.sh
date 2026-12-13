# Appended to the replacement instance's user data. Downloads only two exact S3 objects.
set -euo pipefail
umask 077
trap 'shutdown -h now' EXIT
send() {
  curl -fs --retry 3 --max-time 30 -X PUT -H 'x-amz-server-side-encryption: AES256' --data-binary "$1" "$report"
}
trap 'send "{\"ok\":false,\"line\":$LINENO}" || true' ERR
bundle=$(mktemp -d /opt/church-replacement-XXXXXX)
cd "$bundle"
curl -fs --retry 4 --retry-all-errors --max-time 120 "$bundle_url" -o bundle.tgz
echo "$release  bundle.tgz" | sha256sum --status --check -
tar -xzf bundle.tgz
chmod 0755 node
curl -fs --retry 4 --retry-all-errors --max-time 120 "$snapshot_url" -o source.sqlite
udevadm settle
# This instance has a ten-GiB root and one new one-GiB data disk.
mapfile -t disks < <(lsblk -bdnpo NAME,TYPE,SIZE | awk '$2=="disk" && $3==1073741824 {print $1}')
[[ ${#disks[@]} == 1 && -b ${disks[0]} ]]
[[ -z $(blkid "${disks[0]}" || true) ]]
mkfs.xfs "${disks[0]}" >/dev/null
mkdir data
mount -t xfs -o nodev,nosuid,noexec "${disks[0]}" data
mountpoint -q data
useradd --system --no-create-home --shell /sbin/nologin replacement
install -d -m 0700 -o replacement -g replacement data/store
chgrp replacement "$bundle" source.sqlite receipt.json
chgrp replacement data
chmod 0750 "$bundle"
chmod 0750 data
chmod 0640 source.sqlite receipt.json
runuser -u replacement -- ./node ./replacement-check.cjs "$bundle/receipt.json" "$bundle/source.sqlite" "$bundle/data/store" "$release" > report.json
send @report.json
