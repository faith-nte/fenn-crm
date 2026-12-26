"""Root-installed systemd adapter for the verified release on Ubuntu-1.
Only the preparation step runs as the CRM user. No Docker socket in the app.
"""
import ast
import json
import os
from pathlib import Path
import subprocess
import sys
import time

RUNTIME = Path('/run/fenn-runtime')
CONFIG = RUNTIME/'settings.json'
PID = Path('/run/fenn-crm-container.pid')
ROOT = Path('/srv/fenn')
DATA = Path('/home/ubuntu/dead-end/.data')
PAGES = Path('/srv/fenn/landing-data')
IMAGE = 'node@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb'
DOCKER = '/usr/bin/docker'


def render(source):
    # Keep the trusted credential loader and delivery policy. Write a
    # private tmpfs handoff instead of starting a second Node process.
    tree = ast.parse(source)
    calls = [n for n in ast.walk(tree) if isinstance(n, ast.Expr)
             and isinstance(n.value, ast.Call) and ast.unparse(n.value.func) == 'os.execve']
    if len(calls) != 1 or ast.unparse(calls[0].value.args[-1]) != 'env':
        raise ValueError('Unexpected site launcher')
    calls[0].value = ast.parse('save_settings(env)', mode='eval').body
    return compile(ast.fix_missing_locations(tree), 'site-launcher', 'exec')


def save_settings(env):
    if env.get('CRM_DATA_DIR') != str(DATA) or env.get('CRM_BIND','127.0.0.1')!='127.0.0.1':
        raise ValueError('Unexpected launch environment')
    os.umask(0o077)
    CONFIG.unlink(missing_ok=True)
    with CONFIG.open('x') as out:
        json.dump({k:v for k,v in env.items() if k not in
                   ('PATH','HOME','PWD','USER','LOGNAME','SHELL','NODE_OPTIONS')},out)


def start(name):
    source = (ROOT/'current').resolve(strict=True)
    if source.parent != ROOT/'releases' or not (source/'server.mjs').is_file():
        raise ValueError('Invalid release')
    if not (PAGES/'routes.json').is_file():
        raise ValueError('Missing landing archive')
    args = [DOCKER,'run','--pull=never','--rm','--name',name,'--network=host',
            '--user=1000:1000','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges',
            '--pids-limit=96','--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m',
            '-v',f'{source}:{source}:ro','-w',str(source),'-v',f'{PAGES}:/pages:ro',
            '-e','FENN_LANDING_DATA=/pages']
    if name=='fenn-crm':
        if not (DATA/'crm.sqlite').is_file() or not CONFIG.is_file():
            raise ValueError('Missing application state')
        args += ['-v',f'{DATA}:{DATA}:rw','-v',f'{CONFIG}:/run/settings.json:ro',
                 '-v',f'{DATA.parent}/.env:/run/site.env:ro',IMAGE,'node','-e',
                 """const config=JSON.parse(require('node:fs').readFileSync('/run/settings.json'));
                 process.execve(process.execPath,[process.execPath,'--env-file=/run/site.env','server.mjs'],
                   {...process.env,...config,CRM_BIND:'127.0.0.1',FENN_LANDING_DATA:'/pages'});"""]
    else:
        for key in ('FENN_NATIVE_HOSTS','FENN_VERIFIED_TARGETS','FENN_REVIEWED_CLICKS'):
            if os.environ.get(key):
                args += ['-e',key+'='+os.environ[key]]
        args += [IMAGE,'node','landing.mjs']
    os.execve(DOCKER,args,{'PATH':'/usr/bin:/bin','HOME':'/root'})


def write_pid():
    for _ in range(60):
        result = subprocess.run([DOCKER,'inspect','-f','{{.State.Pid}}','fenn-crm'],
                                stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
        if result.returncode==0 and result.stdout.strip().isdigit() and int(result.stdout)>1:
            PID.unlink(missing_ok=True)
            with PID.open('x') as out:
                out.write(result.stdout.strip())
            PID.chmod(0o644)
            return
        time.sleep(.25)
    raise RuntimeError('Container did not start')


def prepare(path):
    # The site launcher accepts no arguments in service mode.
    previous = sys.argv
    try:
        sys.argv = [str(path)]
        exec(render(path.read_text()),dict(__name__='__main__',__file__=str(path),save_settings=save_settings))
    finally:
        sys.argv = previous


if __name__=='__main__':
    mode, = sys.argv[1:]
    if mode=='prepare' and os.getuid()==1000:
        prepare(Path('/opt/fenn-release/launch.py'))
    elif mode in ('fenn-crm','fenn-landing') and os.getuid()==0:
        start(mode)
    elif mode=='pid' and os.getuid()==0:
        write_pid()
    else:
        raise SystemExit(64)
