import { useEffect } from 'react';
import { djBridge } from '../engine/dj-bridge';
import { syncClock } from '../engine/sync-clock';

/** Alimente l'horloge commune depuis le deck VirtualDJ actif. */
export function useDjSync(): void {
  useEffect(() => {
    let previousDeck = 0;
    let previousTrack: string | null = null;
    return djBridge.subscribe((state) => {
      const master = state.master;
      if (!state.connected || !master.playing || master.bpm <= 0) {
        if (syncClock.getState().source === 'virtual-dj') syncClock.selectSource('local', syncClock.getState().bpm);
        return;
      }
      const trackChanged = previousDeck !== master.deck || previousTrack !== master.trackId;
      if (trackChanged || syncClock.getState().source !== 'virtual-dj') {
        syncClock.selectSource('virtual-dj', master.bpm, master.elapsed);
        previousDeck = master.deck;
        previousTrack = master.trackId;
      }
      syncClock.update({
        sourceTime: master.elapsed,
        wallTime: performance.now() / 1000,
        sourceBpm: master.bpm,
      });
    });
  }, []);
}
