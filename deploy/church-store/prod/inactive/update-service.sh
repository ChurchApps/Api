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
grep -Fxq 'Environment=STORE_CANONICAL_CREATE=true' "$service"
files=(s3-backup.cjs store.cjs lifecycle.cjs)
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
  # Test creation against this worker's exact layout outside the mounted church volume.
  mkdir "$tmp/scratch"
  STORE_CANONICAL_CREATE=true STORE_BACKUP_STAGE=production STORE_LAYOUT=/opt/church-store/layout.json \
    STORE_DIR="$tmp/scratch" ./node - "$tmp" <<'JS'
const assert = require("node:assert/strict"), {DatabaseSync}=require("node:sqlite");
const {execute}=require(process.argv[2]+"/store.cjs"), life=require(process.argv[2]+"/lifecycle.cjs");
const church="TST00000001";
(async () => {
  assert(life.idPattern.test("12") && !life.idPattern.test("01") && !life.idPattern.test(".."));
  assert(life.idPattern.test("Short001") && !life.idPattern.test("Short0001"));
  assert((await execute({op:"create",church},true)).ok);
  const db=new DatabaseSync(process.env.STORE_DIR+"/"+church+".sqlite",{readOnly:true});
  assert.equal(db.prepare("pragma page_size").get().page_size,2048);
  assert.equal(life.verify(db,church).layout.length,134);
  db.close();
  console.log("Verified 2048-byte pages on a disposable 134-table registration");
})().catch(()=>{process.exitCode=1});
JS
if [[ $same == true ]]; then
  sed -n 's/^Environment=STORE_RELEASE=/Installed release /p' "$service"
  exit 0
fi
sha256sum -c --quiet <<HASHES
295d81bafd039889829187827f9dba1b25a245dacae2ede4289e76959c01c972  store.cjs
632a96d00cad5584186465f6d105383d3583d7fde22ec5b7bf458dab3281fed2  lifecycle.cjs
7b7d4910f78da99ef6f4cf2b905c4ace907ba8156e6990402084c5b8fd603563  s3-backup.cjs
HASHES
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
