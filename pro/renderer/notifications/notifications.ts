import { agentSessionsCollection, type AgentSession } from '@renderer/lib/collections';
import { getNotificationSettings, type NotificationSoundId } from './settings';
import { isSessionWatched } from '@renderer/lib/session/attention';
import { getSessionActivity } from '@renderer/lib/session/activity';
import { waitingLine } from '@renderer/lib/session/activity-text';
import { getSessionQuestion } from '@renderer/lib/session/questions';

type SessionStatus = AgentSession['status'];

/**
 * Desk-side alerts when a session needs you: a session that starts waiting on
 * input raises an OS notification and a sound; a running agent that finishes
 * raises its own notification and a softer sound. Both are suppressed for the
 * session you're actively looking at (on screen in a focused window) and
 * rate-limited per session, and each channel honors its own toggle in Settings
 * → Notifications (desktop alerts on/off, sounds on/off, which sound).
 *
 * Per-window: each window only drives alerts for the sessions whose shells it owns
 * (see observeSessionStatus), so there's no cross-window duplication.
 */

/** Navigate-to-session handler, wired by the host so clicking a notice opens it. */
let activateSession: ((sessionId: string) => void) | null = null;

export function setSessionActivator(fn: ((sessionId: string) => void) | null): void {
  activateSession = fn;
}

const lastSignalAt = new Map<string, number>();
const COOLDOWN_MS = 4_000;

// --- Sound (Web Audio, no bundled assets) -----------------------------------

let audioCtx: AudioContext | null = null;

type ToneStep = { freq: number; start: number; dur: number };
type SoundPreset = { type: OscillatorType; gain: number; steps: ToneStep[] };

/** The selectable alert sounds, synthesized as short tone sequences. */
const SOUND_PRESETS: Record<NotificationSoundId, SoundPreset> = {
  chime: {
    type: 'sine',
    gain: 0.12,
    steps: [
      { freq: 660, start: 0, dur: 0.14 },
      { freq: 880, start: 0.12, dur: 0.18 },
    ],
  },
  ping: { type: 'sine', gain: 0.14, steps: [{ freq: 988, start: 0, dur: 0.2 }] },
  pluck: {
    type: 'triangle',
    gain: 0.16,
    steps: [
      { freq: 440, start: 0, dur: 0.07 },
      { freq: 660, start: 0.05, dur: 0.12 },
    ],
  },
  marimba: {
    type: 'triangle',
    gain: 0.16,
    steps: [
      { freq: 523.25, start: 0, dur: 0.16 },
      { freq: 783.99, start: 0.12, dur: 0.24 },
    ],
  },
};
/** Play a preset's soft sine/triangle "blips" (gentle envelope, low gain). */
function playPreset(preset: SoundPreset): void {
  try {
    audioCtx ??= new AudioContext();
    const ctx = audioCtx;
    // Left suspended until a user gesture by the autoplay policy; the user has
    // clicked around the app by now, so resuming is allowed.
    if (ctx.state === 'suspended') void ctx.resume();
    const t0 = ctx.currentTime;
    for (const s of preset.steps) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = preset.type;
      osc.frequency.value = s.freq;
      gain.gain.setValueAtTime(0.0001, t0 + s.start);
      gain.gain.exponentialRampToValueAtTime(preset.gain, t0 + s.start + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + s.start + s.dur);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0 + s.start);
      osc.stop(t0 + s.start + s.dur + 0.02);
    }
  } catch {
    // Audio unavailable or blocked - a missing chime is not worth surfacing.
  }
}

/** Play one alert sound now - used to preview a pick in Settings (unconditional:
 * it's a deliberate user action, so it ignores the sound-enabled toggles). */
export function playNotificationSound(sound: NotificationSoundId): void {
  playPreset(SOUND_PRESETS[sound]);
}

/** The Settings "Test" button: do exactly what a real needs-input alert would
 * with the current settings - show the OS notification if desktop alerts are
 * on, play the alert sound if sounds are on. (The button is disabled when both
 * are off.)
 *
 * Resolves with an `error` only when the alert never reached the OS. A clean
 * resolve means "handed over", NOT "you saw a banner": the OS decides whether
 * to present one and reports nothing back when it suppresses it (macOS does
 * exactly that during a Focus and while the screen is shared or mirrored;
 * Windows under focus assist). */
