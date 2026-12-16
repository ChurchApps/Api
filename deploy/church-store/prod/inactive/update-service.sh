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
[[ $phase =~ ^(pause|canary|all)$ ]]
current=$(sed -n 's/^Environment=STORE_INDEX_PHASE=//p' "$service")
[[ -z $current || $current =~ ^(pause|canary|all)$ ]]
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
  STORE_INDEX_PHASE=all STORE_CANONICAL_CREATE=true STORE_BACKUP_STAGE=production STORE_LAYOUT=/opt/church-store/layout.json \
    STORE_DIR="$tmp/scratch" ./node - "$tmp" <<'JS'
const assert = require("node:assert/strict"), {DatabaseSync}=require("node:sqlite");
const {execute}=require(process.argv[2]+"/store.cjs"), life=require(process.argv[2]+"/lifecycle.cjs");
const church="TST00000001";
(async () => {
  assert(["1", "12", "123"].every(id=>life.idPattern.test(id)) && !life.idPattern.test("01") && !life.idPattern.test(".."));
  assert(life.idPattern.test("Short001") && !life.idPattern.test("Short0001"));
  assert.equal((await execute({op:"create",church},true)).schemaVersion,3);
  const db=new DatabaseSync(process.env.STORE_DIR+"/"+church+".sqlite",{readOnly:true});
  assert.equal(db.prepare("pragma page_size").get().page_size,2048);
  const {layout} = life.verify(db,church);
  assert.equal(layout.length,134);
  db.close();
  const read={op:"query",church,module:"membership",sql:"SELECT count(*) AS n FROM people WHERE churchId=?",args:[church]};
  assert.equal((await execute(read,true)).rows[0].n,0);
  const prior="TST00000002", old=new DatabaseSync(process.env.STORE_DIR+"/"+prior+".sqlite");
  life.beginNewChurch(old);
  old.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
  old.prepare("INSERT INTO manifest VALUES (?,?)").run(prior,JSON.stringify(layout));
  life.createTables(old, prior, layout, 2);
  life.initializeSchema(old, life.schemaMigrations.slice(0,2));
  old.prepare("INSERT INTO membership_people(id,churchId) VALUES('sample',?)").run(prior);
  old.exec("COMMIT");
  old.close();
  assert.equal((await execute({...read,church:prior,args:[prior]},true)).rows[0].n,1);
  const migrated=new DatabaseSync(process.env.STORE_DIR+"/"+prior+".sqlite",{readOnly:true});
  assert.equal(life.verify(migrated,prior).version,3);
  migrated.close();
  console.log("Verified new registration and v2 upgrade on disposable 134-table files");
})().catch(()=>{process.exitCode=1});
JS
if [[ $same == true && $current == "$phase" ]]; then
  sed -n 's/^Environment=STORE_RELEASE=/Installed release /p' "$service"
  exit 0
fi
if [[ $phase == all ]]; then
  # Never introduce a new binary and enable existing files in the same rollout.
  [[ $same == true && $current == canary ]]
  # Existing files retain verified pre-upgrade snapshots. Budget for both
  # those copies and another periodic snapshot before allowing lazy upgrades.
  data=/var/lib/church-store
  free=$(df -B1 --output=avail "$data" | tail -1)
  live=$(find "$data" -maxdepth 1 -type f \( -name '*.sqlite' -o -name '*.sqlite-wal' \) -printf '%s\n' | awk '{n+=$1} END {printf "%.0f",n}')
  echo "Church data bytes $live, volume free bytes $free"
  (( live > 0 && free > 4294967296 + 2*live ))
elif [[ $phase == pause ]]; then
  [[ $same == true ]]
elif [[ $same == false ]]; then
  # Only accept the original v2 worker or the exact first v3 canary release.
  if [[ $current == canary || $current == pause ]]; then
    sha256sum -c --quiet <<HASHES
afd0231cfeef4931b290c05ee079fa158346c56a34609b136a942b60c6820500  store.cjs
7a8fdd8168a73455409a644733004d0ac0f7b5607c89f91ebb6ad41cde86aa9d  lifecycle.cjs
60267a35dad07a4d5e103abff19e3e9444d2f0788ba95d01bc8e6c4102769beb  s3-backup.cjs
50aec803fc05ddc69e5b1aae78ab36eb9dc1ab9e36b86df01d4095ad1ee3eeff  archive.cjs
HASHES
  else
    [[ -z $current ]]
    sha256sum -c --quiet <<HASHES
4a14433f71b1f65a0b89980bbef677f04d1a8c0c54499f9f855cde4e257d54e3  store.cjs
d8e6ac59fc3d5458a2575191c3cfa75d9f2b300fd235e752a96ec3e4bbf4fc46  lifecycle.cjs
60267a35dad07a4d5e103abff19e3e9444d2f0788ba95d01bc8e6c4102769beb  s3-backup.cjs
50aec803fc05ddc69e5b1aae78ab36eb9dc1ab9e36b86df01d4095ad1ee3eeff  archive.cjs
HASHES
  fi
fi
mkdir "$tmp/previous"
for f in "${files[@]}"; do if [[ -f $f ]]; then cp -p "$f" "$tmp/previous/"; fi; done
cp -p "$service" "$tmp/unit"
sed -e '/^Environment=STORE_INDEX_PHASE=/d' -e '/^Environment=STORE_BACKUP_KEEP=/d' -e "s/^Environment=STORE_RELEASE=.*/Environment=STORE_RELEASE=$release\nEnvironment=STORE_INDEX_PHASE=$phase\nEnvironment=STORE_BACKUP_KEEP=1/" "$service" >"$tmp/new-unit"
grep -Fxq "Environment=STORE_BACKUP_KEEP=1" "$tmp/new-unit"
grep -Fxq "Environment=STORE_INDEX_PHASE=$phase" "$tmp/new-unit"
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
