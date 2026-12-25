import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import type { AgentRequest } from '../../browser/agent-request';
import type { D0ActivityInput } from '../d0-activity';
import type { D0Caller } from '../d0-caller';
import type { HandlerContext } from '../d0-server';
import type { D0Response } from './commands';
import type { DeviceInfo, UiNode } from '../../devices/device-backend';
import type { DeviceManager } from '../../devices/device-manager';
import { formatEntry, parseLevel, type RingEntry } from '../../devices/device-logs';
import { refsOf, snapshotText, subtreeRefs, type RefNode } from '../../devices/ui-tree';
import { parseAt, resolveTarget, type TargetSpec } from '../../devices/targeting';
import { isBundleId } from '../../devices/ios/simctl';
import { hasHidden } from '../d0-text';
import { describeSetting, parseSetting } from '../../devices/configure';

/**
 * `d0 device`: agents
 * look at and drive the session's simulators and phones.
 *
 * - Reading (list, snapshot, screenshot, wait, logs) needs no question once a
 *   device is attached to the session - the user's own attach counts.
 * - Acting (boot, attach, install, launch, tap, swipe, type, button) asks the
 *   user once per session and device; `open-url` asks every time.
 * - Every acting verb waits for the screen to settle and answers the new
 *   screen, whether it changed, and the app's errors since the action.
 * - Never: erasing a device, uninstalling, permissions, the device's
 *   clipboard or files, a raw shell. A relayed request (a remote host) is
 *   refused in v1. Nothing here moves the keyboard or brings a window up.
 */

export type DeviceAnswer = 'once' | 'session' | 'no';

export type DeviceTools<W> = {
  manager: Pick<
    DeviceManager,
    | 'list'
    | 'boot'
    | 'attach'
    | 'backend'
    | 'settle'
    | 'watchScreen'
    | 'screenUnchangedSince'
    | 'ring'
    | 'launch'
    | 'followApp'
    | 'logApp'
    | 'sessionDeviceIds'
    | 'attachToSession'
  >;
  /** Ask the user, in a window that shows the session; null = nobody answered. */
  confirm: (
    caller: D0Caller<W>,
    q: { device: DeviceInfo; action: string; detail?: string; everyTime: boolean },
  ) => Promise<DeviceAnswer | null>;
  /** Open (or show) the session's tab for the device, behind the agent's terminal. */
  showTab: (caller: D0Caller<W>, deviceId: string) => Promise<void>;
  /** Sessions -> devices the user allowed "for this session". */
  allowed: Map<string, Set<string>>;
  /** Session -> until when a No holds (no new question in the meantime). */
  refused: Map<string, number>;
  /** The caller's latest snapshot (refs end at the next one). */
  snapshots: Map<string, { deviceId: string; refs: RefNode[]; at: number }>;
  /** Where a screenshot is written; the path is printed. */
  screenshotDir: () => string;
  writeFile: (path: string, data: Buffer) => Promise<void>;
  log: (entry: D0ActivityInput) => void;
  now: () => number;
};

const REFUSAL_HOLD_MS = 60_000;
/** How long the tree read after an action serves the next tap by label (a dump costs ~2 s on Android). */
export const TREE_REUSE_MS = 10_000;
const ok = (out: string): D0Response => ({ code: 0, out });
const fail = (err: string, code: 1 | 2 | 3 = 1): D0Response => ({ code, err });

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** The text `type` sends: from `--stdin` (rest) or the arguments. */
function textArg(req: AgentRequest): string {
  if (req.rest?.length) return req.rest.join(' ');
  return req.args.join(' ');
}

/** A device the agent named: an id, `ios` / `android`, or a name (exact, then case-insensitive). */
export function matchDevice(list: readonly DeviceInfo[], want: string): DeviceInfo[] {
  const w = want.trim();
  if (w === 'ios' || w === 'android') return list.filter((d) => d.platform === w);
  const exact = list.filter((d) => d.id === w || d.id.endsWith(`:${w}`) || d.name === w);
  if (exact.length) return exact;
  return list.filter((d) => d.name.toLowerCase() === w.toLowerCase());
}

function deviceLine(d: DeviceInfo, attached: string[]): string {
  const mark = attached[0] === d.id ? '* ' : attached.includes(d.id) ? '+ ' : '  ';
  const state = d.state === 'booted' ? 'running' : d.state;
  return `${mark}${d.name}  ${d.platform}${d.os ? ` ${d.os}` : ''}  ${state}${d.physical ? '  phone' : ''}  ${d.id}`;
}

