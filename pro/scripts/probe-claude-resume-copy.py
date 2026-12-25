#!/usr/bin/env python3
"""
Does `claude --resume <id>` reopen a
conversation whose transcript was COPIED from another folder (or another
machine) into the slug of the folder it now runs in?

Session handover (server -> laptop and back) moves a session's Claude
conversation by copying `<config>/projects/<slug(A)>/<id>.jsonl` into
`<config'>/projects/<slug(B)>/<id>.jsonl` with every line's `cwd` rewritten to
B. This probe checks the CLI side of that contract without a login and
without a prompt - nothing is ever sent to an API:

- a scratch CLAUDE_CONFIG_DIR (never the user's ~/.claude), onboarding marked
  done and both folders trusted in its `.claude.json`;
- a SYNTHETIC transcript (a user turn and an assistant reply carrying a
  unique word) written as Claude Code writes them, or `--transcript <jsonl>`
  for a real one;
- ANTHROPIC_BASE_URL points at a closed port and nonessential traffic is
  off, so nothing leaves the machine whatever the CLI tries at startup.

Scenarios (each a fresh `claude --resume <id>` under a pty, 120x40):

  control     the transcript in slug(A), resumed in A          -> shown
  copied      copied into slug(B) with cwd rewritten, run in B -> shown?
  absent      run in a folder C with no copy                   -> refused?
  other-cfg   copied into a SECOND config dir (another home /
              user / machine) under slug(B'), run in B'         -> shown?
  raw-cwd     copied into slug(D) with the cwd NOT rewritten,
              run in D (is the rewrite load-bearing?)          -> informative

    python3 scripts/probe-claude-resume-copy.py [--claude <binary>] [--transcript <jsonl>] [workdir]

Each run is ended the way the other probes end theirs - Ctrl+C twice, then
SIGTERM - never SIGKILL (a killed fullscreen launch strikes the config dir it
ran under; here that is the scratch one anyway).
"""
import argparse, json, os, pty, re, select, shutil, signal, struct, sys, termios, fcntl, time, uuid

ap = argparse.ArgumentParser()
ap.add_argument('workdir', nargs='?', default=os.path.join(os.environ.get('TMPDIR', '/tmp'), 'double0-resume-probe'))
ap.add_argument('--claude', default=shutil.which('claude') or 'claude')
ap.add_argument('--transcript', default=None, help='a real transcript to copy instead of the synthetic one')
ap.add_argument('--mark', default=None, help='a word the copied transcript shows (default: an earlier run of this probe\'s marker)')
args = ap.parse_args()

WORK = os.path.abspath(args.workdir)
shutil.rmtree(WORK, ignore_errors=True)
os.makedirs(WORK)
MARK = 'acmehandover' + uuid.uuid4().hex[:6]
if args.transcript:
    # A transcript from elsewhere (another machine's run of this probe): the
    # word to look for is the one it carries.
    found = re.search(r'acmehandover[0-9a-f]{6}', open(args.transcript).read())
    MARK = args.mark or (found.group(0) if found else MARK)


def slug(cwd):
    # The slug agent-resume.ts › claudeProjectSlug computes; the probe checks it
    # against the folder the CLI itself would look in (see `which_slug`).
    return re.sub(r'[/._]', '-', cwd)


def synthetic_transcript(cwd, session_id):
    now = time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime())
    u1, a1 = str(uuid.uuid4()), str(uuid.uuid4())
    common = {'isSidechain': False, 'userType': 'external', 'cwd': cwd, 'sessionId': session_id,
              'version': '2.1.0', 'gitBranch': 'emma/login-fix'}
    return [
        dict(common, parentUuid=None, type='user', uuid=u1, timestamp=now,
             message={'role': 'user', 'content': f'Remember the word {MARK} and fix the login bug in production-pipeline'}),
        dict(common, parentUuid=u1, type='assistant', uuid=a1, timestamp=now, requestId='req_probe',
             message={'id': 'msg_probe', 'type': 'message', 'role': 'assistant', 'model': 'claude-sonnet-4-5',
                      'content': [{'type': 'text', 'text': f'Noted: {MARK}. The login bug is in auth.ts.'}],
                      'stop_reason': 'end_turn', 'stop_sequence': None,
                      'usage': {'input_tokens': 10, 'output_tokens': 10}}),
    ]


def rewrite_cwd(lines, cwd):
    """Every line's top-level `cwd` becomes the target folder; nothing else moves."""
    out = []
    for line in lines:
        if isinstance(line, dict) and 'cwd' in line:
            line = dict(line, cwd=cwd)
        out.append(line)
    return out


def write_jsonl(path, lines):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        for line in lines:
            f.write(json.dumps(line) + '\n')


def config_dir(name, folders):
    cfg = os.path.join(WORK, name)
    os.makedirs(cfg)
    state = {'hasCompletedOnboarding': True, 'theme': 'dark', 'numStartups': 5,
             'projects': {f: {'hasTrustDialogAccepted': True, 'allowedTools': []} for f in folders}}
    json.dump(state, open(os.path.join(cfg, '.claude.json'), 'w'))
    return cfg


ANSI = re.compile(rb'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]')


