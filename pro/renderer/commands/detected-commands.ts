import { useCallback, useEffect, useRef, useState } from 'react';
import type { DetectedCommand, DetectedGroup } from '../../main/commands/command-detect';

/**
 * The Commands dock's DETECTED tab: the
 * commands a session's folder declares - `package.json` scripts,
 * `.vscode/tasks.json` tasks, Gradle and Xcode - read by main (`commands:detect`) and re-read
 * when one of those files changes.
 */
export type { DetectedCommand, DetectedGroup } from '../../main/commands/command-detect';

/** The id prefix that sets a detected command's shell apart from a saved one's:
 * `commands:<sessionId>:auto:<key>`. */
export const DETECTED_ID_PREFIX = 'auto:';

export const detectedId = (key: string): string => `${DETECTED_ID_PREFIX}${key}`;
export const isDetectedId = (id: string): boolean => id.startsWith(DETECTED_ID_PREFIX);

/** Files whose change can add, drop or reword a detected command. */
const MANIFESTS = new Set([
  'package.json',
  'pnpm-workspace.yaml',
  'tasks.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'package-lock.json',
  'bun.lock',
  'bun.lockb',
]);

/** Gradle and Xcode files detection reads (command-detect-mobile.ts): the
 * build scripts, IDE run configurations and schemes. */
const MOBILE_MANIFESTS = new Set([
  'settings.gradle',
  'settings.gradle.kts',
  'build.gradle',
  'build.gradle.kts',
  'workspace.xml',
  'project.pbxproj',
  'xcschememanagement.plist',
]);

/** Whether a watcher burst touched a file detection reads. node_modules and
 * build output are never one - an install or a build rewrites thousands of
 * files there. */
export function touchesManifest(paths: string[]): boolean {
  return paths.some((p) => {
    if (/[/\\](node_modules|build|DerivedData|Pods)[/\\]/.test(p)) return false;
    const name = p.split(/[/\\]/).pop() ?? '';
    if (MANIFESTS.has(name) || MOBILE_MANIFESTS.has(name)) return true;
    if (name.endsWith('.xcscheme') || name.endsWith('.run.xml')) return true;
    return /[/\\]\.idea[/\\]runConfigurations[/\\][^/\\]+\.xml$/.test(p);
  });
}

/** Total commands across groups (the tab's count). */
export function detectedCount(groups: DetectedGroup[]): number {
  return groups.reduce((n, g) => n + g.commands.length, 0);
}

/** The name a detected command is saved under: the script, prefixed with its
 * package when it is not the root's (`web: dev`). */
export function savedNameFor(group: DetectedGroup, cmd: DetectedCommand): string {
  if (group.kind !== 'package' || group.id === 'package:.') return cmd.name;
  const pkg = group.label.split('/').pop() || group.label;
  return `${pkg}: ${cmd.name}`;
}

const RESCAN_DEBOUNCE_MS = 300;

/** Last scan per folder, so a remounted dock shows its list at once. */
const cache = new Map<string, DetectedGroup[]>();

/**
 * The commands `root` declares. Scans while `active` (the dock is on screen)
 * and keeps the folder watched for manifest edits meanwhile; `loaded` is
 * false until the first answer for this folder.
 */
export function useDetectedCommands(
  root: string | null | undefined,
  active: boolean,
): { groups: DetectedGroup[]; loaded: boolean; rescan: () => void } {
  const [groups, setGroups] = useState<DetectedGroup[]>(() => (root && cache.get(root)) || []);
  const [loaded, setLoaded] = useState(() => !!root && cache.has(root));
  const seq = useRef(0);

  const rescan = useCallback(() => {
    const api = window.api?.commands;
    if (!root || !api?.detect) return;
    // A session on a remote host reads the host's manifests through main;
    // running one starts its shell on the host.
    const mine = ++seq.current;
    void api
      .detect(root)
      .then((res) => {
        if (mine !== seq.current) return;
        // A host that is away: the dock keeps the list it had.
        if ('code' in res && res.code === 'EHOSTDOWN') {
          setLoaded(true);
          return;
        }
        const next = 'groups' in res ? res.groups : [];
        cache.set(root, next);
        setGroups(next);
        setLoaded(true);
      })
      .catch(() => {
        if (mine === seq.current) setLoaded(true);
      });
  }, [root]);

  // A different folder (a session switch) starts from its own cached list.
  useEffect(() => {
    setGroups((root && cache.get(root)) || []);
    setLoaded(!!root && cache.has(root));
  }, [root]);

  useEffect(() => {
    if (!active || !root) return;
    rescan();
    const fs = window.api?.fs;
    if (!fs?.watch || !fs.onChanged) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    void fs.watch(root);
    const off = fs.onChanged((changedRoot, paths) => {
      if (changedRoot !== root || !touchesManifest(paths)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(rescan, RESCAN_DEBOUNCE_MS);
    });
    return () => {
      if (timer) clearTimeout(timer);
      off();
      void fs.unwatch?.(root);
    };
  }, [active, root, rescan]);

  return { groups, loaded, rescan };
}
