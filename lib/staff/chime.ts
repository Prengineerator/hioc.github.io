// Shared new-order chime (S2). A single module-level AudioContext, reused for
// every alert. Browsers block audio until a user gesture, so the context is
// created early and resumed on the first gesture (StaffShell) — or at once in
// the desktop app, which allows audio without a gesture. "Ready" is always the
// live context state, never a remembered flag, so a context the browser later
// suspends shows as blocked again. Synth-only loud square-wave alarm; no asset.

let ctx: AudioContext | null = null;
let pendingResume: Promise<void> | null = null;
const listeners = new Set<() => void>();

/** Longest unlockChime waits for resume(); without a gesture it can stay pending forever. */
const UNLOCK_WAIT_MS = 400;

type AudioContextCtor = typeof AudioContext;

function notify(): void {
  for (const cb of Array.from(listeners)) {
    try {
      cb();
    } catch {
      // A bad subscriber must not break the others.
    }
  }
}

function ensureCtx(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (!ctx) {
    const Ctor: AudioContextCtor | undefined =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: AudioContextCtor }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      // Safari/iPad: play like media so the silent switch does not mute the alarm.
      const session = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
      if (session) session.type = 'playback';
    } catch {
      // Unsupported — the alarm still plays on the default session.
    }
    const created = new Ctor();
    created.addEventListener?.('statechange', notify);
    ctx = created;
  }
  return ctx;
}

function isRunning(c: AudioContext): boolean {
  return c.state === 'running';
}

/** One resume at a time: callers share the pending attempt instead of stacking. */
function requestResume(c: AudioContext): Promise<void> {
  if (!pendingResume) {
    let started: Promise<void>;
    try {
      started = Promise.resolve(c.resume());
    } catch {
      started = Promise.resolve();
    }
    const attempt = started
      .catch(() => {})
      .then(() => {
        if (pendingResume === attempt) pendingResume = null;
      });
    pendingResume = attempt;
  }
  return pendingResume;
}

/**
 * Create the context and try to start it. Call it from a gesture, or on mount
 * (it works without one where the shell allows autoplay). Never hangs: it waits
 * a moment for resume() and reports the state it got. Returns whether audio runs.
 */
export async function unlockChime(): Promise<boolean> {
  const c = ensureCtx();
  if (!c) return false;
  try {
    // 'interrupted' is iOS's suspended (a call, the app in the background).
    const state: string = c.state;
    if (state === 'suspended' || state === 'interrupted') {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        requestResume(c),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, UNLOCK_WAIT_MS);
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  } catch {
    // Fall through to the live state.
  }
  notify();
  return isRunning(c);
}

/** True while the audio context is actually running (the live state). */
export function isChimeUnlocked(): boolean {
  return ctx !== null && isRunning(ctx);
}

/** Calls cb whenever the audio state may have changed. Returns an unsubscribe. */
export function onChimeStateChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** Test-only: forget the context, pending resume and subscribers. */
export function __resetChimeForTests(): void {
  ctx = null;
  pendingResume = null;
  listeners.clear();
}

// Loud, urgent four-pulse "nee-naw" alarm (square wave cuts through cafe noise).
function render(c: AudioContext): void {
  const now = c.currentTime;
  const pulses = [
    { freq: 988, start: 0.0, duration: 0.2 },
    { freq: 1319, start: 0.22, duration: 0.2 },
    { freq: 988, start: 0.44, duration: 0.2 },
    { freq: 1319, start: 0.66, duration: 0.26 },
  ];
  for (const { freq, start, duration } of pulses) {
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = 'square';
    osc.frequency.value = freq;
    const t0 = now + start;
    const t1 = t0 + duration;
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(0.55, t0 + 0.015);
    gain.gain.setValueAtTime(0.55, t1 - 0.03);
    gain.gain.linearRampToValueAtTime(0, t1);
    osc.connect(gain);
    gain.connect(c.destination);
    osc.start(t0);
    osc.stop(t1 + 0.02);
  }
}

/**
 * Plays the alarm. Creates the context if needed; if it is not running, makes
 * one resume attempt (not one per call) and rings once it succeeds. Never throws.
 */
export function playChime(): void {
  try {
    const c = ensureCtx();
    if (!c) return;
    if (isRunning(c)) {
      render(c);
      return;
    }
    if (pendingResume) return; // an attempt is already waiting; do not stack
    void requestResume(c).then(() => {
      try {
        if (isRunning(c)) render(c);
      } catch {
        // Audio blocked/unavailable — never break the board.
      }
    });
  } catch {
    // Audio blocked/unavailable — never break the board.
  }
}
