"""Only the maintenance lock and persistent, idle SQLite WAL handles may remain."""
import os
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


if __name__ == "__main__":
    print("idle" if idle(int(sys.argv[1]), "/var/lib/church-store/.maintenance-lock.sqlite") else "busy")