export async function previewNotificationAlert(
  sound: NotificationSoundId,
): Promise<{ error?: string }> {
  const settings = getNotificationSettings();
  if (settings.soundEnabled) playPreset(SOUND_PRESETS[sound]);
  if (!settings.enabled) return {};
  const title = 'Test notification';
  const body = 'A session alert will look like this.';
  const bridge = window.api?.notify;
  if (bridge) {
    // Empty id: clicking it focuses the window but activates no session.
    return await bridge.show('', title, body);
  }
  if (typeof Notification === 'undefined') {
    return { error: 'This system does not support desktop notifications' };
  }
  const show = (): { error?: string } => {
    try {
      // `silent` - the preset above is the sound, so the OS shouldn't double up.
      new Notification(title, { body, silent: true });
      return {};
    } catch {
      // Some platforms throw without an installed app identity.
      return { error: 'The system rejected the notification' };
    }
  };
  if (Notification.permission === 'granted') return show();
  if (Notification.permission === 'denied') {
    return { error: 'Notifications are turned off for this app in your system settings' };
  }
  // Permission not decided yet - ask now, so Test can demonstrate the alert.
  const permission = await Notification.requestPermission();
  return permission === 'granted'
    ? show()
    : { error: 'Notifications are turned off for this app in your system settings' };
}

/** Open the OS's own notification settings - where alerts for this app are
 * re-enabled, and where macOS's "allow notifications when mirroring or sharing
 * the display" lives. */
export async function openSystemNotificationSettings(): Promise<{ error?: string }> {
  const bridge = window.api?.notify;
  if (!bridge?.openSystemSettings) {
    return { error: "Open your system's notification settings manually" };
  }
  return await bridge.openSystemSettings();
}

// --- OS notification --------------------------------------------------------
// Shown via the main process when the bridge is up (reliable on macOS, where a
// renderer Notification from an unsigned dev app displays nothing); the
// renderer's own Notification is only a fallback for running in a plain browser.

let notifyClicksWired = false;
/** Route main-process notification clicks to the session activator (once). */
function wireNotifyClicks(): void {
  if (notifyClicksWired) return;
  notifyClicksWired = true;
  window.api?.notify?.onClicked((id) => {
    if (id) activateSession?.(id);
  });
}

function canNotify(): boolean {
  return typeof Notification !== 'undefined' && Notification.permission === 'granted';
}

function osNotify(sessionId: string, title: string, body: string): void {
  const bridge = window.api?.notify;
  if (bridge) {
    wireNotifyClicks();
    void bridge.show(sessionId, title, body);
    return;
  }
  if (!canNotify()) return;
  try {
    // `silent` - we play our own chime, so the OS shouldn't double up.
    const n = new Notification(title, { body, silent: true });
    n.onclick = () => activateSession?.(sessionId);
  } catch {
    // Some platforms throw without an installed app identity - ignore.
  }
}

/**
 * A notice of double0's own that belongs to no session - a usage budget
 * crossed, the Monday usage summary:
 * shown only while desktop alerts are on, no sound.
 */
export function signalInsightsNotice(id: string, title: string, body: string): boolean {
  if (!getNotificationSettings().enabled) return false;
  osNotify(id, title, body);
  return true;
}

/** Ask for notification permission once (no-op if already decided). */
export function primeNotificationPermission(): void {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission();
    }
  } catch {
    // Notifications unsupported in this environment.
  }
}

/**
 * React to one of this window's sessions changing status. "needs-input" → OS
 * notification + its sound; a running agent stopping while you're away
 * ("finished", the unseen mark - see session/attention) → its own OS
 * notification + its own sound. Each alert has independent settings. The
 * on-screen session in a focused window is left alone (its stop lands on
 * plain 'idle' in the first place), and everything respects Settings →
 * Notifications.
 */
