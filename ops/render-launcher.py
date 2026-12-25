"""Create a release-aware copy of the site's trusted Python launcher."""
from pathlib import Path
import ast
import sys

def render(template, old, current, env, data, *, manual_smtp=False):
    if type(manual_smtp) is not bool:
        raise ValueError('Invalid SMTP policy')
    flag_value = '1' if manual_smtp else '0'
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
                            f', CRM_SMTP_ENABLED="{flag_value}", CRM_SMTP_MANUAL="{flag_value}", CRM_SMTP_TEST="0", '
                            'CRM_BILLING_EMAIL="0", CRM_AUTOMATION_EMAIL="0", CRM_NOTIFICATION_EMAIL="0", '
                            'CRM_NOTIFICATION_SMS="0", CRM_CAMPAIGN_EMAIL="0", CRM_MARKETING_TEST_EMAIL="0", CRM_WEBCARE_EMAIL="0")\n    os.execve(')
    ast.parse(result)
    return result

if __name__ == '__main__':
    args = sys.argv[1:]
    manual = len(args) == 7 and args[0] == '--manual-smtp'
    src, old, current, env, data, dst = map(Path, args[1:] if manual else args)
    result = render(src.read_text(), old, current, env.resolve(strict=True), data, manual_smtp=manual)
    with dst.open('x') as fp:
        fp.write(result)
