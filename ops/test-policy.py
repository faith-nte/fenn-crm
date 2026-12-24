"""Synthetic release policy tests. No SMTP connection or service access."""
import ast
import runpy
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
