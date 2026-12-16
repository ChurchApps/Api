#!/bin/bash
set -euo pipefail
base=deploy/directory-upgrade
mapfile -t files < <(jq -r '.[]' "$base/sources.json")
work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
cat >"$work/mock.sh" <<'MOCK'
#!/bin/bash
set -eu
[[ -f /.dockerenv && $PWD == /tmp/source && $EUID == 0 ]]
# Service and disk calls are simulated. SQLite and file ownership changes are real.
useradd --system --no-create-home directory
install -d -m0700 -o directory -g directory /var/lib/directory
mkdir /opt/directory /tmp/stubs
cp -a deploy tools src /opt/directory/
ln -s /usr/local/bin/node /opt/directory/node
printf 'DIRECTORY_PREFIX=production\n' >/etc/prod-directory
cat >/tmp/stubs/systemctl <<'CMD'
#!/bin/bash
set -eu
case $1 in
  is-active) [[ ! -e /tmp/stopped ]];;
  stop) [[ $2 == "$STAGE-directory.service" ]];touch /tmp/stopped;;
  show) if [[ $3 == User ]];then echo directory;else echo 12345;fi;;
  start)
    [[ $2 == "$STAGE-directory.service" ]]
    cd /opt/directory
    runuser -u directory -- ./node --input-type=module <<'JS'
import {directory} from './deploy/demo-directory/service.mjs';
const s=directory('/var/lib/directory/shared.sqlite');await s.close()
JS
    rm /tmp/stopped
    echo done >>/tmp/restarts;;
  *) exit 1;;
esac
CMD
printf '#!/bin/bash\nexit 0\n' >/tmp/stubs/mountpoint
printf '#!/bin/bash\necho /dev/nvme\n' >/tmp/stubs/findmnt
printf '#!/bin/bash\necho volabc\n' >/tmp/stubs/lsblk
printf '#!/bin/bash\necho pid=12345,\n' >/tmp/stubs/ss
chmod 755 /tmp/stubs/*
export PATH=/tmp/stubs:$PATH STAGE=$1
runuser -u directory -- /usr/local/bin/node --input-type=module <<'JS'
import {DatabaseSync} from "node:sqlite";
import baseline from './tools/shared-trial/directory-v1.json' with {type:'json'};
import {writeFileSync} from 'node:fs';
const db = new DatabaseSync('/var/lib/directory/shared.sqlite');
for (const stmt of baseline)db.exec(stmt);
db.exec("PRAGMA user_version=1");
if (process.env.STAGE==='prod') {
  db.exec("DROP TABLE bibleVerseTexts");
  writeFileSync('/var/lib/directory/verses.sqlite','opaque');
}
db.close();
JS
echo '// initial release' >> /opt/directory/tools/shared-trial/schema.mjs
check(){
  local temp
  temp=$(mktemp -d /opt/directory-upgrade.XXXXXXXXXX)
  cp -a deploy tools src "$temp/"
  (cd "$temp" && bash deploy/directory-upgrade/install.sh "$STAGE" "$1" vol-abc)
}
check rehearse
test ! -e /tmp/restarts
check apply
check apply
[[ $(wc -l < /tmp/restarts) == 1 ]]
test -s /var/lib/directory/.before-upgrade.sqlite
if [[ $STAGE == prod ]];then [[ $(cat /var/lib/directory/verses.sqlite) == opaque ]];fi
echo "Directory $STAGE package, dry run, apply and no-op passed"
MOCK
for stage in demo prod; do
  tar czf - "${files[@]}" "$base"/{sources.json,preflight.mjs,install.sh} -C "$work" mock.sh | \
    docker run --rm --network none -i --entrypoint bash node:24-slim -euc 'mkdir /tmp/source; cd /tmp/source; tar -xzf -; bash mock.sh "$1"' -- "$stage"
done
