#!/usr/bin/env bash
# The service keeps its detailed diagnostics in the host journal. Return only
# known progress markers to the deployment log, including on a failed rehearsal.
set -euo pipefail
umask 077
stage=$1 mode=$2 volume=$3 unit=$4
[[ $EUID == 0 && $PWD =~ ^/opt/directory-upgrade\.[a-zA-Z0-9]{10}$ ]]
[[ $stage == demo || $stage == prod ]]
[[ $unit =~ ^api-${stage}-directory-update-[0-9]+-[0-9]+$ ]]
progress=$(mktemp /run/directory-check.XXXXXXXXXX)
trap 'rm -f -- "$progress"' EXIT
echo dispatch >"$progress"
result=0
systemd-run --wait --quiet --collect --unit="$unit" --working-directory="$PWD" \
  /bin/bash "$PWD/deploy/directory-upgrade/install.sh" "$stage" "$mode" "$volume" "$progress" || result=$?
last=$(<"$progress")
case $last in
  dispatch|lock|volume|service|permissions|sources|gateway-layout|syntax|rehearse|capture|verify|schema-history|schema-conflict|database-integrity|database-placement|disk-space|snapshot|runtime|stop|install|start|readiness|complete)
    echo "Directory $mode last phase $last" ;;
  *) echo "Directory $mode stopped before reporting a known phase"; exit 1 ;;
esac
if [[ $result == 0 && $last != complete ]]; then exit 1; fi
exit "$result"
