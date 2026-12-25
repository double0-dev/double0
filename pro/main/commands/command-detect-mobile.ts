import { createHash } from 'node:crypto';
import nodePath, { posix } from 'node:path';
import type { DetectFs, DetectedCommand, DetectedGroup } from './command-detect';
import { shellWord, windowsWord } from './command-detect';

/**
 * The mobile half of the DETECTED tab:
 * Gradle run configurations an IDE saved (`.run/*.run.xml`,
 * `.idea/runConfigurations/*.xml`, the RunManager in `.idea/workspace.xml`),
 * the Gradle build itself (Android application modules from
 * `settings.gradle(.kts)`) and Xcode schemes (build / test / run on the booted
 * simulator, macOS only). Each project is looked for in the session folder
 * and its direct sub-folders - a React Native or KMM repo keeps them in
 * `android/` and `ios/` / `iosApp/`. Pure over `DetectFs`.
 */

type PathModule = Pick<typeof posix, 'join'>;
type Platform = 'darwin' | 'linux' | 'win32' | string;

export type DetectOptions = {
  /**
   * The device tab is there: the
   * Xcode run row targets the session's device headless instead of opening
   * the simulator's own window, and Android app modules get a run row. Off
   * (turned off, a remote root) = the rows as before.
   */
  devices?: boolean;
};

/** Sub-folders never searched for a project: build output, vendored trees. */
const SKIPPED = new Set([
  'node_modules',
  'build',
  'Pods',
  'DerivedData',
  'Carthage',
  'vendor',
  'buildSrc',
]);
/** A folder with more sub-folders than this is searched only at its root. */
const MAX_CHILDREN = 60;
/** Variants offered per app module before the list stops being useful. */
const MAX_VARIANTS = 12;

// ── tiny XML helpers (IDE files are machine-written, attribute-only XML) ──

const ENTITIES: Record<string, string> = {
  quot: '"',
  apos: "'",
  amp: '&',
  lt: '<',
  gt: '>',
};

export function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, ent: string) => {
    if (ent[0] === '#') {
      const code =
        ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : Number(ent.slice(1));
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[ent.toLowerCase()] ?? m;
  });
}

/** The attributes of one start tag's text (`name="x" type = "y"`). */
export function xmlAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w.:-]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = decodeXml(m[2]);
  return out;
}

/** Every `<name …>…</name>` / `<name …/>` element: its attributes and inner text. */
function elements(xml: string, name: string): { attrs: Record<string, string>; body: string }[] {
  const re = new RegExp(`<${name}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${name}>)`, 'g');
  return [...xml.matchAll(re)].map((m) => ({ attrs: xmlAttrs(m[1]), body: m[2] ?? '' }));
}

// ── quoting ──

