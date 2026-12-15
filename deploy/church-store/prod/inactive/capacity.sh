# Run only through the verified private worker channel. Never print church IDs or file names.
set -euo pipefail
root=/var/lib/church-store
systemctl is-active --quiet church-store.service
mountpoint -q "$root"
[[ $(findmnt -n -o FSTYPE --target "$root") == xfs ]]
dev=$(findmnt -n -o SOURCE --target "$root")
[[ -b $dev && $(lsblk -dn -o TYPE "$dev") == disk && $(lsblk -dn -o SERIAL "$dev") == "$serial" ]]
if [[ $operation == grow ]];then
  [[ $(blockdev --getsize64 "$dev") == 137438953472 ]]
  xfs_growfs -d "$root" >/dev/null
  [[ $(df -B1 --output=size "$root" | tail -1) -gt 130000000000 ]]
fi
df -BM --output=size,used,avail "$root" |tail -1 |awk '{print "Capacity, used, free:",$1,$2,$3}'
cd "$root"
nice -n 15 find . -xdev -ignore_readdir_race -type f -printf '%p %b\n' 2>/dev/null |
  awk '{kind=($1 ~ /^\.\/backups\// ? "backup": $1 ~ /\.sqlite$/ ? "database": $1 ~ /-wal$/ ? "wal":"other");n[kind]++;b[kind]+=$NF} END{for(k in n) print k,n[k],int(b[k]/2048),"MiB"}'
systemctl is-active --quiet church-store.service
