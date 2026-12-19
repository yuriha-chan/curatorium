import sqlite3
import time


def consume(bucket, limits):
    with sqlite3.connect("/data/quota.sqlite3") as db:
        db.execute("CREATE TABLE IF NOT EXISTS usage (bucket TEXT, minute INTEGER, count INTEGER, PRIMARY KEY(bucket,minute))")
        db.execute("BEGIN IMMEDIATE")
        minute = int(time.time()) // 60
        db.execute("DELETE FROM usage WHERE minute < ?", (minute - 60,))
        keys = [(key, limit) for key, limit in limits] + [(bucket, 10)]
        for key, limit in keys:
            row = db.execute("SELECT count FROM usage WHERE bucket=? AND minute=?", (key, minute)).fetchone()
            if row and row[0] >= limit:
                return False
        for key, _ in keys:
            db.execute("INSERT INTO usage VALUES(?,?,1) ON CONFLICT(bucket,minute) DO UPDATE SET count=count+1", (key, minute))
        return True
