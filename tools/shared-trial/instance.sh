# No AWS role or database credentials are supplied to this instance.
set -euo pipefail
trap 'shutdown -h now' EXIT
umask 077
send() {
  curl -fsS --retry 3 --max-time 30 -X PUT --data-binary "$1" "$report"
}
trap 'send "failed on line $LINENO" || true' ERR
cd "$(mktemp -d /opt/church-validation-XXXXXX)"
curl -fsS --retry 4 --retry-all-errors --max-time 120 "$url" -o bundle.tgz
echo "$sha  bundle.tgz" | sha256sum --check -
tar -xzf bundle.tgz
chmod 0755 node
useradd --system --no-create-home --shell /sbin/nologin validation
chown -R validation:validation .
runuser -u validation -- ./node tools/shared-trial/load.mjs isolated-ec2 > metrics.json
send @metrics.json
