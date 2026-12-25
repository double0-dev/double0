/**
 * Every `d0` namespace and verb:
 * one source for the dispatcher's routing, the client's help,
 * what agents are told at launch, Claude's allow list and the surface test
 * (d0-surface.test.ts fails when a verb appears here that the plan's table
 * does not list). Pure, relative imports only - a remote host's daemon builds
 * its own `d0` out of it (pro/daemon/host-d0.ts).
 */

/**
 * The plan's tiers: 1 read, 2 act in the caller's own session, 3 write
 * project data (attributed, undoable), 4 other agents.
 */
export type D0Tier = 1 | 2 | 3 | 4;

/** A per-project switch (`project_agent_tools`), or the browser's own (`project_browser`). */
export type D0Switch = 'agentBrowser' | 'commands' | 'workspace' | 'tasks' | 'sessions' | 'devices';

export type D0Verb = {
  name: string;
  /** The help line's left column, after `d0 <ns> `. */
  usage: string;
  summary: string;
  tier: D0Tier;
  /**
   * Claude runs it without a prompt (`permissions.allow`). Never a verb that
   * runs code the agent can shape (supplied text, or a saved command whose
   * script the agent may have edited: `run`), nor one that can take a user's
   * command away (`remove`).
   */
  allow?: boolean;
  /**
   * The `--flags` it takes (a namespace with no `valueFlags` of its own);
   * any other is refused - `add --force x -- y` must not pass silently.
   * Absent = not checked (the browser's verbs).
   */
  flags?: readonly string[];
  /**
   * A bucket of its own on top of the request / write limits (d0-limits.ts):
   * `remove`, 5 a minute; `notify`, one every 20 s.
   */
  limit?: 'remove' | 'notify';
  /**
   * It may ask the user in the window first (`d0 tab new` with a command): the
   * dispatcher waits for the answer (D0_ASK_TIMEOUT_MS), as the host relay
   * does (daemon/host-browser.ts › mayAsk).
   */
  asks?: boolean;
};

export type D0Namespace = {
  name: string;
  summary: string;
  /** The switch that turns it off for a project. */
  switch: D0Switch;
  /** Flags that take a value; every other `--flag` is a switch. */
  valueFlags: readonly string[];
  /**
   * Claude's allow rule names the whole namespace (`Bash(d0 browser:*)`, as
   * the browser shipped); else one rule per allowed verb, so a verb added
   * later is never allowed by accident.
   */
  allowWhole?: boolean;
  verbs: readonly D0Verb[];
  /**
   * A one-word command (`d0 open <file>`, `d0 sessions`): its one verb has the
   * namespace's name, and every word after the name is an argument.
   */
  single?: boolean;
  /**
   * The first argument names a file (`<path>[:line[:col]]`): the client makes
   * it absolute against its own working folder - the shell's - before sending.
   */
  pathArg?: boolean;
  /** Its `--help` (generated from `verbs` when absent). */
  help?: string;
  /** Its `--help` on a remote host, when it differs. */
  helpHost?: string;
  /** The paragraph agents are told at launch. */
  instructions: string;
  instructionsHost?: string;
};

// --- browser - unchanged ----------------------------------

const BROWSER_HELP = `d0 browser - drive this session's browser tab (double0)

  d0 browser tabs                       list the session's browser tabs
  d0 browser open <url> [--new]         open a page beside this terminal
  d0 browser navigate <url>             load a page in the tab
  d0 browser reload
  d0 browser snapshot [--root eN]       the page's elements with refs: [e12] button "Pay now"
  d0 browser click eN
  d0 browser fill eN <text>             replace a field's text ('' clears it)
  d0 browser screenshot [eN]            PNG of the tab (or one element); prints its path
  d0 browser screenshot [--full] [--width W] [--height H] [--scale S]
                                        the whole page (--full), and/or laid out at
                                        W x H CSS px with S pixels each (default 2) -
                                        not the pane's size
  d0 browser console [--errors] [--since-last]
  d0 browser network [--failed] [--all] [--since-last]
                                        requests since your first command on the tab
                                        (failed ones with their response)
  d0 browser wait [--url U] [--text T] [--gone T] [--timeout S]
  d0 browser press <key>                Enter, Escape, Tab, ArrowDown, Control+a …
  d0 browser select eN <option>         a <select>'s option, by value or text
  d0 browser check eN | uncheck eN
  d0 browser scroll [eN | --up]         an element into view, or the page down / up
  d0 browser device <name | off>        iPhone 15, Pixel 8, iPad, Laptop, Desktop …
  d0 browser eval <javascript>          run your own JS in the page (only if the user
                                        allowed it for the project)

  --tab ID     act on that tab (from \`tabs\`); default: the one last used,
               else the one on screen
Refs come from the latest snapshot and end when the page navigates.
Local pages (localhost, *.localhost, workspace files) open at once; any other
site asks the user first - the tab is logged in as them.
Exit codes: 0 ok, 1 failed, 2 not allowed, 3 double0 not reachable.`;

