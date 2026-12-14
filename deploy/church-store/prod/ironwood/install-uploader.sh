# Runs on the worker. The only application file replaced is the uploader.
set -euo pipefail
umask 077
cd /opt/church-store
unit=church-store.service
systemctl is-active --quiet "$unit"
grep -Fxq 'Environment=STORE_SINGLE_PILOT=Hchi650pfrH' "/etc/systemd/system/$unit"
mountpoint -q /var/lib/church-store
test -s /var/lib/church-store/Hchi650pfrH.sqlite
test -f s3-backup.cjs && test ! -L s3-backup.cjs
old=$(sha256sum s3-backup.cjs | cut -d' ' -f1)
if [[ $old == "$expected" ]];then
  echo "Uploader already installed"
  exit 0
fi
[[ $old == 6482f542aefd2ba11690b882e9123f398dd36d349ed48cac9e195456f7b1537a ]]
tmp=$(mktemp -d /opt/church-store/.update.XXXXXXXX)
changed=false
restore(){
  local status=$?
  trap - EXIT HUP INT TERM
  if [[ $changed == true ]];then
    echo "Restoring previous uploader"
    mv -f "$tmp/previous" s3-backup.cjs
    systemctl restart "$unit"
  fi
  rm -rf -- "$tmp"
  exit "$status"
}
trap restore EXIT
trap 'exit 1' HUP INT TERM
printf '%s' "$module" | base64 -d >"$tmp/next.cjs"
echo "$expected  $tmp/next.cjs" | sha256sum -c --status -
./node --check "$tmp/next.cjs"
chmod 644 "$tmp/next.cjs"
cp -p s3-backup.cjs "$tmp/previous"
# Give in-flight calls a chance to finish before restarting the process.
for attempt in {1..30}; do
  if [[ -z $(ss -Hnt state established '( sport = :443 )') ]];then break;fi
  sleep 1
done
[[ -z $(ss -Hnt state established '( sport = :443 )') ]]
touch "$tmp/start"
changed=true
mv -f "$tmp/next.cjs" s3-backup.cjs
systemctl restart "$unit"
for attempt in {1..85};do
  sleep 1
  if systemctl is-active --quiet "$unit" && ss -Hlnt 'sport = :443' |grep -q .;then
    if ./node - "$tmp/start" <<'JS'
const fs = require("node:fs");
const base = "/var/lib/church-store/backups/Hchi650pfrH/";
const since = fs.statSync(process.argv[2]).mtimeMs;
const ok = fs.readdirSync(base).some(name => {
  if (!/^\.\d{8}T\d{6}\.\d{3}Z-periodic-[a-f0-9-]{36}\.sqlite\.s3-uploaded$/.test(name)) return false;
  if (fs.statSync(base + name.slice(1, -12)).mtimeMs < since) return false;
  const { key, sha256 } = JSON.parse(fs.readFileSync(base + name, "utf8"));
  if (!/^production\/churches\/Hchi650pfrH\/[\w.-]+\/Hchi650pfrH\.sqlite$/.test(key) || !/^[a-f0-9]{64}$/.test(sha256)) return false;
  console.log("Verified periodic upload", key);
  return true;
});
process.exitCode = ok ? 0 : 1;
JS
    then
      changed=false
      exit 0
    fi
  fi
done
exit 1
