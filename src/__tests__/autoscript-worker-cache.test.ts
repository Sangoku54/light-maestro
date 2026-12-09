import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  it.each([
    { protocol: 'file:', constructions: 0 },
    { protocol: 'https:', constructions: 1 },
  ])('CSP : le repli synchrone évite le crash en $protocol', async ({ protocol, constructions }) => {
    vi.resetModules();
    const hadWindow = 'window' in globalThis;
    const hadWorker = 'Worker' in globalThis;
    const oldWindow = (globalThis as any).window;
    const oldWorker = (globalThis as any).Worker;
    let constructorCalls = 0;
    class BlockedWorker {
      constructor() {
        constructorCalls++;
        throw new Error('denied by the document Content Security Policy');
      }
    }
    Object.defineProperty(globalThis, 'window', {
      configurable: true, writable: true, value: { location: { protocol } },
    });
    Object.defineProperty(globalThis, 'Worker', {
      configurable: true, writable: true, value: BlockedWorker,
    });
    try {
      const client = await import('../engine/autoscript-worker-client');
      const result = await client.generateAutoscriptWithCache(input, () => [
        { id: 'sync-fallback', bars: 8, category: 'Spot', keys: [], positionCue: null } as any,
      ]);
      expect(result[0].id).toBe('sync-fallback');
      expect(constructorCalls).toBe(constructions);
    } finally {
      if (hadWindow) Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: oldWindow });
      else delete (globalThis as any).window;
      if (hadWorker) Object.defineProperty(globalThis, 'Worker', { configurable: true, writable: true, value: oldWorker });
      else delete (globalThis as any).Worker;
    }
  });
});

describe('autoscript Worker — génération incrémentale', () => {
  beforeEach(() => clearAutoscriptCache());

  it('régénère une entrée modifiée une seule fois et réutilise le cache exact', async () => {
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
    expect(calls).toBe(2); // génération initiale + régénération complète après modification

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
    expect(calls).toBe(2);
  });

  it('un preset différent avec le même découpage ne réutilise pas les clés du précédent', async () => {
    const sectionCue = (start: number, color: string, movement = 'circle') => ({
      time: start, section: start === 0 ? 'verse' : 'chorus', sectionStart: start, sectionEnd: start + 4,
      effect: 'section', intensity: 'high', colors: [color], color, strobe: false,
      movement, movementAmplitude: 80, movementSpeed: 1, energy: 0.8,
    });
    const makeInput = (colors: [string, string, string], movement = 'circle'): AutoscriptWorkInput => ({
      ...input,
      cues: [sectionCue(0, colors[0], movement), sectionCue(4, colors[1], movement), sectionCue(8, colors[2], movement)],
    });
    const fallback = (work: AutoscriptWorkInput) => cuesToAutoloopTimelineList(
      work.cues, work.patchedFixtures, work.fixtureDefs, work.universes, work.targetBars, work.bpm,
    );
    const first = makeInput(['#ff0000', '#00ff00', '#0000ff']);
    const second = makeInput(['#ffff00', '#00ffff', '#ff00ff'], 'sweep');
    await generateAutoscriptIncrementalWithCache(first, fallback);
    const actual = await generateAutoscriptIncrementalWithCache(second, fallback);
    const reference = fallback(second);
    const withoutIds = (timelines: any[]) => timelines.map(({ id: _id, ...timeline }) => timeline);
    expect(withoutIds(actual)).toEqual(withoutIds(reference));
  });

  it('une modification de section reste strictement équivalente à une régénération complète', async () => {
    const sectionCue = (start: number, color: string, movement = 'circle') => ({
      time: start, section: start === 0 ? 'verse' : 'chorus', sectionStart: start, sectionEnd: start + 4,
      effect: 'section', intensity: 'high', colors: [color], color, strobe: false,
      movement, movementAmplitude: 80, movementSpeed: 1, energy: 0.8,
    });
    const makeInput = (middleColor: string): AutoscriptWorkInput => ({
      ...input,
      cues: [sectionCue(0, '#ff0000'), sectionCue(4, middleColor, 'sweep'), sectionCue(8, '#0000ff')],
    });
    const fallback = (work: AutoscriptWorkInput) => cuesToAutoloopTimelineList(
      work.cues, work.patchedFixtures, work.fixtureDefs, work.universes, work.targetBars, work.bpm,
    );
    await generateAutoscriptIncrementalWithCache(makeInput('#00ff00'), fallback);
    const edited = makeInput('#ffff00');
    const actual = await generateAutoscriptIncrementalWithCache(edited, fallback);
    const reference = fallback(edited);
    const withoutIds = (timelines: any[]) => timelines.map(({ id: _id, ...timeline }) => timeline);
    expect(withoutIds(actual)).toEqual(withoutIds(reference));
  });
});
