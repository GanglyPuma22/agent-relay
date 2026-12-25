"""Read-only provider signals and system counters. No transcript text is sent.
Run without arguments for one reading. --stream sends newline-delimited samples until disconnected.
--publish is a separate opt-in mode for enrolled machines with a matching Hub server.
"""
import collections, datetime, hashlib, json, os, re, shutil, sys, time
from pathlib import Path

WIN = os.name == 'nt'
HOME = Path.home()
WINDOW = 300
QUIET = 3600 # an open Codex turn may be silent this long (a slow tool call) while Codex runs
MAX_BYTES = 4 * 1024 * 1024
LIMIT = 48 # sessions per provider in one sample
ORIGINS = ('cli','sdk-cli','sdk-ts','sdk-py','claude-desktop','claude-vscode','remote','local-agent','mcp')
cache = {}
threads = {}

def systems():
    if WIN:
        import ctypes as c
        from ctypes import wintypes as w
        k=c.WinDLL("kernel32",use_last_error=True)
        def cpu():
            idle,kernel,user=(c.c_ulonglong() for _ in range(3))
            if not k.GetSystemTimes(c.byref(idle),c.byref(kernel),c.byref(user)):
                raise c.WinError(c.get_last_error())
            return kernel.value+user.value,idle.value
        def memory():
            mem=(c.c_ulonglong*8)()
            mem[0]=c.sizeof(mem)
            if not k.GlobalMemoryStatusEx(c.byref(mem)):
                raise c.WinError(c.get_last_error())
            return mem[1],mem[2]
        class Process(c.Structure):
            _fields_=[("size",w.DWORD),("ref",w.DWORD),("pid",w.DWORD),("heap",c.c_size_t),
                      ("module",w.DWORD),("threads",w.DWORD),("parent",w.DWORD),
                      ("priority",w.LONG),("flags",w.DWORD),("exe",c.c_wchar*260)]
        k.CreateToolhelp32Snapshot.restype=w.HANDLE
        def processes():
            h=w.HANDLE(k.CreateToolhelp32Snapshot(2,0))
            if h.value==w.HANDLE(-1).value: raise c.WinError(c.get_last_error())
            try:
                item=Process()
                item.size=c.sizeof(item)
                present=k.Process32FirstW(h,c.byref(item))
                if not present: raise c.WinError(c.get_last_error())
                while present:
                    yield item.pid,item.parent,item.exe.lower().removesuffix(".exe")
                    present=k.Process32NextW(h,c.byref(item))
            finally:
                k.CloseHandle(h)
        def mounts():
            for letter in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
                path=letter+":\\"
                if k.GetDriveTypeW(c.c_wchar_p(path)) in (2,3):
                    yield path,letter+":"
    else:
        def cpu():
            with open("/proc/stat") as f: fields=list(map(int,f.readline().split()[1:9]))
            return sum(fields),fields[3]+fields[4]
        def memory():
            with open("/proc/meminfo") as f: m={s.split(':')[0]:int(s.split()[1])*1024 for s in f}
            return m["MemTotal"],m["MemAvailable"]
        def processes():
            for d in Path('/proc').iterdir():
                if not d.name.isdigit(): continue
                try:
                    s=(d/'stat').read_text(errors='ignore')
                    name=s[s.index('(')+1:s.rindex(')')].lower()
                    yield int(d.name),int(s[s.rindex(')')+1:].split()[1]),name
                except (OSError,IndexError,ValueError): pass
        def mounts():
            wsl="microsoft" in os.uname().release.lower()
            yield "/","/ (WSL)" if wsl else "/"
            if wsl:
                for letter in "cdefg":
                    path="/mnt/"+letter
                    if os.path.ismount(path): yield path,letter.upper()+": (Windows)"
    return cpu,memory,processes,mounts

def ref(key):
    return hashlib.sha256(str(key).encode()).hexdigest()[:8]

def born(pid):
    """When a process started: (the system's own number, Unix seconds), or None if it can't be read."""
    try:
        if WIN:
            import ctypes as c
            k=c.WinDLL("kernel32")
            k.OpenProcess.restype=c.c_void_p
            h=c.c_void_p(k.OpenProcess(0x1000,False,pid)) # limited information only
            if not h.value: return None
            try:
                times=[c.c_ulonglong() for _ in range(4)]
                if not k.GetProcessTimes(h,*map(c.byref,times)): return None
            finally: k.CloseHandle(h)
            return times[0].value,times[0].value/1e7-11644473600
        s=Path(f'/proc/{pid}/stat').read_text(errors='ignore')
        ticks=int(s[s.rindex(')')+1:].split()[19])
        up=float(Path('/proc/uptime').read_text().split()[0])
        return ticks,time.time()-up+ticks/os.sysconf('SC_CLK_TCK')
    except (OSError,ValueError,IndexError): return None

