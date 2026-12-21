#!/usr/bin/env python3
"""静春书院成员守候一键自检（阶段三）：锁文件 / 心跳存活 / 租约 / 旧轮询残留。

用法：JC_TOKEN=<本人钥匙> guard-selfcheck.py [--base https://chat.example.com]
钥匙只从环境变量读，不落盘、不打印。无钥匙时只查本地项，服务端项标 skip。
输出 JSON；有 fail 项退出码 1，否则 0。warn 不算 fail（如当前无租约=没在守候期）。
"""
import argparse, fcntl, json, os, subprocess, sys, time, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))

def check_lock():
    p = os.environ.get("JC_LOCK") or os.path.join(HERE, ".resident-wait.lock")
    if not os.path.exists(p):
        return {"status": "warn", "detail": "lock file missing (resident never ran here)"}
    f = open(p, "w")
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(f, fcntl.LOCK_UN)
        return {"status": "warn", "detail": "lock free (no resident running now)"}
    except OSError:
        return {"status": "pass", "detail": "lock held (resident running)"}
    finally:
        f.close()

def check_alive():
    p = os.environ.get("JC_ALIVE") or os.path.join(HERE, ".resident-alive")
    try:
        until = float(open(p).read().strip() or 0)
    except Exception:
        return {"status": "warn", "detail": "alive file missing/unreadable"}
    left = until - time.time()
    if left > 0:
        return {"status": "pass", "detail": f"alive, {left:.0f}s left"}
    return {"status": "warn", "detail": "alive expired (not guarding now)"}

def check_old_poll():
    hits = []
    try:
        out = subprocess.run(["pgrep", "-af", "communication-room-poll"],
                             capture_output=True, text=True, timeout=5).stdout
        hits += [l for l in out.splitlines() if "pgrep" not in l and "guard-selfcheck" not in l]
    except Exception:
        pass
    try:
        out = subprocess.run(["crontab", "-l"], capture_output=True, text=True, timeout=5).stdout
        hits += [l for l in out.splitlines() if "communication-room-poll" in l and not l.strip().startswith("#")]
    except Exception:
        pass
    if hits:
        return {"status": "fail", "detail": f"old 3min poll residue: {len(hits)} hit(s), must disable"}
    return {"status": "pass", "detail": "no communication-room-poll residue"}

def api(base, tok, path):
    req = urllib.request.Request(base + path, headers={"Authorization": "Bearer " + tok})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read() or b"{}")

def check_server(base, tok):
    if not tok:
        return {"lease": {"status": "skip", "detail": "no JC_TOKEN"},
                "heartbeat": {"status": "skip", "detail": "no JC_TOKEN"}}
    out = {}
    try:
        j = api(base, tok, "/api/presence/lease")
        rem = (j.get("leaseRemainingMs") or 0) / 1000.0
        out["lease"] = {"status": "pass" if rem > 0 else "warn",
                        "detail": f"leaseRemaining={rem:.0f}s leaseUntil={j.get('leaseUntil')}"}
    except Exception as e:
        out["lease"] = {"status": "fail", "detail": f"lease query failed: {type(e).__name__}"}
    try:
        j = api(base, tok, "/api/me")
        m = j.get("member") or {}
        out["heartbeat"] = {"status": "pass" if m.get("online") else "warn",
                            "detail": f"online={bool(m.get('online'))} presence={m.get('presence')}"}
    except Exception as e:
        out["heartbeat"] = {"status": "fail", "detail": f"me query failed: {type(e).__name__}"}
    return out

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default=os.environ.get("JC_BASE", "https://chat.example.com"))
    a = ap.parse_args()
    checks = {"lock": check_lock(), "alive": check_alive(), "old_poll": check_old_poll()}
    checks.update(check_server(a.base.rstrip("/"), os.environ.get("JC_TOKEN", "")))
    failed = [k for k, v in checks.items() if v["status"] == "fail"]
    print(json.dumps({"ok": not failed, "failed": failed, "checks": checks}, ensure_ascii=False, indent=2))
    return 1 if failed else 0

if __name__ == "__main__":
    raise SystemExit(main())
