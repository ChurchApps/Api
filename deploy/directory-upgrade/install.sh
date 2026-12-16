#!/usr/bin/env bash
# Private worker only. A transient systemd unit owns this operation even if SSH disconnects.
set -euo pipefail
umask 077
stage=$1 mode=$2 volume=$3
[[ $EUID == 0 && $PWD =~ ^/opt/directory-upgrade\.[a-zA-Z0-9]{10}$ ]]
[[ $stage == demo || $stage == prod ]]
[[ $mode == apply || $mode == rehearse ]]
[[ $volume =~ ^vol-[a-f0-9]+$ ]]
progress=$4
[[ $progress =~ ^/run/directory-check\.[a-zA-Z0-9]{10}$ && -f $progress && ! -L $progress ]]
phase() { printf '%s\n' "$1" >"$progress"; }
phase lock
bundle=$PWD
service=$stage-directory.service
root=/var/lib/directory
runtime=/opt/directory
node=$runtime/node
manifest=deploy/directory-upgrade/sources.json
work=
stopped=false
finish() {
  status=$?
  trap - EXIT
  if [[ $stopped == true ]]; then
    # The replacement hasn't started. Restore the prior code, never overwrite data.
    restore_sources && systemctl start "$service" || status=1
  fi
  if [[ $work == "$root"/.upgrade-* ]]; then
    runuser -u directory -- rm -r -- "$work" || status=1
  fi
  cd /
  rm -r -- "$bundle" || status=1
  exit "$status"
}
trap finish EXIT
exec 9>/run/directory-upgrade.lock
flock -n 9
phase volume
mountpoint -q "$root"
device=$(findmnt -nro SOURCE --mountpoint "$root")
[[ $(lsblk -nro SERIAL "$device") == "${volume/-/}" ]]
phase service
[[ -x $node && $(systemctl show -p User --value "$service") == directory ]]
systemctl is-active --quiet "$service"
if [[ $stage == prod ]]; then
  grep -Fxq 'DIRECTORY_PREFIX=production' /etc/prod-directory
  systemctl is-active --quiet lessons.service
  systemctl is-active --quiet lessons-backups.service
  lesson_pid=$(systemctl show -p MainPID --value lessons.service)
fi
verify_host() {
  systemctl is-active --quiet "$service"
  if [[ $stage == prod ]]; then
    systemctl is-active --quiet lessons.service
    systemctl is-active --quiet lessons-backups.service
    [[ $(systemctl show -p MainPID --value lessons.service) == "$lesson_pid" ]]
  fi
}
phase permissions
chgrp -R directory "$bundle"
chmod -R g+rX "$bundle"
work=$(mktemp -d "$root/.upgrade-XXXXXXXXXX")
chown directory:directory "$work"
check() {
  local outcome
  phase "$1"
  if ! outcome=$(runuser -u directory -- "$node" deploy/directory-upgrade/preflight.mjs "$stage" "$1" "$work"); then
    case "$outcome" in
      schema-history|schema-conflict|database-integrity|database-placement|disk-space|snapshot|runtime) phase "$outcome" ;;
    esac
    return 1
  fi
}

phase sources
"$node" -e 'process.stdout.write(require("./"+process.argv[1]).join("\n")+"\n")' "$manifest" >paths
mapfile -t files < paths
[[ ${#files[@]} -gt 0 ]]
# Older bundles inlined both gateway modules. Only permit that exact pair
# to be absent, and never treat a dangling symlink as a missing source.
phase gateway-layout
legacy=false
gateway=deploy/demo-directory/gateway
if [[ ! -e $runtime/$gateway.mjs && ! -e $runtime/$gateway-host.mjs ]]; then
  grep -Fq 'from "node:https"' "$runtime/deploy/demo-directory/worker.mjs"
  grep -Fq 'function directory(' "$runtime/deploy/demo-directory/service.mjs"
  legacy=true
fi
added() {
  [[ $legacy == true && ( $1 == "$gateway.mjs" || $1 == "$gateway-host.mjs" ) ]]
}
changed=false
for file in "${files[@]}"; do
  phase sources
  [[ $file =~ ^((deploy/demo-directory|tools/shared-trial)/[a-z0-9-]+\.(mjs|json)|src/shared/infrastructure/demo/sqliteSql\.ts)$ ]]
  [[ -f $file && ! -L $file && ! -L $runtime/$file ]]
  if added "$file"; then changed=true
  else
    [[ -f $runtime/$file ]]
    if ! cmp -s "$file" "$runtime/$file"; then changed=true; fi
  fi
  phase syntax
  if [[ $file == *.mjs ]]; then "$node" --check "$file"; fi
done

check rehearse
verify_host
if [[ $mode == rehearse ]]; then phase complete; exit 0; fi
if [[ $changed == false ]]; then check verify; phase complete; exit 0; fi

# Stash exactly the worker source files. Leave Node, TLS, systemd units,
# credentials, attached production verses and both Lessons units untouched.
phase snapshot
mkdir previous
for file in "${files[@]}"; do
  if added "$file"; then continue; fi
  install -D -o root -g directory -m 0640 "$runtime/$file" "previous/$file"
done
# Restore file contents only, preserving existing directory permissions.
restore_sources() {
  for file in "${files[@]}"; do
    if added "$file"; then
      rm -f -- "$runtime/$file" || return 1
    else
      install -o root -g directory -m 0640 "previous/$file" "$runtime/$file" || return 1
    fi
  done
}
phase stop
systemctl stop "$service"
stopped=true
check capture
phase install
# Keep a single pre-upgrade recovery image on the private, encrypted data disk.
runuser -u directory -- mv -fT "$work/capture.sqlite" "$root/.before-upgrade.sqlite"
for file in "${files[@]}"; do
  install -o root -g directory -m 0640 "$file" "$runtime/$file"
done
# Once the new process can serve a write, never automatically restore an older
# snapshot or run old code against an upgraded schema.
phase start
stopped=false
systemctl start "$service"
phase readiness
for _ in {1..180}; do
  pid=$(systemctl show -p MainPID --value "$service")
  if [[ $pid =~ ^[1-9][0-9]*$ ]] && ss -H -ltnp 'sport = :8080' | grep -F "pid=$pid," >/dev/null; then
    verify_host
    check verify
    phase complete
    exit 0
  fi
  sleep 3
done
echo "Directory did not become ready. Preserve the recovery image and inspect the service." >&2
exit 1
