"""Provider state regression fixtures. Run with python -I test/observe_test.py."""
import contextlib, importlib.util, io, json, os, sqlite3, tempfile, unittest, datetime
from unittest import mock
from pathlib import Path
spec=importlib.util.spec_from_file_location('observe',Path(__file__).resolve().parents[1]/'scripts/machine-status/observe.py')
probe=importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)
class Signals(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home=Path(tmp.name)
        self.now=1800000000
        self.root=self.home/'.codex'
        self.old=self.root/'sessions'/'2024'/'05'/'01'/'test.jsonl'
        self.old.parent.mkdir(parents=True)
        db=sqlite3.connect(self.root/'state_5.sqlite')
        db.executescript("create table threads(rollout_path text, updated_at integer, archived integer)")
        for p in [self.old,self.home/'outside.jsonl']:
            db.execute("insert into threads values(?,?,0)",(str(p),self.now))
        db.commit()
        db.close()
    def event(self,typ,offset=0):
        return json.dumps(dict(timestamp=datetime.datetime.fromtimestamp(self.now+offset,datetime.timezone.utc).isoformat(),type='event_msg',payload={'type':typ,'message':'secret'}))+'\n'
    def record(self,name='1',**fields):
        sessions=self.home/'.claude'/'sessions'
        sessions.mkdir(parents=True,exist_ok=True)
        path=sessions/f'{name}.json'
        path.write_text(json.dumps(dict(dict(pid=21,sessionId='s'+name,status='busy'),**fields)))
        os.utime(path,(self.now,self.now))
        return path
    def claude(self,name,start=None,win=False):
        with mock.patch.object(probe,'born',lambda pid:start),mock.patch.object(probe,'WIN',win):
            return probe.claude(self.home,{21:(0,name)},self.now)
    def test_claude_under_a_version_name(self):
        self.record()
        self.assertEqual([s['state'] for s in self.claude('2.1.356')],['working'])
        self.assertEqual(self.claude('postgres'),[])
        self.record(procStart='what is this')
        self.assertEqual(len(self.claude('2.1.356',(700,self.now-50))),1)
        self.assertEqual(self.claude('postgres',(700,self.now-50)),[])
    def test_claude_pid_now_belongs_to_another_process(self):
        self.record(procStart='700')
        self.assertEqual(len(self.claude('anything',(700,self.now-50))),1)
        self.assertEqual(self.claude('claude',(701,self.now-50)),[])
        # Windows: the file time loses its last digits; other formats fall back to the creation time and the name.
        filetime=133700000000000123
        self.record(procStart=filetime+77)
        self.assertEqual(len(self.claude('anything',(filetime,self.now-50),win=True)),1)
        self.record(procStart='5')
        self.assertEqual(len(self.claude('claude',(filetime,self.now-50),win=True)),1)
        self.assertEqual(self.claude('claude',(filetime,self.now+500),win=True),[])
    @unittest.skipUnless(Path('/proc/self/stat').exists(),'needs /proc')
    def test_process_start(self):
        ticks,seconds=probe.born(os.getpid())
        self.assertGreater(ticks,0)
        self.assertLess(abs(probe.time.time()-seconds),600)
        self.assertIsNone(probe.born(2**22+1))
    def test_claude_odd_records(self):
        for n,text in enumerate(['[]','{"pid":Infinity,"sessionId":"a"}','{"pid":21}','['*50000,'{"pid":[],"sessionId":1}','\x00']):
            self.record(str(n)).write_text(text)
        self.record('9',status=['x'])
        self.assertEqual(self.claude('claude'),[])
    def test_claude_origin_and_cap(self):
        self.record('1',entrypoint='claude-desktop')
        self.record('2',entrypoint='/home/me/private')
        self.assertEqual(sorted(s['origin'] for s in self.claude('claude')),['claude-desktop','other'])
        for n in range(60):
            path=self.record(str(n))
            os.utime(path,(self.now-n,self.now-n))
        found=self.claude('claude')
        self.assertEqual([s['ref'] for s in found],[probe.ref(f's{n}') for n in range(48)])
    def thread(self,tid,text=None,**meta):
        path=self.old.parent/f'rollout-2024-05-01T00-00-00-{tid}.jsonl'
        path.write_text(json.dumps(dict(timestamp='x',type='session_meta',payload=dict(id=tid,**meta)))+'\n'+(text or self.event('task_started')))
        os.utime(path,(self.now,self.now))
        db=sqlite3.connect(self.root/'state_5.sqlite')
        db.execute("insert into threads values(?,?,0)",(str(path),self.now))
        db.commit()
        db.close()
        return path
    def child(self,tid,parent,text=None):
        return self.thread(tid,text,thread_source='subagent',source={'subagent':{'thread_spawn':{'parent_thread_id':parent}}})
    def test_codex_ref_is_the_thread_id(self):
        self.thread('main-thread')
        self.assertEqual([s['ref'] for s in probe.codex(self.home,self.now)],[probe.ref('main-thread')])
        # Before the first line is there, the id comes from the file name.
        tid='01a00000-79b3-7616-a803-9b1b3b060ff5'
        path=self.thread(tid)
        path.write_text('{"timest')
        os.utime(path,(self.now,self.now))
        self.assertIn(probe.ref(tid),[s['ref'] for s in probe.codex(self.home,self.now)])
    def test_codex_skips_reviewers(self):
        self.thread('a',thread_source='guardian_review',source={'subagent':{'other':'guardian'}})
        self.thread('b',source={'subagent':'review'})
        self.assertEqual(probe.codex(self.home,self.now),[])
    def test_codex_folds_subagents(self):
        self.thread('main',self.event('task_started')+self.event('token_count'))
        self.child('kid1','main')
        self.child('kid2','main')
        self.child('grandkid','kid1')
        self.child('orphan1','gone')
        self.child('orphan2','gone')
        self.child('loop1','loop2')
        self.child('loop2','loop1',self.event('task_complete'))
        found=probe.codex(self.home,self.now)
        self.assertEqual({s['ref'] for s in found},{probe.ref(t) for t in ['main','gone','loop2']})
        self.assertEqual(len(found),3)
        # The parent's own turn ended, a subagent still works: one working session.
        self.thread('main',self.event('task_complete'))
        self.assertIn((probe.ref('main'),'likely'),[(s['ref'],s['state']) for s in probe.codex(self.home,self.now)])
    def test_codex_long_silent_turn(self):
        self.thread('main',self.event('task_started',-1800))
        count=lambda since=None,later=0:len(probe.codex(self.home,self.now+later,since))
        self.assertEqual(count(),0)
        self.assertEqual(count(self.now-7200),1)
        self.assertEqual(count(self.now-600),0) # this Codex started after the turn went quiet
        self.assertEqual(count(self.now-7200,2400),0)
        self.thread('main',self.event('task_started',-1800)+self.event('task_complete',-1700))
        self.assertEqual(count(self.now-7200),0)
    def test_codex_turn_longer_than_the_tail(self):
        filler=json.dumps(dict(type='response_item',payload='x'*1000))+'\n'
        with mock.patch.object(probe,'MAX_BYTES',64000):
            self.thread('main',self.event('task_started')+filler*100+self.event('token_count'))
            self.assertEqual([s['state'] for s in probe.codex(self.home,self.now)],['likely'])
            self.thread('main',self.event('task_started')+filler*20+self.event('token_count'))
            self.assertEqual([s['state'] for s in probe.codex(self.home,self.now)],['likely'])
            self.thread('main',filler*100+self.event('task_complete')+filler*20)
            self.assertEqual(probe.codex(self.home,self.now),[])
    def test_unreadable_provider_is_null(self):
        def claude(): raise RuntimeError('secret')
        with contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertIsNone(probe.attempt(claude))
        self.assertNotIn('secret',err.getvalue())
    def test_open_file_with_frozen_mtime(self):
        self.old.write_text(self.event('task_started'))
        (self.home/'outside.jsonl').write_text(self.event('task_started'))
        for kind in ['task_started','task_complete','turn_started','turn_aborted']:
            with self.old.open('a') as f:f.write(self.event(kind))
            os.utime(self.old,(self.now-7200,self.now-7200))
            found=probe.codex(self.home,self.now)
            self.assertEqual([s['state'] for s in found],['likely'] if kind.endswith('started') else [])
            self.assertNotIn('secret',str(found))
    def test_stale_event_in_recent_catalog(self):
        self.old.write_text(self.event('task_started',-900))
        os.utime(self.old,(self.now,self.now))
        self.assertEqual(probe.codex(self.home,self.now),[])
    def test_incomplete_and_uncertain(self):
        self.old.write_text(self.event('token_count')+'{"broken":')
        os.utime(self.old,(self.now,self.now))
        self.assertEqual(probe.codex(self.home,self.now)[0]['state'],'recent')
    def test_claude_requires_live_process_and_deduplicates(self):
        self.assertIsNone(probe.claude(self.home,{},self.now))
        sessions=self.home/'.claude'/'sessions'
        sessions.mkdir(parents=True)
        for n in [1,2]:
            (sessions/f'{n}.json').write_text(json.dumps(dict(pid=21,sessionId='secret',status='idle')))
        self.assertEqual(probe.claude(self.home,{},self.now),[])
        found=probe.claude(self.home,{21:(0,'claude')},self.now)
        self.assertEqual([s['state'] for s in found],['idle'])
        self.assertNotIn('secret',str(found))
if __name__=="__main__":unittest.main()
