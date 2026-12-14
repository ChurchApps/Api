# Only replace the lifecycle library. The file must already be on schema v2.
set -euo pipefail
umask 077
cd /opt/church-store
unit=church-store.service
service=/etc/systemd/system/$unit
church=Hchi650pfrH
data=/var/lib/church-store
systemctl is-active --quiet "$unit"
grep -Fxq "Environment=STORE_SINGLE_PILOT=$church" "$service"
grep -Fxq "Environment=STORE_S3_BUCKET=$bucket" "$service"
grep -Fxq 'Environment=STORE_ROLLING_BUCKET=api-prod-church-rolling-428019619026-us-east-2' "$service"
grep -Fxq "Environment=STORE_BACKUP_INTERVAL_MS=900000" "$service"
mountpoint -q "$data"
test -s "$data/$church.sqlite"
sha256sum -c --quiet <<HASHES
3d4ace0b4d5abf8fce9b515dc209587b0c1180f26d12315c886023330a706b0e  store.cjs
b673219579c103ca1e90f5883940e82747fb9feea6365d87a07d473c4c660768  lifecycle.cjs
b3670511a0928c4d513a84ff300886bebdf7a87e24aa47605c32984b9513a3d1  s3-backup.cjs
HASHES
tmp=$(mktemp -d /opt/church-store/.update.XXXXXXXX)
changed=false
cleanup(){
  local status=$?
  trap - EXIT HUP INT TERM
  if [[ $changed == true ]];then
    mv -f "$tmp/previous" lifecycle.cjs
    cp -p "$tmp/unit" "$service"
    systemctl daemon-reload
    systemctl restart "$unit"
  fi
  rm -rf -- "$tmp"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
trap 'echo "Worker update stopped at line $LINENO" >&2' ERR
printf '%s' "$archive" | base64 -d >"$tmp/lifecycle.cjs"
echo "$expected  $tmp/lifecycle.cjs" |sha256sum -c --status -
./node --check "$tmp/lifecycle.cjs"
cp s3-backup.cjs "$tmp/"
chmod 644 "$tmp/"*.cjs
chgrp church-store "$tmp"
chmod 750 "$tmp"
runuser -u church-store -- ./node - "$tmp" "$data" "$church" <<'JS'
const [tmp,data,church]=process.argv.slice(2);
const lifecycle=require(tmp+"/lifecycle.cjs");
const assert=require("node:assert/strict");
const db=new (require("node:sqlite").DatabaseSync)(data+"/"+church+".sqlite", {readOnly:true});
const meta=lifecycle.verify(db,church);
assert.equal(meta.version,2);
assert.equal(meta.layout.length,134);
assert(!meta.legacy && lifecycle.schemaMigrations.every(step=>!step.up));
assert(!lifecycle.planUpgrade(church,meta.layout,lifecycle.configuredLayout("/opt/church-store/layout.json")));
db.close();
console.log("Verified the active file is already on the prefixed baseline");
JS
cp -p lifecycle.cjs "$tmp/previous"
cp -p "$service" "$tmp/unit"
sed "s/^Environment=STORE_RELEASE=.*/Environment=STORE_RELEASE=$release/" "$service" >"$tmp/next"
for attempt in {1..30};do
  if [[ -z $(ss -Hnt state established '( sport = :443 )') ]];then break;fi
  sleep 1
done
[[ -z $(ss -Hnt state established '( sport = :443 )') ]]
changed=true
mv -f "$tmp/lifecycle.cjs" lifecycle.cjs
install -m 0644 "$tmp/next" "$service"
systemctl daemon-reload
systemctl restart "$unit"
for attempt in {1..30};do
  sleep 1
  if systemctl is-active --quiet "$unit" && ss -Hlnt 'sport = :443' |grep -q .;then
    changed=false
    echo "Verified the worker restarted without a table rename step"
    exit 0
  fi
done
exit 1
