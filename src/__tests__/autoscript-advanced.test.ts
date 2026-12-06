import { describe, expect, it } from 'vitest';
import {
  buildEnergyCurve,
  cuesToAutoloopTimelineList,
  resolveAutoscriptTargetBars,
} from '../engine/autoscript-bridge';
import { generateAutoscript } from '../engine/autoscript-generator';
import type {
  AutoloopFixture,
  FixtureCategory,
  MovementShape,
  PositionCue,
} from '../engine/autoloop-types';
import type { DmxFixtureDefinition, CueInput } from '../hooks/dmx-cues';
import type { PatchedFixture } from '../stores/showStore';
import {
  fixtureChannelFamilies,
  optimizedChannelAllowed,
} from '../engine/autoscript-channel-mask';
import type { FixtureChannelAnalysis } from '../engine/fixture-analyzer';

const moverDef: DmxFixtureDefinition = {
  id: 'mover', manufacturer: 'Test', model: 'Mover',
  modes: [{ name: 'm', channels: [
    { name: 'Pan', type: 'Pan', offset: 0 },
    { name: 'Tilt', type: 'Tilt', offset: 1 },
    { name: 'Red', type: 'Colour', offset: 2 },
    { name: 'Green', type: 'Colour', offset: 3 },
    { name: 'Blue', type: 'Colour', offset: 4 },
    { name: 'Dimmer', type: 'Intensity', offset: 5 },
  ] }],
};

function patched(id: string, universeId = 'u1'): PatchedFixture {
  return {
    id, fixtureDefId: 'mover', manufacturer: 'Test', model: 'Mover',
    fixtureType: 'moving_head', modeIndex: 0, modeName: 'm', universeId,
    startAddress: 1, channelCount: 6, name: id, tier: 'primary',
  };
}

const defs = new Map([['mover', moverDef]]);
const cue = (movement: string): CueInput => ({
  time: 0, section: 'drop', sectionStart: 0, sectionEnd: 2,
  effect: 'drop', intensity: 'medium', colors: ['#ff0000'], color: '#ff0000',
  strobe: false, movement, movementAmplitude: 64, movementSpeed: 1, bpm: 120,
});

const patterns = [
  'circle', 'figure8', 'square', 'zigzag', 'sweep', 'wave', 'bounce', 'pulse',
  'static', 'spiral', 'heartbeat', 'randomWalk', 'panOnly', 'tiltOnly', 'diamond',
] as const;

describe('autoscript avancé — tous les patterns sont préservés', () => {
  it.each(patterns)('%s produit exactement les keys du générateur direct', (pattern) => {
    const shape: MovementShape = pattern === 'figure8' ? 'figure_eight' : pattern;
    const positionCues: PositionCue[] = [{
      id: `pos-0-${pattern}`, shape, speed: Math.PI / 2, phase: 0,
      radius: 64, centerPan: 128, centerTilt: 128,
    }];
    const fixtures: AutoloopFixture[] = [{
      id: 'm1', category: 'Spot', universe: 0, address: 1,
      channelMap: { pan: 0, tilt: 1, red: 2, green: 3, blue: 4, dimmer: 5 },
    }];
    const expected = generateAutoscript({
      targetBars: 1, fixtures, category: 'Spot', universe: 0, positionCues,
      attributeCues: [{
        id: 'color-0-drop', attribute: 'color', rampBeats: 2, interpolate: true,
        values: { red: 255, green: 0, blue: 0 },
      }],
      dimmerCues: [{
        id: 'dimmer-0', attribute: 'dimmer', rampBeats: 4, interpolate: true,
        values: { dimmer: 180, intensity: 180 },
      }],
      strobeCues: [], energyCurve: [0.5, 0.5, 0.5, 0.5],
      rules: { minColorRepeatBars: 2, colorChangeEveryBars: 4 },
    });
    const [actual] = cuesToAutoloopTimelineList(
      [cue(pattern)], [patched('m1')], defs, [{ id: 'u1' }], 1, 120,
    );
    expect(actual.universe).toBe(0);
    expect(actual.keys).toEqual(expected.keys);
  });
});

