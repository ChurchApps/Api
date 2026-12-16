import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from idle import idle


class IdleGuardTest(unittest.TestCase):
    def test_live_wal_transactions_and_stale_pid(self):
        with tempfile.TemporaryDirectory() as root:
            fence = root + "/maintenance.sqlite"
            with closing(sqlite3.connect(fence)) as owner, closing(sqlite3.connect(root + "/tenant.sqlite")) as db:
                owner.execute("BEGIN EXCLUSIVE")
                pid = os.getpid()
                self.assertTrue(idle(pid, fence))
                self.assertEqual(db.execute("PRAGMA journal_mode=WAL").fetchone(), ("wal",))
                db.execute("CREATE TABLE test (n INTEGER)")
                self.assertTrue(idle(pid, fence))
                db.execute("BEGIN")
                db.execute("SELECT * FROM test").fetchall()
                self.assertFalse(idle(pid, fence))
                db.rollback()
                db.execute("BEGIN IMMEDIATE")
                self.assertFalse(idle(pid, fence))
                db.execute("INSERT INTO test VALUES (1)")
                self.assertFalse(idle(pid, fence))
                db.commit()
                self.assertTrue(idle(pid, fence))
                owner.rollback()
                with self.assertRaises(RuntimeError):
                    idle(pid, fence)
