import { beforeEach, describe, expect, it } from 'vitest';
import {
  autoscriptCacheKey,
  clearAutoscriptCache,
  generateAutoscriptWithCache,
  type AutoscriptWorkInput,
} from '../engine/autoscript-worker-client';

const input: AutoscriptWorkInput = {
  cues: [{
    time: 0, section: 'drop', effect: 'drop', intensity: 'high', colors: ['#ff0000'],
    color: '#ff0000', strobe: false, movement: 'circle', movementAmplitude: 80,
  }],
  patchedFixtures: [{
    id: 'fx', fixtureDefId: 'mh', manufacturer: 'Test', model: 'MH', fixtureType: 'moving_head',
    modeIndex: 0, modeName: 'm', universeId: 'u1', startAddress: 1,
    channelCount: 3, name: 'FX', tier: 'primary',
  }],
  fixtureDefs: new Map([['mh', {
    id: 'mh', manufacturer: 'Test', model: 'MH', modes: [{ name: 'm', channels: [
      { name: 'Pan', type: 'Pan', offset: 0 }, { name: 'Tilt', type: 'Tilt', offset: 1 },
      { name: 'Dimmer', type: 'Intensity', offset: 2 },
    ] }],
  }]]),
  universes: [{ id: 'u1' }], targetBars: 8, bpm: 120,
};

describe('autoscript Worker — cache et déduplication', () => {
  beforeEach(() => clearAutoscriptCache());

  it('la clé est indépendante de l’ordre d’insertion des Maps', () => {
    const other = new Map([...input.fixtureDefs.entries()].reverse());
    expect(autoscriptCacheKey({ ...input, fixtureDefs: other })).toBe(autoscriptCacheKey(input));
  });

  it('deux appels identiques partagent une seule génération', async () => {
    let calls = 0;
    const fallback = () => {
      calls++;
      return [{ id: 'cached', bars: 8, category: 'Spot', keys: [], positionCue: null }] as any;
    };
    const [a, b] = await Promise.all([
      generateAutoscriptWithCache(input, fallback),
      generateAutoscriptWithCache(input, fallback),
    ]);
    expect(calls).toBe(1);
    expect(a).toBe(b);
    expect((await generateAutoscriptWithCache(input, fallback))[0].id).toBe('cached');
    expect(calls).toBe(1);
  });

  it('un changement de cue ou de patch invalide la clé', () => {
    expect(autoscriptCacheKey({ ...input, targetBars: 16 })).not.toBe(autoscriptCacheKey(input));
    expect(autoscriptCacheKey({
      ...input,
      patchedFixtures: [{ ...input.patchedFixtures[0], startAddress: 100 }],
    })).not.toBe(autoscriptCacheKey(input));
  });
});
