# Boot on an isolated disposable demo instance. Both disks are disposable.
set -euo pipefail
trap 'shutdown -h now' EXIT
umask 077
send() {
  curl -fsS --retry 3 --max-time 30 -X PUT --data-binary "$1" "$report"
}
trap 'send "failed on line $LINENO" || true' ERR
cd "$(mktemp -d /opt/church-validation-XXXXXX)"
curl -fsS --retry 4 --retry-all-errors --max-time 120 "$url" -o bundle.tgz
echo "$sha  bundle.tgz" | sha256sum --check -
tar -xzf bundle.tgz
chmod 0755 node
udevadm settle
mapfile -t disks < <(lsblk -dnpo NAME,TYPE,FSTYPE | awk '$2=="disk" && $3=="xfs" {print $1}')
[[ ${#disks[@]} == 1 ]]
mkdir recovery fixtures
mount -t xfs -o ro,norecovery,nouuid,nosuid,nodev,noexec "${disks[0]}" recovery
# These two Browser Check files were created by our registration tests.
for id in l3RKzssk0Ey yLnZZtuftWI; do
  test -f "recovery/$id.sqlite"
  for ext in '' '-wal'; do
    src="recovery/$id.sqlite$ext"
    if [[ -f $src && ! -L $src ]]; then cp "$src" fixtures/; fi
  done
done
umount recovery
# The actual worker tests run without root access. No user records are returned.
useradd --system --no-create-home --shell /sbin/nologin validation
chown -R validation:validation .
runuser -u validation -- ./node deploy/church-store/rehearse.cjs layout.json fixtures
runuser -u validation -- ./node tools/church-store/load.mjs --churches 48 --operations 500 --concurrency 8 > load.json
./node -e '
const { result, sameChurchBurst, persistence, isolation } = require("./load.json");
if (result.ok !== 500 || sameChurchBurst.ok !== 100 || !persistence.restartVerified || !isolation.perChurchCountsMatchExpected) process.exit(1);
console.log(JSON.stringify({recovery:true, restart:true, churches:isolation.distinctFiles, result, sameChurchBurst}));
' > metrics.json
send @metrics.json
