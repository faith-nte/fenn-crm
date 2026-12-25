"""Synthetic release policy tests. No SMTP connection or service access."""
import ast
import runpy
import sqlite3
import tempfile
from pathlib import Path
from unittest import TestCase, main

import guard


class DeliveryPolicy(TestCase):
    def test_render_and_guard_agree(self):
        render = runpy.run_path(str(Path(__file__).with_name('render-launcher.py')))['render']
        template = """import os
def start(env):
    os.chdir('old')
    os.execve(NODE, [NODE, '--env-file-if-exists=.env'], env)
"""
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp)
            config = data / 'config'
            config.touch()
            (data / 'crm.sqlite').touch()
            for manual in (False, True):
                options = {'manual_smtp': True} if manual else {}
                code = render(template, 'old', 'current', config, data, **options)
                line = next(line.strip() for line in code.splitlines() if 'env.update(' in line)
                env = dict.fromkeys(guard.GATES, '1')
                update = ast.parse(line).body[0].value
                env.update({arg.arg: ast.literal_eval(arg.value) for arg in update.keywords})
                guard.check_delivery(env, manual)
                for key in guard.GATES:
                    changed = {**env, key: '0' if env[key] == '1' else '1'}
                    with self.subTest(key=key, manual=manual), self.assertRaises(RuntimeError):
                        guard.check_delivery(changed, manual)
                with self.assertRaises(RuntimeError):
                    guard.check_delivery(env, not manual)

    def test_webcare_cannot_send_during_release(self):
        for manual in (False, True):
            env = dict(CRM_SMTP_ENABLED=str(int(manual)), CRM_SMTP_MANUAL=str(int(manual)),
                       CRM_WEBCARE_STAGE='1', CRM_WEBCARE_GHL_STOPPED='1')
            guard.check_delivery(env, manual)
            with self.assertRaises(RuntimeError):
                guard.check_delivery({**env, 'CRM_WEBCARE_EMAIL': '1'}, manual)

    def test_webcare_queue_before_and_after_migration(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        for table in guard.CORE + guard.QUEUES:
            db.execute(f'CREATE TABLE {table}(state TEXT)')
        db.execute('CREATE TABLE native_outbox(status TEXT)')
        before = guard.inspect_database(db)
        db.execute('CREATE TABLE webcare_cycles(state TEXT)')
        db.execute("INSERT INTO webcare_cycles VALUES ('scheduled')")
        self.assertEqual(before, guard.inspect_database(db))
        db.execute("UPDATE webcare_cycles SET state='sending'")
        with self.assertRaisesRegex(RuntimeError, 'in-flight mail'):
            guard.inspect_database(db)

    def test_invalid_policy(self):
        for value in (None, 'false', 'true', 0, 1):
            with self.assertRaises(RuntimeError):
                guard.check_delivery({}, value)

    def test_settings(self):
        guard.check_settings({'ready': False}, False)
        settings = dict(ready=True, manualReady=True, verified=True)
        guard.check_settings(settings, True)
        for key in settings:
            with self.assertRaises(RuntimeError):
                guard.check_settings({**settings, key: False}, True)
        with self.assertRaises(RuntimeError):
            guard.check_settings(settings, False)


if __name__ == '__main__':
    main()
