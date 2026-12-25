"""Exercise the release guards using disposable data, loopback and the production Node version."""
from pathlib import Path
import os, socket, sqlite3, time, subprocess, shutil, tempfile, sys, runpy
import guard

root = Path(__file__).resolve().parents[1]
render = runpy.run_path(str(root/'ops/render-launcher.py'))['render']
subprocess.run([sys.executable, str(root/'ops/test-policy.py')], check=True)
with tempfile.TemporaryDirectory() as directory:
    d = Path(directory)
    data = d/'data'
    data.mkdir()
    sqlite3.connect(data/'crm.sqlite').close()
    config = d/'config'
    config.write_text('CRM_SMTP_ENABLED=1\n')
    with socket.socket() as sk:
        sk.bind(('127.0.0.1',0))
        port=sk.getsockname()[1]
    prev, new, link = d/'prior', d/'candidate', d/'current'
    for src, dst in [(Path(os.environ.get('FENN_OLD_RELEASE',root)),prev),(root,new)]:
        dst.mkdir()
        for path in src.glob('*.mjs'):
            shutil.copy(path, dst)
        (dst/'node_modules').symlink_to(root/'node_modules')
    src = f"""import os
if __name__ == '__main__':
    NODE={shutil.which('node')!r}
    env=os.environ.copy()
    os.chdir({str(prev)!r})
    os.execve(NODE,[NODE,'--env-file-if-exists=.env','server.mjs'],env)
"""
    launcher = d/'launch.py'
    launcher.write_text(render(src, prev, link, config, data))
    for index, path in enumerate((prev,new,new,prev)):
        link.unlink(missing_ok=True)
        link.symlink_to(path)
        proc = subprocess.Popen([sys.executable,str(launcher)],cwd=d,env=dict(
            CRM_DEMO='1',CRM_URL='https://work.fenn.digital',CRM_PORT=str(port),CRM_ACCESS_LOGIN='1'))
        try:
            for _ in range(100):
                if proc.poll() is not None: raise RuntimeError('start failed')
                try:
                    if guard.request(port,'/health')[0] == 200: break
                except OSError: time.sleep(.05)
            guard.check_process(proc.pid,path,data,port)
            try: guard.check_process(proc.pid,d,data,port)
            except RuntimeError: pass
            else: raise RuntimeError('accepted wrong release')
            with sqlite3.connect(data/'crm.sqlite') as db:
                if not index: db.execute("INSERT INTO contacts(id,name,email,phone,tags) VALUES('qa','Synthetic','qa@example.invalid','','[]')")
                assert db.execute("SELECT count(*) FROM contacts WHERE id='qa'").fetchone()==(1,)
            counts=guard.snapshot(data/'crm.sqlite',d/'snapshots')
            assert counts['contacts']==1
        finally:
            proc.terminate()
            proc.wait(timeout=10)
    print('Isolated startup, upgrade, repeated migration, rollback, guard and snapshot checks passed.')
