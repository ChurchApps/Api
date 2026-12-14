# Executed only on the dedicated Ironwood worker. Retain the imported inode.
set -euo pipefail
umask 077
cd /opt/church-store
unit=church-store.service
service=/etc/systemd/system/$unit
church=Hchi650pfrH
data=/var/lib/church-store
rolling=api-prod-church-rolling-428019619026-us-east-2
systemctl is-active --quiet "$unit"
grep -Fxq "Environment=STORE_SINGLE_PILOT=$church" "$service"
grep -Fxq "Environment=STORE_S3_BUCKET=$bucket" "$service"
grep -Fxq "Environment=STORE_ROLLING_BUCKET=$rolling" "$service"
grep -Fxq "Environment=STORE_BACKUP_INTERVAL_MS=900000" "$service"
mountpoint -q "$data"
test -s "$data/$church.sqlite"
sha256sum -c --quiet <<HASHES
0dacbedf82365958416970925aa000e16a4d2eb0f3b282025947e3fc13b779a9  store.cjs
ff992f0be300b69988fabaef1b0f433dbe797f167b47e55d78dba664b86875fc  lifecycle.cjs
b3670511a0928c4d513a84ff300886bebdf7a87e24aa47605c32984b9513a3d1  s3-backup.cjs
HASHES
tmp=$(mktemp -d /opt/church-store/.update.XXXXXXXX)
scratch=$(mktemp -d "$data/.rehearsal.XXXXXXXX")
stopped=false
files=(store.cjs lifecycle.cjs)
cleanup(){
  local status=$?
  trap - EXIT HUP INT TERM
  if [[ $stopped == true ]];then
    # Only restore the earlier binary when the database is still on v1.
    if runuser -u church-store -- ./node - "$data/$church.sqlite" <<'JS'
const db=new (require("node:sqlite").DatabaseSync)(process.argv[2], {readOnly:true});
process.exitCode = db.prepare("PRAGMA user_version").get().user_version === 1 ? 0 : 1;
db.close();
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
trap 'echo "Ironwood worker update stopped at line $LINENO" >&2' ERR
printf '%s' "$archive" | base64 -d >"$tmp/app.tgz"
echo "$expected  $tmp/app.tgz" |sha256sum -c --status -
mkdir "$tmp/previous"
tar --no-same-owner --no-same-permissions -xzf "$tmp/app.tgz" -C "$tmp" "${files[@]}" s3-backup.cjs ironwood.cjs prefix.cjs
cmp "$tmp/s3-backup.cjs" s3-backup.cjs
cmp "$tmp/ironwood.cjs" ironwood.cjs
for f in "$tmp/"*.cjs;do ./node --check "$f"; chmod 644 "$f"; done
chgrp church-store "$tmp"
chmod 750 "$tmp"
chown church-store:church-store "$scratch"
layout=/opt/church-store/layout.json
runuser -u church-store -- env -i STORE_LAYOUT="$layout" STORE_DIR="$scratch" ./node "$tmp/prefix.cjs" rehearse "$data/$church.sqlite"
cp -p "${files[@]}" "$tmp/previous/"
cp -p "$service" "$tmp/previous/unit"
sed "s/^Environment=STORE_RELEASE=.*/Environment=STORE_RELEASE=$release/" "$service" >"$tmp/unit"
for attempt in {1..30};do
  if [[ -z $(ss -Hnt state established '( sport = :443 )') ]];then break;fi
  sleep 1
done
[[ -z $(ss -Hnt state established '( sport = :443 )') ]]
receipt="$data/backups/$church/.rolling.json"
cp "$receipt" "$tmp/before"
stopped=true
systemctl stop "$unit"
for f in "${files[@]}";do install -m 0644 "$tmp/$f" "$f";done
install -m 0644 "$tmp/unit" "$service"
systemctl daemon-reload
runuser -u church-store -- env -i STORE_LAYOUT="$layout" STORE_DIR="$data" STORE_SINGLE_PILOT="$church" STORE_S3_BUCKET="$bucket" ./node "$tmp/prefix.cjs" live
systemctl start "$unit"
stopped=false
for attempt in {1..90};do
  sleep 1
  if systemctl is-active --quiet "$unit" && ss -Hlnt 'sport = :443' |grep -q .;then
    if ./node - "$tmp/before" "$receipt" "$rolling" <<'JS'
const read = file => JSON.parse(require("node:fs").readFileSync(file));
const [before, now, bucket] = process.argv.slice(2);
const previous = read(before), current = read(now);
process.exitCode = current.bucket === bucket && current.stage === "production" &&
  current.current.sha256 !== previous.current.sha256 && current.weekly.sha256 === previous.weekly.sha256 ? 0 : 1;
JS
    then
      echo "Verified refreshed current backup and preserved weekly backup for Ironwood"
      exit 0
    fi
  fi
done
exit 1
