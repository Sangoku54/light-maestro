import { describe, expect, it } from 'vitest';
import { computeShowFrame } from '../engine/show-playback';
import { computeShowTrackOverrides } from '../hooks/dmx-playback';

const scenes = [
  { id: 'a', name: 'A', channels: { 1: 10, 9: 10 } },
  { id: 'b', name: 'B', channels: { 1: 20, 2: 200 } },
];
const chasers = [{
  id: 'ch', name: 'CH', steps: [
    { sceneId: 'a', fadeIn: 0, hold: 1000, fadeOut: 0 },
    { sceneId: 'b', fadeIn: 0, hold: 1000, fadeOut: 0 },
  ],
}];
const tracks = (type: string, resourceId: string, solo = false) => ({
  id: `${type}-${resourceId}`, name: type, type, solo, muted: false,
  items: [{ id: `${type}-item`, startTime: 0, duration: 10000, resourceId, fadeIn: 0, fadeOut: 0, name: resourceId }],
});
const ctx = { scenes, chasers, effects: [], patchedFixtures: [] };

describe('show-playback — solo, direction et vitesse', () => {
  it('une piste solo masque les autres', () => {
    const frame = computeShowFrame([
      tracks('scene', 'a') as any,
      tracks('scene', 'b', true) as any,
    ], ctx as any, 0);
    expect(frame.merged[1]).toBe(20);
    expect(frame.merged[2]).toBe(200);
    expect(frame.merged[9]).toBeUndefined();
  });

  it('backward inverse la lecture et bounce alterne les deux sens', () => {
    const backward = [{ ...chasers[0], direction: 'backward' as const }];
    expect(computeShowFrame([tracks('chaser', 'ch') as any], { ...ctx, chasers: backward } as any, 500).merged[1]).toBe(20);

    const bounce = [{ ...chasers[0], direction: 'bounce' as const }];
    expect(computeShowFrame([tracks('chaser', 'ch') as any], { ...ctx, chasers: bounce } as any, 500).merged[1]).toBe(10);
    expect(computeShowFrame([tracks('chaser', 'ch') as any], { ...ctx, chasers: bounce } as any, 1500).merged[1]).toBe(20);
    expect(computeShowFrame([tracks('chaser', 'ch') as any], { ...ctx, chasers: bounce } as any, 2500).merged[1]).toBe(20);
    expect(computeShowFrame([tracks('chaser', 'ch') as any], { ...ctx, chasers: bounce } as any, 3500).merged[1]).toBe(10);
  });

  it('speed=240 avance deux fois plus vite', () => {
    const fast = [{ ...chasers[0], speed: 240 }];
    expect(computeShowFrame([tracks('chaser', 'ch') as any], { ...ctx, chasers: fast } as any, 500).merged[1]).toBe(20);
  });

  it('le fade ne réduit pas pan/tilt comme un dimmer', () => {
    const fadeScenes = [
      { id: 'a', name: 'A', channels: { 1: 100, 2: 100 } },
      { id: 'b', name: 'B', channels: { 1: 200, 2: 200 } },
    ];
    const fadeChasers = [{
      id: 'ch', name: 'CH', steps: [
        { sceneId: 'a', fadeIn: 1000, hold: 1000, fadeOut: 1000 },
        { sceneId: 'b', fadeIn: 1000, hold: 1000, fadeOut: 1000 },
      ],
    }];
    const track = tracks('chaser', 'ch');
    track.items[0].fadeIn = 1000;
    const frame = computeShowFrame([track as any], {
      scenes: fadeScenes, chasers: fadeChasers, effects: [],
      patchedFixtures: [{ id: 'fx', fixtureDefId: 'mh', startAddress: 1, channelCount: 2, modeIndex: 0 }],
      fixtureDefs: new Map([['mh', {
        modes: [{ channels: [
          { name: 'Pan', type: 'Pan' }, { name: 'Dimmer', type: 'Intensity' },
        ] }],
      }]]),
    } as any, 500);
    expect(frame.merged[1]).toBe(150); // interpolation 200 → 100, sans × 0.5
    expect(frame.merged[2]).toBe(75);  // dimmer, lui, tient compte du fade
  });
});

describe('Show track QuickShow/widget — EFX + matrice', () => {
  it('produit pan/tilt ET couleur matrice dans la même ressource', () => {
    const fixture = {
      id: 'fx', fixtureDefId: 'mh', manufacturer: 'Test', model: 'MH', fixtureType: 'moving_head',
      modeIndex: 0, modeName: 'm', universeId: 'u1', startAddress: 1,
      channelCount: 6, name: 'FX', tier: 'primary',
    };
    const defs = new Map([['mh', {
      id: 'mh', manufacturer: 'Test', model: 'MH', modes: [{ name: 'm', channels: [
        { name: 'Pan', type: 'Pan', offset: 0 }, { name: 'Tilt', type: 'Tilt', offset: 1 },
        { name: 'Dimmer', type: 'Intensity', offset: 2 }, { name: 'Red', type: 'Colour', offset: 3 },
        { name: 'Green', type: 'Colour', offset: 4 }, { name: 'Blue', type: 'Colour', offset: 5 },
      ] }],
    }]]) as any;
    const show = [{
      id: 'mixed', name: 'Mixed', duration: 10,
      tracks: [tracks('efx', 'effect'), tracks('matrix', 'matrix')],
    }];
    const map = computeShowTrackOverrides(
      [{ id: 'show-track', entries: [{ id: 'entry', time: 0, endTime: 10, showId: 'mixed' }] }] as any,
      show as any,
      [],
      [],
      5,
      [fixture] as any,
      [{ id: 'group', fixtureIds: ['fx'] }],
      {
        effects: [{
          id: 'effect', pattern: 'Circle', speed: 1, width: 1, height: 1,
          rotation: 0, xOffset: 0, yOffset: 0, fixtureIds: ['fx'],
        }],
        fixtureDefs: defs,
        matrices: [{
          id: 'matrix', groupId: 'group', pattern: 'solid', cols: 1, rows: 1,
          speed: 1, startColor: '#00ff00', endColor: '#ff0000', width: 100,
        }],
      },
    );
    const frame = map.get('fx')!;
    expect(frame).toBeDefined();
    expect(frame[1]).toBeTypeOf('number');
    expect(frame[2]).toBeTypeOf('number');
    expect(frame[4]).toBe(0);
    expect(frame[5]).toBe(255);
    expect(frame[6]).toBe(0);
  });
});
