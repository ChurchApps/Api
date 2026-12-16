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
files=(s3-backup.cjs store.cjs lifecycle.cjs archive.cjs)
tmp=$(mktemp -d /opt/church-store/.update.XXXXXXXX)
changed=false
cleanup(){
  local status=$?
  trap - EXIT HUP INT TERM
  if [[ $changed == true ]]; then
    echo 'Restoring previous worker release'
    for f in "${files[@]}"; do
      if [[ -e "$tmp/previous/$f" ]]; then mv -f "$tmp/previous/$f" "$f"; else rm -f "$f"; fi
    done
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
  [[ ( -f $f || $f == archive.cjs ) && ! -L $f && -f $tmp/$f && ! -L $tmp/$f ]]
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
  assert(["1", "12", "123"].every(id=>life.idPattern.test(id)) && !life.idPattern.test("01") && !life.idPattern.test(".."));
  assert(life.idPattern.test("Short001") && !life.idPattern.test("Short0001"));
  assert((await execute({op:"create",church},true)).ok);
  const db=new DatabaseSync(process.env.STORE_DIR+"/"+church+".sqlite",{readOnly:true});
  assert.equal(db.prepare("pragma page_size").get().page_size,2048);
  assert.equal(life.verify(db,church).layout.length,134);
  db.close();
  const read={op:"query",church,module:"membership",sql:"SELECT count(*) AS n FROM people WHERE churchId=?",args:[church]};
  assert.equal((await execute(read,true)).rows[0].n,0);
  console.log("Verified 2048-byte pages and cold query on a disposable 134-table registration");
})().catch(()=>{process.exitCode=1});
JS
if [[ $same == true ]]; then
  sed -n 's/^Environment=STORE_RELEASE=/Installed release /p' "$service"
  exit 0
fi
sha256sum -c --quiet <<HASHES
aad265907fbc677a9f060e72eb516249cdfbbe8ed4507cc6f3d7a05cef3edca5  store.cjs
d8e6ac59fc3d5458a2575191c3cfa75d9f2b300fd235e752a96ec3e4bbf4fc46  lifecycle.cjs
7b263a88aaf6ae063f3deacff66a4c7193cf2a44e0b1288656e5ef326572e563  s3-backup.cjs
HASHES
mkdir "$tmp/previous"
for f in "${files[@]}"; do if [[ -f $f ]]; then cp -p "$f" "$tmp/previous/"; fi; done
cp -p "$service" "$tmp/unit"
sed "s/^Environment=STORE_RELEASE=.*/Environment=STORE_RELEASE=$release/" "$service" >"$tmp/new-unit"
grep -Fxq "Environment=STORE_RELEASE=$release" "$tmp/new-unit"
# Wait for idle HTTPS connections to close naturally. Sample more often
# than once a second so a short gap between requests is observable.
deadline=$((SECONDS+600))
while true; do
  active=$(ss -Hnt state established '( sport = :443 )')
  if [[ -z $active ]]; then break; fi
  if (( SECONDS >= deadline )); then
    echo "No quiet interval for worker restart"
    exit 1
  fi
  sleep 0.2
done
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
