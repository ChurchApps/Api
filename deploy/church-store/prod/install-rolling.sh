# Worker-local deployment. Keep the existing disk, identity and TLS settings.
set -euo pipefail
umask 077
cd /opt/church-store
unit=church-store.service
service=/etc/systemd/system/$unit
systemctl is-active --quiet "$unit"
grep -Fxq "Environment=STORE_SINGLE_PILOT=$church" "$service"
mountpoint -q /var/lib/church-store
test -s "/var/lib/church-store/$church.sqlite"
tmp=$(mktemp -d /opt/church-store/.update.XXXXXXXX)
changed=false
files=(store.cjs lifecycle.cjs s3-backup.cjs)
restore(){
  local status=$?
  trap - EXIT HUP INT TERM
  if [[ $changed == true ]];then
    echo "Restoring the previous worker and backup schedule"
    for f in "${files[@]}";do mv -f "$tmp/previous/$f" "$f";done
    cp -p "$tmp/previous/unit" "$service"
    systemctl daemon-reload
    systemctl restart "$unit"
  fi
  rm -rf -- "$tmp"
  exit "$status"
}
trap restore EXIT
trap 'exit 1' HUP INT TERM
trap 'echo "Worker update stopped at line $LINENO" >&2' ERR
printf '%s' "$archive" | base64 -d >"$tmp/app.tgz"
echo "$expected  $tmp/app.tgz" |sha256sum -c --status -
mkdir "$tmp/previous"
tar --no-same-owner --no-same-permissions -xzf "$tmp/app.tgz" -C "$tmp" "${files[@]}"
for f in "${files[@]}";do
  [[ -f $f && ! -L $f && -f $tmp/$f && ! -L $tmp/$f ]]
  ./node --check "$tmp/$f"
  chmod 644 "$tmp/$f"
done
if grep -Fxq 'Environment=STORE_BACKUP_INTERVAL_MS=900000' "$service";then
  for f in "${files[@]}"; do cmp "$tmp/$f" "$f"; done
  grep -Fxq "Environment=STORE_ROLLING_BUCKET=$rolling" "$service"
  echo "Backup schedule already installed for $church"
  exit 0
fi
grep -Fxq 'Environment=STORE_BACKUP_INTERVAL_MS=60000' "$service"
case "$church" in
  Hchi650pfrH)
    app=10504d94562d89c7c8166d137b971a353fe100bd45253328630a35210c9a033b
    uploader=c52caa25769809ad88cba7a27c15eb26d9766a4cdc4ea853e87492fba3d002df ;;
  2ZSd14aDYE4)
    app=17b29d338cd7161e751e59bcb063da6c0fe485e19e99ccc5fc731c48890d75c4
    uploader=4bbaaae20e23084116cd5bd5dc6d55d97f6f8038265b424b01082b790f0fc9d5 ;;
  *) exit 1 ;;
esac
sha256sum -c --quiet <<HASHES
$app  store.cjs
$uploader  s3-backup.cjs
3c0a068f3c880ae66972de87726f8ec7fecdf33f75c98d5637de2d758d2533e4  lifecycle.cjs
HASHES
cp -p "${files[@]}" "$tmp/previous/"
cp -p "$service" "$tmp/previous/unit"
sed -e "s/^Environment=STORE_RELEASE=.*/Environment=STORE_RELEASE=$release/" \
    -e "s/^Environment=STORE_BACKUP_INTERVAL_MS=60000$/Environment=STORE_BACKUP_INTERVAL_MS=900000\nEnvironment=STORE_ROLLING_BUCKET=$rolling\nEnvironment=STORE_BACKUP_STAGE=production/" "$service" >"$tmp/unit"
for attempt in {1..30};do
  if [[ -z $(ss -Hnt state established '( sport = :443 )') ]];then break;fi
  sleep 1
done
[[ -z $(ss -Hnt state established '( sport = :443 )') ]]
changed=true
for f in "${files[@]}";do mv -f "$tmp/$f" "$f";done
install -m 0644 "$tmp/unit" "$service"
systemctl daemon-reload
systemctl restart "$unit"
for attempt in {1..100};do
  sleep 1
  if systemctl is-active --quiet "$unit" && ss -Hlnt 'sport = :443' |grep -q .;then
    if ./node - "$church" "$rolling" <<'JS'
const fs = require("node:fs");
const [church, bucket] = process.argv.slice(2);
const file = "/var/lib/church-store/backups/" + church + "/.rolling.json";
if (!fs.existsSync(file)) process.exit(1);
const saved = JSON.parse(fs.readFileSync(file));
const ok = saved.bucket === bucket && saved.stage === "production" &&
  ["current","weekly"].every(key => /^[a-f0-9]{64}$/.test(saved[key]?.sha256));
process.exitCode = ok ? 0 : 1;
JS
    then
      changed=false
      echo "Verified current and weekly S3 receipts for $church after restart"
      exit 0
    fi
  fi
done
exit 1
