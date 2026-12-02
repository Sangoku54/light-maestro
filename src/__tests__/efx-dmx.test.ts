import { describe, expect, it } from 'vitest';
import {
  applyEfxPanTiltOverrides,
  collectEfxPanTiltOffsets,
} from '../engine/efx-dmx';
import { computeEfxOverrides } from '../hooks/fixture-tracks';
import type { DmxFixtureDefinition } from '../hooks/dmx-cues';
import type { PatchedFixture } from '../stores/showStore';

const definition: DmxFixtureDefinition = {
  id: 'two-arm-head',
  manufacturer: 'Test',
  model: 'Two Arm Head',
  modes: [{
    name: '4ch',
    channels: [
      { name: 'Pan', type: 'Pan', offset: 0 },
      { name: 'Tilt', type: 'Tilt', offset: 1 },
      { name: 'Pan 2', type: 'Pan', offset: 2 },
      { name: 'Tilt 2', type: 'Tilt', offset: 3 },
    ],
  }],
};

const fixtures = [
  {
    id: 'head-1', fixtureDefId: 'two-arm-head', universeId: 'u1',
    startAddress: 10, channelCount: 4, modeIndex: 0, tier: 'primary',
  },
  {
    id: 'orphan', fixtureDefId: 'two-arm-head', universeId: 'missing',
    startAddress: 1, channelCount: 4, modeIndex: 0, tier: 'primary',
  },
] as PatchedFixture[];

const defs = new Map([[definition.id, definition]]);

describe('EFX → frame DMX des snapshots et de la console', () => {
  it('résout tous les bras et ignore une fixture sur univers inexistant', () => {
    const offsets = collectEfxPanTiltOffsets(fixtures, defs, ['u1']);

    expect(offsets.get('head-1')).toEqual({ pan: [0, 2], tilt: [1, 3], universeIdx: 0 });
    expect(offsets.has('orphan')).toBe(false);
  });

  it('écrit la position EFX sur pan/tilt de chaque bras sans muter la cue source', () => {
    const tracks = [{
      id: 'efx-track',
      entries: [{ id: 'entry', time: 0, endTime: 10, effectId: 'circle' }],
      targetFixtures: { type: 'all' },
    }];
    const effects = [{
      id: 'circle', pattern: 'Circle', speed: 0.5,
      width: 1, height: 1, rotation: 0, xOffset: 0, yOffset: 0,
    }];
    const efx = computeEfxOverrides(tracks as any, 0, effects as any, fixtures, []);
    const offsets = collectEfxPanTiltOffsets(fixtures, defs, ['u1']);
    const source = { 1: 44, 10: 1, 11: 2, 12: 3, 13: 4, 14: 99 };

    const result = applyEfxPanTiltOverrides(source, 0, fixtures, offsets, efx);

    // Circle à t=0 : pan à fond, tilt au centre, sur les DEUX bras.
    expect(result[10]).toBe(255);
    expect(result[12]).toBe(255);
    expect(result[11]).toBe(128);
    expect(result[13]).toBe(128);
    expect(result[14]).toBe(99);
    // Aucun repli parasite de la fixture orpheline sur l'univers 0.
    expect(result[1]).toBe(44);
    expect(source).toEqual({ 1: 44, 10: 1, 11: 2, 12: 3, 13: 4, 14: 99 });
  });

  it('ne touche pas une frame appartenant à un autre univers', () => {
    const offsets = collectEfxPanTiltOffsets(fixtures, defs, ['u1']);
    const source = { 10: 1, 11: 2, 12: 3, 13: 4 };
    const result = applyEfxPanTiltOverrides(
      source,
      1,
      fixtures,
      offsets,
      new Map([['head-1', { pan: 255, tilt: 128 }]]),
    );

    expect(result).toEqual(source);
    expect(result).not.toBe(source);
  });
});