export function signalStatusChange(
  sessionId: string,
  prev: SessionStatus,
  next: SessionStatus,
): void {
  const needsInput = next === 'needs-input';
  // "Finished" = an agent that was running (working or waiting) stopped while
  // the user was away: the transition INTO the unseen mark. A stop the user
  // watches lands on plain 'idle' (session/status.ts) and is not an alert.
  const finished = next === 'finished' && (prev === 'active' || prev === 'needs-input');
  if (!needsInput && !finished) return;

  // Don't interrupt for the session the user is already watching.
  if (isSessionWatched(sessionId)) return;

  const settings = getNotificationSettings();
  // Which channels this specific transition uses - each alert has its own pair
  // of toggles.
  const doNotify = needsInput ? settings.enabled : settings.finishedNotificationEnabled;
  const doSound = needsInput ? settings.soundEnabled : settings.finishedSoundEnabled;
  if (!doNotify && !doSound) return;

  const now = Date.now();
  if (now - (lastSignalAt.get(sessionId) ?? 0) < COOLDOWN_MS) return;
  lastSignalAt.set(sessionId, now);

  const label = agentSessionsCollection.get(sessionId)?.label ?? 'Session';
  if (needsInput) {
    // When we know WHAT the agent is asking (a question marker published just
    // before this transition - see session-status) or what it wants to do
    // (the tool it started before its permission dialog), say it instead of
    // the generic line.
    const activity = getSessionActivity(sessionId);
    const body =
      getSessionQuestion(sessionId)?.question ??
      (activity && (activity.current || activity.waiting)
        ? waitingLine(activity)
        : 'Waiting for your input');
    if (doNotify) osNotify(sessionId, label, body);
    if (doSound) playPreset(SOUND_PRESETS[settings.sound]);
  } else {
    if (doNotify) osNotify(sessionId, label, 'Finished - waiting for your reply');
    if (doSound) playPreset(SOUND_PRESETS[settings.finishedSound]);
  }
}

/** What became of a `d0 notify` (pro/main/d0/namespaces/workspace.ts › NotifyOutcome). */
export type AgentNoticeOutcome = 'shown' | 'watched' | 'off' | 'cooldown';

/** The last agent notice per session: a cooldown of their own, apart from the status alerts'. */
const lastNoticeAt = new Map<string, number>();

/**
 * An agent's own word for the user (`d0 notify`): the needs-input alert's desktop and sound
 * switches, the session on
 * screen in a focused window left alone, a per-session cooldown of its own
 * (an agent's notice never hushes a status alert, nor the other way). It is
 * marked as the agent's - "<agent> says" in the title, its words quoted - so
 * it can never pass for one of double0's own alerts ("Waiting for your
 * input"). The text is the agent's: shown as text, already one line.
 */
export function signalAgentNotice(
  sessionId: string,
  text: string,
  from: { agent: string; hostLabel?: string },
): AgentNoticeOutcome {
  if (isSessionWatched(sessionId)) return 'watched';
  const settings = getNotificationSettings();
  if (!settings.enabled && !settings.soundEnabled) return 'off';
  const now = Date.now();
  if (now - (lastNoticeAt.get(sessionId) ?? 0) < COOLDOWN_MS) return 'cooldown';
  lastNoticeAt.set(sessionId, now);
  const label = agentSessionsCollection.get(sessionId)?.label ?? 'Session';
  const title = `${from.agent} says - ${label}${from.hostLabel ? ` on ${from.hostLabel}` : ''}`;
  if (settings.enabled) osNotify(sessionId, title, `\u201c${text}\u201d`);
  if (settings.soundEnabled) playPreset(SOUND_PRESETS[settings.sound]);
  return settings.enabled ? 'shown' : 'off';
}

/** The last rule notice per session: a cooldown of their own. */
const lastRuleNoticeAt = new Map<string, number>();

/**
 * One of the user's automations telling them something about a session:
 * "Has waited for you 10
 * minutes". The needs-input alert's desktop and sound switches apply, the
 * session on screen in a focused window is left alone, and it has a
 * cooldown of its own. The text is double0's (the rule's event), never an
 * agent's.
 */
/** What became of a rule's notice: `sound` = the sound alone (desktop alerts are off). */
export type RuleNoticeOutcome = AgentNoticeOutcome | 'sound';

export function signalRuleNotice(sessionId: string, text: string): RuleNoticeOutcome {
  if (isSessionWatched(sessionId)) return 'watched';
  const settings = getNotificationSettings();
  if (!settings.enabled && !settings.soundEnabled) return 'off';
  const now = Date.now();
  if (now - (lastRuleNoticeAt.get(sessionId) ?? 0) < COOLDOWN_MS) return 'cooldown';
  lastRuleNoticeAt.set(sessionId, now);
  const label = agentSessionsCollection.get(sessionId)?.label ?? 'Session';
  if (settings.enabled) osNotify(sessionId, label, text);
  if (settings.soundEnabled) playPreset(SOUND_PRESETS[settings.sound]);
  return settings.enabled ? 'shown' : 'sound';
}
