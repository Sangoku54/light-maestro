import { describe, expect, it } from 'vitest';
import { SyncClock } from '../engine/sync-clock';

describe('SyncClock — compensation de dérive', () => {
  it('corrige progressivement sans saut de phase', () => {
    const clock = new SyncClock();
    clock.selectSource('audio', 120, 0);
    clock.update({ sourceTime: 0, wallTime: 100, sourceBpm: 120 });
    clock.update({ sourceTime: 1, wallTime: 101, sourceBpm: 120 });
    const before = clock.update({ sourceTime: 2, wallTime: 102.1, sourceBpm: 120 });
    expect(before.currentTime).toBeCloseTo(2.002, 6);
    expect(before.driftMs).toBeCloseTo(98, 6);
    const after = clock.update({ sourceTime: 3, wallTime: 103.2, sourceBpm: 120 });
    expect(after.currentTime).toBeCloseTo(3.004, 6);
    expect(after.offsetMs).toBeCloseTo(4, 6);
    expect(after.driftMs).toBeLessThan(100);
  });

  it('un changement de source ne fait pas reculer le temps', () => {
    const clock = new SyncClock();
    clock.selectSource('audio', 120, 0);
    clock.update({ sourceTime: 5, wallTime: 100 });
    clock.selectSource('virtual-dj', 130);
    const state = clock.update({ sourceTime: 0, wallTime: 101, sourceBpm: 130 });
    expect(state.currentTime).toBe(5);
    expect(state.source).toBe('virtual-dj');
    expect(state.bpm).toBe(130);
    const later = clock.update({ sourceTime: 1, wallTime: 102, sourceBpm: 130 });
    expect(later.currentTime).toBeGreaterThanOrEqual(5);
  });

  it('borne le tempo et notifie les abonnés', () => {
    const clock = new SyncClock();
    let latestBpm = 0;
    const unsubscribe = clock.subscribe((state) => { latestBpm = state.bpm; });
    clock.setTempo(0);
    expect(latestBpm).toBe(120);
    clock.setTempo(140);
    expect(latestBpm).toBe(140);
    unsubscribe();
  });
});
