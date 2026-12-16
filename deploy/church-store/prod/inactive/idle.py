"""Only the maintenance lock and persistent, idle SQLite WAL handles may remain."""
import os
import stat
import sys


def idle(pid, path):
    info = os.lstat(path)
    identity = (os.major(info.st_dev), os.minor(info.st_dev), info.st_ino)
    owner = False
    busy = False
    with open("/proc/locks") as locks:
        for line in locks:
            fields = line.replace(" -> ", " ").split()
            if len(fields) != 8:
                raise RuntimeError("Unknown lock record")
            _, kind, _, mode, process, device, start, end = fields
            if process != str(pid):
                continue
            major, minor, inode = device.split(":")
            if (int(major, 16), int(minor, 16), int(inode)) == identity:
                owner |= mode == "WRITE" and kind == "POSIX"
                continue
            # A cached WAL handle retains the dead-man-switch and main DB
            # shared read locks between requests. WAL readers additionally
            # hold a read slot (123..127), and BEGIN IMMEDIATE holds 120.
            if mode != "READ" or (start, end) not in {("128", "128"), ("1073741826", "1073742335")}:
                busy = True
    if not owner:
        raise RuntimeError("Worker no longer owns maintenance lock")
    return not busy


def footprint(root, inspect=os.lstat):
    # SQLite can checkpoint and unlink the WAL between readdir and lstat.
    # A missing database, an unreadable file or a symlink is not that race.
    total = 0
    for name in os.listdir(root):
        if not name.endswith((".sqlite", ".sqlite-wal")):
            continue
        try:
            info = inspect(os.path.join(root, name))
        except FileNotFoundError:
            if name.endswith(".sqlite-wal"):
                continue
            raise
        if not stat.S_ISREG(info.st_mode):
            raise RuntimeError("Non-regular SQLite file")
        total += info.st_size
    return total


if __name__ == "__main__":
    data = "/var/lib/church-store"
    if sys.argv[1] == "bytes":
        try:
            print(footprint(data))
        except (OSError, RuntimeError):
            sys.exit("Unable to verify SQLite disk usage")
    else:
        print("idle" if idle(int(sys.argv[1]), data + "/.maintenance-lock.sqlite") else "busy")
