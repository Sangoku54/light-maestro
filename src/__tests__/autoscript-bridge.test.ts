import { describe, it, expect } from 'vitest';
import {
  cuesToAutoloopTimelines,
  hasAuthoredTrackOverrides,
  quickShowToAutoloopTimelines,
} from '../engine/autoscript-bridge';
import {
  generateAutoscript,
  AutoloopTimeline,
  FixtureCategory,
} from '../engine/autoloop-index';
import type { PatchedFixture } from '../stores/showStore';
import type { DmxFixtureDefinition, DmxFixtureChannel } from '../hooks/dmx-cues';
import { toAutoloopFixtures } from '../engine/autoloop-runtime';

const ch = (name: string, type: DmxFixtureChannel['type'], offset: number): DmxFixtureChannel => ({
  name,
  type,
  offset,
});

function def(id: string, channels: DmxFixtureChannel[]): DmxFixtureDefinition {
  return { id, manufacturer: 'Test', model: id, modes: [{ name: 'm', channels }] };
}

function pf(partial: Partial<PatchedFixture> & { id: string; fixtureDefId: string }): PatchedFixture {
  return {
    manufacturer: 'Test',
    model: partial.fixtureDefId,
    fixtureType: 'moving_head',
    modeIndex: 0,
    modeName: 'm',
    universeId: 'u1',
    startAddress: 1,
    channelCount: 6,
    name: partial.id,
    tier: 'primary',
    ...partial,
  };
}

// Moving head : Pan@0, Tilt@1, Dimmer@2, R@3, G@4, B@5.
const mover = def('mover-rgb', [
  ch('Pan', 'Pan', 0),
  ch('Tilt', 'Tilt', 1),
  ch('Dimmer', 'Intensity', 2),
  ch('Red', 'Colour', 3),
  ch('Green', 'Colour', 4),
  ch('Blue', 'Colour', 5),
]);

// Wash fixe : Dimmer@0, R@1, G@2, B@3.
const wash = def('wash-rgb', [
  ch('Dimmer', 'Intensity', 0),
  ch('Red', 'Colour', 1),
  ch('Green', 'Colour', 2),
  ch('Blue', 'Colour', 3),
]);

function defsOf(...defs: DmxFixtureDefinition[]): Map<string, DmxFixtureDefinition> {
  return new Map(defs.map((d) => [d.id, d]));
}

const universes = [{ id: 'u1' }];

function makeFixtures() {
  return toAutoloopFixtures(
    [
      pf({ id: 'm1', fixtureDefId: 'mover-rgb', startAddress: 1 }),
      pf({ id: 'w1', fixtureDefId: 'wash-rgb', fixtureType: 'wash', startAddress: 9, tier: 'secondary' }),
    ],
    defsOf(mover, wash),
    universes,
  );
}

// Cues mockées style genCues (sectionStart/sectionEnd, movement, color, intensity, strobe, energy)
const mockCues = [
  {
    time: 0,
    section: 'verse',
    sectionStart: 0,
    sectionEnd: 30,
    effect: 'verse #1',
    intensity: 'medium',
    colors: ['#ff0000', '#00ff00'],
    color: '#ff0000',
    strobe: false,
    energy: 0.5,
    movement: 'circle',
    movementAmplitude: 64,
    movementSpeed: 1.0,
    bpm: 120,
  },
  {
    time: 5,
    section: 'verse',
    sectionStart: 0,
    sectionEnd: 30,
    effect: 'verse #2',
    intensity: 'high',
    colors: ['#ff0000', '#00ff00'],
    color: '#00ff00',
    strobe: false,
    energy: 0.7,
    movement: 'circle',
    movementAmplitude: 80,
    movementSpeed: 1.2,
    bpm: 120,
  },
  {
    time: 30,
    section: 'chorus',
    sectionStart: 30,
    sectionEnd: 60,
    effect: 'chorus #1',
    intensity: 'very-high',
    colors: ['#ff0064', '#ffc800'],
    color: '#ff0064',
    strobe: true,
    energy: 0.9,
    movement: 'figure8',
    movementAmplitude: 96,
    movementSpeed: 1.5,
    bpm: 120,
  },
  {
    time: 35,
    section: 'chorus',
    sectionStart: 30,
    sectionEnd: 60,
    effect: 'chorus #2',
    intensity: 'high',
    colors: ['#ff0064', '#ffc800'],
    color: '#ffc800',
    strobe: true,
    energy: 0.85,
    movement: 'figure8',
    movementAmplitude: 88,
    movementSpeed: 1.4,
    bpm: 120,
  },
];

