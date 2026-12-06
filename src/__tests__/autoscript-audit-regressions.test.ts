import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  cuesToAutoloopTimelineList,
  cuesToAutoloopTimelines,
  lightScriptToAutoloopTimelineList,
  seratoToAutoloopTimelines,
} from '../engine/autoscript-bridge';
import { generateAutoscript } from '../engine/autoscript-generator';
import { AutoloopPlaybackEngine } from '../engine/autoloop-engine';
import type {
  AutoloopFixture,
  AutoloopTimeline,
  AttributeCue,
  PositionCue,
} from '../engine/autoloop-types';
import type { CueInput, DmxFixtureDefinition } from '../hooks/dmx-cues';
import type { PatchedFixture } from '../stores/showStore';

const def: DmxFixtureDefinition = {
  id: 'mover', manufacturer: 'Test', model: 'Mover',
  modes: [{ name: 'm', channels: [
    { name: 'Pan', type: 'Pan', offset: 0 },
    { name: 'Tilt', type: 'Tilt', offset: 1 },
    { name: 'Red', type: 'Colour', offset: 2 },
    { name: 'Green', type: 'Colour', offset: 3 },
    { name: 'Blue', type: 'Colour', offset: 4 },
    { name: 'Dimmer', type: 'Intensity', offset: 5 },
    { name: 'Strobe', type: 'Strobe', offset: 6 },
  ] }],
};
const defs = new Map([['mover', def]]);

function patched(id = 'm1', universeId = 'u1'): PatchedFixture {
  return {
    id, fixtureDefId: 'mover', manufacturer: 'Test', model: 'Mover',
    fixtureType: 'moving_head', modeIndex: 0, modeName: 'm', universeId,
    startAddress: 1, channelCount: 7, name: id, tier: 'primary',
  };
}

function fixture(overrides: Partial<AutoloopFixture> = {}): AutoloopFixture {
  return {
    id: 'm1', category: 'Spot', universe: 0, address: 1,
    channelMap: { pan: 0, tilt: 1, red: 2, green: 3, blue: 4, dimmer: 5, strobe: 6 },
    ...overrides,
  };
}

function circle(overrides: Partial<PositionCue> = {}): PositionCue {
  return { id: 'circle', shape: 'circle', speed: Math.PI / 2, phase: 0, radius: 60, ...overrides };
}

function color(id: string, red: number, green: number, blue: number, rampBeats = 0): AttributeCue {
  return { id, attribute: 'color', values: { red, green, blue }, rampBeats, interpolate: true };
}

function keyAt(timeline: AutoloopTimeline, channel: number, beat: number) {
  return timeline.keys.find((key) => key.channel === String(channel) && Math.abs(key.beat - beat) < 1e-8);
}

function frameAt(timeline: AutoloopTimeline, beatPosition: number): Record<number, number> {
  let frame: Record<number, number> = {};
  const engine = new AutoloopPlaybackEngine({ send: (channels) => { frame = channels; } }, 120);
  engine.load(timeline);
  engine.trigger();
  engine.onBarBeat(0, 0);
  engine.onBarBeat(Math.floor(beatPosition / 4), beatPosition % 4);
  return frame;
}

function expectUniqueKeys(timeline: AutoloopTimeline) {
  const identities = timeline.keys.map((key) => `${key.channel}@${key.beat.toFixed(8)}`);
  expect(new Set(identities).size).toBe(identities.length);
}

const sectionCue = (overrides: Partial<CueInput>): CueInput => ({
  time: 0, section: 'verse', sectionStart: 0, sectionEnd: 4,
  effect: 'verse', intensity: 'low', colors: ['#ff0000'], color: '#ff0000',
  strobe: false, energy: 0.3, movement: 'circle', movementAmplitude: 100,
  movementSpeed: 1, bpm: 120, ...overrides,
});