def same_process(record,pid,name,mtime):
    """Whether this live pid is still the process that wrote the record, and not a later one with its number."""
    start=born(pid) if WIN or record.get('procStart') is not None else None
    if start:
        system,seconds=start
        try: said=int(record.get('procStart'))
        except (ValueError,TypeError,OverflowError): said=None
        if said is not None:
            # Linux writes clock ticks since boot. Windows file times lose their last digits in JSON.
            if abs(said-system)<=(10**7 if WIN else 0) or abs(said-seconds)<=2 or abs(said/1000-seconds)<=2: return True
            # A number no process here could have means the record counts in something else: go by the name.
            if not WIN and 0<said<=time.monotonic()*os.sysconf('SC_CLK_TCK')*1.01: return False
        if WIN and seconds>mtime+60: return False
    # Native installs run under their version number, like "2.1.356".
    return name in ('claude','node','claude-code') or re.match(r'\d+\.\d+\.\d+',name) is not None

def claude(home,procs,now):
    root=home/'.claude'/'sessions'
    if not root.is_dir(): return None
    out={}
    for path in root.glob('*.json'):
        try:
            if path.is_symlink() or path.stat().st_size>65536: continue
            mtime=path.stat().st_mtime
            record=json.loads(path.read_bytes())
            if not isinstance(record,dict): continue
            pid=int(record['pid'])
            if pid not in procs or not same_process(record,pid,procs[pid][1],mtime): continue
            key=ref(record['sessionId'])
            state={'idle':'idle','busy':'working','running':'working','working':'working',
                   'waiting':'waiting','blocked':'waiting','waiting_for_input':'waiting'}.get(record.get('status'),'unknown')
            item=dict(ref=key,state=state,updated=int(min(now,mtime)*1000))
            origin=record.get('entrypoint')
            if origin: item['origin']=origin if origin in ORIGINS else 'other'
            if key not in out or out[key]['updated']<=item['updated']: out[key]=item
        except (ValueError,KeyError,TypeError,OSError,OverflowError,RecursionError): pass
    return sorted(out.values(),key=lambda s:-s['updated'])[:LIMIT]

