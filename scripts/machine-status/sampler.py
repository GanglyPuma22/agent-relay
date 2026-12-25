#!/usr/bin/env python3
"""Machine status sampler for Linux / WSL. Posts one snapshot a second to
the hub's /v1/machine-status with this machine's node token (~/.config/hub/node.json).
Reads /proc directly (no subprocesses); stdlib only; no tokens or model calls.

Run:     python3 sampler.py  (--local-only prints one sample without credentials or upload)
Install: bash install-linux.sh          (systemd user service hub-machine-status)
"""
import json, os, re, sys, time, urllib.request

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(NoRedirect)
HZ = os.sysconf("SC_CLK_TCK")
CORES = os.cpu_count() or 1
PAGE = os.sysconf("SC_PAGE_SIZE")
# Linux root plus the Windows drives WSL mounts (the Linux disk is a file on C:, which can fill up unseen).
def mounts():
    if "microsoft" not in os.uname().release.lower():
        return [("/", "/")]
    return [("/", "/ (WSL)")] + [(f"/mnt/{d}", f"{d.upper()}: (Windows)") for d in "cdefg" if os.path.ismount(f"/mnt/{d}")]


# Agent kinds, checked in order against "<process name> <command line>". A process whose
# parent is the same kind is a helper of that session and is not counted again.
KINDS = [(k, re.compile(r)) for k, r in [
    ("claude", r"^claude |claude-code/cli|@anthropic-ai/claude"),
    ("codex", r"^codex |/codex(\.js)? "),
    ("agy", r"^(agy|antigravity) "),
    ("openclaw", r"openclaw"),
    ("gemini", r"^gemini |/gemini(-cli)?/"),
    ("opencode", r"opencode"),
    ("aider", r"^aider |/aider "),
    ("cursor", r"cursor-agent"),
    ("godot", r"^godot"),
    ("blender", r"^blender "),
]]
WATCH = re.compile(r"^(claude|codex|node|bun|python3?|bash|pwsh|agy|antigravity|openclaw|gemini|opencode|aider|cursor-agent|godot.*|blender)$")


def kind_of(key):
    for k, r in KINDS:
        if r.search(key):
            return k
    return None


def label_of(kind, cmd):
    if kind == "claude" and re.search(r"remote-control|--sdk-url|--remote", cmd):
        return "claude Remote Control"
    m = re.search(r"(?:\s-m|--model)[ =]([\w.-]+)", cmd)
    if m:
        return f"{kind} {m.group(1)}"
    if kind == "godot" and "--headless" in cmd:
        return "godot (headless)"
    return kind


def cpu_total():
    f = open("/proc/stat").readline().split()[1:]
    v = list(map(int, f))
    return sum(v[:8]), v[3] + v[4]  # guest times are already included in user/nice


def main():
    local = "--local-only" in sys.argv
    once = "--once" in sys.argv or local
    try:
        os.nice(10)
    except OSError:
        pass
    prev_total, prev_idle = cpu_total()
    prev_proc, prev_t = {}, time.time()
    time.sleep(0.5)
    while True:
        t0 = time.time()
        try:
            total, idle = cpu_total()
            interval, prev_t = max(0.2, t0 - prev_t), t0
            dt_total = max(1, total - prev_total)
            cpu = 100.0 * (1 - (idle - prev_idle) / dt_total)
            prev_total, prev_idle = total, idle
            mem = {}
            for line in open("/proc/meminfo"):
                k, v = line.split(":", 1)
                mem[k] = int(v.split()[0]) * 1024
            counts, jobs, next_proc, found = {}, [], {}, {}
            for pid in os.listdir("/proc"):
                if not pid.isdigit():
                    continue
                try:
                    stat = open(f"/proc/{pid}/stat").read()
                    name = stat[stat.index("(") + 1:stat.rindex(")")].lower()
                    fields = stat[stat.rindex(")") + 2:].split()
                    ticks = int(fields[11]) + int(fields[12])
                    next_proc[pid] = ticks
                    if not WATCH.match(name):
                        continue
                    cmd = open(f"/proc/{pid}/cmdline", "rb").read().replace(b"\0", b" ").decode(errors="replace")
                except (OSError, ValueError, IndexError):
                    continue
                kind = kind_of(f"{name} {cmd}")
                if kind:
                    rss = int(fields[21]) * PAGE
                    found[pid] = (kind, fields[1], cmd, ticks - prev_proc.get(pid, ticks), rss)
            for pid, (kind, ppid, cmd, d, rss) in found.items():
                if found.get(ppid, ("",))[0] == kind:
                    continue  # helper of a counted session
                counts[kind] = counts.get(kind, 0) + 1
                if len(jobs) < 30:
                    jobs.append({"kind": kind, "label": label_of(kind, cmd), "cpu": round(100.0 * d / HZ / interval, 1), "mem": rss})
            prev_proc = next_proc
            disks = []
            for path, name in mounts():
                try:
                    s = os.statvfs(path)
                    disks.append({"name": name, "total": s.f_blocks * s.f_frsize, "free": s.f_bavail * s.f_frsize})
                except OSError:
                    pass
            body = {
                "host": os.uname().nodename, "os": "linux", "cores": CORES, "cpu": round(cpu, 1),
                "mem_total": mem.get("MemTotal", 0), "mem_used": mem.get("MemTotal", 0) - mem.get("MemAvailable", 0),
                "disks": disks, "counts": counts, "jobs": jobs,
            }
            if once:
                print(json.dumps(body, indent=1))
            if local:
                return
            with open(os.path.expanduser("~/.config/hub/node.json")) as f:
                node = json.load(f)
            url = node["server_url"].rstrip("/") + "/v1/machine-status"
            req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST", headers={
                "authorization": f"Bearer {node['token']}", "content-type": "application/json"})
            OPENER.open(req, timeout=3).read()
        except Exception as e:  # hub down or network blip: back off, never crash
            if once:
                raise
            print(f"Machine status failed ({type(e).__name__})", file=sys.stderr, flush=True)
            time.sleep(5)
        if once:
            return
        time.sleep(max(0.1, 1.0 - (time.time() - t0)))


if __name__ == "__main__":
    main()
