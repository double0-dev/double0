import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// No `d0` verb may bring a window forward or move the keyboard
// (the lesson of `d0 browser`,
// pro/CLAUDE.md): `show()` activates the app over the user's work and
// `focus()` makes a window key - or, in the window, takes the keys from the
// agent's terminal. Both sides of the workspace verbs are read here, code
// only (comments may name what they avoid).

const ROOT = join(__dirname, '../..');
const FILES = [
  'main/d0/d0-main.ts',
  'main/d0/d0-server.ts',
  'main/d0/d0-open.ts',
  'main/d0/d0-tab-rings.ts',
  'main/d0/actions/workspace.ts',
  'main/d0/namespaces/workspace.ts',
  'main/d0/namespaces/commands.ts',
  'main/d0/namespaces/device.ts',
  'main/devices/device-manager.ts',
  'main/devices/devices-ipc.ts',
  'main/devices/ios/ios-backend.ts',
  'renderer/d0/d0-bridge.ts',
  'renderer/d0/d0-placement.ts',
];

/** The source without its comments (strings stay: none of these spell a call). */
const code = (file: string): string =>
  readFileSync(join(ROOT, file), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

/** The part of `file` from `from` up to `to` (both must be there). */
const region = (file: string, from: string, to: string): string => {
  const src = code(file);
  const start = src.indexOf(from);
  const end = src.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`${file}: markers moved`);
  return src.slice(start, end);
};

const CALLS = /\.(show|focus|showInactive|moveTop|restore)\(/;

describe('the d0 handlers', () => {
  it.each(FILES)('never show, focus or raise a window in %s', (file) => {
    const src = code(file);
    expect(src).not.toMatch(/\.(show|focus|showInactive|moveTop|restore)\(/);
    expect(src).not.toMatch(/\bfocusPage\b|\bsetAlwaysOnTop\b|\bapp\.focus\b/);
  });

  // An agent's notice is an OS notification (the notify bridge's `show`),
  // never a window brought forward.
  it('raises no window for an agent notice', () => {
    const src = code('renderer/notifications/notifications.ts');
    const notice = src.slice(src.indexOf('export function signalAgentNotice'));
    expect(notice.length).toBeGreaterThan(100);
    expect(notice.replace(/\bbridge\.show\(/g, '')).not.toMatch(CALLS);
    expect(src.replace(/\bbridge\.show\(/g, '')).not.toMatch(CALLS);
  });

  // The dock focuses its terminal for the USER's runs; a run `d0` asked for
  // starts without the keyboard.
  it('starts a d0 run in the Commands dock without the keyboard', () => {
    const d0Run = region(
      'renderer/commands/commands-dock.tsx',
      'd0RunRef.current = async',
      'function openAdd',
    );
    expect(d0Run).not.toMatch(CALLS);
    expect(d0Run).not.toMatch(/focusTerminal\(/);
    expect(d0Run).toMatch(/run\(cmd, \{ focus: false \}\)/);
  });

  // The one dialog an agent can raise opens with the keyboard on its No.
  it("asks about a tab's command with the keyboard on No", () => {
    const ask = region(
      'renderer/d0/d0-bridge.ts',
      'function confirmTabCommand',
      'export function registerD0Session',
    );
    expect(ask).toMatch(/focusCancel: true/);
    expect(ask).toMatch(/literal: command/);
    expect(ask).not.toMatch(CALLS);
  });

  it('asks the editor for a position without the keyboard', () => {
    expect(code('renderer/d0/d0-bridge.ts')).toMatch(
      /requestEditorReveal\([\s\S]{0,240}?focus: false/,
    );
  });

  it('reads as broken when a call is added (the scan is not vacuous)', () => {
    expect('win.show();').toMatch(/\.(show|focus|showInactive|moveTop|restore)\(/);
    expect(code('main/d0/d0-main.ts').length).toBeGreaterThan(1000);
  });
});
