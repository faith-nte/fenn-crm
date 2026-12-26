"""Create a release-aware copy of the site's trusted Python launcher."""
from pathlib import Path
import ast
import sys

def with_workflow_email(source):
    """Stage an approved launcher upgrade. Reject unknown or already live layouts."""
    lines = source.splitlines(keepends=True)
    positions = [i for i, line in enumerate(lines) if 'env.update(CRM_DATA_DIR=' in line]
    if len(positions) != 1:
        raise ValueError('Unrecognised launcher')
    index = positions[0]
    line = lines[index]
    if 'CRM_SMTP_ENABLED="1", CRM_SMTP_MANUAL="1"' not in line or 'CRM_AUTOMATION_MAILBOX=' in line:
        raise ValueError('Expected the verified manual SMTP policy')
    for key in ('CRM_AUTOMATION_EMAIL', 'CRM_CAMPAIGN_EMAIL'):
        if line.count(key + '="0"') != 1:
            raise ValueError('Unexpected workflow policy')
        line = line.replace(key + '="0"', key + '="1"')
    lines[index] = line.replace('CRM_AUTOMATION_EMAIL="1"',
                                'CRM_AUTOMATION_EMAIL="1", CRM_AUTOMATION_MAILBOX="info@fenn.digital"')
    result = ''.join(lines)
    ast.parse(result)
    return result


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
    if len(args) == 3 and args[0] == '--stage-workflow-email':
        src, dst = map(Path, args[1:])
        result = with_workflow_email(src.read_text())
        with dst.open('x') as fp:
            fp.write(result)
        sys.exit(0)
    manual = len(args) == 7 and args[0] == '--manual-smtp'
    src, old, current, env, data, dst = map(Path, args[1:] if manual else args)
    result = render(src.read_text(), old, current, env.resolve(strict=True), data, manual_smtp=manual)
    with dst.open('x') as fp:
        fp.write(result)
