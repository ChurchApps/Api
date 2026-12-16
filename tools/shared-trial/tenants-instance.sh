# Appended to the disposable maintenance instance's user data.
set -Eeuo pipefail
umask 077
trap 'shutdown -h now' EXIT
mkdir -p /opt/demo-tenants /mnt/church-data
cd /opt/demo-tenants
curl -fsS --retry 3 --max-time 180 "$input_url" -o input.tgz
echo "$checksum  input.tgz" | sha256sum --check
tar -xzf input.tgz
rm -f input.tgz
chmod 0711 /opt/demo-tenants
chmod 0755 node
put() {
  curl -fsS --retry 3 --max-time 180 -X PUT -H 'x-amz-server-side-encryption: AES256' --data-binary "@$1" "$2"
}
printf 'ready\n' >ready
put ready "$ready_url"
disk=''
for _ in {1..120}; do
  disk=$(lsblk -dnpo NAME,SERIAL | awk -v id="$serial" '$2 == id {print $1}')
  [[ -b $disk ]] && break
  sleep 2
done
[[ -b $disk && $(blkid -s TYPE -o value "$disk") == xfs ]]
mount -o nodev,nosuid,noexec "$disk" /mnt/church-data
mountpoint -q /mnt/church-data
uid=$(stat -c %u /mnt/church-data)
gid=$(stat -c %g /mnt/church-data)
[[ $uid =~ ^[1-9][0-9]*$ && $gid =~ ^[1-9][0-9]*$ ]]
chown -R "$uid:$gid" stage
chmod -R a+rX tools deploy
setpriv --reuid="$uid" --regid="$gid" --clear-groups ./node tools/shared-trial/tenants-offline.mjs "$(pwd)/stage" /mnt/church-data
sync
umount /mnt/church-data
tar -czf result.tgz -C stage applied.json applied
put result.tgz "$result_url"
