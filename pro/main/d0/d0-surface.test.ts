import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { D0_NAMESPACES } from './d0-registry';

/**
 * The `d0` surface is the table of pro/docs/d0-commands.md and nothing more: a
 * namespace or verb that appears in the registry without a row there fails
 * here - the "never reachable" list has no handler because no row names it.
 * A namespace the registry has must also have every verb its rows name, so a
 * half-built namespace does not ship.
 */
const DOC = readFileSync(join(__dirname, '../../docs/d0-commands.md'), 'utf8');

/** `ns verb` (or `ns` for a one-word namespace) of every row of the Per command table. */
function documentedCommands(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const section = DOC.slice(DOC.indexOf('## Per command'));
  const table = section.slice(0, section.indexOf('\n## ', 1));
  for (const m of table.matchAll(/^\| `d0 ([a-z-]+)(?: ([a-z-]+|…))?[^`]*`\s+\|/gm)) {
    const [, ns, verb] = m;
    const verbs = out.get(ns) ?? new Set<string>();
    if (verb && verb !== '…') verbs.add(verb);
    out.set(ns, verbs);
  }
  return out;
}

describe('the d0 surface', () => {
  const documented = documentedCommands();

  it('reads the table (a broken parse would pass vacuously)', () => {
    expect([...documented.keys()]).toEqual(
      expect.arrayContaining(['browser', 'commands', 'open', 'tab', 'tasks', 'session']),
    );
    expect(documented.get('commands')).toEqual(new Set(['list', 'add', 'run', 'remove']));
  });

  it('has no namespace the page does not list', () => {
    expect(D0_NAMESPACES.map((ns) => ns.name).filter((name) => !documented.has(name))).toEqual([]);
  });

  it('has exactly the verbs the page lists for each namespace it has', () => {
    for (const ns of D0_NAMESPACES) {
      // The browser's verbs are one row.
      if (ns.name === 'browser') continue;
      // A one-word command (`d0 open <file>`, `d0 sessions`) is its own one
      // verb; its row names no verb.
      if (ns.single) {
        expect(documented.get(ns.name), ns.name).toEqual(new Set());
        expect(
          ns.verbs.map((v) => v.name),
          ns.name,
        ).toEqual([ns.name]);
        continue;
      }
      expect(new Set(ns.verbs.map((v) => v.name)), ns.name).toEqual(documented.get(ns.name));
    }
  });

  it('builds the workspace verbs whole: open, tab, notify, sessions and servers', () => {
    for (const name of ['open', 'tab', 'notify', 'sessions', 'servers'])
      expect(
        D0_NAMESPACES.some((ns) => ns.name === name),
        name,
      ).toBe(true);
    expect(documented.get('tab')).toEqual(new Set(['new', 'output']));
  });

  it('builds the tasks verbs whole: list, add and move, all on the local board switch', () => {
    const tasks = D0_NAMESPACES.find((ns) => ns.name === 'tasks');
    expect(documented.get('tasks')).toEqual(new Set(['list', 'add', 'move']));
    expect(tasks?.switch).toBe('tasks');
    // `d0 tasks` is on Claude's allow list -
    // a card runs nothing (its session asks the user before it starts).
    expect(tasks?.verbs.every((v) => v.allow)).toBe(true);
  });

  it('never lets Claude run or remove a saved command unasked', () => {
    // `run` would start a script the agent can edit with no prompt (package.json's
    // `dev`), and `remove` + `add` would replace a user's command.
    const commands = D0_NAMESPACES.find((ns) => ns.name === 'commands');
    for (const name of ['run', 'remove'])
      expect(commands?.verbs.find((v) => v.name === name)?.allow, name).toBeFalsy();
  });

  it('lets Claude run no verb unasked that is kept behind its permission prompt', () => {
    // Never `d0 tab new` or `d0 session`.
    for (const ns of D0_NAMESPACES)
      for (const v of ns.verbs) {
        if (ns.name === 'session' || (ns.name === 'tab' && v.name === 'new'))
          expect(v.allow, `${ns.name} ${v.name}`).toBeFalsy();
      }
  });

  // Rules are the user's, written in Settings. No verb creates,
  // changes or turns one on - an agent must not set up work that later runs
  // with nobody watching - and no `d0` handler touches their table.
  it('reaches no automation: no namespace, and no handler that touches the rules', () => {
    for (const ns of D0_NAMESPACES)
      expect(ns.name, ns.name).not.toMatch(/automation|rule|trigger|hook|when/);
    // Every non-test file under pro/main/d0, the read-only reads the engine
    // uses (actions/automations.ts, which only selects) and the dispatcher's
    // wiring (d0-main.ts, which starts the engine) excepted.
    const files = (readdirSync(__dirname, { recursive: true }) as string[]).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts'),
    );
    expect(files).toContain('d0-server.ts');
    for (const file of files) {
      const src = readFileSync(join(__dirname, file), 'utf8');
      if (file === join('actions', 'automations.ts')) {
        expect(src, file).not.toMatch(/\.(insert|update|delete)\(/);
        continue;
      }
      if (file === 'd0-main.ts') {
        expect(src, file).not.toMatch(/projectAutomations|project_automations/);
        continue;
      }
      expect(src, file).not.toMatch(/projectAutomations|project_automations|automations\//);
    }
  });
});