/**
 * The same commands on a remote host: the tab opens on
 * the laptop, `localhost` is this machine's (through a forwarded port), a
 * screenshot is saved here, and no file previews are promised.
 */
const BROWSER_HELP_HOST = BROWSER_HELP.replace(
  'd0 browser screenshot [eN]            PNG of the tab (or one element); prints its path',
  'd0 browser screenshot [eN]            PNG of the tab (or one element), saved on this\n                                        machine; prints its path',
).replace(
  'Local pages (localhost, *.localhost, workspace files) open at once; any other\nsite asks the user first - the tab is logged in as them.',
  "The tab opens in double0 on the user's computer. localhost means this machine:\nits ports open there through a forwarded port, at once; any other site asks the\nuser first - the tab is logged in as them.",
);

const BROWSER_INSTRUCTIONS = `double0 (the app this terminal runs in) gives this session a browser tab beside you. Drive it with the \`d0 browser\` command - run \`d0 browser --help\` for the list:
- \`d0 browser open <url>\` opens a local page (a dev server, a workspace file) beside this terminal.
- \`d0 browser snapshot\` lists the page's elements with refs (e12); \`click\`, \`fill\`, \`select\`, \`press\` act on them.
- \`d0 browser screenshot\`, \`console --errors\` and \`network --failed\` show what the page does; \`screenshot --full --width 1440\` takes a large sharp shot of the whole page.
After changing UI, check it in the browser before saying it works. Any site that is not local asks the user first.`;

const BROWSER_INSTRUCTIONS_HOST = `double0 (the app this terminal runs in, on the user's computer) gives this session a browser tab beside you. Drive it with the \`d0 browser\` command - run \`d0 browser --help\` for the list:
- \`d0 browser open localhost:<port>\` opens a dev server running on this machine; it shows in double0 through a forwarded port.
- \`d0 browser snapshot\` lists the page's elements with refs (e12); \`click\`, \`fill\`, \`select\`, \`press\` act on them.
- \`d0 browser screenshot\` saves a PNG on this machine and prints its path; \`console --errors\` and \`network --failed\` show what the page does; \`screenshot --full --width 1440\` takes a large sharp shot of the whole page.
After changing UI, check it in the browser before saying it works. Any site that is not local asks the user first.`;

const browserVerb = (name: string): D0Verb => ({
  name,
  usage: name,
  summary: '',
  tier: 2,
  allow: true,
});

/** The browser's verbs (agent-server.ts › `run`), all allowed as one rule. */
export const BROWSER_VERBS = [
  'tabs',
  'open',
  'navigate',
  'reload',
  'snapshot',
  'click',
  'fill',
  'screenshot',
  'console',
  'network',
  'wait',
  'press',
  'select',
  'check',
  'uncheck',
  'scroll',
  'device',
  'eval',
] as const;

const BROWSER: D0Namespace = {
  name: 'browser',
  summary: "drive this session's browser tab",
  switch: 'agentBrowser',
  valueFlags: ['tab', 'root', 'timeout', 'url', 'text', 'gone', 'width', 'height', 'scale'],
  allowWhole: true,
  verbs: BROWSER_VERBS.map(browserVerb),
  help: BROWSER_HELP,
  helpHost: BROWSER_HELP_HOST,
  instructions: BROWSER_INSTRUCTIONS,
  instructionsHost: BROWSER_INSTRUCTIONS_HOST,
};

// --- commands ------------------------------------------------------------

