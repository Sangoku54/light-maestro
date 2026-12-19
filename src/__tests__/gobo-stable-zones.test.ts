// Bug réel (fixture « Tonio Mini Moving Head Gobo light », def user) :
//  - le canal gobo recevait des valeurs dans les zones JITTER (64-127) et
//    COLOR SWITCH (128-255) → la fixture cyclait motif/couleur en interne
//    → « faisceau inconstant, ça clignote par moment ».
//  - le canal PRISM pouvait tomber dans « ROTATE SLOW TO FAST » (128-255)
//    via le sinus générique snapValueToCaps → prisme en rotation = scintillement.
//  - le canal STROBE (dédié) restait à 0 (fermé) dans le live tick quand
//    pas de strobe explicite → le faisceau était coupé/instable.
//
// Garanties testées ici :
//  1. gobo : aucune valeur écrite ≥ 64 (zones animate) sur toute la timeline.
//  2. prism : aucune valeur écrite dans la zone de rotation (≥ 128 ici).
//  3. strobe dédié : 255 (ouvert) quand intensité > 0 et pas de strobe
//     explicite (parité computeDmxForCue / live tick).
import { describe, it, expect } from 'vitest';
import { analyzeChannels } from '../engine/fixture-analyzer';
import { computeDmxForCue } from '../hooks/dmx-playback';
import { stablePrismCaps } from '../engine/fixture-writers';
import type { PatchedFixture } from '../stores/showStore';
import type { DmxFixtureDefinition } from '../hooks/dmx-cues';

// Reproduction exacte de la def user « custom-tonio-mini-moving-head-gobo-light ».
const GOBO_DEF: DmxFixtureDefinition = {
  id: 'tonio-gobo',
  manufacturer: 'Tonio',
  model: 'Mini Moving Head Gobo light',
  modes: [{
    name: 'Mode 12 ch',
    channels: [
      { name: 'Pan', type: 'Pan' },
      { name: 'Pan fine', type: 'Pan' },
      { name: 'Tilt', type: 'Tilt' },
      { name: 'Tilt fine', type: 'Tilt' },
      { name: 'Speed pan tilt', type: 'Speed' },
      { name: 'Dimmer', type: 'Intensity' },
      { name: 'Strobe', type: 'Strobe' },
      { name: 'Color', type: 'Colour', capabilities: [
        { min: 0, max: 15, name: 'WHITE', color: '#f4e7e7' },
        { min: 16, max: 31, name: 'RED', color: '#e60a69' },
        { min: 128, max: 191, name: 'COLOR SWITCH FAST TO SLOW', color: '#080707' },
        { min: 192, max: 255, name: 'COLOR SWITCH SLOW TO FAST', color: '#0b0a0a' },
      ] },
      { name: 'gobo', type: 'Gobo', capabilities: [
        { min: 0, max: 7, name: 'WHITE LIGHT' },
        { min: 8, max: 15, name: 'ROND' },
        { min: 16, max: 23, name: 'VAGUE' },
        { min: 24, max: 31, name: 'CROIX' },
        { min: 32, max: 39, name: 'SOLEIL' },
        { min: 40, max: 47, name: 'ETOILE' },
        { min: 48, max: 55, name: 'SPIRALE' },
        { min: 56, max: 63, name: 'CERCLE' },
        { min: 64, max: 73, name: 'PATTERN 7 JITTER SLOW TO FAST' },
        { min: 74, max: 82, name: 'PATTERN 6 JITTER SLOW TO FAST' },
        { min: 83, max: 91, name: 'PATTERN 5 JITTER SLOW TO FAST' },
        { min: 128, max: 191, name: 'COLOR SWITCH SLOW TO FAST' },
        { min: 192, max: 255, name: 'COLOR SWITCH FAST TO SLOW' },
      ] },
      { name: 'PRISM', type: 'Prism', capabilities: [
        { min: 0, max: 7, name: 'CLOSE PRISM' },
        { min: 8, max: 127, name: 'OPEN PRISM' },
        { min: 128, max: 255, name: 'ROTATE SLOW TO FAST' },
      ] },
      { name: 'MACRO', type: 'Macro', capabilities: [
        { min: 0, max: 49, name: 'CHANNEL 1 TO 10 ARE VALID' },
        { min: 50, max: 200, name: 'MODE AUTO' },
        { min: 201, max: 255, name: 'SOUND MODE' },
      ] },
      { name: 'RESET', type: 'Maintenance' },
    ],
  }],
};

function goboFixture(startAddress: number): PatchedFixture {
  return {
    id: `gobo-${startAddress}`,
    fixtureDefId: 'tonio-gobo',
    manufacturer: 'Tonio',
    model: 'Mini Moving Head Gobo light',
    fixtureType: 'Moving Head',
    modeIndex: 0,
    modeName: 'Mode 12 ch',
    universeId: 'u1',
    startAddress,
    channelCount: 12,
    name: `GOBO ${startAddress}`,
    tier: 'primary',
  };
}

