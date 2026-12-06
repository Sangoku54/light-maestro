import { beforeEach, describe, expect, it } from 'vitest';
import {
  autoscriptCacheKey,
  clearAutoscriptCache,
  generateAutoscriptIncrementalWithCache,
  generateAutoscriptWithCache,
  type AutoscriptWorkInput,
} from '../engine/autoscript-worker-client';
import { cuesToAutoloopTimelineList } from '../engine/autoscript-bridge';

const input: AutoscriptWorkInput = {
  cues: [{
    time: 0, section: 'drop', effect: 'drop', intensity: 'high', colors: ['#ff0000'],
    color: '#ff0000', strobe: false, movement: 'circle', movementAmplitude: 80,
  }],
  patchedFixtures: [{
    id: 'fx', fixtureDefId: 'mh', manufacturer: 'Test', model: 'MH', fixtureType: 'moving_head',
    modeIndex: 0, modeName: 'm', universeId: 'u1', startAddress: 1,
    channelCount: 6, name: 'FX', tier: 'primary',
  }],
  fixtureDefs: new Map([['mh', {
    id: 'mh', manufacturer: 'Test', model: 'MH', modes: [{ name: 'm', channels: [
      { name: 'Pan', type: 'Pan', offset: 0 }, { name: 'Tilt', type: 'Tilt', offset: 1 },
      { name: 'Dimmer', type: 'Intensity', offset: 2 },
      { name: 'Red', type: 'Colour', offset: 3 }, { name: 'Green', type: 'Colour', offset: 4 },
      { name: 'Blue', type: 'Colour', offset: 5 },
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

describe('autoscript Worker — génération incrémentale', () => {
  beforeEach(() => clearAutoscriptCache());

  it('ne recalcule que la section modifiée et conserve les autres keys', async () => {
    const sectionCue = (start: number, color: string, movement = 'circle') => ({
      time: start, section: start === 0 ? 'verse' : 'chorus', sectionStart: start, sectionEnd: start + 4,
      effect: 'section', intensity: 'high', colors: [color], color, strobe: false,
      movement, movementAmplitude: 80, movementSpeed: 1, energy: 0.8,
    });
    const initial: AutoscriptWorkInput = {
      ...input,
      cues: [sectionCue(0, '#ff0000'), sectionCue(4, '#00ff00'), sectionCue(8, '#0000ff')],
    };
    let calls = 0;
    const fallback = (work: AutoscriptWorkInput) => {
      calls++;
      return cuesToAutoloopTimelineList(work.cues, work.patchedFixtures, work.fixtureDefs, work.universes, work.targetBars, work.bpm);
    };
    const first = await generateAutoscriptIncrementalWithCache(initial, fallback);
    expect(calls).toBe(1);
    const second = await generateAutoscriptIncrementalWithCache({
      ...initial,
      cues: [sectionCue(0, '#ff0000'), sectionCue(4, '#ffff00'), sectionCue(8, '#0000ff')],
    }, fallback);
    expect(calls).toBe(3); // section 4 modifiée + section 8 pour la rampe de frontière

    const firstTimeline = first[0];
    const secondTimeline = second[0];
    const firstRed = firstTimeline.keys.find((key) => key.channel === '4' && key.beat === 0)?.value;
    const secondRed = secondTimeline.keys.find((key) => key.channel === '4' && key.beat === 0)?.value;
    expect(secondRed).toBe(firstRed);
    expect(secondTimeline.keys.find((key) => key.channel === '4' && key.beat === 8)?.value).toBe(255);
    expect(secondTimeline.keys.find((key) => key.channel === '5' && key.beat === 8)?.value).toBe(255);
    const identities = secondTimeline.keys.map((key) => `${key.channel}@${key.beat.toFixed(8)}`);
    expect(new Set(identities).size).toBe(identities.length);

    await generateAutoscriptIncrementalWithCache(initial, fallback);
    expect(calls).toBe(3);
  });
});
