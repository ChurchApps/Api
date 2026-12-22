set -euo pipefail
umask 077
export AWS_DEFAULT_REGION=us-east-2
serial=$(echo "$volume" |tr -d '-')
for _ in {1..90}; do
  disk=$(lsblk -dnpo NAME,SERIAL | awk -v id="$serial" '$2 == id {print $1}')
  if [[ -b $disk ]]; then break; fi
  sleep 2
done
[[ -b $disk && -z $(wipefs --noheadings --output TYPE "$disk") ]]
mkfs.xfs "$disk"
uuid=$(blkid -s UUID -o value "$disk")
test -n "$uuid"
data=/var/lib/directory
mkdir -p "$data" /opt/directory
echo "UUID=$uuid $data xfs defaults,nodev,nosuid,noexec 0 2" >> /etc/fstab
mount "$data"
mountpoint -q "$data"
cd /opt/directory
prefix="bootstrap/$token"
for _ in {1..120};do
 if aws s3api get-object --bucket "$bucket" --key "$prefix/bundle.tgz" bundle.tgz >/dev/null 2>&1;then break;fi
 sleep 5
done
echo "$digest  bundle.tgz" |sha256sum --check -
tar --no-same-owner -xzf bundle.tgz
rm bundle.tgz
useradd --system --no-create-home --shell /sbin/nologin directory
chmod 755 node
chown -R root:directory /opt/directory
chmod -R g+rX /opt/directory
chown directory:directory "$data"
chmod 700 "$data"
cat >/etc/systemd/system/prod-directory.service <<UNIT
[Unit]
After=network-online.target
RequiresMountsFor=$data
ConditionPathIsMountPoint=$data
[Service]
User=directory
Group=directory
WorkingDirectory=$data
Environment=BUCKET=$bucket
Environment=AWS_REGION=us-east-2
Environment=AWS_EC2_METADATA_V1_DISABLED=true
EnvironmentFile=/etc/prod-directory
ExecStart=/opt/directory/node /opt/directory/deploy/demo-directory/worker.mjs
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$data
PrivateTmp=true
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable prod-directory
# A fresh host may consume one rehearsal and one frozen export, in that order.
# The worker role cannot publish either manifest or seed.
for mode in trial final;do
  tag="$prefix/test"
  if [[ $mode == final ]];then tag=production;fi
  rm -f request
  for _ in {1..17280};do
    if aws s3api get-object --bucket "$bucket" --key "$prefix/$mode.ready" request >/dev/null 2>&1;then break;fi
    sleep 5
  done
  read -r name hash versehash <request
  [[ $name =~ ^[0-9a-f]{32}$ && $versehash =~ ^[0-9a-f]{64}$ && $hash =~ ^[0-9a-f]{64}$ ]]
  aws s3api get-object --bucket "$bucket" --key "$prefix/$name.sqlite" seed >/dev/null
  echo "$hash  seed"|sha256sum --check -
  if [[ $mode == final ]];then
    systemctl stop prod-directory
    grep -Fxq "DIRECTORY_PREFIX=$prefix/test" /etc/prod-directory
    rm -f "$data"/{shared,verses}.sqlite{,-wal,-shm} "$data"/{weekly,verses.weekly,biweekly,verses.biweekly}.time
  fi
  test ! -e "$data/shared.sqlite"
  test ! -e "$data/verses.sqlite"
  aws s3api get-object --bucket "$bucket" --key "$prefix/verses.sqlite" "$data/verses.sqlite" >/dev/null
  echo "$versehash  $data/verses.sqlite"|sha256sum --check -
  chmod 600 "$data/verses.sqlite"
  chown directory:directory "$data/verses.sqlite"
  install -m 600 -o directory -g directory seed "$data/shared.sqlite"
  rm seed
  printf 'DIRECTORY_PREFIX=%s\nSEED_HASH=%s\n' "$tag" "$hash" >/etc/prod-directory
  systemctl start prod-directory
done