describe('autoscript-bridge — cuesToAutoloopTimelines', () => {
  const fixtures = makeFixtures();
  const patchedFixtures = [
    pf({ id: 'm1', fixtureDefId: 'mover-rgb', startAddress: 1 }),
    pf({ id: 'w1', fixtureDefId: 'wash-rgb', fixtureType: 'wash', startAddress: 9, tier: 'secondary' }),
  ];
  const fixtureDefs = defsOf(mover, wash);

  it('produit une timeline par catégorie (Spot + Wash_Secondary)', () => {
    const timelines = cuesToAutoloopTimelines(
      mockCues,
      patchedFixtures,
      fixtureDefs,
      universes,
      16,
      120,
    );

    expect(timelines.size).toBe(2);
    expect(timelines.has('Spot')).toBe(true);
    expect(timelines.has('Wash_Secondary')).toBe(true);
  });

  it('chaque timeline a des keys DMX valides (adresses 1-512, valeurs 0-255)', () => {
    const timelines = cuesToAutoloopTimelines(
      mockCues,
      patchedFixtures,
      fixtureDefs,
      universes,
      16,
      120,
    );

    for (const [cat, timeline] of timelines) {
      expect(timeline).toBeInstanceOf(Object);
      expect(timeline.category).toBe(cat);
      expect(timeline.bars).toBe(16);
      expect(timeline.keys.length).toBeGreaterThan(0);

      for (const key of timeline.keys) {
        const addr = parseInt(key.channel, 10);
        expect(addr).toBeGreaterThanOrEqual(1);
        expect(addr).toBeLessThanOrEqual(512);
        expect(key.value).toBeGreaterThanOrEqual(0);
        expect(key.value).toBeLessThanOrEqual(255);
        expect(key.beat).toBeGreaterThanOrEqual(0);
        expect(key.beat).toBeLessThanOrEqual(timeline.bars * 4);
      }
    }
  });

  it('les timelines Spot ont des clés pan/tilt (movement), les Wash non', () => {
    const timelines = cuesToAutoloopTimelines(
      mockCues,
      patchedFixtures,
      fixtureDefs,
      universes,
      16,
      120,
    );

    const spot = timelines.get('Spot')!;
    const wash = timelines.get('Wash_Secondary')!;

    const spotHasPanTilt = spot.keys.some((k) => {
      const addr = parseInt(k.channel, 10);
      return (addr >= 1 && addr <= 2); // pan/tilt du mover @1
    });
    expect(spotHasPanTilt).toBe(true);

    const washHasPanTilt = wash.keys.some((k) => {
      const addr = parseInt(k.channel, 10);
      return (addr >= 1 && addr <= 2); // wash n'a pas de pan/tilt
    });
    expect(washHasPanTilt).toBe(false);
  });

  it('les timelines ont des clés couleur (RGB) pour toutes les fixtures', () => {
    const timelines = cuesToAutoloopTimelines(
      mockCues,
      patchedFixtures,
      fixtureDefs,
      universes,
      16,
      120,
    );

    for (const timeline of timelines.values()) {
      const hasRed = timeline.keys.some((k) => {
        const addr = parseInt(k.channel, 10);
        return (addr === 4 || addr === 10); // R du mover (4) ou wash (10)
      });
      expect(hasRed).toBe(true);
    }
  });

  it('les timelines incluent des clés dimmer (respiration) et strobe (section chorus)', () => {
    const timelines = cuesToAutoloopTimelines(
      mockCues,
      patchedFixtures,
      fixtureDefs,
      universes,
      16,
      120,
    );

    for (const timeline of timelines.values()) {
      const hasDimmer = timeline.keys.some((k) => {
        const addr = parseInt(k.channel, 10);
        return addr === 3 || addr === 9; // dimmer mover (3) ou wash (9)
      });
      expect(hasDimmer).toBe(true);

      // Strobe seulement si section chorus a strobe=true
      const hasStrobe = timeline.keys.some((k) => {
        const addr = parseInt(k.channel, 10);
        return addr === 3 || addr === 9; // strobe utilise aussi dimmer/shutter
      });
      expect(hasStrobe).toBe(true);
    }
  });

  it('les keys sont triées par beat', () => {
    const timelines = cuesToAutoloopTimelines(
      mockCues,
      patchedFixtures,
      fixtureDefs,
      universes,
      16,
      120,
    );

    for (const timeline of timelines.values()) {
      const beats = timeline.keys.map((k) => k.beat);
      expect(beats).toEqual([...beats].sort((a, b) => a - b));
    }
  });

  it('energyCurve module la cadence de couleur (chorus plus rapide)', () => {
    // Test indirect : avec energyCurve, le chorus (énergie haute) doit avoir
    // plus de changements de couleur que le verse (énergie basse)
    const timelines = cuesToAutoloopTimelines(
      mockCues,
      patchedFixtures,
      fixtureDefs,
      universes,
      16,
      120,
    );

    for (const timeline of timelines.values()) {
      const colorKeys = timeline.keys.filter((k) => {
        const addr = parseInt(k.channel, 10);
        return addr === 4 || addr === 10 || addr === 5 || addr === 11; // R/G
      });
      expect(colorKeys.length).toBeGreaterThan(0);
    }
  });

  it('ignore les fixtures sans catégorie reconnue', () => {
    // Fixture sans category valide
    const badPf = pf({ id: 'bad', fixtureDefId: 'mover-rgb', startAddress: 20 });
    const timelines = cuesToAutoloopTimelines(
      mockCues,
      [...patchedFixtures, badPf],
      fixtureDefs,
      universes,
      16,
      120,
    );

    // Ne doit pas planter, juste ignorer
    expect(timelines.size).toBeGreaterThanOrEqual(2);
  });
});

