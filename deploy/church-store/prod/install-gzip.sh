# Private worker installation. Leave the church data, credentials, schedule and TLS settings intact.
set -Eeuo pipefail
umask 077
cd /opt/church-store
unit=church-store.service
service=/etc/systemd/system/$unit
systemctl is-active --quiet "$unit"
mountpoint -q /var/lib/church-store
grep -Fxq "Environment=STORE_ROLLING_BUCKET=$rolling" "$service"
grep -Fxq 'Environment=STORE_BACKUP_STAGE=production' "$service"
grep -Fxq 'Environment=STORE_BACKUP_INTERVAL_MS=900000' "$service"
files=(s3-backup.cjs)
case "$church" in
  2ZSd14aDYE4|Hchi650pfrH)
    grep -Fxq "Environment=STORE_SINGLE_PILOT=$church" "$service"
    test -s "/var/lib/church-store/$church.sqlite"
    uploader=b3670511a0928c4d513a84ff300886bebdf7a87e24aa47605c32984b9513a3d1 ;;
  registrations)
    grep -Fxq 'Environment=STORE_CANONICAL_CREATE=true' "$service"
    files+=(store.cjs lifecycle.cjs)
    uploader=ac96271ee89c332f03d2deb0f315da46bdf4c68ce478bbb156030c565403802d ;;
  *) exit 1 ;;
esac
tmp=$(mktemp -d /opt/church-store/.update.XXXXXXXX)
changed=false
cleanup(){
  local status=$?
  trap - EXIT HUP INT TERM
  if [[ $changed == true ]]; then
    echo 'Restoring previous worker release'
    for f in "${files[@]}"; do mv -f "$tmp/previous/$f" "$f"; done
    cp -p "$tmp/unit" "$service"
    systemctl daemon-reload
    systemctl restart "$unit"
  fi
  rm -rf -- "$tmp"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
trap 'echo "Worker installation stopped at line $LINENO" >&2' ERR
printf '%s' "$archive" | base64 -d >"$tmp/worker.tgz"
echo "$expected  $tmp/worker.tgz" | sha256sum -c --status -
tar --no-same-owner --no-same-permissions -xzf "$tmp/worker.tgz" -C "$tmp" "${files[@]}"
same=true
for f in "${files[@]}"; do
  [[ -f $f && ! -L $f && -f $tmp/$f && ! -L $tmp/$f ]]
  ./node --check "$tmp/$f"
  chmod 644 "$tmp/$f"
  cmp -s "$tmp/$f" "$f" || same=false
done
if [[ $church == registrations ]]; then
  # Test creation against this worker's exact layout outside the mounted church volume.
  mkdir "$tmp/scratch"
  STORE_CANONICAL_CREATE=true STORE_BACKUP_STAGE=production STORE_LAYOUT=/opt/church-store/layout.json \
    STORE_DIR="$tmp/scratch" ./node - "$tmp" <<'JS'
const assert = require("node:assert/strict"), {DatabaseSync}=require("node:sqlite");
const {execute}=require(process.argv[2]+"/store.cjs"), life=require(process.argv[2]+"/lifecycle.cjs");
const church="TST00000001";
(async () => {
  assert((await execute({op:"create",church},true)).ok);
  const db=new DatabaseSync(process.env.STORE_DIR+"/"+church+".sqlite",{readOnly:true});
  assert.equal(db.prepare("pragma page_size").get().page_size,2048);
  assert.equal(life.verify(db,church).layout.length,134);
  db.close();
  console.log("Verified 2048-byte pages on a disposable 134-table registration");
})().catch(()=>{process.exitCode=1});
JS
fi
if [[ $same == true ]]; then
  sed -n 's/^Environment=STORE_RELEASE=/Installed release /p' "$service"
  exit 0
fi
echo "$uploader  s3-backup.cjs" | sha256sum -c --quiet
if [[ $church == registrations ]]; then
  sha256sum -c --quiet <<HASHES
e370fcf0de28227df80f91a41cc2959e7bbd436ac5e5451c8777a56eda9eb71a  store.cjs
78d745c8be399ce292b121ce180930cfbb93675e8915cb629f02078cfdb9424e  lifecycle.cjs
HASHES
fi
mkdir "$tmp/previous"
cp -p "${files[@]}" "$tmp/previous/"
cp -p "$service" "$tmp/unit"
sed "s/^Environment=STORE_RELEASE=.*/Environment=STORE_RELEASE=$release/" "$service" >"$tmp/new-unit"
grep -Fxq "Environment=STORE_RELEASE=$release" "$tmp/new-unit"
for attempt in {1..30}; do
  if [[ -z $(ss -Hnt state established '( sport = :443 )') ]]; then break; fi
  sleep 1
done
[[ -z $(ss -Hnt state established '( sport = :443 )') ]]
changed=true
for f in "${files[@]}"; do mv -f "$tmp/$f" "$f"; done
install -m 0644 "$tmp/new-unit" "$service"
systemctl daemon-reload
systemctl restart "$unit"
for attempt in {1..30}; do
  sleep 1
  if systemctl is-active --quiet "$unit" && ss -Hlnt 'sport = :443' | grep -q .; then
    sleep 2
    systemctl is-active --quiet "$unit"
    ss -Hlnt 'sport = :443' | grep -q .
    changed=false
    echo "Installed release $release"
    exit 0
  fi
done
exit 1