const COMMANDS: D0Namespace = {
  name: 'commands',
  summary: "the project's saved run commands (the Commands dock)",
  switch: 'commands',
  valueFlags: [],
  verbs: [
    {
      name: 'list',
      usage: 'list [--json]',
      summary: 'names, commands, and who added each',
      tier: 1,
      allow: true,
      flags: ['json'],
    },
    {
      name: 'add',
      usage: 'add <name> [--preview] -- <command>',
      summary:
        'save a command (a new name only); the user keeps it before it runs from d0\n' +
        '--stdin reads the command from stdin (use it for anything with quotes)',
      tier: 3,
      allow: true,
      flags: ['preview', 'stdin'],
    },
    {
      name: 'run',
      usage: 'run <name>',
      summary: "run a command the user owns in the session's Commands dock",
      tier: 3,
      flags: [],
    },
    {
      name: 'remove',
      usage: 'remove <name>',
      summary: 'remove a command (the user can undo it)',
      tier: 3,
      flags: [],
      limit: 'remove',
    },
  ],
  instructions: `\`d0 commands\` keeps the project's run commands (the Commands dock): \`d0 commands list\`; \`d0 commands add "Dev server" -- pnpm dev\` saves one you found out how to start (\`--preview\` opens its page when it prints an address; pipe text with quotes through \`--stdin\`); \`d0 commands run <name>\` starts one the user kept (it asks the user's permission like any command you run). What you add waits for the user to keep it before \`run\` takes it.`,
};

// --- workspace: open, tab, notify, sessions, servers -----------------------
//
// Act in the caller's own session (tier 2) or read its project (tier 1), all
// behind the project's Workspace switch. Nothing here moves the keyboard or
// brings a window forward: a file or tab opens beside the agent's terminal,
// never in front of it (the lesson of `d0 browser`, pro/CLAUDE.md).

const OPEN: D0Namespace = {
  name: 'open',
  summary: 'open a file of this session in its editor, beside you',
  switch: 'workspace',
  valueFlags: [],
  single: true,
  pathArg: true,
  verbs: [
    {
      name: 'open',
      usage: '<file>[:line[:col]]',
      summary: "a file of the session's folder, in an editor beside you",
      tier: 2,
      allow: true,
      flags: [],
    },
  ],
  instructions: '',
};

const TAB: D0Namespace = {
  name: 'tab',
  summary: 'open a terminal tab in this session and read what it printed',
  switch: 'workspace',
  valueFlags: ['title', 'lines'],
  verbs: [
    {
      name: 'new',
      usage: 'new [--title T] [-- <command>]',
      summary:
        'a terminal tab beside this one, running <command> (the user\n' +
        'allows that once per session); prints its id; --stdin reads the command',
      tier: 2,
      flags: ['title', 'stdin'],
      asks: true,
    },
    {
      name: 'output',
      usage: 'output <tab> [--lines N]',
      summary: 'the last lines a tab you opened printed (default 100)',
      tier: 1,
      allow: true,
      flags: ['lines'],
    },
  ],
  instructions: '',
};

const NOTIFY: D0Namespace = {
  name: 'notify',
  summary: 'tell the user something (a desktop notification)',
  switch: 'workspace',
  valueFlags: [],
  single: true,
  verbs: [
    {
      name: 'notify',
      usage: '<text>',
      summary: 'one line of plain text; one every 20 s; --stdin reads it',
      tier: 2,
      allow: true,
      flags: ['stdin'],
      limit: 'notify',
    },
  ],
  instructions: '',
};

const SESSIONS: D0Namespace = {
  name: 'sessions',
  summary: "this project's sessions",
  switch: 'workspace',
  valueFlags: [],
  single: true,
  verbs: [
    {
      name: 'sessions',
      usage: '[--json]',
      summary: 'short id, status, branch and name of each (* = this one)',
      tier: 1,
      allow: true,
      flags: ['json'],
    },
  ],
  instructions: '',
};

const SERVERS: D0Namespace = {
  name: 'servers',
  summary: "the dev servers this session's terminals run",
  switch: 'workspace',
  valueFlags: [],
  single: true,
  verbs: [
    {
      name: 'servers',
      usage: '[--json]',
      summary: 'each address with the tab it runs in',
      tier: 1,
      allow: true,
      flags: ['json'],
    },
  ],
  instructions: '',
};

