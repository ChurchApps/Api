#!/bin/bash
set -euo pipefail
umask 077
serial=$(echo "$volume"|tr -d '-')
for _ in {1..90}; do
  disk=$(lsblk -dnpo NAME,SERIAL | awk -v id="$serial" '$2 == id {print $1}')
  if [[ -b $disk ]]; then break; fi
  sleep 2
done
[[ -b $disk ]]
if ! blkid "$disk"; then mkfs.xfs "$disk"; fi
uuid=$(blkid -s UUID -o value "$disk")
test -n "$uuid"
mkdir -p /var/lib/directory /opt/directory
echo "UUID=$uuid /var/lib/directory xfs defaults,nodev,nosuid,noexec 0 2" >> /etc/fstab
mount /var/lib/directory
mountpoint -q /var/lib/directory
cd /opt/directory
for _ in {1..15};do
 if aws s3 cp "s3://$bucket/$key" bundle.tgz --region us-east-2 --only-show-errors; then break;fi
 sleep 4
done
echo "$digest  bundle.tgz" | sha256sum --check -
tar --no-same-owner -xzf bundle.tgz
rm bundle.tgz
useradd --system --no-create-home --shell /sbin/nologin directory
if [[ ! -e /var/lib/directory/shared.sqlite ]];then
 install -m 600 -o directory -g directory shared.sqlite /var/lib/directory/shared.sqlite
fi
rm shared.sqlite
chmod 755 node
chown -R root:directory /opt/directory
chmod -R g+rX /opt/directory
chown directory:directory /var/lib/directory
chmod 700 /var/lib/directory
cat >/etc/systemd/system/demo-directory.service <<UNIT
[Unit]
After=network.target
RequiresMountsFor=/var/lib/directory
ConditionPathIsMountPoint=/var/lib/directory
[Service]
User=directory
Group=directory
WorkingDirectory=/var/lib/directory
Environment=BUCKET=$bucket
Environment=AWS_REGION=us-east-2
Environment=AWS_EC2_METADATA_V1_DISABLED=true
ExecStart=/opt/directory/node /opt/directory/deploy/demo-directory/worker.mjs
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/directory
PrivateTmp=true
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now demo-directory
