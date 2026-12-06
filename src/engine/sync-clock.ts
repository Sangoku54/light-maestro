export type SyncClockSource = 'local' | 'audio' | 'ableton-link' | 'virtual-dj' | 'serato';

export interface SyncClockUpdate {
  /** Temps de la source en secondes. */
  sourceTime: number;
  /** Horloge murale monotone en secondes. */
  wallTime: number;
  sourceBpm?: number;
}

export interface SyncClockState {
  source: SyncClockSource;
  bpm: number;
  currentTime: number;
  offsetMs: number;
  driftMs: number;
}

type Listener = (state: SyncClockState) => void;

/** Horloge commune avec compensation progressive de la dérive source/murale. */
export class SyncClock {
  private state: SyncClockState = {
    source: 'local', bpm: 120, currentTime: 0, offsetMs: 0, driftMs: 0,
  };
  private listeners = new Set<Listener>();
  private initialized = false;
  private lastSourceTime = 0;
  private lastWallTime = 0;

  selectSource(source: SyncClockSource, bpm = this.state.bpm, startTime = this.state.currentTime): void {
    this.state = {
      source,
      bpm: this.sanitizeBpm(bpm),
      currentTime: Math.max(0, startTime),
      offsetMs: 0,
      driftMs: 0,
    };
    this.initialized = false;
    this.emit();
  }

  setTempo(bpm: number): void {
    this.state.bpm = this.sanitizeBpm(bpm);
    this.emit();
  }

  private sanitizeBpm(bpm: number): number {
    return Number.isFinite(bpm) && bpm > 0 ? Math.max(20, Math.min(300, bpm)) : 120;
  }

  update(input: SyncClockUpdate): SyncClockState {
    const wallTime = Math.max(0, input.wallTime);
    const sourceTime = Math.max(0, input.sourceTime);
    if (input.sourceBpm !== undefined) this.state.bpm = this.sanitizeBpm(input.sourceBpm);

    if (!this.initialized) {
      this.initialized = true;
      this.lastSourceTime = sourceTime;
      this.lastWallTime = wallTime;
      this.state.currentTime = Math.max(this.state.currentTime, sourceTime);
      this.state.driftMs = 0;
      this.emit();
      return this.state;
    }

    const sourceDelta = Math.max(0, sourceTime - this.lastSourceTime);
    const wallDelta = Math.max(0, wallTime - this.lastWallTime);
    const error = wallDelta - sourceDelta;
    // 2 % du résidu, borné à 5 ms par mise à jour : pas de saut de phase.
    const correction = Math.max(-0.005, Math.min(0.005, error * 0.02));
    this.state.offsetMs += correction * 1000;
    this.state.currentTime = Math.max(this.state.currentTime, this.state.currentTime + sourceDelta + correction);
    this.state.driftMs = error * 1000 - correction * 1000;
    this.lastSourceTime = sourceTime;
    this.lastWallTime = wallTime;
    this.emit();
    return this.state;
  }

  getState(): SyncClockState { return { ...this.state }; }
  currentTime(): number { return this.state.currentTime; }
  driftMs(): number { return this.state.driftMs; }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.getState());
  }
}

export const syncClock = new SyncClock();
