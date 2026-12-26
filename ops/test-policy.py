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

    def test_explicit_workflow_policy(self):
        module = runpy.run_path(str(Path(__file__).with_name('render-launcher.py')))
        template = "import os\ndef start(env):\n    os.chdir('old')\n    os.execve(NODE,[NODE,'--env-file-if-exists=.env'],env)\n"
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp)
            config = data / 'config'
            config.touch()
            (data / 'crm.sqlite').touch()
            args = template, 'old', 'current', config, data
            upgrade = module['with_workflow_email']
            with self.assertRaises(ValueError):
                upgrade(module['render'](*args))
            staged = upgrade(module['render'](*args, manual_smtp=True))
            with self.assertRaises(ValueError):
                upgrade(staged)
            update = next(n for n in ast.walk(ast.parse(staged)) if isinstance(n, ast.Call)
                          and getattr(n.func, 'attr', '') == 'update')
            env = {k.arg: ast.literal_eval(k.value) for k in update.keywords}
            guard.check_delivery(env, True, True)
            for key in guard.GATES + ('CRM_AUTOMATION_MAILBOX',):
                with self.subTest(key=key), self.assertRaises(RuntimeError):
                    guard.check_delivery({**env, key: '0' if env[key] == '1' else '1'}, True, True)
            for manual, live in [(True, False), (False, True), (True, 'true')]:
                with self.assertRaises(RuntimeError):
                    guard.check_delivery(env, manual, live)
            settings = dict(ready=True, manualReady=True, verified=True, sender='info@fenn.digital')
            guard.check_settings(settings, True, True)
            with self.assertRaises(RuntimeError):
                guard.check_settings({**settings, 'sender': 'other@example.invalid'}, True, True)

    def test_container_handoff_preserves_site_launcher_arguments(self):
        import sys
        from unittest.mock import patch
        prepare = runpy.run_path(str(Path(__file__).with_name('docker-host.py')))['prepare']
        source = """import os, sys
if __name__ == '__main__':
    if sys.argv[1:]: sys.exit(2)
    env = {'synthetic': 'true'}
    os.execve(NODE, [NODE, 'server.mjs'], env)
"""
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/'launch.py'
            path.write_text(source)
            received = []
            with patch.dict(prepare.__globals__, save_settings=received.append), patch.object(sys, 'argv', ['adapter', 'prepare']):
                prepare(path)
                self.assertEqual(sys.argv,['adapter', 'prepare'])
                self.assertEqual(received,[{'synthetic':'true'}])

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