def turn(path):
    state,latest,whole=scan(path,MAX_BYTES//16)
    return (state,latest) if whole or state in ('ended','likely') else scan(path,MAX_BYTES)[:2]

def scan(path,limit):
    # Only lifecycle markers. Never output file names, command lines, messages or paths.
    with path.open('rb') as f:
        f.seek(0,2)
        start=max(0,f.tell()-limit)
        f.seek(start)
        if start: f.readline()
        lines=f.read(limit).splitlines()
    observed=False
    latest=None
    for line in reversed(lines):
        if latest is None and b'"timestamp"' in line[:100]:
            try:
                latest=datetime.datetime.fromisoformat(json.loads(line)['timestamp'].replace('Z','+00:00')).timestamp()
            except (ValueError,TypeError,KeyError,AttributeError,OverflowError): pass
        if b'"event_msg"' not in line[:160]: continue
        try:
            event=json.loads(line)
            if event.get('type')!='event_msg': continue
            kind=event['payload']['type']
        except (AttributeError,ValueError,KeyError,TypeError): continue
        if kind in ('task_complete','turn_aborted','task_cancelled','turn_complete'): return 'ended',latest,True
        if kind in ('task_started','turn_started'): return 'likely',latest,True
        if kind in ('token_count','item_completed','agent_message','exec_command_end'): observed=True
    # Turn activity with no end after it, in a file too long to see its start: the turn is still open.
    if observed and limit>=MAX_BYTES and start: return 'likely',latest,True
    return ('recent' if observed else 'unknown'),latest,start==0

def thread(path):
    """(thread id, parent thread id or None, is a reviewer), from the file's first line."""
    if path in threads: return threads[path]
    try:
        with path.open('rb') as f: line=f.readline(1<<20)
        meta=json.loads(line)['payload']
        if not isinstance(meta['id'],str): raise ValueError()
    except (OSError,ValueError,KeyError,TypeError,RecursionError):
        # Not written yet. The file name ends with the thread id.
        found=re.search(r'[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$',path.stem)
        return (found[0] if found else path.name),None,False
    source=meta.get('source')
    sub=source.get('subagent') if isinstance(source,dict) else None
    spawn=sub.get('thread_spawn') if isinstance(sub,dict) else None
    parent=spawn.get('parent_thread_id') if isinstance(spawn,dict) else None
    reviewer=meta.get('thread_source')=='guardian_review' or sub=='review' or isinstance(sub,dict) and sub.get('other')=='guardian'
    threads[path]=meta['id'],parent if isinstance(parent,str) else None,reviewer
    return threads[path]

def codex(home,now,since=None):
    """since: when the oldest running Codex process started, None if there is none."""
    root=home/'.codex'/'sessions'
    if not root.is_dir(): return None
    paths=[]
    hints={}
    # Check today's and yesterday's shards plus still-open older threads identified
    # via the read-only thread catalog. Never follow arbitrary database paths.
    for delta in (0,86400):
        d=datetime.datetime.fromtimestamp(now-delta,datetime.timezone.utc)
        folder=root/d.strftime('%Y/%m/%d')
        paths.extend(folder.glob('*.jsonl'))
    try:
        import sqlite3
        dbfile=home/'.codex'/'state_5.sqlite'
        if dbfile.is_file():
            db=sqlite3.connect(dbfile.as_uri()+'?mode=ro',uri=True,timeout=0.1)
            try:
                for raw,update in db.execute("select rollout_path,updated_at from threads where archived=0 order by updated_at desc limit 40"):
                    if not raw: continue
                    path=Path(raw)
                    if path.suffix=='.jsonl' and path.resolve().is_relative_to(root.resolve()):
                        paths.append(path)
                        hints[path.resolve()]=int(update or 0)
            finally: db.close()
    except (OSError,sqlite3.Error,ValueError): pass
    recent={}
    listed=set()
    for path in set(paths):
        try:
            if path.is_symlink() or not path.resolve().is_relative_to(root.resolve()): continue
            path=path.resolve()
            listed.add(path)
            mt=max(path.stat().st_mtime,hints.get(path,0))
            if -10<=now-mt<=(WINDOW if since is None else QUIET) and not thread(path)[2]: recent[path]=mt
        except OSError: continue
    parents={thread(path)[0]:thread(path)[1] for path in recent}
    rank=['unknown','recent','likely']
    out={}
    fresh={}
    for path,mt in sorted(recent.items(),key=lambda item:-item[1])[:LIMIT]:
        try:
            stamp=(path.stat().st_size,path.stat().st_mtime_ns)
            state,latest=cache[path][1] if cache.get(path,(None,))[0]==stamp else turn(path)
            fresh[path]=(stamp,(state,latest))
            mt=latest or mt
            # A Codex that started after the last event can't be the one running this turn.
            quiet=state=='likely' and since is not None and since<=mt+60
            if state=='ended' or not -10<=now-mt<=(QUIET if quiet else WINDOW): continue
            # A subagent's work counts as its parent's, once.
            top=thread(path)[0]
            seen={top}
            while parents.get(top) and parents[top] not in seen:
                top=parents[top]
                seen.add(top)
            item=out.setdefault(top,dict(ref=ref(top),state=state,updated=0))
            item['state']=max(item['state'],state,key=rank.index)
            item['updated']=max(item['updated'],int(min(mt,now)*1000))
        except OSError: continue
    cache.clear()
    cache.update(fresh)
    for path in set(threads)-listed: del threads[path]
    return list(out.values())

def attempt(read,*args):
    # One provider's odd files must not stop the machine's readings.
    try: return read(*args)
    except Exception as e:
        print(f'{read.__name__} sessions unreadable ({type(e).__name__})',file=sys.stderr)
        return None

def observe():
    cpu,memory,processes,mounts=systems()
    before=cpu()
    time.sleep(.6)
    while True:
        t=time.monotonic()
        after=cpu()
        total,avail=memory()
        used=100*(1-(after[1]-before[1])/max(1,after[0]-before[0]))
        before=after
        procs={pid:(parent,name) for pid,parent,name in processes()}
        counts=collections.Counter(name for pid,(parent,name) in procs.items()
            if name in ('codex','claude','blender','godot','openclaw','agy','gemini','cursor-agent')
            and procs.get(parent,(None,''))[1]!=name)
        disks=[]
        for path,label in mounts():
            try:
                disk=shutil.disk_usage(path)
                disks.append(dict(name=label,total=disk.total,free=disk.free))
            except OSError: pass
        now=time.time()
        starts=[(born(pid) or (0,0))[1] for pid,(_,name) in procs.items() if name.startswith('codex')]
        agents={'claude':attempt(claude,HOME,procs,now),'codex':attempt(codex,HOME,now,min(starts,default=None))}
        yield dict(cores=os.cpu_count(),cpu=round(max(0,min(100,used)),1),mem_total=total,mem_used=total-avail,
                   disks=disks,counts=counts,agents=agents,captured_at=int(now*1000))
        time.sleep(max(.25,3-(time.monotonic()-t)))

def publish():
    import urllib.request, socket
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*args,**kwargs): return None
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect)
    config=(Path(os.environ['APPDATA']) if WIN else HOME/'.config')/'hub'/'node.json'
    for sample in observe():
        node=json.loads(config.read_bytes())
        sample.update(host=socket.gethostname(),os='windows' if WIN else 'linux',jobs=[])
        body=json.dumps(sample,separators=(',',':')).encode()
        if len(body)>32768: raise ValueError('Sample exceeds Hub limit')
        req=urllib.request.Request(node['server_url'].rstrip('/')+'/v1/machine-status',data=body,
            headers={'Authorization':'Bearer '+node['token'],'Content-Type':'application/json'})
        try:
            with opener.open(req,timeout=3) as resp:
                if not 200<=resp.status<300: raise OSError()
        except OSError: print('Status delivery failed',file=sys.stderr)

if __name__=='__main__':
    if sys.argv[1:]==['--publish']:
        while True:
            try: publish()
            except Exception as e:
                # Windows gives a failed task only so many restarts, so carry on here.
                print(f'Status reporting failed ({type(e).__name__})',file=sys.stderr)
                time.sleep(5)
    try:
        for sample in observe():
            print(json.dumps(sample,separators=(',',':')),flush=True)
            if '--stream' not in sys.argv: break
    except (BrokenPipeError,KeyboardInterrupt): pass
