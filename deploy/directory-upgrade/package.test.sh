#!/bin/bash
set -euo pipefail
base=deploy/directory-upgrade
mapfile -t files < <(jq -r '.[]' "$base/sources.json")
work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
# Use the same source and schema revision as the demo directory cutover.
mkdir "$work/legacy"
git archive 87609c63b3599418235361a18c154a87dc3eccd2 -- package.json src/shared/infrastructure/demo/sqliteSql.ts \
  deploy/demo-directory/{worker,service}.mjs tools/shared-trial/{language,schema,reader}.mjs \
  tools/shared-trial/{directory,tenants}-v1.json | tar -xf - -C "$work/legacy"
cat >"$work/mock.sh" <<'MOCK'
#!/bin/bash
set -eu
[[ -f /.dockerenv && $PWD == /tmp/source && $EUID == 0 ]]
# Service and disk calls are simulated. SQLite and file ownership changes are real.
useradd --system --no-create-home directory
install -d -m0700 -o directory -g directory /var/lib/directory
mkdir /opt/directory /tmp/stubs
if [[ $1 == demo ]]; then cp -a legacy/. /opt/directory/
else cp -a deploy tools src /opt/directory/; fi
ln -s /usr/local/bin/node /opt/directory/node
printf 'DIRECTORY_PREFIX=production\n' >/etc/prod-directory
cat >/tmp/stubs/systemd-run <<'CMD'
#!/bin/bash
set -eu
while [[ $1 == --* ]]; do shift; done
exec "$@"
CMD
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
} else {
  const v5 = await import('/opt/directory/tools/shared-trial/schema.mjs');
  if (v5.latest !== 5) throw Error("Unexpected demo revision");
  v5.upgrade(db);
  db.prepare("INSERT INTO users(id,email) VALUES (?,?)").run("one","José@example.org");
}
db.close();
JS
echo '// initial release' >> /opt/directory/tools/shared-trial/schema.mjs
check(){
  local temp
  temp=$(mktemp -d /opt/directory-upgrade.XXXXXXXXXX)
  cp -a deploy tools src "$temp/"
  (cd "$temp" && bash deploy/directory-upgrade/launch.sh "$STAGE" "$1" vol-abc "api-$STAGE-directory-update-1-1")
}
if [[ $STAGE == demo ]]; then
  # Partial installs must fail without touching the service or printing raw output.
  touch /opt/directory/deploy/demo-directory/gateway.mjs
  if check rehearse >/tmp/probe; then exit 1; fi
  grep -Fxq 'Directory rehearse last phase sources' /tmp/probe
  rm /opt/directory/deploy/demo-directory/gateway.mjs
fi
check rehearse
test ! -e /tmp/restarts
if [[ $STAGE == demo ]]; then
  test ! -e /opt/directory/deploy/demo-directory/gateway.mjs
  test ! -e /opt/directory/deploy/demo-directory/gateway-host.mjs
fi
check apply
test -f /opt/directory/deploy/demo-directory/gateway.mjs
test -f /opt/directory/deploy/demo-directory/gateway-host.mjs
check apply
[[ $(wc -l < /tmp/restarts) == 1 ]]
test -s /var/lib/directory/.before-upgrade.sqlite
if [[ $STAGE == prod ]];then [[ $(cat /var/lib/directory/verses.sqlite) == opaque ]];fi
echo "Directory $STAGE package, dry run, apply and no-op passed"
MOCK
for stage in demo prod; do
  tar czf - "${files[@]}" "$base"/{sources.json,preflight.mjs,install.sh,launch.sh} -C "$work" mock.sh legacy | \
    docker run --rm --network none -i --entrypoint bash node:24-slim -euc 'mkdir /tmp/source; cd /tmp/source; tar -xzf -; bash mock.sh "$1"' -- "$stage"
done
