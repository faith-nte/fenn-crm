#!/usr/bin/python3 -I
"""Fixed service-user checks. Install outside the checkout with root ownership."""
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

ROOT = Path('/srv/fenn')
CONFIG = Path('/opt/fenn-release/site.json')
GATES = ('CRM_SMTP_ENABLED', 'CRM_SMTP_MANUAL', 'CRM_SMTP_TEST', 'CRM_AUTOMATION_EMAIL',
         'CRM_NOTIFICATION_EMAIL', 'CRM_NOTIFICATION_SMS', 'CRM_BILLING_EMAIL',
         'CRM_CAMPAIGN_EMAIL', 'CRM_MARKETING_TEST_EMAIL', 'CRM_WEBCARE_EMAIL')
QUEUES = ('crm_automation_jobs', 'billing_notice_jobs', 'notification_jobs',
          'smtp_delivery', 'gmail_delivery')
CORE = ('contacts', 'conversations', 'conversation_messages', 'marketing_templates',
        'native_workflows', 'payment_subscriptions', 'contact_preferences', 'smtp_config')


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def inspect_database(db):
    require(db.execute('PRAGMA integrity_check').fetchone() == ('ok',), 'integrity')
    require(not db.execute('PRAGMA foreign_key_check').fetchone(), 'references')
    queues = QUEUES
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='webcare_cycles'").fetchone():
        queues += ('webcare_cycles',)
    for table in queues:
        require(not db.execute(f"SELECT 1 FROM {table} WHERE state IN ('sending','reserved','processing') LIMIT 1").fetchone(), 'in-flight mail')
    require(not db.execute("SELECT 1 FROM native_outbox WHERE status='processing' LIMIT 1").fetchone(), 'active event')
    return {table: db.execute(f'SELECT count(*) FROM {table}').fetchone()[0] for table in CORE}


def snapshot(source, directory):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(directory.stat().st_mode & 0o077 == 0, 'backup mode')
    require(shutil.disk_usage(directory).free > source.stat().st_size * 4 + 268435456, 'free space')
    folder = Path(tempfile.mkdtemp(prefix='release-', dir=directory))
    target = folder / 'crm.sqlite'
    with sqlite3.connect(source.as_uri()+'?mode=ro', uri=True) as live, sqlite3.connect(target) as copy:
        live.backup(copy, pages=128, sleep=0.05)
        expected = inspect_database(copy)
    with sqlite3.connect(target.as_uri()+'?mode=ro', uri=True) as check:
        require(inspect_database(check) == expected, 'backup mismatch')
    with target.open('rb') as handle:
        checksum = hashlib.file_digest(handle, 'sha256').hexdigest()
        os.fsync(handle.fileno())
    (folder / 'SHA256SUMS').write_text(checksum + '  crm.sqlite\n')
    return expected


def request(port, path, credential=None):
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
    try:
        headers = {} if credential is None else {'Authorization':'Basic '+credential}
        conn.request('GET', path, headers=headers)
        result = conn.getresponse()
        return result.status, result.read(65536)
    finally:
        conn.close()


WORKFLOW_SENDER = 'info@fenn.digital'


def check_delivery(env, manual_smtp, workflow_email=False):
    require(type(manual_smtp) is bool, 'invalid SMTP policy')
    require(type(workflow_email) is bool, 'invalid workflow policy')
    if workflow_email:
        require(manual_smtp and env.get('CRM_AUTOMATION_MAILBOX') == WORKFLOW_SENDER,
                'workflow sender mismatch')
    for key in GATES:
        expected = '1' if manual_smtp and key in ('CRM_SMTP_ENABLED', 'CRM_SMTP_MANUAL') else '0'
        if workflow_email and key in ('CRM_AUTOMATION_EMAIL', 'CRM_CAMPAIGN_EMAIL'):
            expected = '1'
        require(env.get(key, '0') == expected, 'delivery policy mismatch')


def check_settings(settings, manual_smtp, workflow_email=False):
    if workflow_email:
        require(manual_smtp and settings.get('sender') == WORKFLOW_SENDER, 'unapproved SMTP sender')
    require(settings.get('ready') is manual_smtp, 'owner settings')
    if manual_smtp:
        require(settings.get('manualReady') is True and settings.get('verified') is True,
                'manual SMTP unavailable')


def check_process(pid, expected, data, port, legacy=None, *, manual_smtp=False, workflow_email=False):
    proc = Path('/proc') / str(pid)
    actual = (proc / 'cwd').resolve(strict=True)
    require(actual == expected or actual == legacy, 'wrong working directory')
    require(any(p.resolve() == data/'crm.sqlite' for p in (proc / 'fd').iterdir()), 'wrong database')
    env = dict(item.split('=', 1) for item in (proc/'environ').read_text().split('\0') if '=' in item)
    check_delivery(env, manual_smtp, workflow_email)
    require(env.get('CRM_ACCESS_LOGIN') == '1', 'owner access')
    status, body = request(port, '/health')
    require(status == 200 and json.loads(body).get('ok') is True, 'health')
    path = '/admin/api/developer/email'
    require(request(port, path)[0] == 401, 'owner authentication')
    password = (data/'admin-password').read_text().strip()
    credential = base64.b64encode(('admin:'+password).encode()).decode()
    status, body = request(port, path, credential)
    require(status == 200, 'owner settings')
    check_settings(json.loads(body), manual_smtp, workflow_email)
    return actual


def main(action):
    os.umask(0o077)
    cfg = json.loads(CONFIG.read_text())
    data = Path(cfg['data']).resolve(strict=True)
    release = (ROOT/'current').resolve(strict=True)
    require(release.parent == ROOT/'releases', 'release directory')
    prior = Path(cfg['original']) if release.name == cfg['baseline'] else None
    deadline = time.monotonic() + 60
    while True:
        try:
            pid = int(subprocess.check_output(['/usr/bin/systemctl','show','fenn-crm.service','-p','MainPID','--value']))
            require(pid > 1, 'no PID')
            if cfg.get('container') is True:
                marker = Path('/run/fenn-crm-container.pid')
                require(marker.stat().st_uid == 0 and not marker.stat().st_mode & 0o022, 'unsafe pid file')
                pid = int(marker.read_text().strip())
                require(pid > 1, 'no container PID')
            actual = check_process(pid, release, data, cfg['port'], prior if action == 'preflight' else None,
                                   manual_smtp=cfg.get('manual_smtp', False),
                                   workflow_email=cfg.get('workflow_email', False))
            if actual != prior:
                require((actual/'server.mjs').is_file(), 'missing entry point')
            break
        except (OSError, ValueError, RuntimeError, http.client.HTTPException):
            if action != 'verify' or time.monotonic() >= deadline:
                raise
            time.sleep(2)
    if action == 'preflight':
        counts = snapshot(data/'crm.sqlite', Path(cfg['backups']))
        (data/'.release-counts').write_text(json.dumps(counts))
    else:
        with sqlite3.connect((data/'crm.sqlite').as_uri()+'?mode=ro', uri=True) as db:
            counts = inspect_database(db)
        for table, old in json.loads((data/'.release-counts').read_text()).items():
            require(counts[table] >= old, 'record loss')


if __name__ == '__main__':
    try:
        require(sys.argv[1:] in (['preflight'], ['verify']), 'invalid action')
        main(sys.argv[1])
    except Exception as error:
        print('Release guard failed:', str(error) if type(error) is RuntimeError else type(error).__name__, file=sys.stderr)
        sys.exit(1)
