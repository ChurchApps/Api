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
  if [[ $changed != false ]]; then
    echo 'Restoring previous worker release'
    for f in "${files[@]}"; do
      if [[ -e "$tmp/previous/$f" ]]; then mv -f "$tmp/previous/$f" "$f"; else rm -f "$f"; fi
    done
    cp -p "$tmp/unit" "$service"
    systemctl daemon-reload
    if [[ $changed == restarting ]]; then systemctl restart "$unit"; fi
  fi
  rm -rf -- "$tmp"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
trap 'echo "Worker installation stopped at line $LINENO" >&2' ERR
printf '%s' "$archive" | base64 -d >"$tmp/worker.tgz"
echo "$expected  $tmp/worker.tgz" | sha256sum -c --status -
tar --no-same-owner --no-same-permissions -xzf "$tmp/worker.tgz" -C "$tmp" "${files[@]}" prod/inactive/idle.py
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
  const existing=new DatabaseSync(process.env.STORE_DIR+"/"+prior+".sqlite",{readOnly:true});
  assert.equal(life.verify(existing,prior).version,2);
  existing.close();
  console.log("Verified v3 registration and existing v2 read without conversion on disposable 134-table files");
})().catch(()=>{process.exitCode=1});
JS
if [[ $same == true && $current == "$phase" ]]; then
  sed -n 's/^Environment=STORE_RELEASE=/Installed release /p' "$service"
  exit 0
fi
if [[ $phase == all ]]; then
  # Never introduce a new binary and enable new v3 registrations in the same rollout.
  [[ $same == true && $current == canary ]]
  # Preserve the headroom required for separate offline upgrades and backups.
  data=/var/lib/church-store
  free=$(df -B1 --output=avail "$data" | tail -1)
  live=$(find "$data" -maxdepth 1 -type f \( -name '*.sqlite' -o -name '*.sqlite-wal' \) -printf '%s\n' | awk '{n+=$1} END {printf "%.0f",n}')
  echo "Church data bytes $live, volume free bytes $free"
  (( live > 0 && free > 4294967296 + 2*live ))
elif [[ $phase == pause ]]; then
  [[ $same == true ]]
elif [[ $same == false ]]; then
  # Only replace the pinned mixed-version reader. No request may convert
  # an existing v2 file, including when rolling out a corrected canary.
  [[ $phase == canary && ( $current == pause || $current == all || $current == canary ) ]]
  sha256sum -c --quiet <<HASHES
afd0231cfeef4931b290c05ee079fa158346c56a34609b136a942b60c6820500  store.cjs
ada51c99dccea168067fe288cd81ed322f01c844ed51140f129035480a17c172  lifecycle.cjs
60267a35dad07a4d5e103abff19e3e9444d2f0788ba95d01bc8e6c4102769beb  s3-backup.cjs
50aec803fc05ddc69e5b1aae78ab36eb9dc1ab9e36b86df01d4095ad1ee3eeff  archive.cjs
HASHES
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
pid=$(systemctl show "$unit" --property=MainPID --value)
[[ $pid =~ ^[1-9][0-9]*$ ]]
case "$recovery" in
  upgrade) deadline=$((SECONDS+600)) ;;
  first) [[ $phase == canary || $phase == all ]]; deadline=$((SECONDS+30)) ;;
  retry) [[ $phase == canary || $phase == all ]]; deadline=$((SECONDS+100)) ;;
  *) exit 1 ;;
esac
wait_idle(){
while true; do
  active=$(ss -Hnt state established '( sport = :443 )')
  if [[ -z $active ]]; then
    idle=$(python3 -B "$tmp/prod/inactive/idle.py" "$pid")
    if [[ $idle == idle ]]; then
      active=$(ss -Hnt state established '( sport = :443 )')
      if [[ -z $active ]]; then break; fi
    fi
  fi
  if (( SECONDS >= deadline )); then
    echo "No quiet interval for worker restart"
    if [[ $recovery == first && $changed == false ]]; then exit 75; fi
    exit 1
  fi
  sleep 0.2
done
}
wait_idle
changed=staged
for f in "${files[@]}"; do mv -f "$tmp/$f" "$f"; done
install -m 0644 "$tmp/new-unit" "$service"
systemctl daemon-reload
# Requests may have arrived during daemon-reload. A timeout at this point
# restores the staged files and service unit without restarting the worker.
wait_idle
changed=restarting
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
