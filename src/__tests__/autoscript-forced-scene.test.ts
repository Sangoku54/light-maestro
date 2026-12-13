/**
 * autoscript-forced-scene — les scènes programmées dans Configuration sont
 * RÉELLEMENT jouées par l'autoscript (option « utiliser les scènes »).
 *
 * Avant le fix : genCues réduisait la scène à une couleur dérivée du hash de
 * son NOM, et `forcedSceneId` n'était lu nulle part → les canaux DMX réels de
 * la scène n'étaient jamais écrits. Désormais la cue transporte
 * `forcedSceneChannels` et le moteur les applique (computeDmxForCue + tick).
 */
import { describe, it, expect } from 'vitest';
import { computeDmxForCue } from '../hooks/dmx-playback';
import { genCues } from '../views/QuickShowView';
import type { DmxFixtureDefinition } from '../hooks/dmx-cues';

const def = {
  id: 'test-rgb',
  manufacturer: 'Test',
  model: 'RGB Dimmer',
  fixtureType: 'PAR',
  modes: [{
    name: '4ch',
    channelCount: 4,
    channels: [
      { offset: 0, name: 'Dimmer', type: 'Intensity' },
      { offset: 1, name: 'Red', type: 'Colour' },
      { offset: 2, name: 'Green', type: 'Colour' },
      { offset: 3, name: 'Blue', type: 'Colour' },
    ],
  }],
  wheels: [],
} as unknown as DmxFixtureDefinition;

const pf = (id: string, startAddress: number) => ({
  fixtureDefId: 'test-rgb',
  manufacturer: 'Test',
  model: 'RGB Dimmer',
  fixtureType: 'PAR',
  modeIndex: 0,
  modeName: '4ch',
  universeId: 'universe-1',
  startAddress,
  channelCount: 4,
  name: id,
  tier: 'primary',
  id,
}) as any;

const cueBase = {
  time: 1,
  section: 'verse',
  intensity: 'high',
  color: '#ff0000',
  colors: ['#ff0000'],
  movement: 'static',
  effect: 'x',
  energy: 0.8,
} as any;

const defs = new Map<string, DmxFixtureDefinition>([['test-rgb', def]]);
const uni = [{ id: 'universe-1' }];
const tiers = { primary: 100, secondary: 70, tertiary: 40 };
const SCENE_CHANNELS = { 1: 200, 2: 10, 3: 20, 4: 30 }; // adresses absolues DMX

describe('computeDmxForCue — scène forcée par l\'autoscript', () => {
  it('écrit les canaux RÉELS de la scène (pas la couleur du cue)', () => {
    const cue = { ...cueBase, forcedSceneChannels: { ...SCENE_CHANNELS } };
    const dmx = computeDmxForCue(cue, [pf('fx-a', 1)], defs, uni, tiers);
    expect(dmx.length).toBe(1);
    const ch = dmx[0].channelValues;
    expect(ch[1]).toBe(200); // dimmer de la scène
    expect(ch[2]).toBe(10);  // Red de la scène (≠ 255 du cue #ff0000)
    expect(ch[3]).toBe(20);  // Green de la scène
    expect(ch[4]).toBe(30);  // Blue de la scène
  });

  it('ne touche PAS les fixtures que la scène ne couvre pas', () => {
    const cue = { ...cueBase, forcedSceneChannels: { ...SCENE_CHANNELS } };
    const dmx = computeDmxForCue(cue, [pf('fx-a', 1), pf('fx-b', 5)], defs, uni, tiers);
    const ch = dmx[0].channelValues;
    // Fixture A : pilotée par la scène.
    expect(ch[2]).toBe(10);
    // Fixture B (adresses 5-8) : hors scène → autoscript normal (Red du cue = 255).
    expect(ch[6]).toBe(255);
    expect(ch[5]).not.toBe(200);
  });

  it('un takeover utilisateur (chaser/show/scene track) garde la priorité sur la scène forcée', () => {
    const cue = { ...cueBase, forcedSceneChannels: { ...SCENE_CHANNELS } };
    const takeover = new Map<string, Record<number, number>>([['fx-a', { 2: 99 }]]);
    const dmx = computeDmxForCue(cue, [pf('fx-a', 1)], defs, uni, tiers, undefined, undefined, undefined, undefined, undefined, undefined, takeover);
    const ch = dmx[0].channelValues;
    expect(ch[2]).toBe(99);  // le takeover écrase le canal Red de la scène
    expect(ch[1]).toBe(200); // les autres canaux de la scène restent
    expect(ch[3]).toBe(20);
  });

  it('borne les valeurs de scène à [0, 255] et les arrondit', () => {
    const cue = { ...cueBase, forcedSceneChannels: { 1: 300, 2: -5, 3: 12.7 } };
    const dmx = computeDmxForCue(cue, [pf('fx-a', 1)], defs, uni, tiers);
    const ch = dmx[0].channelValues;
    expect(ch[1]).toBe(255);
    expect(ch[2]).toBe(0);
    expect(ch[3]).toBe(13);
  });

  it('sans forcedSceneChannels : comportement inchangé', () => {
    const dmx = computeDmxForCue(cueBase, [pf('fx-a', 1)], defs, uni, tiers);
    expect(dmx[0].channelValues[2]).toBe(255); // Red du cue
  });
});

describe('genCues — injection des scènes utilisateur', () => {
  const sections = [{ type: 'verse', startTime: 0, endTime: 4 } as any];
  const scenes = [{ id: 'sc1', name: 'Ma scène Config', channels: { ...SCENE_CHANNELS } }];

  it('chaque cue (poids 100%) transporte les canaux RÉELS de la scène', () => {
    const cues = genCues(
      sections, 120, 4,
      { musicStyle: 'dance', colorScheme: 'auto', useScenesInAutoscript: true, scenesAutoscriptWeight: 100 },
      [], 'seed-test', null, scenes,
    );
    expect(cues.length).toBeGreaterThan(0);
    for (const cue of cues) {
      expect(cue.forcedSceneId).toBe('sc1');
      expect(cue.forcedSceneChannels).toEqual(SCENE_CHANNELS);
    }
    // Et ces canaux produisent bien la scène à la sortie DMX :
    const dmx = computeDmxForCue(cues[0], [pf('fx-a', 1)], defs, uni, tiers);
    expect(dmx[0].channelValues[1]).toBe(200);
    expect(dmx[0].channelValues[2]).toBe(10);
  });

  it('option désactivée : aucune scène forcée', () => {
    const cues = genCues(
      sections, 120, 4,
      { musicStyle: 'dance', colorScheme: 'auto', useScenesInAutoscript: false },
      [], 'seed-test', null, scenes,
    );
    expect(cues.length).toBeGreaterThan(0);
    for (const cue of cues) expect(cue.forcedSceneChannels).toBeUndefined();
  });

  it('scène sans canaux : ignorée proprement', () => {
    const cues = genCues(
      sections, 120, 4,
      { musicStyle: 'dance', colorScheme: 'auto', useScenesInAutoscript: true, scenesAutoscriptWeight: 100 },
      [], 'seed-test', null, [{ id: 'sc-empty', name: 'Vide', channels: {} }],
    );
    for (const cue of cues) expect(cue.forcedSceneChannels).toBeUndefined();
  });
});