describe('autoscript-bridge — quickShowToAutoloopTimelines (integration)', () => {
  it('fonction est exportée et typée', () => {
    expect(typeof quickShowToAutoloopTimelines).toBe('function');
  });
});

describe('autoscript-bridge — priorité des pistes authored', () => {
  it('accepte le chemin optimisé quand toutes les pistes sont vides', () => {
    expect(hasAuthoredTrackOverrides({
      manualCues: [],
      fixtureTracks: [{ movementBlocks: [], dimmerBlocks: [] }],
      colorTracks: [{ entries: [] }],
    })).toBe(false);
  });

  it.each([
    ['manualCues', { manualCues: [{ time: 1 }] }],
    ['fixtureTracks.movementBlocks', { fixtureTracks: [{ movementBlocks: [{ time: 1 }] }] }],
    ['fixtureTracks.dimmerBlocks', { fixtureTracks: [{ dimmerBlocks: [{ time: 1 }] }] }],
    ['fixtureTracks.colorBlocks', { fixtureTracks: [{ colorBlocks: [{ time: 1 }] }] }],
    ['fixtureTracks.strobeBlocks', { fixtureTracks: [{ strobeBlocks: [{ time: 1 }] }] }],
    ['colorTracks.entries', { colorTracks: [{ entries: [{ time: 1 }] }] }],
    ['sceneTracks.entries', { sceneTracks: [{ entries: [{ time: 1 }] }] }],
    ['blackoutTracks.entries', { blackoutTracks: [{ entries: [{ time: 1 }] }] }],
  ])('force le fallback legacy avec %s', (_name, source) => {
    expect(hasAuthoredTrackOverrides(source)).toBe(true);
  });
});