export async function handleDevice<W>(
  caller: D0Caller<W>,
  req: AgentRequest,
  tools: DeviceTools<W>,
  ctx: HandlerContext,
): Promise<D0Response> {
  if (caller.relay)
    return fail(
      "d0 device is not available from a remote host yet - devices are the user's computer's",
      2,
    );
  const m = tools.manager;
  const verb = req.cmd;
  const attached = m.sessionDeviceIds(caller.sessionId);

  if (verb === 'list') {
    const list = await m.list();
    if (req.flags.json) return ok(JSON.stringify({ devices: list, attached }, null, 1));
    if (!list.length)
      return ok('no simulators or devices on this computer (add one in Xcode or Android Studio)');
    return ok(
      [
        ...list.map((d) => deviceLine(d, attached)),
        '',
        "* = this session's active device, + = also attached",
      ].join('\n'),
    );
  }

  // ---- asking -------------------------------------------------------------
  const mayAct = async (
    device: DeviceInfo,
    action: string,
    detail?: string,
    everyTime = false,
  ): Promise<D0Response | null> => {
    const sid = caller.sessionId;
    if (!everyTime && tools.allowed.get(sid)?.has(device.id)) return null;
    const until = tools.refused.get(sid);
    if (until && until > tools.now())
      return fail('the user said no a moment ago - ask them in the chat before trying again', 2);
    if (ctx.expired()) return fail('timed out');
    const answer = await tools.confirm(caller, { device, action, detail, everyTime });
    if (answer === null)
      return fail('no double0 window shows this session to ask the user - open it there first', 3);
    if (answer === 'no') {
      tools.refused.set(sid, tools.now() + REFUSAL_HOLD_MS);
      return fail(`the user did not allow it (${action} on ${device.name})`, 2);
    }
    if (answer === 'session' && !everyTime) {
      let set = tools.allowed.get(sid);
      if (!set) tools.allowed.set(sid, (set = new Set()));
      set.add(device.id);
    }
    return null;
  };

  const record = (device: DeviceInfo, summary: string): void =>
    tools.log({
      sessionId: caller.sessionId,
      projectId: caller.projectId,
      ptyId: caller.ptyId,
      ns: 'device',
      verb,
      text: `${summary} on ${device.name}`,
    });

  // ---- boot / attach (name a device that may not be attached yet) ----------
  if (verb === 'boot' || verb === 'attach') {
    const want = req.args[0];
    if (!want) return fail(`name a device - \`d0 device list\` shows them`);
    const list = await m.list();
    const hits = matchDevice(list, want);
    if (hits.length === 0) return fail(`no device "${want}" - \`d0 device list\` shows them`);
    if (hits.length > 1)
      return fail(
        [
          `"${want}" matches ${hits.length} devices - name one by its id:`,
          ...hits.map((d) => `  ${deviceLine(d, attached)}`),
        ].join('\n'),
      );
    const device = hits[0];
    const refusal = await mayAct(device, verb === 'boot' ? 'start' : 'use');
    if (refusal) return refusal;
    if (device.state !== 'booted') await m.boot(device.id);
    if (verb === 'boot') {
      record(device, 'started');
      return ok(`${device.name} is running - \`d0 device attach ${device.name}\` to use it`);
    }
    await m.attach(device.id);
    m.attachToSession(caller.sessionId, device.id);
    await tools.showTab(caller, device.id).catch(() => {});
    record(device, 'attached');
    return ok(
      `${device.name} is this session's device now - \`d0 device snapshot\` reads its screen`,
    );
  }

  // ---- everything else works on an attached device -------------------------
  if (!attached.length)
    return fail(
      'no device is attached to this session - `d0 device list`, then `d0 device attach <name>` (or open one in a Device tab)',
    );
  const all = await m.list();
  let device: DeviceInfo | undefined;
  const flagDevice = str(req.flags.device);
  if (flagDevice) {
    const mine = all.filter((d) => attached.includes(d.id));
    const hits = matchDevice(mine, flagDevice);
    if (hits.length > 1)
      return fail(`${hits.length} attached devices match "${flagDevice}" - name one by its id`);
    device = hits[0];
    if (!device)
      return fail(
        `"${flagDevice}" is not attached to this session - \`d0 device attach ${flagDevice}\` first`,
      );
  } else {
    device = all.find((d) => d.id === attached[0]);
  }
  if (!device)
    return fail("the session's device is gone (shut down or unplugged) - `d0 device list`");
  const id = device.id;
  const attach = await m.attach(id);

  /** Acting asks the user - only once the request itself is valid (a refused one never asks). */
  const askToAct = (): Promise<D0Response | null> => mayAct(device as DeviceInfo, 'use');

  const readTree = async (): Promise<RefNode[] | null> => {
    if (!attach.capabilities.tree) return null;
    // Read from before the dump starts: a frame during it means a newer screen.
    const at = tools.now();
    const tree: UiNode = await m.backend(id).tree(id);
    const refs = refsOf(tree);
    tools.snapshots.set(caller.ptyId, { deviceId: id, refs, at });
    return refs;
  };

  /** Act, wait for the screen to settle, answer the new screen and the new errors. */
  const acted = async (summary: string, action: () => Promise<void>): Promise<D0Response> => {
    const ring = m.ring(id);
    const sinceSeq = ring.lastSeq;
    // Watched from before the action: its own frames are what "changed" means.
    const watch = await m.watchScreen(id);
    await action();
    const changed = await watch.done();
    record(device as DeviceInfo, summary);
    const refs = await readTree().catch(() => null);
    const errors = ring.errorsSince(sinceSeq);
    return ok(
      [
        `${summary} - the screen ${changed ? 'changed' : 'did not change'}`,
        '',
        refs
          ? snapshotText(refs, 24 * 1024)
          : '(this device gives no screen tree - use `d0 device screenshot`)',
        '',
        errors.length
          ? `new errors since this action:\n${errors.map((e) => formatEntry(e)).join('\n')}`
          : "no new errors in the app's log",
      ].join('\n'),
    );
  };

  const target = ():
    | { ok: true; point: { x: number; y: number }; what: string }
    | { ok: false; err: D0Response } => {
    const at = str(req.flags.at);
    if (at) {
      const p = parseAt(at);
      if (!p)
        return {
          ok: false,
          err: fail('--at takes x,y from 0 to 1 (a fraction of the screen, not pixels)'),
        };
      return { ok: true, point: p, what: `the point ${at}` };
    }
    const spec: TargetSpec = {
      ref: req.args[0] && /^e\d+$/.test(req.args[0]) ? req.args[0] : undefined,
      id: str(req.flags.id),
      label:
        str(req.flags.label) ??
        (req.args[0] && !/^e\d+$/.test(req.args[0]) ? req.args.join(' ') : undefined),
    };
    const snap = tools.snapshots.get(caller.ptyId);
    const refs = snap && snap.deviceId === id ? snap.refs : [];
    const r = resolveTarget(refs, spec, { refsFresh: !!snap && snap.deviceId === id });
    if (!r.ok) return { ok: false, err: fail(r.error) };
    return {
      ok: true,
      point: r.point,
      what: r.node.node.label ? JSON.stringify(r.node.node.label) : r.node.ref,
    };
  };

  switch (verb) {
    case 'snapshot': {
      if (!attach.capabilities.tree)
        return fail('this device gives no screen tree - use `d0 device screenshot`');
      const refs = (await readTree()) ?? [];
      const root = str(req.flags.root);
      if (root) {
        const sub = subtreeRefs(refs, root);
        if (!sub) return fail(`no element ${root} on this screen`);
        return ok(snapshotText(sub));
      }
      return ok(snapshotText(refs));
    }
    case 'screenshot': {
      const png = await m.backend(id).screenshot(id);
      const file = join(tools.screenshotDir(), `device-${tools.now()}.png`);
      await tools.writeFile(file, png);
      return ok(file);
    }
    case 'tap': {
      let reused = false;
      if (!attach.capabilities.input)
        return fail(attach.inputNote ?? 'input is not available on this device');
      // A fresh tree: a ref or label names what is on screen now.
      // A label or id names what is on screen now: the last tree serves when
      // the screen has not changed since it was read (a dump costs ~2 s on
      // Android), else a fresh one.
      if (!str(req.flags.at) && !(req.args[0] && /^e\d+$/.test(req.args[0]))) {
        const snap = tools.snapshots.get(caller.ptyId);
        // The tree read after this caller's last action (or snapshot) is the
        // screen it just looked at: kept a few seconds unless the screen is
        // known to have moved since. A caret or a clock repaints all the time,
        // so "no frame since" alone almost never held.
        const fresh =
          snap?.deviceId === id &&
          (m.screenUnchangedSince(id, snap.at) || tools.now() - snap.at < TREE_REUSE_MS);
        if (!fresh) await readTree();
        else reused = true;
      }
      let t = target();
      // Not found in a reused tree: the screen may have moved on - look again.
      if (!t.ok && reused) {
        await readTree();
        t = target();
      }
      if (!t.ok) return t.err;
      const { x, y } = t.point;
      {
        const refusal = await askToAct();
        if (refusal) return refusal;
      }
      return acted(`tapped ${t.what}`, async () => {
        const b = m.backend(id);
        await b.touch(id, 'down', x, y);
        await new Promise((r) => setTimeout(r, 60));
        await b.touch(id, 'up', x, y);
      });
    }
    case 'swipe': {
      if (!attach.capabilities.input)
        return fail(attach.inputNote ?? 'input is not available on this device');
      const dir = req.args[0];
      const dirs: Record<string, [number, number, number, number]> = {
        up: [0.5, 0.75, 0.5, 0.3],
        down: [0.5, 0.3, 0.5, 0.75],
        left: [0.8, 0.5, 0.2, 0.5],
        right: [0.2, 0.5, 0.8, 0.5],
      };
      let from: { x: number; y: number } | null;
      let to: { x: number; y: number } | null;
      if (dir && dirs[dir]) {
        const [a, b, c, d] = dirs[dir];
        from = { x: a, y: b };
        to = { x: c, y: d };
      } else {
        from = parseAt(String(req.flags.from ?? ''));
        to = parseAt(String(req.flags.to ?? ''));
        if (!from || !to)
          return fail('swipe up / down / left / right, or --from x,y --to x,y (0 to 1)');
      }
      const f = from;
      const t2 = to;
      {
        const refusal = await askToAct();
        if (refusal) return refusal;
      }
      return acted(`swiped ${dir ?? 'across'}`, () => m.backend(id).swipe(id, f, t2, 300));
    }
    case 'type': {
      if (!attach.capabilities.input)
        return fail(attach.inputNote ?? 'input is not available on this device');
      const text = textArg(req);
      if (!text) return fail('nothing to type - `d0 device type "text"`, or --stdin');
      if (text.length > 2_000) return fail('at most 2 000 characters at a time');
      if (hasHidden(text))
        return fail('the text carries an invisible or control character - refused');
      {
        const refusal = await askToAct();
        if (refusal) return refusal;
      }
      return acted(`typed ${text.length} characters`, () => m.backend(id).text(id, text));
    }
    case 'button': {
      const name = req.args[0];
      if (!name || !attach.capabilities.buttons.includes(name))
        return fail(
          `no "${name ?? ''}" button on ${device.platform === 'ios' ? 'iOS' : 'Android'} - ${attach.capabilities.buttons.join(', ')}`,
        );
      {
        const refusal = await askToAct();
        if (refusal) return refusal;
      }
      return acted(`pressed ${name}`, () => m.backend(id).button(id, name));
    }
    case 'install': {
      const path = req.args[0];
      if (!path) return fail('name the .app or .apk to install');
      const allowedRoots = [
        caller.cwd,
        join(homedir(), 'Library', 'Developer', 'Xcode', 'DerivedData'),
      ].filter((p): p is string => !!p);
      // A relative path is the agent's own: from its folder, never main's
      // (`d0 device install build/acme.app` read as no file, 2026-12-01).
      const full = isAbsolute(path) || !caller.cwd ? path : join(caller.cwd, path);
      const real = await realpath(full).catch(() => null);
      if (!real) return fail(`no file ${path}`);
      const inside = await Promise.all(
        allowedRoots.map(async (r) => {
          const root = await realpath(r).catch(() => r);
          return real === root || real.startsWith(root + sep);
        }),
      );
      if (!inside.some(Boolean))
        return fail(
          "only an app inside the session's folder or Xcode's build output (DerivedData) can be installed",
          2,
        );
      const kind = device.platform === 'ios' ? /\.app\/?$/ : /\.apk$/;
      if (!kind.test(real))
        return fail(
          device.platform === 'ios'
            ? 'a simulator installs a .app folder'
            : 'an Android device installs an .apk',
        );
      {
        const refusal = await askToAct();
        if (refusal) return refusal;
      }
      await m.backend(id).install(id, real);
      record(device, `installed ${real.split(sep).pop()}`);
      return ok(`installed ${real}`);
    }
    case 'launch': {
      const appId = req.args[0];
      if (!appId || !isBundleId(appId))
        return fail('name the app by its bundle id or package (com.acme.app)');
      {
        const refusal = await askToAct();
        if (refusal) return refusal;
      }
      return acted(`launched ${appId}`, () => m.launch(id, appId));
    }
    case 'open-url': {
      const url = req.args[0];
      if (!url || !/^[a-z][a-z0-9+.-]*:/i.test(url) || url.length > 2_000)
        return fail('name a URL (scheme://…)');
      if (hasHidden(url))
        return fail('the URL carries an invisible or control character - refused');
      const refusal = await mayAct(device, 'open a link', url, true);
      if (refusal) return refusal;
      return acted(`opened ${url}`, () => m.backend(id).openUrl(id, url));
    }
    case 'configure': {
      const setting = parseSetting(req.args[0], req.args.slice(1).join(' '));
      if ('error' in setting) return fail(setting.error);
      const backend = m.backend(id);
      if (!backend.configure) return fail('this device has no settings to change');
      {
        const refusal = await askToAct();
        if (refusal) return refusal;
      }
      const configure = backend.configure.bind(backend);
      return acted(`set ${describeSetting(setting)}`, () => configure(id, setting));
    }
    case 'wait': {
      const timeoutS = Math.min(Math.max(Number(req.flags.timeout ?? 10) || 10, 1), 30);
      const spec = { id: str(req.flags.id), label: str(req.flags.label) };
      const gone = req.flags.gone === true;
      if (!spec.id && !spec.label) {
        const changed = await m.settle(id, timeoutS * 1000);
        return ok(changed ? 'the screen settled' : 'the screen did not change');
      }
      const deadline = tools.now() + timeoutS * 1000;
      for (;;) {
        const refs = (await readTree().catch(() => null)) ?? [];
        const hit = refs.some((r) =>
          spec.id ? r.node.id === spec.id : r.node.label === spec.label,
        );
        if (hit !== gone) return ok(gone ? 'gone' : 'there');
        if (tools.now() >= deadline || ctx.expired())
          return fail(`timed out after ${timeoutS} s - ${gone ? 'still there' : 'not there'}`);
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    case 'logs': {
      const ring = m.ring(id);
      const follow = str(req.flags.app);
      if (follow) {
        if (!isBundleId(follow)) return fail('--app takes a bundle id or package');
        await m.followApp(id, follow);
      }
      const level = req.flags.level === undefined ? undefined : parseLevel(req.flags.level);
      if (level === null) return fail('--level is debug, info, warn, error or fault');
      let grep: RegExp | undefined;
      if (str(req.flags.grep)) {
        try {
          grep = new RegExp(String(req.flags.grep), 'i');
        } catch {
          return fail('--grep is not a valid pattern');
        }
      }
      const sinceRaw = str(req.flags.since);
      let sinceTs: number | undefined;
      if (sinceRaw) {
        const mm = /^(\d+)(s|m|h)$/.exec(sinceRaw);
        if (!mm) return fail('--since takes 30s, 5m or 1h');
        sinceTs =
          tools.now() -
          Number(mm[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[mm[2] as 's' | 'm' | 'h'];
      }
      const app = m.logApp(id);
      const read = (sinceSeq?: number): RingEntry[] =>
        ring.read({
          sinceSeq,
          sinceTs,
          level,
          grep,
          crashesOnly: req.flags.crashes === true,
          limit: 200,
        });
      if (req.flags.follow === true) {
        const until = str(req.flags.until);
        let re: RegExp | undefined;
        if (until)
          try {
            re = new RegExp(until, 'i');
          } catch {
            return fail('--until is not a valid pattern');
          }
        const timeoutS = Math.min(Math.max(Number(req.flags.timeout ?? 20) || 20, 1), 40);
        const start = ring.lastSeq;
        const deadline = tools.now() + timeoutS * 1000;
        for (;;) {
          const got = read(start);
          const hit = re ? got.find((e) => re.test(e.text)) : undefined;
          if (hit || tools.now() >= deadline || ctx.expired()) {
            const lines = got.map((e) => formatEntry(e)).join('\n');
            return ok(
              `${lines || '(no new lines)'}${re ? `\n${hit ? '(matched)' : `(no match in ${timeoutS} s)`}` : ''}`,
            );
          }
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      const entries = read();
      if (!app)
        return ok(
          '(no app followed yet - `d0 device launch <app>` or `d0 device logs --app <id>`)',
        );
      const head = `logs of ${app} on ${device.name}`;
      if (!entries.length)
        return ok(`${head}: nothing ${req.flags.crashes ? 'crashed' : 'matches'}`);
      return ok(`${head}:\n${entries.map((e) => formatEntry(e)).join('\n')}`);
    }
    default:
      return fail(`unknown command ${verb} - see \`d0 device --help\``);
  }
}