const USAGE: D0Namespace = {
  name: 'usage',
  summary: 'what this session and project have cost (API-equivalent)',
  switch: 'workspace',
  valueFlags: [],
  single: true,
  verbs: [
    {
      name: 'usage',
      usage: '[--json]',
      summary: 'this session today and in all, its project since Monday',
      tier: 1,
      allow: true,
      flags: ['json'],
    },
  ],
  instructions: '',
};

/** One paragraph for the five (each `instructions` above is empty: they share it). */
const WORKSPACE_INSTRUCTIONS = `More of double0 through \`d0\` (\`d0 --help\`): \`d0 open <file>[:line]\` shows a file of this session in an editor beside you; \`d0 tab new -- <command>\` runs a long command (a dev server, a watcher) in a tab of its own and \`d0 tab output <tab>\` reads what it printed; \`d0 servers\` lists the dev servers this session runs; \`d0 sessions\` lists the project's sessions; \`d0 notify "<text>"\` tells the user when you finish something long; \`d0 usage\` says what this session has cost so far.`;

// --- tasks ---------------------------------------------------------------
//
// The project's LOCAL Tasks board only (never Jira). `add` and `move` write
// project data (tier 3): attributed, logged, undoable by the user. Neither runs
// anything - a card an agent added asks the user before its session starts -
// so both are on Claude's allow list.

const TASKS: D0Namespace = {
  name: 'tasks',
  summary: "the project's Tasks board",
  switch: 'tasks',
  valueFlags: ['column', 'description'],
  verbs: [
    {
      name: 'list',
      usage: 'list [--column C] [--json]',
      summary: 'number, column and title of each card not archived',
      tier: 1,
      allow: true,
      flags: ['column', 'json'],
    },
    {
      name: 'add',
      usage: 'add <title> [--column C] [--description D]',
      summary:
        'a card (first column unless --column); the user can undo it\n' +
        '--stdin reads the description (several lines)',
      tier: 3,
      allow: true,
      flags: ['column', 'description', 'stdin'],
    },
    {
      name: 'move',
      usage: 'move <#n> <column>',
      summary: 'move a card to the end of a column (write 12, not #12, unquoted)',
      tier: 3,
      allow: true,
      flags: [],
    },
  ],
  instructions: `\`d0 tasks\` works the project's Tasks board: \`d0 tasks list\` shows the cards (\`--column Review\`); \`d0 tasks add "Flaky login test" --description "…"\` files a follow-up you noticed but should not do now; \`d0 tasks move 12 Done\` moves card #12 (columns by name). The user sees who added each card and can undo it.`,
};

/**
 * `d0 session wait`'s clock (long waits are the
 * client's loop): each request waits at most `roundS` in double0 - inside
 * the 45 s deadline and the host relay's 50 s - and the client asks again
 * until `--timeout` (default `defaultS`, at most `maxS`).
 */
export const D0_WAIT = { roundS: 40, defaultS: 600, maxS: 3600 } as const;

// --- session -------------------------------------------------------------
//
// Other agents (tier 4): off by default per project; when on, `new` and
// `send` ask the user EVERY time, and a session started this way may not use
// them itself. None of the three is on Claude's allow list - they fall to the
// user's own permission mode as well.

const SESSION: D0Namespace = {
  name: 'session',
  summary: 'start, prompt and wait for other agent sessions (the user approves each)',
  switch: 'sessions',
  valueFlags: ['branch', 'prompt', 'timeout'],
  verbs: [
    {
      name: 'new',
      usage: 'new --branch B --prompt P',
      summary:
        "a session of this project's agent on a new worktree and branch B,\n" +
        'given prompt P (--stdin reads it); the user approves each; prints its id',
      tier: 4,
      flags: ['branch', 'prompt', 'stdin'],
      asks: true,
    },
    {
      name: 'send',
      usage: 'send <id> <text>',
      summary:
        'type <text> into an idle session as its next prompt (--stdin reads it);\n' +
        'the user approves each',
      tier: 4,
      flags: ['stdin'],
      asks: true,
    },
    {
      name: 'wait',
      usage: 'wait <id> [--timeout S]',
      summary: 'until a session is idle, finished or waiting on the user\n(default 600 s)',
      tier: 1,
      flags: ['timeout', 'json'],
    },
  ],
  instructions: `If the user turned it on for the project, \`d0 session new --branch <name> --prompt "<task>"\` starts another agent on a worktree of its own, \`d0 session send <id> "<text>"\` prompts an idle one and \`d0 session wait <id>\` waits until it stops - the user approves every start and every prompt, so do it only when they asked for parallel work.`,
};