describe('audit générateur — sections et mouvements', () => {
  it('honore les frontières couleur/strobe/dimmer/mouvement au beat 8', () => {
    const [timeline] = cuesToAutoloopTimelineList([
      sectionCue({}),
      sectionCue({
        time: 4, section: 'chorus', sectionStart: 4, sectionEnd: 8,
        effect: 'chorus', intensity: 'high', colors: ['#00ff00'], color: '#00ff00',
        strobe: true, energy: 0.9, movement: 'tiltOnly', movementAmplitude: 80,
      }),
    ], [patched()], defs, [{ id: 'u1' }], 4, 120);

    expect(keyAt(timeline, 3, 0)?.value).toBe(255);
    expect(keyAt(timeline, 4, 0)?.value).toBe(0);
    expect(keyAt(timeline, 3, 8)?.value).toBe(0);
    expect(keyAt(timeline, 4, 8)?.value).toBe(255);
    expect(frameAt(timeline, 0)[7] ?? 0).toBe(0);
    expect(frameAt(timeline, 8)[7]).toBe(255);
    expect(keyAt(timeline, 1, 0)?.value).toBe(228); // circle, amplitude 100
    expect(keyAt(timeline, 1, 8)?.value).toBe(128); // tiltOnly prend le relais
    expect(keyAt(timeline, 6, 0)?.value).toBe(120);
    expect(keyAt(timeline, 6, 8)?.value).toBe(220);
  });

  it('répartit deux PositionCue sans keyframes concurrentes', () => {
    const timeline = generateAutoscript({
      targetBars: 1, fixtures: [fixture()], category: 'Spot',
      positionCues: [circle(), circle({ id: 'tilt', shape: 'tiltOnly' })], attributeCues: [],
    });
    expectUniqueKeys(timeline);
    expect(frameAt(timeline, 0)[1]).toBe(188);
    expect(frameAt(timeline, 2)[1]).toBe(128);
  });

  it('préserve le centre et le headroom sur des cercles excentrés', () => {
    for (const [center, expected] of [[40, [80, 40, 0]], [215, [255, 215, 175]]] as const) {
      const timeline = generateAutoscript({
        targetBars: 1, fixtures: [fixture()], category: 'Spot',
        positionCues: [circle({ radius: 100, centerPan: center })], attributeCues: [],
      });
      expect([0, 1, 2].map((beat) => keyAt(timeline, 1, beat)?.value)).toEqual(expected);
    }
  });

  it('conserve cue.phase sur un mover à pan unique', () => {
    const timeline = generateAutoscript({
      targetBars: 1, fixtures: [fixture()], category: 'Spot',
      positionCues: [circle({ phase: Math.PI / 2 })], attributeCues: [],
    });
    expect(keyAt(timeline, 1, 0)?.value).toBe(128);
    expect(keyAt(timeline, 2, 0)?.value).toBe(188);
  });

  it('crée du mouvement sans movementAmplitude et conserve son amplitude réelle', () => {
    const [fallback] = cuesToAutoloopTimelineList([
      sectionCue({ movementAmplitude: undefined }),
    ], [patched()], defs, [{ id: 'u1' }], 4, 120);
    const pans = fallback.keys.filter((key) => key.channel === '1').map((key) => key.value);
    expect(Math.max(...pans) - Math.min(...pans)).toBeGreaterThan(100);

    const [full] = cuesToAutoloopTimelineList([
      sectionCue({ movementAmplitude: 96 }),
    ], [patched()], defs, [{ id: 'u1' }], 4, 120);
    const fullPans = full.keys.filter((key) => key.channel === '1').map((key) => key.value);
    expect(Math.min(...fullPans)).toBe(32);
    expect(Math.max(...fullPans)).toBe(224);
  });
});

