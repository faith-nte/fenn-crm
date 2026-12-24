"""Create a release-aware copy of the site's trusted Python launcher."""
from pathlib import Path
import ast
import sys

def render(template, old, current, env, data):
    anchor = 'os.chdir(' + repr(str(old)) + ')'
    flag = '--env-file-if-exists=.env'
    if template.count(anchor) != 1 or template.count(flag) != 1:
        raise ValueError('Launcher layout has changed')
    if "'" in str(env) or not env.is_file() or not (data/'crm.sqlite').is_file():
        raise ValueError('External state unavailable')
    guard = ('if not os.path.isfile(' + repr(str(data/'crm.sqlite')) + '): raise SystemExit(78)\n'
             '    os.chdir(' + repr(str(current)) + ')')
    result = template.replace(anchor, guard).replace(flag, '--env-file='+str(env))
    if result.count('os.execve(') != 1:
        raise ValueError('Unrecognised execution path')
    result = result.replace('os.execve(', 'env.update(CRM_DATA_DIR=' + repr(str(data)) +
                            ', CRM_SMTP_ENABLED="0", CRM_SMTP_MANUAL="0", CRM_SMTP_TEST="0", '
                            'CRM_BILLING_EMAIL="0", CRM_AUTOMATION_EMAIL="0", CRM_NOTIFICATION_EMAIL="0", '
                            'CRM_NOTIFICATION_SMS="0", CRM_CAMPAIGN_EMAIL="0", CRM_MARKETING_TEST_EMAIL="0")\n    os.execve(')
    ast.parse(result)
    return result

if __name__ == '__main__':
    src, old, current, env, data, dst = map(Path, sys.argv[1:])
    result = render(src.read_text(), old, current, env.resolve(strict=True), data)
    with dst.open('x') as fp:
        fp.write(result)