// --- device ---------------------------
//
// The session's simulators and phones. Reading needs no question once a
// device is attached; acting asks once per session and device; a link asks
// every time. `install` and `launch` run code the agent built: never allowed.

const DEVICE: D0Namespace = {
  name: 'device',
  summary: "look at and drive this session's simulators and phones",
  switch: 'devices',
  valueFlags: [
    'device',
    'label',
    'id',
    'at',
    'from',
    'to',
    'root',
    'timeout',
    'since',
    'level',
    'grep',
    'until',
    'app',
  ],
  verbs: [
    {
      name: 'list',
      usage: 'list [--json]',
      summary: "every simulator, emulator and phone (* = this session's)",
      tier: 1,
      allow: true,
      flags: ['json'],
    },
    {
      name: 'boot',
      usage: 'boot <device>',
      summary: 'start a simulator or emulator, without a window (asks the user)',
      tier: 2,
      flags: [],
      asks: true,
    },
    {
      name: 'attach',
      usage: 'attach <device>',
      summary: "make it this session's device and show it in a tab (asks the user)",
      tier: 2,
      flags: [],
      asks: true,
    },
    {
      name: 'snapshot',
      usage: 'snapshot [--root ref] [--device D]',
      summary: "the screen's elements, one per line, each with a ref (e12)",
      tier: 1,
      allow: true,
      flags: ['root', 'device'],
    },
    {
      name: 'screenshot',
      usage: 'screenshot [--device D]',
      summary: 'a PNG of the screen; prints its path',
      tier: 1,
      allow: true,
      flags: ['device'],
    },
    {
      name: 'tap',
      usage: 'tap <ref | label> [--id I] [--label L] [--at x,y]',
      summary:
        'tap an element (or a point, 0 to 1); waits for the screen to settle\n' +
        "and prints it, with the app's new errors",
      tier: 2,
      flags: ['id', 'label', 'at', 'device'],
      asks: true,
    },
    {
      name: 'swipe',
      usage: 'swipe <up|down|left|right> | --from x,y --to x,y',
      summary: 'scroll or swipe; answers like tap',
      tier: 2,
      flags: ['from', 'to', 'device'],
      asks: true,
    },
    {
      name: 'type',
      usage: 'type <text>',
      summary: 'type into the focused field (--stdin reads it); answers like tap',
      tier: 2,
      flags: ['stdin', 'device'],
      asks: true,
    },
    {
      name: 'button',
      usage: 'button <name>',
      summary: 'home, lock, volume-up, volume-down; back on Android',
      tier: 2,
      flags: ['device'],
      asks: true,
    },
    {
      name: 'install',
      usage: 'install <path>',
      summary: "a .app (simulator) or .apk from the session's folder or the build output",
      tier: 2,
      flags: ['device'],
      asks: true,
    },
    {
      name: 'launch',
      usage: 'launch <app id>',
      summary: 'start (or restart) an app; its logs are followed from then on',
      tier: 2,
      flags: ['device'],
      asks: true,
    },
    {
      name: 'open-url',
      usage: 'open-url <url>',
      summary: 'open a link or deep link on the device (asks the user every time)',
      tier: 2,
      flags: ['device'],
      asks: true,
    },
    {
      name: 'configure',
      usage: 'configure <setting> <value>',
      summary:
        'appearance light|dark, text-size small..largest,\n' +
        'location LAT,LON (emulators, simulators), status-bar clean|reset',
      tier: 2,
      flags: ['device'],
      asks: true,
    },
    {
      name: 'wait',
      usage: 'wait [--label L | --id I] [--gone] [--timeout S]',
      summary: 'until an element shows (or goes), or the screen settles',
      tier: 1,
      allow: true,
      flags: ['label', 'id', 'gone', 'timeout', 'device'],
    },
    {
      name: 'logs',
      usage: 'logs [--since 30s] [--level error] [--grep R] [--crashes]',
      summary:
        "the followed app's log (output, system log, crashes); --follow\n" +
        '--until R --timeout S waits for a line; --app <id> follows another app',
      tier: 1,
      allow: true,
      flags: ['since', 'level', 'grep', 'crashes', 'follow', 'until', 'timeout', 'app', 'device'],
    },
  ],
  instructions: `\`d0 device\` drives a simulator or phone attached to this session (\`d0 device --help\`): \`snapshot\` lists the screen with refs, \`tap e12\` and \`type "text"\` act and answer the settled screen and the app's new errors, \`logs --crashes\` after a failure.`,
};