describe('autoscript avancé — grille d’énergie', () => {
  it('place l’énergie sur le beat musical exact, sans facteur 4', () => {
    const curve = buildEnergyCurve([{ ...cue('circle'), time: 15, energy: 1 }], 16, 120);
    expect(curve).toHaveLength(64);
    expect(curve[30]).toBeGreaterThan(0.5); // 15 s à 120 BPM = beat 30
    expect(curve[60]).toBe(0.5); // ancien emplacement erroné (beat 30 × 4)
  });

  it('conserve les énergies faibles au lieu de les remonter à 0.5', () => {
    const curve = buildEnergyCurve([{ ...cue('circle'), time: 15, energy: 0.1 }], 16, 120);
    expect(curve[30]).toBeLessThan(0.5);
    expect(curve[33]).toBe(0.5);
  });
});

describe('autoscript avancé — durée et multi-univers', () => {
  it.each([
    [0, 120, 8], [16, 120, 8], [17, 120, 16], [60, 120, 32],
    [120, 120, 64], [300, 120, 128], [60, 0, 32],
  ])('durée %ss à %s BPM → %s bars', (duration, bpm, expected) => {
    expect(resolveAutoscriptTargetBars([], bpm, duration)).toBe(expected);
  });

  it('utilise la fin de section quand aucune durée audio est fournie', () => {
    expect(resolveAutoscriptTargetBars([{ ...cue('circle'), sectionEnd: 65 }], 120)).toBe(64);
  });

  it('sépare deux fixtures sur la MÊME adresse mais deux univers', () => {
    const timelines = cuesToAutoloopTimelineList(
      [cue('sweep')],
      [patched('m-u1', 'u1'), patched('m-u2', 'u2')],
      defs,
      [{ id: 'u1' }, { id: 'u2' }],
      1,
      120,
    );
    expect(timelines).toHaveLength(2);
    expect(timelines.map((timeline) => timeline.universe).sort()).toEqual([0, 1]);
    expect(timelines.map((timeline) => timeline.universeId)).toEqual(['u1', 'u2']);
    expect(timelines.map((timeline) => timeline.category)).toEqual(['Spot', 'Spot']);
    for (const timeline of timelines) {
      expect(timeline.keys.some((key) => key.channel === '1')).toBe(true);
      expect(timeline.keys.some((key) => key.channel === '2')).toBe(true);
    }
  });
});

describe('autoscript avancé — priorité par canal', () => {
  const fa = {
    fixture: patched('m1'),
    panOffsets: [0], tiltOffsets: [1], panFineOffsets: [null], tiltFineOffsets: [null],
    rgbOffsets: [2, 3, 4], rgbSegments: [], wheelOffset: 5,
    intensityOffset: 6, intensityFineOffset: null, ledIntensityOffsets: [7],
    strobeOffset: 8, shutterOffset: 9,
    cmyOffsets: { c: null, m: null, y: null }, whitePixels: [],
    extraColourChannels: [], auxColourChannels: [], laserGateOffsets: [],
  } as unknown as FixtureChannelAnalysis;
  const families = fixtureChannelFamilies(fa, 1);

  it('une piste couleur ne bloque ni le mouvement ni le dimmer optimisés', () => {
    const priority = { color: true };
    expect(optimizedChannelAllowed(3, families, priority)).toBe(false);
    expect(optimizedChannelAllowed(6, families, priority)).toBe(false); // roue couleur
    expect(optimizedChannelAllowed(1, families, priority)).toBe(true);
    expect(optimizedChannelAllowed(2, families, priority)).toBe(true);
    expect(optimizedChannelAllowed(7, families, priority)).toBe(true);
  });

  it('chaque famille est masquée indépendamment', () => {
    expect(optimizedChannelAllowed(1, families, { movement: true })).toBe(false);
    expect(optimizedChannelAllowed(2, families, { movement: true })).toBe(false);
    expect(optimizedChannelAllowed(3, families, { movement: true })).toBe(true);
    expect(optimizedChannelAllowed(7, families, { dimmer: true })).toBe(false);
    expect(optimizedChannelAllowed(8, families, { dimmer: true })).toBe(false);
    expect(optimizedChannelAllowed(9, families, { strobe: true })).toBe(false);
    expect(optimizedChannelAllowed(10, families, { strobe: true })).toBe(false);
  });

  it('un override explicite ou un takeover complet bloque seulement ce qui est nécessaire', () => {
    expect(optimizedChannelAllowed(3, families, { channels: new Set([3]) })).toBe(false);
    expect(optimizedChannelAllowed(4, families, { channels: new Set([3]) })).toBe(true);
    for (let address = 1; address <= 10; address++) {
      expect(optimizedChannelAllowed(address, families, { all: true })).toBe(false);
    }
  });
});
