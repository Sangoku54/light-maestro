import { dmxBridge } from '../utils/dmx-bridge';

export interface DmxRecordedFrame {
  sequence: number;
  timestamp: number;
  universe: number;
  channels: Record<number, number>;
}

export interface DmxRecording {
  version: 1;
  label: string;
  startedAt: number;
  endedAt: number;
  frames: DmxRecordedFrame[];
}

export interface GoldenFrame {
  sequence: number;
  universe: number;
  channels: Record<number, number>;
}

class DmxRecorder {
  private recording = false;
  private label = '';
  private startedAt = 0;
  private frames: DmxRecordedFrame[] = [];
  private last = new Map<number, string>();
  private unsubscribe: (() => void) | null = null;
  private maxFrames = 20000;

  start(label = 'dmx', maxFrames = 20000): void {
    this.stop();
    this.recording = true;
    this.label = label;
    this.startedAt = Date.now();
    this.frames = [];
    this.last.clear();
    this.maxFrames = Math.max(1, Math.min(100000, maxFrames));
    this.unsubscribe = dmxBridge.onPush((universe, channels) => this.capture(universe, channels));
  }

  private capture(universe: number, channels: Record<number, number>): void {
    if (!this.recording || this.frames.length >= this.maxFrames) return;
    const signature = JSON.stringify(channels);
    if (this.last.get(universe) === signature) return;
    this.last.set(universe, signature);
    this.frames.push({
      sequence: this.frames.length,
      timestamp: Date.now(),
      universe,
      channels: { ...channels },
    });
  }

  stop(): DmxRecording {
    this.recording = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    return {
      version: 1,
      label: this.label,
      startedAt: this.startedAt,
      endedAt: Date.now(),
      frames: [...this.frames],
    };
  }

  isRecording(): boolean { return this.recording; }
  frameCount(): number { return this.frames.length; }

  current(): DmxRecording {
    return {
      version: 1,
      label: this.label,
      startedAt: this.startedAt,
      endedAt: Date.now(),
      frames: [...this.frames],
    };
  }
}

export const dmxRecorder = new DmxRecorder();

/** Compare les sorties à des frames dorées et remonte la première divergence. */
export function assertGoldenFrames(
  recording: DmxRecording,
  expected: GoldenFrame[],
  options: { allowExtraFrames?: boolean } = {},
): void {
  if (!options.allowExtraFrames && recording.frames.length !== expected.length) {
    throw new Error(`Golden frame count: expected ${expected.length}, got ${recording.frames.length}`);
  }
  if (recording.frames.length < expected.length) {
    throw new Error(`Golden frame count: expected at least ${expected.length}, got ${recording.frames.length}`);
  }
  for (let index = 0; index < expected.length; index++) {
    const actual = recording.frames[index];
    const golden = expected[index];
    if (!actual) throw new Error(`Missing golden frame ${index}`);
    if (actual.universe !== golden.universe) {
      throw new Error(`Frame ${index} universe: expected ${golden.universe}, got ${actual.universe}`);
    }
    const addresses = new Set([
      ...Object.keys(actual.channels),
      ...Object.keys(golden.channels),
    ].map(Number));
    for (const address of addresses) {
      const expectedValue = golden.channels[address] ?? 0;
      const actualValue = actual.channels[address] ?? 0;
      if (actualValue !== expectedValue) {
        throw new Error(
          `Frame ${index} channel ${address}: expected ${expectedValue}, got ${actualValue}`,
        );
      }
    }
  }
}

export function downloadDmxRecording(recording: DmxRecording): void {
  const blob = new Blob([JSON.stringify(recording, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  const safeLabel = recording.label.replace(/[^a-zA-Z0-9_-]+/g, '-');
  anchor.href = url;
  anchor.download = `${safeLabel || 'dmx'}-${new Date(recording.endedAt).toISOString().replace(/[:.]/g, '-')}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