/** Every namespace, in help order. */
export const D0_NAMESPACES: readonly D0Namespace[] = [
  BROWSER,
  COMMANDS,
  OPEN,
  TAB,
  NOTIFY,
  SESSIONS,
  SERVERS,
  USAGE,
  TASKS,
  SESSION,
  DEVICE,
];

export function namespaceOf(name: string | undefined): D0Namespace | null {
  return D0_NAMESPACES.find((n) => n.name === name) ?? null;
}

export function verbOf(ns: D0Namespace, name: string): D0Verb | null {
  return ns.verbs.find((v) => v.name === name) ?? null;
}

const EXIT_CODES = 'Exit codes: 0 ok, 1 failed, 2 not allowed, 3 double0 not reachable.';

/** `d0 <ns> --help`. */
export function namespaceHelp(ns: D0Namespace, host = false): string {
  if (host && ns.helpHost) return ns.helpHost;
  if (ns.help) return ns.help;
  const rows = ns.verbs.map((v) => {
    const left = `  d0 ${ns.name} ${v.usage}`;
    const [first, ...more] = v.summary.split('\n');
    const pad = left.length < 40 ? ' '.repeat(40 - left.length) : '\n' + ' '.repeat(40);
    return [`${left}${pad}${first}`, ...more.map((m) => ' '.repeat(40) + m)].join('\n');
  });
  return [
    `d0 ${ns.name} - ${ns.summary} (double0)`,
    '',
    ...rows,
    '',
    ...(ns.verbs.some((v) => v.flags?.includes('json'))
      ? ['  --json       machine-readable output (list verbs)']
      : []),
    ...(ns.verbs.some((v) => v.usage.includes('-- '))
      ? ['  --           everything after it is taken as written (the command)']
      : []),
    EXIT_CODES,
  ].join('\n');
}

/** `d0`, `d0 --help`: one line per namespace. */
export function globalHelp(): string {
  const rows = D0_NAMESPACES.map((ns) => {
    const left = `  d0 ${ns.name}`;
    return `${left}${' '.repeat(Math.max(1, 24 - left.length))}${ns.summary}`;
  });
  return [
    'd0 - work double0 (the app this terminal runs in) for the user',
    '',
    ...rows,
    '',
    'Run `d0 <name> --help` for its commands.',
    EXIT_CODES,
  ].join('\n');
}

/**
 * What an agent is told at launch (Claude: a SessionStart hook prints it;
 * Codex: `developer_instructions`): one paragraph per namespace, short -
 * `d0 --help` has the rest. The per-project switches are not known here: an
 * agent in a project that turned one off is told so by the refusal (exit 2).
 */
export function agentInstructions(host = false): string {
  return [
    ...D0_NAMESPACES.map((ns) =>
      host && ns.instructionsHost ? ns.instructionsHost : ns.instructions,
    ).filter(Boolean),
    WORKSPACE_INSTRUCTIONS,
  ].join('\n\n');
}

/**
 * Claude's `permissions.allow`: the commands an agent runs without a prompt.
 * Never a verb that executes text it supplies on its own say:
 * those fall to the user's own Claude Code permission mode.
 */
export function agentAllowRules(): string[] {
  const rules: string[] = ['Bash(d0 --help)'];
  for (const ns of D0_NAMESPACES) {
    if (ns.allowWhole) {
      rules.push(`Bash(d0 ${ns.name}:*)`);
      continue;
    }
    // A one-word command is its one verb: the rule names it (and its --help).
    if (ns.single) {
      if (ns.verbs.some((v) => v.allow)) rules.push(`Bash(d0 ${ns.name}:*)`);
      continue;
    }
    rules.push(`Bash(d0 ${ns.name} --help)`);
    for (const v of ns.verbs) if (v.allow) rules.push(`Bash(d0 ${ns.name} ${v.name}:*)`);
  }
  return rules;
}