describe('audit générateur — couleur, énergie et contrôle', () => {
  it('n’inclut pas le beat suivant dans le calcul d’énergie du bloc', () => {
    const timeline = generateAutoscript({
      targetBars: 8, fixtures: [fixture()], category: 'Spot', positionCues: [],
      attributeCues: [color('red', 255, 0, 0), color('green', 0, 255, 0)],
      energyCurve: [...Array(16).fill(0), ...Array(16).fill(1)],
      rules: { minColorRepeatBars: 1, colorChangeEveryBars: 4 },
    });
    expect(keyAt(timeline, 3, 0)?.value).toBe(255);
    expect(keyAt(timeline, 4, 20)).toBeUndefined(); // bloc lent = 32 beats, pas 20
  });

  it('utilise les valeurs dimmer 60/220 et produit une respiration avec une cue seule', () => {
    const dimmers: AttributeCue[] = [60, 220].map((value, index) => ({
      id: `d${index}`, attribute: 'dimmer', values: { dimmer: value }, rampBeats: 2,
    }));
    const timeline = generateAutoscript({
      targetBars: 8, fixtures: [fixture()], category: 'Spot', positionCues: [],
      attributeCues: [], dimmerCues: dimmers,
    });
    const values = timeline.keys.filter((key) => key.channel === '6').map((key) => key.value);
    expect(values).toContain(60);
    expect(values).toContain(220);
    expect(values).not.toContain(255);

    const single = generateAutoscript({
      targetBars: 4, fixtures: [fixture()], category: 'Spot', positionCues: [],
      attributeCues: [], dimmerCues: [dimmers[0]],
    });
    expect(new Set(single.keys.filter((key) => key.channel === '6').map((key) => key.value)).size).toBeGreaterThan(1);
  });

  it('remappe la cible dimmer dans dimmerRange', () => {
    const timeline = generateAutoscript({
      targetBars: 4, fixtures: [fixture({ dimmerRange: { min: 128, max: 255 } })],
      category: 'Spot', positionCues: [], attributeCues: [],
      dimmerCues: [{ id: 'd', attribute: 'dimmer', values: { dimmer: 60 }, rampBeats: 2 }],
    });
    expect(keyAt(timeline, 6, 0)?.value).toBe(158);
  });

  it('une rampe longue ne change pas la couleur initiale et ne duplique pas les clés', () => {
    const timeline = generateAutoscript({
      targetBars: 3, fixtures: [fixture()], category: 'Spot', positionCues: [],
      attributeCues: [color('red', 255, 0, 0, 8), color('green', 0, 255, 0, 8), color('blue', 0, 0, 255, 8)],
      rules: { minColorRepeatBars: 1, colorChangeEveryBars: 1 },
    });
    expectUniqueKeys(timeline);
    expect(frameAt(timeline, 0)[3]).toBe(255);
    expect(frameAt(timeline, 0)[4]).toBe(0);
  });

  it('dimmer/intensity/strobe dans attributeCues passent une seule fois par leur pipeline', () => {
    const timeline = generateAutoscript({
      targetBars: 4, fixtures: [fixture()], category: 'Spot', positionCues: [],
      attributeCues: [
        { id: 'd', attribute: 'dimmer', values: { dimmer: 60 }, rampBeats: 2 },
        { id: 's', attribute: 'strobe', values: { strobe: 255 }, interpolate: false },
      ],
    });
    expectUniqueKeys(timeline);
    expect(keyAt(timeline, 6, 0)?.value).toBe(60);
    expect(keyAt(timeline, 7, 0)?.value).toBe(255);
  });

  it('répartit les attributs au lieu de les fusionner par wraparound', () => {
    const cues = [20, 60, 100].map((wheel, index) => ({
      id: `w${index}`, attribute: 'wheel', values: { wheel },
    }));
    const timeline = generateAutoscript({
      targetBars: 1, fixtures: [fixture({ channelMap: { wheel: 0 } })],
      category: 'Spot', positionCues: [], attributeCues: cues,
    });
    expectUniqueKeys(timeline);
    expect(new Set(timeline.keys.filter((key) => key.beat < 4).map((key) => key.beat)).size).toBe(3);
  });

  it('respecte les cibles wheel/gobo/zoom au lieu du premier cap', () => {
    const caps = [
      { min: 0, max: 15, name: 'Red' }, { min: 16, max: 31, name: 'Green' },
      { min: 32, max: 47, name: 'Blue' }, { min: 48, max: 63, name: 'White' },
    ];
    const target = fixture({
      channelMap: { wheel: 0, gobo: 1, zoom: 2 },
      capsByChannel: { wheel: caps, gobo: caps, zoom: [{ min: 0, max: 9, name: 'Wide' }, { min: 100, max: 199, name: 'Tight' }] },
    });
    const timeline = generateAutoscript({
      targetBars: 4, fixtures: [target], category: 'Spot', positionCues: [],
      attributeCues: [
        { id: 'w', attribute: 'wheel', values: { wheel: 60 } },
        { id: 'g', attribute: 'gobo', values: { gobo: 24 } },
        { id: 'z', attribute: 'zoom', values: { zoom: 150 } },
      ],
    });
    expect(timeline.keys.find((key) => key.channel === '1')?.value).toBe(56);
    expect(timeline.keys.find((key) => key.channel === '2')?.value).toBe(24);
    expect(timeline.keys.find((key) => key.channel === '3')?.value).toBe(150);
  });

  it('conserve W/A/UV explicites sur tous les segments', () => {
    const target = fixture({
      id: 'rgba', category: 'Wash_Primary',
      channelMap: { red: 0, green: 1, blue: 2, white: 3, amber: 4, uv: 5, white2: 6, amber2: 7, uv2: 8 },
    });
    const timeline = generateAutoscript({
      targetBars: 2, fixtures: [target], category: 'Wash_Primary', positionCues: [],
      attributeCues: [{ id: 'w', attribute: 'color', values: { red: 0, green: 0, blue: 0, white: 255, amber: 120, uv: 80 } }],
    });
    const frame = frameAt(timeline, 0);
    expect(frame[4]).toBe(255);
    expect(frame[7]).toBe(255);
    expect(frame[5]).toBe(120);
    expect(frame[8]).toBe(120);
    expect(frame[6]).toBe(80);
    expect(frame[9]).toBe(80);
  });
});