def run_resume(cfg, cwd, session_id, label, secs=12):
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(('CLAUDE', 'DOUBLE0_', 'ANTHROPIC'))}
    env.update(TERM='xterm-256color', COLORTERM='truecolor', CLAUDE_CONFIG_DIR=cfg,
               ANTHROPIC_BASE_URL='http://127.0.0.1:9', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1',
               DISABLE_AUTOUPDATER='1')
    raw_path = os.path.join(WORK, f'{label}.raw')
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        os.execve(args.claude, [args.claude, '--resume', session_id], env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
    buf = bytearray()

    def pump(t):
        end = time.time() + t
        while time.time() < end:
            r, _, _ = select.select([fd], [], [], 0.1)
            if not r:
                continue
            try:
                b = os.read(fd, 65536)
            except OSError:
                return False
            if not b:
                return False
            buf.extend(b)
            # Answer the terminal queries a real xterm would (DA1, cursor position,
            # OSC 11 background) so the TUI does not wait on them.
            if b'\x1b[c' in b or b'\x1b[0c' in b:
                os.write(fd, b'\x1b[?62;22c')
            if b'\x1b[6n' in b:
                os.write(fd, b'\x1b[1;1R')
            if b'\x1b]11;?' in b:
                os.write(fd, b'\x1b]11;rgb:0000/0000/0000\x1b\\')
        return True

    alive = pump(secs)
    # End it: Ctrl+C twice (Claude Code's exit), then SIGTERM. Never SIGKILL.
    for _ in range(2):
        if not alive:
            break
        try:
            os.write(fd, b'\x03')
        except OSError:
            break
        alive = pump(1.0)
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    pump(1.5)
    try:
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass
    open(raw_path, 'wb').write(bytes(buf))
    text = ANSI.sub(b'', bytes(buf)).decode('utf8', 'replace')
    shown = MARK in text.replace('\r', '').replace('\n', '')
    refused = bool(re.search(r'No conversation found|not found|Could not find', text, re.I))
    return shown, refused, text


def which_slug(cfg):
    projects = os.path.join(cfg, 'projects')
    return sorted(os.listdir(projects)) if os.path.isdir(projects) else []


A = os.path.realpath(os.path.join(WORK, 'machine-a', 'home', 'emmaw', 'acme'))
B = os.path.realpath(os.path.join(WORK, 'machine-a', 'home', 'emmaw', '.worktree', 'acme_fix'))
C = os.path.realpath(os.path.join(WORK, 'machine-a', 'elsewhere'))
D = os.path.realpath(os.path.join(WORK, 'machine-a', 'raw'))
B2 = os.path.realpath(os.path.join(WORK, 'machine-b', 'srv', 'jamesc', 'production-pipeline'))
for d in (A, B, C, D, B2):
    os.makedirs(d)

cfg = config_dir('config-a', [A, B, C, D])
cfg2 = config_dir('config-b', [B2])
sid = str(uuid.uuid4())

if args.transcript:
    src_lines = [json.loads(l) for l in open(args.transcript) if l.strip()]
    sid = next((l.get('sessionId') for l in src_lines if isinstance(l, dict) and l.get('sessionId')), sid)
    src_lines = rewrite_cwd(src_lines, A)
else:
    src_lines = synthetic_transcript(A, sid)

write_jsonl(os.path.join(cfg, 'projects', slug(A), f'{sid}.jsonl'), src_lines)

results = {}
print(f'claude: {args.claude}\nsession: {sid}\nmarker: {MARK}\nwork: {WORK}', flush=True)
try:
    ver = os.popen(f"'{args.claude}' --version 2>/dev/null").read().strip()
except Exception:
    ver = '?'
print(f'version: {ver}', flush=True)

shown, refused, _ = run_resume(cfg, A, sid, 'control')
results['control'] = shown
print(f'control   (slug(A), run in A):           shown={shown} refused={refused}', flush=True)

write_jsonl(os.path.join(cfg, 'projects', slug(B), f'{sid}.jsonl'), rewrite_cwd(src_lines, B))
os.remove(os.path.join(cfg, 'projects', slug(A), f'{sid}.jsonl'))
shown, refused, _ = run_resume(cfg, B, sid, 'copied')
results['copied'] = shown
print(f'copied    (slug(B), cwd->B, run in B):   shown={shown} refused={refused}', flush=True)

shown, refused, _ = run_resume(cfg, C, sid, 'absent')
results['absent-refused'] = (not shown)
print(f'absent    (no copy in slug(C), run in C): shown={shown} refused={refused}', flush=True)

write_jsonl(os.path.join(cfg2, 'projects', slug(B2), f'{sid}.jsonl'), rewrite_cwd(src_lines, B2))
shown, refused, _ = run_resume(cfg2, B2, sid, 'other-cfg')
results['other-cfg'] = shown
print(f'other-cfg (config B, slug(B2), run in B2): shown={shown} refused={refused}', flush=True)

write_jsonl(os.path.join(cfg, 'projects', slug(D), f'{sid}.jsonl'), src_lines)
shown, refused, _ = run_resume(cfg, D, sid, 'raw-cwd')
results['raw-cwd'] = shown
print(f'raw-cwd   (slug(D), cwd still A, run in D): shown={shown} refused={refused}', flush=True)

print('project folders the CLI left in config A:', which_slug(cfg), flush=True)
print('project folders the CLI left in config B:', which_slug(cfg2), flush=True)
print(json.dumps({'version': ver, **results}), flush=True)
sys.exit(0 if results['control'] and results['copied'] and results['other-cfg'] else 1)