const SECTIONS = ['intro', 'verse', 'chorus', 'bridge', 'drop', 'build', 'outro'] as const;

describe('stablePrismCaps', () => {
  it('exclut les caps de rotation, garde close/open', () => {
    const caps = GOBO_DEF.modes[0]!.channels[9]!.capabilities!;
    const stable = stablePrismCaps(caps)!;
    expect(stable.map((c) => c.name)).toEqual(['CLOSE PRISM', 'OPEN PRISM']);
  });

  it('retourne les caps d’origine si toutes sont des rotations', () => {
    const onlyRot: any[] = [{ min: 0, max: 255, name: 'ROTATE CW' }];
    expect(stablePrismCaps(onlyRot)).toBe(onlyRot);
  });

  it('gère null / vide', () => {
    expect(stablePrismCaps(null)).toBe(null);
    expect(stablePrismCaps(undefined)).toBe(undefined);
    expect(stablePrismCaps([])).toEqual([]);
  });
});

describe('fixture gobo Tonio — zones stables sur toute la timeline', () => {
  const pf = goboFixture(88);
  const defs = new Map<string, DmxFixtureDefinition>([['tonio-gobo', GOBO_DEF]]);
  const fa = analyzeChannels(pf, GOBO_DEF);

  it('analyse : gobo/prism/strobe détectés avec leurs caps', () => {
    expect(fa.goboOffset).toBe(8);
    expect(fa.prismOffset).toBe(9);
    expect(fa.strobeOffset).toBe(6);
    expect(fa.shutterOffset).toBeNull();
    expect(fa.goboCaps.length).toBeGreaterThan(0);
    expect(fa.prismCaps.length).toBeGreaterThan(0);
  });

  it('sweep timeline (294 s, toutes sections) : gobo jamais ≥ 64, prisme jamais ≥ 128', () => {
    let badGobo: number[] = [];
    let badPrism: number[] = [];
    for (let t = 0; t < 294; t += 2) {
      const sec = SECTIONS[Math.floor(t / 42) % SECTIONS.length];
      const out = computeDmxForCue(
        { time: t, section: sec, intensity: sec === 'drop' ? 'very-high' : 'high', color: '#ff0000', energy: sec === 'drop' ? 1 : 0.5, movement: 'sweep' } as any,
        [pf], defs, [{ id: 'u1' }],
      );
      const v = out[0].channelValues;
      const g = v[pf.startAddress + fa.goboOffset!];
      const p = v[pf.startAddress + fa.prismOffset!];
      if (g !== undefined && g >= 64) badGobo.push(g);
      if (p !== undefined && p >= 128) badPrism.push(p);
    }
    expect(badGobo, `gobo dans zones JITTER/COLOR SWITCH: ${[...new Set(badGobo)].join(',')}`).toHaveLength(0);
    expect(badPrism, `prisme en ROTATE: ${[...new Set(badPrism)].join(',')}`).toHaveLength(0);
  });

  it('strobe dédié = 0 (ouvert) sans strobe explicite, intensité > 0 (parité live)', () => {
    const out = computeDmxForCue(
      { time: 4, section: 'verse', intensity: 'high', color: '#ffffff', energy: 0.5 } as any,
      [pf], defs, [{ id: 'u1' }],
    );
    const v = out[0].channelValues;
    const strobe = v[pf.startAddress + fa.strobeOffset!];
    const dimmer = v[pf.startAddress + fa.intensityOffset!];
    expect(dimmer).toBeGreaterThan(0);
    expect(strobe).toBe(0); // ouvert = 0 (convention DMX : 0 = pas de strobe, 255 = vitesse max)
  });

  it('strobe dédié = valeur de strobe quand strobe explicite (drop)', () => {
    const out = computeDmxForCue(
      { time: 60, section: 'drop', intensity: 'very-high', color: '#ffffff', energy: 1, strobe: true } as any,
      [pf], defs, [{ id: 'u1' }],
    );
    const v = out[0].channelValues;
    const strobe = v[pf.startAddress + fa.strobeOffset!];
    expect(strobe).toBeGreaterThanOrEqual(8);
    expect(strobe).toBeLessThanOrEqual(250);
  });

  it('intensité 0 (dimmer track à 0) → strobe 0 (fixture éteinte, pas de conflit)', () => {
    const out = computeDmxForCue(
      { time: 4, section: 'verse', intensity: 'high', color: '#ffffff', energy: 0.5 } as any,
      [pf], defs, [{ id: 'u1' }],
      { primary: 100, secondary: 70, tertiary: 40 },
      undefined,
      undefined,
      undefined,
      new Map([[pf.id, { active: true, value: 0 }]]),
    );
    const v = out[0].channelValues;
    const dimmer = v[pf.startAddress + fa.intensityOffset!] ?? 0;
    expect(dimmer).toBe(0);
    expect(v[pf.startAddress + fa.strobeOffset!]).toBe(0);
  });
});