/** A word inside a double-quoted POSIX string: `$HOME` stays live, the rest literal. */
function dqLiteral(text: string): string {
  return text.replace(/["\\$`]/g, '\\$&');
}

type Shell = {
  quote: (word: string) => string | null;
  /** The wrapper invocation in a folder that has one, else `gradle`. */
  gradle: (hasWrapper: boolean) => string;
};

function shellFor(platform: Platform): Shell {
  const win = platform === 'win32';
  return {
    quote: win ? windowsWord : shellWord,
    gradle: (wrapper) => (wrapper ? (win ? '.\\gradlew.bat' : './gradlew') : 'gradle'),
  };
}

/** `cd <dir> && ` for a project in a sub-folder; '' at the root; null when unquotable. */
function cdPrefix(rel: string, shell: Shell): string | null {
  if (!rel) return '';
  const word = shell.quote(rel);
  return word === null ? null : `cd ${word} && `;
}

// ── Gradle run configurations ──

export type GradleRunConfig = {
  name: string;
  /** Task words as the IDE stores them (`:app:test`, `--tests`, `"x.Y"`). */
  tasks: string[];
  scriptParameters: string;
  /** `externalProjectPath`, `$PROJECT_DIR$` already resolved to ''. */
  projectPath: string;
  env: [string, string][];
  temporary: boolean;
};

/**
 * The Gradle run configurations of one IDE file. A `workspace.xml` is read
 * only inside its RunManager component; templates (`default="true"`) and
 * configurations of any other type are left out. `projectPath` comes back
 * relative to `$PROJECT_DIR$` (`''` = the project itself), or null-named
 * (skipped) when it uses a macro we cannot resolve.
 */
export function parseGradleRunConfigs(xml: string): GradleRunConfig[] {
  const manager = /<component name="RunManager"[\s\S]*?<\/component>/.exec(xml);
  const scope = xml.includes('<component name="RunManager"') ? (manager?.[0] ?? '') : xml;
  const out: GradleRunConfig[] = [];
  for (const { attrs, body } of elements(scope, 'configuration')) {
    if (attrs.type !== 'GradleRunConfiguration' || attrs.default === 'true' || !attrs.name)
      continue;
    const option = (name: string): string | null => {
      const m = new RegExp(`<option name="${name}" value="([^"]*)"`).exec(body);
      return m ? decodeXml(m[1]) : null;
    };
    const list = /<option name="taskNames">\s*<list>([\s\S]*?)<\/list>/.exec(body)?.[1] ?? '';
    const tasks = [...list.matchAll(/<option value="([^"]*)"/g)].map((m) => decodeXml(m[1]).trim());
    const raw = option('externalProjectPath') ?? '$PROJECT_DIR$';
    const rest = raw.startsWith('$PROJECT_DIR$') ? raw.slice('$PROJECT_DIR$'.length) : null;
    // Another macro (`$USER_HOME$`) or an absolute path elsewhere: not ours to guess.
    if (rest === null || /\$\w+\$/.test(rest)) continue;
    const envBlock = /<option name="env">\s*<map>([\s\S]*?)<\/map>/.exec(body)?.[1] ?? '';
    const env = elements(envBlock, 'entry')
      .map(({ attrs: a }) => [a.key ?? '', a.value ?? ''] as [string, string])
      .filter(([k]) => /^[A-Za-z_]\w*$/.test(k));
    out.push({
      name: attrs.name,
      tasks: tasks.filter(Boolean),
      scriptParameters: (option('scriptParameters') ?? '').trim(),
      projectPath: rest.replace(/^\/+|\/+$/g, ''),
      env,
      temporary: attrs.temporary === 'true',
    });
  }
  return out;
}

/** Characters a Windows shell acts on even when the IDE meant them literally. */
const WINDOWS_ACTIVE = /[%!^&|<>$`\r\n]/;

/** The line a Gradle run configuration runs, from the folder the session opens in. */
export function gradleRunCommand(
  cfg: GradleRunConfig,
  opts: { dir: string; hasWrapper: boolean; platform: Platform },
): string | null {
  if (cfg.tasks.length === 0) return null;
  const shell = shellFor(opts.platform);
  const win = opts.platform === 'win32';
  const words = [...cfg.tasks, ...(cfg.scriptParameters ? [cfg.scriptParameters] : [])];
  if (win && (words.some((w) => WINDOWS_ACTIVE.test(w)) || cfg.env.length > 0)) return null;
  const cd = cdPrefix(opts.dir, shell);
  if (cd === null) return null;
  let target = '';
  if (cfg.projectPath) {
    const p = shell.quote(cfg.projectPath);
    if (p === null) return null;
    target = ` -p ${p}`;
  }
  const env = cfg.env.map(([k, v]) => `${k}=${shellWord(v)} `).join('');
  return `${cd}${env}${shell.gradle(opts.hasWrapper)}${target} ${words.join(' ')}`;
}

// ── Gradle build (the fallback without IDE files) ──

/** Drop `//` and block comments from a Gradle script (strings kept). */
function stripGradleComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');
}

/** The project paths a settings script includes, in order (`:core:ui`). */
export function gradleIncludes(settings: string): string[] {
  const text = stripGradleComments(settings);
  const out: string[] = [];
  const add = (args: string): void => {
    for (const m of args.matchAll(/["']([^"'$]+)["']/g)) {
      const p = m[1].trim();
      const path = p.startsWith(':') ? p : `:${p}`;
      if (/^(:[\w.-]+)+$/.test(path) && !out.includes(path)) out.push(path);
    }
  };
  for (const m of text.matchAll(/\binclude\s*\(([^)]*)\)/g)) add(m[1]);
  for (const m of text.matchAll(/^\s*include\s+(['"][^\n]*)$/gm)) add(m[1]);
  return out;
}

/** Whether a module's build script applies the Android application plugin. */
export function isAndroidApp(build: string): boolean {
  return /\bandroid[.-]application\b/.test(stripGradleComments(build));
}

/** The body of the first `name { … }` block, braces matched. */
function block(text: string, name: string): string | null {
  const m = new RegExp(`\\b${name}\\s*\\{`).exec(text);
  if (!m) return null;
  let depth = 1;
  const start = m.index + m[0].length;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(start, i);
  }
  return null;
}

/** The top-level entries of a `productFlavors { … }` body: name + own body. */
function flavorEntries(body: string): { name: string; body: string }[] {
  const out: { name: string; body: string }[] = [];
  const re =
    /(?:(?:create|register|maybeCreate|getByName)\s*\(\s*["']([\w-]+)["']\s*\)|([A-Za-z_]\w*))\s*\{/y;
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    if (depth === 0 && !/\w/.test(body[i - 1] ?? '')) {
      re.lastIndex = i;
      const m = re.exec(body);
      if (m) {
        const start = i + m[0].length;
        let d = 1;
        let j = start;
        for (; j < body.length && d > 0; j++) d += body[j] === '{' ? 1 : body[j] === '}' ? -1 : 0;
        out.push({ name: m[1] ?? m[2], body: body.slice(start, j - 1) });
        i = j - 1;
        continue;
      }
    }
    if (body[i] === '{') depth++;
    else if (body[i] === '}') depth--;
  }
  return out;
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The debug variant names of an app module (`developmentDebug`), `['debug']`
 * with no flavors, or null when the flavors cannot be read with confidence
 * (several dimensions without each flavor naming its own).
 */
export function debugVariants(build: string): string[] | null {
  return debugVariantFlavors(build)?.map((v) => v.name) ?? null;
}

/** `debugVariants` with the flavors each one combines, in dimension order. */
export function debugVariantFlavors(build: string): { name: string; flavors: string[] }[] | null {
  const text = stripGradleComments(build);
  const flavorsBody = block(text, 'productFlavors');
  if (!flavorsBody) return [{ name: 'debug', flavors: [] }];
  const flavors = flavorEntries(flavorsBody);
  if (flavors.length === 0) return [{ name: 'debug', flavors: [] }];
  const dims: string[] = [];
  for (const m of text.matchAll(/flavorDimensions[^\n]*/g)) {
    for (const s of m[0].matchAll(/["']([\w-]+)["']/g)) if (!dims.includes(s[1])) dims.push(s[1]);
  }
  let combos: string[][];
  if (dims.length <= 1) {
    combos = flavors.map((f) => [f.name]);
  } else {
    const byDim = dims.map(() => [] as string[]);
    for (const f of flavors) {
      const dim = /\bdimension\s*=?\s*["']([\w-]+)["']/.exec(f.body)?.[1];
      const at = dim ? dims.indexOf(dim) : -1;
      if (at === -1) return null;
      byDim[at].push(f.name);
    }
    combos = byDim.reduce<string[][]>(
      (acc, names) => acc.flatMap((c) => names.map((n) => [...c, n])),
      [[]],
    );
  }
  const variants = combos.map((parts) => ({
    name: parts.map((p, i) => (i === 0 ? p : cap(p))).join('') + 'Debug',
    flavors: parts,
  }));
  return variants.length > MAX_VARIANTS ? null : variants;
}

/** A plain application id / bundle id: dotted words, nothing a shell reads. */
const APP_ID = /^[A-Za-z][\w-]*(\.[A-Za-z0-9_][\w-]*)+$/;

/**
 * A setting's string value in a Gradle block: the literal, null when the key
 * is set some other way (a variable, `.set(…)`, string templates) - a value
 * we would only guess - and undefined when the block never names it.
 */
function gradleString(body: string, key: string): string | null | undefined {
  const m = new RegExp(`(?:^|[^\\w.])${key}\\s*(?:=\\s*|\\s+)(["'])([^"'$\\\\\\n]*)\\1`).exec(body);
  if (m) return m[2];
  return new RegExp(`(?:^|[^\\w.])${key}(?![\\w])`).test(body) ? null : undefined;
}

/**
 * The application id a debug variant installs under: the flavors' own id or
 * else `defaultConfig`'s (else the `namespace`, as the Android plugin does),
 * then the suffixes of `defaultConfig`, each flavor and the debug build type.
 * Null when any part of it is not a plain literal - a run row that launches
 * the wrong package is worse than none.
 */
export function applicationIdOf(build: string, flavors: string[]): string | null {
  const text = stripGradleComments(build);
  const defaults = block(text, 'defaultConfig') ?? '';
  const flavorBodies = flavors.map((name) => {
    const body = block(text, 'productFlavors');
    return (body ? flavorEntries(body) : []).find((f) => f.name === name)?.body ?? '';
  });
  let id: string | null | undefined;
  // The first dimension's flavor wins an id set in several.
  for (const body of [...flavorBodies].reverse()) {
    const own = gradleString(body, 'applicationId');
    if (own === null) return null;
    if (own !== undefined) id = own;
  }
  if (id === undefined) id = gradleString(defaults, 'applicationId');
  if (id === undefined) id = gradleString(text, 'namespace');
  if (!id) return null;
  const types = block(text, 'buildTypes');
  const debug = (types ? flavorEntries(types) : []).find((t) => t.name === 'debug')?.body ?? '';
  for (const body of [defaults, ...flavorBodies, debug]) {
    const suffix = gradleString(body, 'applicationIdSuffix');
    if (suffix === null) return null;
    if (suffix) id += suffix.startsWith('.') ? suffix : `.${suffix}`;
  }
  return APP_ID.test(id) ? id : null;
}

/** Where `adb` is: on PATH, else the SDK's default folder on this platform. */
function adbWord(platform: Platform): string {
  const home = platform === 'darwin' ? '$HOME/Library/Android/sdk' : '$HOME/Android/Sdk';
  return `"$(command -v adb || printf '%s' "\${ANDROID_HOME:-\${ANDROID_SDK_ROOT:-${home}}}/platform-tools/adb")"`;
}

/**
 * The Android run row's line: install the variant, then launch the app's
 * launcher activity - both on the session's device when the dock named one
 * (`DOUBLE0_DEVICE`, passed as `ANDROID_SERIAL`, which Gradle's install and
 * adb both honour), else wherever they go by themselves.
 */
export function androidRunCommand(opts: {
  cd: string;
  gradle: string;
  task: string;
  appId: string;
  platform: Platform;
}): string {
  const serial = 'env ${DOUBLE0_DEVICE:+ANDROID_SERIAL="$DOUBLE0_DEVICE"}';
  return (
    `${opts.cd}${serial} ${opts.gradle} ${opts.task} && ` +
    `${serial} ${adbWord(opts.platform)} shell monkey -p ${opts.appId} -c android.intent.category.LAUNCHER 1`
  );
}

// ── Xcode ──

export type XcodeScheme = {
  name: string;
  /** The launched target's id in the project (`BlueprintIdentifier`). */
  target: string | null;
  /** LaunchAction's configuration (`Debug`, `DevelopmentDebug`). */
  configuration: string;
  /** The `.app` the scheme launches, when it launches one. */
  app: string | null;
  testable: boolean;
};

export function parseXcscheme(name: string, xml: string): XcodeScheme {
  const launch = elements(xml, 'LaunchAction')[0];
  const test = elements(xml, 'TestAction')[0];
  const runnable = launch ? (elements(launch.body, 'BuildableProductRunnable')[0]?.body ?? '') : '';
  const ref = elements(runnable, 'BuildableReference')[0]?.attrs;
  const app = ref?.BuildableName?.endsWith('.app') ? ref.BuildableName : null;
  const target =
    ref?.BlueprintIdentifier && /^\w+$/.test(ref.BlueprintIdentifier)
      ? ref.BlueprintIdentifier
      : null;
  const testable =
    !!test &&
    (elements(test.body, 'TestableReference').some((t) => t.attrs.skipped !== 'YES') ||
      /<TestPlanReference\b/.test(test.body));
  return {
    name,
    target,
    configuration: launch?.attrs.buildConfiguration || 'Debug',
    app,
    testable,
  };
}

/** Scheme names the user hid in Xcode (`xcschememanagement.plist` › `isShown` false). */
export function hiddenSchemes(plist: string): Set<string> {
  const out = new Set<string>();
  for (const m of plist.matchAll(
    /<key>([^<]+)\.xcscheme(?:_\^#shared#\^_)?<\/key>\s*<dict>([\s\S]*?)<\/dict>/g,
  )) {
    if (/<key>isShown<\/key>\s*<false\/>/.test(m[2])) out.add(decodeXml(m[1]));
  }
  return out;
}

/** The body of the object `id` in a `project.pbxproj` (`ID = { … };`, a comment allowed after the id), comments dropped. */
function pbxObject(pbx: string, id: string): string | null {
  const m = new RegExp(`(?:^|\\s)${id}(?:\\s*/\\*[^*]*\\*/)?\\s*=\\s*\\{`, 'm').exec(pbx);
  if (!m) return null;
  let depth = 1;
  const start = m.index + m[0].length;
  for (let i = start; i < pbx.length; i++) {
    if (pbx[i] === '{') depth++;
    else if (pbx[i] === '}' && --depth === 0)
      return pbx.slice(start, i).replace(/\/\*[\s\S]*?\*\//g, '');
  }
  return null;
}

const pbxValue = (raw: string): string => raw.trim().replace(/^"(.*)"$/, '$1');

/**
 * The bundle id a target builds under in one configuration, read off the
 * project (`PRODUCT_BUNDLE_IDENTIFIER`). Null when it is not a plain value
 * there - a `$(…)` expansion or an `.xcconfig` setting is the build's to
 * resolve, and the logs then follow nothing rather than the wrong app.
 */
export function bundleIdOf(pbx: string, target: string, configuration: string): string | null {
  const list = /buildConfigurationList = (\w+)/.exec(pbxObject(pbx, target) ?? '')?.[1];
  const configs = /buildConfigurations = \(([^)]*)\)/.exec(
    list ? (pbxObject(pbx, list) ?? '') : '',
  );
  for (const id of configs?.[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) ?? []) {
    const body = pbxObject(pbx, id);
    if (!body) continue;
    const name = /(?:^|[\s;{])name = ([^;]+);/.exec(body)?.[1];
    if (!name || pbxValue(name) !== configuration) continue;
    const raw = /PRODUCT_BUNDLE_IDENTIFIER = ([^;]+);/.exec(body)?.[1];
    const value = raw ? pbxValue(raw) : '';
    return APP_ID.test(value) ? value : null;
  }
  return null;
}

/** The UDID of the first booted simulator, read at run time. */
const BOOTED_UDID =
  "$(xcrun simctl list devices booted | grep -m1 -oE '[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}')";
/** The UDID of the first iPhone simulator that could boot, read at run time. */
const AVAILABLE_IPHONE_UDID =
  "$(xcrun simctl list devices available | grep -m1 'iPhone' | grep -m1 -oE '[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}')";

/**
 * The run row's steps with the device tab there: the session's simulator
 * (`DOUBLE0_DEVICE`, set by the dock), else the first booted one, else the
 * first iPhone that can boot - booted headless with `simctl` while the build
 * runs, never in the simulator's own window. Install and launch target its
 * UDID, never `booted` (several may run).
 */
function deviceRunSteps(build: string, app: string): string[] {
  return [
    // One group: an assignment whose `$(…)` found nothing fails, and the
    // next fallback must still run.
    `{ DOUBLE0_DEVICE="\${DOUBLE0_DEVICE:-${BOOTED_UDID}}"; DOUBLE0_DEVICE="\${DOUBLE0_DEVICE:-${AVAILABLE_IPHONE_UDID}}"; [ -n "$DOUBLE0_DEVICE" ] || { printf '%s\\n' 'No iOS simulator to run on - add one in Xcode' >&2; false; }; }`,
    // Started now, waited for after the build: the boot overlaps it.
    `{ (xcrun simctl boot "$DOUBLE0_DEVICE" >/dev/null 2>&1 &); true; }`,
    build,
    `xcrun simctl bootstatus "$DOUBLE0_DEVICE" -b >/dev/null`,
    `xcrun simctl install "$DOUBLE0_DEVICE" "${app}"`,
    `xcrun simctl launch --console-pty --terminate-running-process "$DOUBLE0_DEVICE" "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${app}/Info.plist")"`,
  ];
}

/**
 * The rows of one scheme: run on the booted simulator (an iOS app), build,
 * and test when the scheme has tests. `container` is `-project x` /
 * `-workspace x`; `derivedData` is the scheme's own build folder (a
 * `$HOME`-relative POSIX path), so run knows where the `.app` lands.
 */
export function xcodeSchemeCommands(
  scheme: XcodeScheme,
  opts: {
    container: string;
    derivedData: string;
    ios: boolean;
    keyPrefix: string;
    /** The device tab is there: run on the session's device (DetectOptions). */
    devices?: boolean;
    /** The app's bundle id, when the project names it plainly. */
    bundleId?: string | null;
  },
): DetectedCommand[] {
  const s = `-scheme ${shellWord(scheme.name)}`;
  const cfg = `-configuration ${shellWord(scheme.configuration)}`;
  const base = `xcodebuild ${opts.container} ${s}`;
  const out: DetectedCommand[] = [];
  if (opts.ios && scheme.app) {
    const app = `${opts.derivedData}/Build/Products/${dqLiteral(scheme.configuration)}-iphonesimulator/${dqLiteral(scheme.app)}`;
    const build = `${base} ${cfg} -destination 'generic/platform=iOS Simulator' -derivedDataPath "${opts.derivedData}" build`;
    if (opts.devices) {
      out.push({
        key: `${opts.keyPrefix}:${scheme.name}:run`,
        name: scheme.name,
        command: deviceRunSteps(build, app).join(' && '),
        detail: `build ${scheme.configuration}, install and launch on the session's simulator`,
        device: { platform: 'ios', ...(opts.bundleId ? { appId: opts.bundleId } : {}) },
      });
    }
  }
  if (opts.ios && scheme.app && !opts.devices) {
    const app = `${opts.derivedData}/Build/Products/${dqLiteral(scheme.configuration)}-iphonesimulator/${dqLiteral(scheme.app)}`;
    const command = [
      'open -a Simulator',
      `${base} ${cfg} -destination 'generic/platform=iOS Simulator' -derivedDataPath "${opts.derivedData}" build`,
      `xcrun simctl install booted "${app}"`,
      `xcrun simctl launch --console-pty --terminate-running-process booted "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${app}/Info.plist")"`,
    ].join(' && ');
    out.push({
      key: `${opts.keyPrefix}:${scheme.name}:run`,
      name: scheme.name,
      command,
      detail: `build ${scheme.configuration}, install and launch on the booted simulator`,
    });
  }
  const dest = opts.ios ? " -destination 'generic/platform=iOS Simulator'" : '';
  const build = `${base} ${cfg}${dest} build`;
  out.push({
    key: `${opts.keyPrefix}:${scheme.name}:build`,
    name: `${scheme.name} (build)`,
    command: build,
    detail: build,
  });
  if (scheme.testable) {
    const test = opts.ios
      ? `${base} -destination "id=${BOOTED_UDID}" test`
      : `${base} -destination 'platform=macOS' test`;
    out.push({
      key: `${opts.keyPrefix}:${scheme.name}:test`,
      name: `${scheme.name} (test)`,
      command: test,
      detail: opts.ios ? 'test on the booted simulator' : test,
    });
  }
  return out;
}

/** Whether a project builds only for macOS (no iOS simulator rows then). */
export function isMacOnly(pbxproj: string | null): boolean {
  if (!pbxproj) return false;
  return (
    /SDKROOT = macosx;/.test(pbxproj) && !/SDKROOT = (iphoneos|auto);|iphonesimulator/.test(pbxproj)
  );
}

// ── the scan ──

async function folders(root: string, fs: DetectFs): Promise<string[]> {
  const children = (await fs.listDirs(root))
    .filter((n) => !n.startsWith('.') && !SKIPPED.has(n) && !/\.(xcodeproj|xcworkspace)$/.test(n))
    .sort();
  return ['', ...(children.length > MAX_CHILDREN ? [] : children)];
}

async function gradleGroups(
  root: string,
  dir: string,
  files: string[],
  fs: DetectFs,
  platform: Platform,
  path: PathModule,
  opts: DetectOptions,
): Promise<DetectedGroup[]> {
  const settingsName = ['settings.gradle.kts', 'settings.gradle'].find((f) => files.includes(f));
  if (!settingsName) return [];
  const at = dir ? path.join(root, dir) : root;
  const shell = shellFor(platform);
  const hasWrapper = files.includes(platform === 'win32' ? 'gradlew.bat' : 'gradlew');
  const gradle = shell.gradle(hasWrapper);
  const cd = cdPrefix(dir, shell);
  if (cd === null) return [];
  const where = dir ? ` (${dir})` : '';
  const groups: DetectedGroup[] = [];

  // Run configurations an IDE saved: shared ones first, then the workspace's.
  const configs: GradleRunConfig[] = [];
  const sources: string[] = [];
  for (const sub of ['.run', path.join('.idea', 'runConfigurations')]) {
    const folder = path.join(at, sub);
    for (const f of (await fs.listFiles(folder)).filter((n) => n.endsWith('.xml')).sort()) {
      sources.push(path.join(folder, f));
    }
  }
  sources.push(path.join(at, '.idea', 'workspace.xml'));
  for (const file of sources) {
    const text = await fs.readText(file);
    if (text) configs.push(...parseGradleRunConfigs(text));
  }
  const seen = new Set<string>();
  const ordered = [...configs.filter((c) => !c.temporary), ...configs.filter((c) => c.temporary)];
  const runCommands: DetectedCommand[] = [];
  for (const cfg of ordered) {
    if (seen.has(cfg.name)) continue;
    seen.add(cfg.name);
    const command = gradleRunCommand(cfg, { dir, hasWrapper, platform });
    if (!command) continue;
    runCommands.push({
      key: `gradle-run:${dir}:${cfg.name}`,
      name: cfg.name,
      command,
      detail: command,
    });
  }
  if (runCommands.length > 0) {
    groups.push({
      id: `gradle-run:${dir}`,
      kind: 'gradle',
      label: `Run configurations${where}`,
      runner: gradle,
      commands: runCommands,
    });
  }

  // The build itself: install / assemble each Android app module, test, clean.
  const settings = await fs.readText(path.join(at, settingsName));
  const tasks: DetectedCommand[] = [];
  const task = (name: string): void => {
    const command = `${cd}${gradle} ${name}`;
    tasks.push({
      key: `gradle:${dir}:${name}`,
      name: name.replace(/^:/, ''),
      command,
      detail: command,
    });
  };
  for (const project of settings ? gradleIncludes(settings) : []) {
    const moduleDir = path.join(at, ...project.slice(1).split(':'));
    const build =
      (await fs.readText(path.join(moduleDir, 'build.gradle.kts'))) ??
      (await fs.readText(path.join(moduleDir, 'build.gradle')));
    if (!build || !isAndroidApp(build)) continue;
    const variants = debugVariantFlavors(build);
    // Install, then launch on the session's device - POSIX shells only (the
    // line is `env` + `$(…)`), and only for an id the build names plainly.
    if (opts.devices && platform !== 'win32') {
      for (const v of variants ?? []) {
        const appId = applicationIdOf(build, v.flavors);
        if (!appId) continue;
        const command = androidRunCommand({
          cd,
          gradle,
          task: `${project}:install${cap(v.name)}`,
          appId,
          platform,
        });
        tasks.push({
          key: `gradle-launch:${dir}:${project}:${v.name}`,
          name: `${project.replace(/^:/, '')} (run ${v.name})`,
          command,
          detail: `install ${v.name} and launch ${appId} on the session's device`,
          device: { platform: 'android', appId },
        });
      }
    }
    for (const v of variants ?? []) task(`${project}:install${cap(v.name)}`);
    task(`${project}:assembleDebug`);
  }
  task('test');
  task('clean');
  groups.push({
    id: `gradle:${dir}`,
    kind: 'gradle',
    label: dir ? `${dir}/${settingsName}` : settingsName,
    runner: gradle,
    commands: tasks,
  });
  return groups;
}

async function xcodeGroups(
  root: string,
  dir: string,
  dirs: string[],
  fs: DetectFs,
  path: PathModule,
  opts: DetectOptions,
): Promise<DetectedGroup[]> {
  const at = dir ? path.join(root, dir) : root;
  const rel = (name: string): string => (dir ? `${dir}/${name}` : name);
  const workspace = dirs.find((d) => d.endsWith('.xcworkspace'));
  const groups: DetectedGroup[] = [];

  const schemesIn = async (container: string): Promise<{ name: string; file: string }[]> => {
    const out: { name: string; file: string }[] = [];
    const shared = path.join(container, 'xcshareddata', 'xcschemes');
    for (const f of await fs.listFiles(shared)) {
      if (f.endsWith('.xcscheme'))
        out.push({ name: f.slice(0, -'.xcscheme'.length), file: path.join(shared, f) });
    }
    const userData = path.join(container, 'xcuserdata');
    for (const user of await fs.listDirs(userData)) {
      const folder = path.join(userData, user, 'xcschemes');
      const plist = await fs.readText(path.join(folder, 'xcschememanagement.plist'));
      const hidden = plist ? hiddenSchemes(plist) : new Set<string>();
      for (const f of await fs.listFiles(folder)) {
        const name = f.slice(0, -'.xcscheme'.length);
        if (f.endsWith('.xcscheme') && !hidden.has(name))
          out.push({ name, file: path.join(folder, f) });
      }
    }
    return out;
  };

  for (const project of dirs.filter((d) => d.endsWith('.xcodeproj')).sort()) {
    // A workspace beside the project (CocoaPods) is what builds it.
    const containerName = workspace ?? project;
    const flag = `${workspace ? '-workspace' : '-project'} ${shellWord(rel(containerName))}`;
    const pbx = await fs.readText(path.join(at, project, 'project.pbxproj'));
    const ios = !isMacOnly(pbx);
    const found = [
      ...(await schemesIn(path.join(at, project))),
      ...(workspace ? await schemesIn(path.join(at, workspace)) : []),
    ];
    const hash = createHash('sha1').update(path.join(at, containerName)).digest('hex').slice(0, 8);
    const stem = containerName.replace(/\.(xcodeproj|xcworkspace)$/, '').replace(/[^\w.-]/g, '_');
    const derivedData = `$HOME/Library/Developer/Xcode/DerivedData/double0-${stem}-${hash}`;
    const seen = new Set<string>();
    const commands: DetectedCommand[] = [];
    for (const { name, file } of found.sort((a, b) => a.name.localeCompare(b.name))) {
      if (seen.has(name)) continue;
      seen.add(name);
      const text = await fs.readText(file);
      if (!text) continue;
      const scheme = parseXcscheme(name, text);
      commands.push(
        ...xcodeSchemeCommands(scheme, {
          container: flag,
          derivedData,
          ios,
          keyPrefix: `xcode:${rel(project)}`,
          devices: opts.devices,
          bundleId:
            opts.devices && pbx && scheme.target
              ? bundleIdOf(pbx, scheme.target, scheme.configuration)
              : null,
        }),
      );
    }
    if (commands.length === 0) continue;
    groups.push({
      id: `xcode:${rel(project)}`,
      kind: 'xcode',
      label: rel(containerName),
      runner: 'xcodebuild',
      commands,
    });
  }
  return groups;
}

/** The mobile groups under `root`: Gradle (any OS) and Xcode (macOS only). */
export async function detectMobileCommands(
  root: string,
  fs: DetectFs,
  platform: Platform = process.platform,
  path: PathModule = nodePath,
  opts: DetectOptions = {},
): Promise<DetectedGroup[]> {
  const groups: DetectedGroup[] = [];
  // A sub-folder's Gradle settings under a Gradle root belong to the root's
  // build (an included build, `build-logic`), never a project of their own.
  let gradleRoot = false;
  for (const dir of await folders(root, fs)) {
    const at = dir ? path.join(root, dir) : root;
    const files = await fs.listFiles(at);
    if (!dir || !gradleRoot) {
      const found = await gradleGroups(root, dir, files, fs, platform, path, opts);
      if (!dir && found.length > 0) gradleRoot = true;
      groups.push(...found);
    }
    if (platform === 'darwin') {
      const dirs = (await fs.listDirs(at)).filter((d) => /\.(xcodeproj|xcworkspace)$/.test(d));
      if (dirs.length > 0) groups.push(...(await xcodeGroups(root, dir, dirs, fs, path, opts)));
    }
  }
  return groups;
}
