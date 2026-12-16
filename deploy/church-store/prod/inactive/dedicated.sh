# Run only on the pinned private pilot or Ironwood instance. Never replace a data file.
set -euo pipefail
umask 077
cd /opt/church-store
unit=church-store.service
service=/etc/systemd/system/$unit
data=/var/lib/church-store
[[ $operation == dedicated-audit || $operation == dedicated-upgrade ]]
[[ $church == Hchi650pfrH || $church == 2ZSd14aDYE4 ]]
systemctl is-active --quiet "$unit"
mountpoint -q "$data"
dev=$(findmnt -n -o SOURCE --target "$data")
[[ -b $dev && $(lsblk -dn -o SERIAL "$dev") == "$serial" ]]
grep -Fxq "Environment=STORE_SINGLE_PILOT=$church" "$service"
grep -Fxq "Environment=STORE_S3_BUCKET=$bucket" "$service"
grep -Fxq "Environment=STORE_ROLLING_BUCKET=$rolling" "$service"
grep -Fxq 'Environment=STORE_BACKUP_STAGE=production' "$service"
grep -Fxq 'Environment=STORE_BACKUP_INTERVAL_MS=900000' "$service"
target=$data/$church.sqlite
[[ -f $target && ! -L $target ]]
live=$(find "$data" -maxdepth 1 -type f \( -name '*.sqlite' -o -name '*.sqlite-wal' \) -printf '%s\n' | awk '{n+=$1} END {printf "%.0f",n}')
free=$(df -B1 --output=avail "$data" | tail -1)
(( live > 0 && free > 1073741824 + 6*live ))
tmp=$(mktemp -d /opt/church-store/.update.XXXXXXXX)
scratch=$(mktemp -d "$data/.rehearsal.XXXXXXXX")
stopped=false
files=(store.cjs lifecycle.cjs s3-backup.cjs)
cleanup(){
  local status=$?
  trap - EXIT INT TERM HUP
  if [[ $stopped == true ]];then
    # A v3 commit can never be served by the old release. Revert binaries only on an intact older schema.
    if runuser -u church-store -- ./node - "$target" "$church" <<'JS'
const db=new (require("node:sqlite").DatabaseSync)(process.argv[2],{readOnly:true});
const version=db.prepare("PRAGMA user_version").get().user_version;
db.close();
process.exitCode=version===(process.argv[3]==="Hchi650pfrH"?2:1)?0:1;
JS
    then
      cp -p "$tmp/previous/"*.cjs .
      cp -p "$tmp/previous/unit" "$service"
      systemctl daemon-reload
    fi
    systemctl start "$unit"
  fi
  rm -rf -- "$scratch" "$tmp"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
trap 'echo "Dedicated worker check stopped at line $LINENO" >&2' ERR
printf '%s' "$archive" |base64 -d >"$tmp/worker.tgz"
echo "$expected  $tmp/worker.tgz" |sha256sum -c --status -
extra=()
if [[ $church == 2ZSd14aDYE4 ]];then extra=(historical.cjs);fi
tar --no-same-owner --no-same-permissions -xzf "$tmp/worker.tgz" -C "$tmp" "${files[@]}" dedicated.cjs ironwood.cjs "${extra[@]}"
if [[ $church == Hchi650pfrH ]];then cmp "$tmp/ironwood.cjs" ironwood.cjs;fi
for f in "$tmp/"*.cjs;do ./node --check "$f"; chmod 644 "$f";done
same=true
for f in "${files[@]}";do
  [[ -f $f && ! -L $f ]]
  cmp -s "$f" "$tmp/$f" || same=false
done
if [[ $same == false ]];then
  if [[ $church == 2ZSd14aDYE4 ]];then
    app=0dacbedf82365958416970925aa000e16a4d2eb0f3b282025947e3fc13b779a9
    life=ff992f0be300b69988fabaef1b0f433dbe797f167b47e55d78dba664b86875fc
  else
    app=3d4ace0b4d5abf8fce9b515dc209587b0c1180f26d12315c886023330a706b0e
    # Ironwood was deployed on #664, then #665 removed the completed rename step.
    life=f02a12a4647b46c0e2cd4d3c50fca768d1749a18598417473736e522bd53ebcb
    if [[ $(sha256sum lifecycle.cjs |cut -d' ' -f1) == b673219579c103ca1e90f5883940e82747fb9feea6365d87a07d473c4c660768 ]];then
      life=b673219579c103ca1e90f5883940e82747fb9feea6365d87a07d473c4c660768
    fi
  fi
  # Both dedicated workers received only the gzip uploader from #671.
  # Its store and lifecycle modules were installed on registrations alone.
  sha256sum -c --quiet <<HASHES
$app  store.cjs
$life  lifecycle.cjs
8145147fcbb55410342e6c22f2dd0ac26adc5217058c4ccb3c90553f717e8053  s3-backup.cjs
HASHES
fi
chgrp church-store "$tmp"
chmod 750 "$tmp"
chown church-store:church-store "$scratch"
run=(runuser -u church-store -- env -i STORE_LAYOUT=/opt/church-store/layout.json STORE_INDEX_PHASE=all STORE_BACKUP_STAGE=production)
"${run[@]}" STORE_DIR="$scratch" ./node "$tmp/dedicated.cjs" rehearse "$church" "$target"
if [[ $operation == dedicated-audit ]];then exit 0;fi
if [[ $same == true ]];then
  grep -Fxq 'Environment=STORE_INDEX_PHASE=all' "$service"
  grep -Fxq 'Environment=STORE_BACKUP_KEEP=1' "$service"
  sed -n 's/^Environment=STORE_RELEASE=/Installed release /p' "$service"
  exit 0
fi
mkdir "$tmp/previous"
cp -p "${files[@]}" "$tmp/previous/"
cp -p "$service" "$tmp/previous/unit"
sed -e '/^Environment=STORE_INDEX_PHASE=/d' -e '/^Environment=STORE_BACKUP_KEEP=/d' \
  -e "s/^Environment=STORE_RELEASE=.*/Environment=STORE_RELEASE=$release\nEnvironment=STORE_INDEX_PHASE=all\nEnvironment=STORE_BACKUP_KEEP=1/" "$service" >"$tmp/unit"
grep -Fxq "Environment=STORE_RELEASE=$release" "$tmp/unit"
for attempt in {1..120};do
  if [[ -z $(ss -Hnt state established '( sport = :443 )') ]];then break;fi
  sleep 1
done
[[ -z $(ss -Hnt state established '( sport = :443 )') ]]
receipt=$data/backups/$church/.rolling.json
cp "$receipt" "$tmp/before"
stopped=true
systemctl stop "$unit"
for f in "${files[@]}";do install -m 0644 "$tmp/$f" "$f";done
install -m 0644 "$tmp/unit" "$service"
systemctl daemon-reload
"${run[@]}" STORE_DIR="$data" STORE_SINGLE_PILOT="$church" STORE_S3_BUCKET="$bucket" ./node "$tmp/dedicated.cjs" apply "$church"
systemctl start "$unit"
stopped=false
for attempt in {1..100};do
  sleep 1
  if systemctl is-active --quiet "$unit" && ss -Hlnt 'sport = :443' |grep -q .;then
    if ./node - "$tmp/before" "$receipt" "$rolling" <<'JS'
const read = file => JSON.parse(require("node:fs").readFileSync(file));
const [before, now, bucket] = process.argv.slice(2);
const previous = read(before), current = read(now);
process.exitCode = current.bucket === bucket && current.stage === "production" &&
  current.current?.sha256 && current.current.sha256 !== previous.current?.sha256 && current.weekly?.sha256 ? 0 : 1;
JS
    then
      echo "Verified v3 current and weekly receipts"
      echo "Installed release $release"
      exit 0
    fi
  fi
done
exit 1
