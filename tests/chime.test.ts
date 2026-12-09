import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetChimeForTests,
  isChimeUnlocked,
  onChimeStateChange,
  playChime,
  unlockChime,
} from '@/lib/staff/chime';

// A fake AudioContext: state is set by the test; resume() is scripted.
class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static resumeMode: 'ok' | 'never' = 'ok';
  state: string = 'suspended';
  currentTime = 0;
  destination = {};
  resumeCalls = 0;
  oscillators = 0;
  private handlers: Array<() => void> = [];
  constructor() {
    FakeAudioContext.instances.push(this);
  }
  addEventListener(type: string, cb: () => void) {
    if (type === 'statechange') this.handlers.push(cb);
  }
  setState(next: string) {
    this.state = next;
    this.handlers.forEach((h) => h());
  }
  resume(): Promise<void> {
    this.resumeCalls += 1;
    if (FakeAudioContext.resumeMode === 'never') return new Promise(() => {});
    this.setState('running');
    return Promise.resolve();
  }
  createOscillator() {
    this.oscillators += 1;
    return { type: '', frequency: { value: 0 }, connect() {}, start() {}, stop() {} };
  }
  createGain() {
    return {
      gain: { setValueAtTime() {}, linearRampToValueAtTime() {} },
      connect() {},
    };
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  FakeAudioContext.instances = [];
  FakeAudioContext.resumeMode = 'ok';
  __resetChimeForTests();
  vi.stubGlobal('window', { AudioContext: FakeAudioContext });
  vi.stubGlobal('navigator', {});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('chime', () => {
  it('playChime with no prior unlock creates the context, resumes it and rings', async () => {
    playChime();
    expect(FakeAudioContext.instances).toHaveLength(1);
    const c = FakeAudioContext.instances[0];
    expect(c.resumeCalls).toBe(1);
    await flush();
    expect(c.oscillators).toBeGreaterThan(0);
  });

  it('issues only one pending resume for repeated plays while suspended', async () => {
    FakeAudioContext.resumeMode = 'never';
    playChime();
    playChime();
    playChime();
    await flush();
    expect(FakeAudioContext.instances[0].resumeCalls).toBe(1);
    expect(FakeAudioContext.instances[0].oscillators).toBe(0);
  });

  it('readiness follows the live state and subscribers are told', async () => {
    const seen: boolean[] = [];
    const off = onChimeStateChange(() => seen.push(isChimeUnlocked()));
    expect(isChimeUnlocked()).toBe(false);
    expect(await unlockChime()).toBe(true);
    expect(isChimeUnlocked()).toBe(true);
    FakeAudioContext.instances[0].setState('interrupted');
    expect(isChimeUnlocked()).toBe(false);
    expect(seen[seen.length - 1]).toBe(false);
    expect(seen).toContain(true);
    off();
    const count = seen.length;
    FakeAudioContext.instances[0].setState('running');
    expect(seen).toHaveLength(count);
  });

  it('unlockChime resolves false instead of hanging when resume never settles', async () => {
    FakeAudioContext.resumeMode = 'never';
    vi.useFakeTimers();
    try {
      const p = unlockChime();
      await vi.advanceTimersByTimeAsync(1000);
      await expect(p).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sets the Safari audio session to playback', () => {
    const nav = { audioSession: { type: 'auto' } };
    vi.stubGlobal('navigator', nav);
    playChime();
    expect(nav.audioSession.type).toBe('playback');
  });
});
