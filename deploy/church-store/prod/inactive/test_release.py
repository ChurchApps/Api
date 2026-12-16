"""Run the private installer against disposable units and real WAL locks."""
import base64
import hashlib
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from contextlib import closing

BASE = Path(__file__).resolve().parents[2]
OLD, NEW = "a" * 40, "b" * 40


class WorkerInstaller(unittest.TestCase):
    def test_registrations(self):
        self.exercise("")

    def test_pilot(self):
        self.exercise("2ZSd14aDYE4")

    def test_ironwood(self):
        self.exercise("Hchi650pfrH")

    def exercise(self, church):
        with tempfile.TemporaryDirectory() as home:
            root = Path(home)
            files = ["store.cjs", "lifecycle.cjs", "s3-backup.cjs"]
            if not church:
                files.append("archive.cjs")
            elif church == "Hchi650pfrH":
                files.append("ironwood.cjs")
            for name in files:
                shutil.copyfile(BASE / name, root / name)
            shutil.copyfile(BASE.parent.parent / "tools/shared-trial/tenants-v1.json", root / "layout.json")
            (root / "node").symlink_to(shutil.which("node"))
            unit = root / "church-store.service"
            scope = "STORE_SINGLE_PILOT=" + church if church else "STORE_CANONICAL_CREATE=true"
            unit.write_text(f"""Environment=STORE_ROLLING_BUCKET=demo
Environment=STORE_BACKUP_STAGE=production
Environment=STORE_BACKUP_INTERVAL_MS=900000
Environment={scope}
Environment=STORE_RELEASE={OLD}
Environment=STORE_INDEX_PHASE=all
Environment=STORE_BACKUP_KEEP=1
ExecStart={home}/node {home}/store.cjs
""")
            shell = (BASE / "prod/inactive/update-service.sh").read_text()
            for path in ("/var/lib/church-store", "/opt/church-store", "/etc/systemd/system"):
                shell = shell.replace(path, home)
            shell = shell.replace("SECONDS+30", "SECONDS+1").replace("sleep 2", "sleep 0.01").replace("sleep 1", "sleep 0.01")
            helper = root / "prod/inactive"
            helper.mkdir(parents=True)
            (helper / "idle.py").write_text((BASE / "prod/inactive/idle.py").read_text().replace("/var/lib/church-store", home))
            original = unit.read_text()
            with closing(sqlite3.connect(root / ".maintenance-lock.sqlite")) as owner, closing(sqlite3.connect(root / "sample.sqlite")) as db:
                owner.execute("BEGIN EXCLUSIVE")
                db.execute("pragma journal_mode=wal")
                db.execute("create table x(n)")

                def run(old, phase, expect, active="no", tamper=False):
                    prev = root if old == OLD else root / "releases" / old
                    existing = files if old == OLD else files + ["automatic.cjs"]
                    lines = [hashlib.sha256((prev / name).read_bytes()).hexdigest() + "  " + name for name in existing]
                    (root / "pinned").write_text("\n".join(lines) + "\n")
                    payload = subprocess.check_output(["tar", "cz", "-C", str(BASE), *files, "automatic.cjs",
                                                       "-C", home, "pinned", "prod/inactive/idle.py"])
                    if tamper:
                        (prev / files[0]).write_text("tampered")
                    prologue = f"""set -eo pipefail
mountpoint(){{ true; }}
df(){{ echo 12345678900; }}
systemctl(){{
 if [[ $1 == show ]]; then echo {os.getpid()}; fi
 if [[ $1 == restart ]]; then echo RESTART; fi
 return 0
}}
ss(){{
 if [[ $1 == -Hlnt || {active} == yes ]]; then echo socket; fi
 return 0
}}
phase={phase}
prior={old}
church={church}
recovery=first
rolling=demo
release={NEW}
archive={base64.b64encode(payload).decode()}
expected={hashlib.sha256(payload).hexdigest()}
"""
                    p = subprocess.run(["bash", "-se"], input=prologue + shell, text=True, capture_output=True, timeout=25)
                    if tamper:
                        shutil.copyfile(BASE / files[0], prev / files[0])
                    self.assertEqual(p.returncode, expect, (p.stdout[-400:], p.stderr[-400:]))
                    if expect:
                        self.assertNotIn("RESTART", p.stdout)
                        self.assertEqual(unit.read_text(), original)
                    return p.stdout

                if not church:
                    run(OLD, "canary", 1, tamper=True)
                    run(OLD, "canary", 75, active="yes")
                    db.execute("BEGIN IMMEDIATE")
                    run(OLD, "canary", 75)
                    db.rollback()
                    self.assertIn("RESTART", run(OLD, "canary", 0))
                    self.assertIn("STORE_INDEX_PHASE=canary", unit.read_text())
                self.assertIn("RESTART", run(OLD if church else NEW, "all", 0))
                self.assertIn("STORE_INDEX_PHASE=all", unit.read_text())
                self.assertIn("releases/" + NEW + "/store.cjs", unit.read_text())
                self.assertNotIn("RESTART", run(NEW, "all", 0))