describe('audit APIs — Serato, multi-univers et overrides', () => {
  it('refuse une Map multi-univers ambiguë et fournit deux timelines LightScript isolées', () => {
    const patches = [patched('m1', 'u1'), patched('m2', 'u2')];
    const universes = [{ id: 'u1' }, { id: 'u2' }];
    expect(() => cuesToAutoloopTimelines([sectionCue({})], patches, defs, universes, 4, 120)).toThrow(/Multi-univers/);
    const timelines = lightScriptToAutoloopTimelineList("onBeat(1) { color('#ff0000'); }", patches, defs, universes, 4, 120);
    expect(timelines.map((timeline) => timeline.universe).sort()).toEqual([0, 1]);
  });

  it('le chemin Serato produit des clés réelles depuis une analyse', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-serato-'));
    const oldAppData = process.env.APPDATA;
    try {
      const analysisDir = path.join(root, 'Serato DJ Pro', 'Analysis');
      fs.mkdirSync(analysisDir, { recursive: true });
      const buffer = Buffer.alloc(64);
      buffer.write('ANLY', 0, 'ascii');
      buffer.writeFloatLE(120, 0x10);
      fs.writeFileSync(path.join(analysisDir, 'track.analysis'), buffer);
      process.env.APPDATA = root;
      const timelines = seratoToAutoloopTimelines('/music/track.mp3', [patched()], defs, [{ id: 'u1' }], 16, 120);
      expect(timelines.size).toBeGreaterThan(0);
      for (const timeline of timelines.values()) expect(timeline.keys.length).toBeGreaterThan(0);
    } finally {
      if (oldAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = oldAppData;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('A → override B → override C → expiration reprend A', () => {
    const loop = (value: number): AutoloopTimeline => ({
      id: String(value), bars: 2, category: 'Spot',
      keys: [{ channel: '1', beat: 0, value }], positionCue: null,
    });
    let last: Record<number, number> = {};
    const engine = new AutoloopPlaybackEngine({ send: (channels) => { last = channels; } }, 120);
    engine.load(loop(10));
    engine.trigger();
    engine.onBarBeat(0, 0);
    engine.overrideWith(loop(20));
    engine.onBarBeat(1, 0);
    engine.overrideWith(loop(30));
    engine.onBarBeat(2, 0);
    engine.onBarBeat(20, 0);
    expect(engine.state).toBe('script');
    expect(last[1]).toBe(10);
  });
});
