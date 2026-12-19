/**
 * NON-RÉGRESSION — la timeline autoscript ne doit JAMAIS tenir une fixture
 * éteinte (dimmer=0) une grande partie du loop.
 *
 * Bug (projet Yolo, confirmé utilisateur 16/12/2026 : « mes gobos sont presque
 * toujours éteints ») : `emitControlTrackKeys` écrivait la cible d'intensité au
 * beat puis retombait à lo=mapDimmer(0)=0 et LA TENAIT jusqu'à la cue dimmer
 * suivante (une par section, ~16-32 beats) → fixture ÉTEINTE ~85 % du loop. En
 * fusion, ce dimmer écrasait la baseline saine du tick live.
 *
 * Fix : la timeline ne porte plus le dimmer — c'est le tick live
 * (dmx-playback) qui le calcule (intensité de section + énergie + tier-gating).
 *
 * Ce test génère une vraie timeline (cuesToAutoloopTimelineList), la rejoue via
 * AutoloopPlaybackEngine sur tout le loop, et exige qu'ÀUCUN échantillon du
 * canal dimmer ne vaille 0 (soit le canal n'est jamais émis, soit il est > 0).
 */
import { describe, it, expect } from 'vitest';
import { cuesToAutoloopTimelineList } from '../engine/autoscript-bridge';
import { AutoloopPlaybackEngine } from '../engine/autoloop-engine';
import type { PatchedFixture } from '../stores/showStore';
import type { DmxFixtureDefinition, CueInput } from '../hooks/dmx-cues';

// Def synthétique : Pan(1), Tilt(2), Dimmer(3), Strobe(4).
const DEF = {
  id: 'test-mh',
  manufacturer: 'Test',
  model: 'MH',
  fixtureType: 'Moving Head',
  modes: [{
    name: '4ch',
    channelCount: 4,
    channels: [
      { name: 'Pan', type: 'Pan' },
      { name: 'Tilt', type: 'Tilt' },
      { name: 'Dimmer', type: 'Intensity' },
      { name: 'Strobe', type: 'Strobe' },
    ],
  }],
} as unknown as DmxFixtureDefinition;

const DIMMER_ADDR = 3; // startAddress 1 + offset 2

function fixture(): PatchedFixture {
  return {
    id: 'fx', fixtureDefId: 'test-mh', manufacturer: 'Test', model: 'MH',
    fixtureType: 'Moving Head', modeIndex: 0, modeName: '4ch', universeId: 'u1',
    startAddress: 1, channelCount: 4, name: 'Test MH', tier: 'primary',
  };
}

// Plusieurs sections avec intensités variées (le dimmer de section était la
// source du pulse → 0).
function cues(): CueInput[] {
  return [
    { time: 0, section: 'verse', sectionStart: 0, sectionEnd: 8, intensity: 'high', color: '#ff0000', colors: ['#ff0000'], energy: 0.5, movement: 'sweep', movementAmplitude: 64, movementSpeed: 1 } as unknown as CueInput,
    { time: 8, section: 'drop', sectionStart: 8, sectionEnd: 16, intensity: 'very-high', color: '#0000ff', colors: ['#0000ff'], energy: 1, movement: 'circle', movementAmplitude: 90, movementSpeed: 1.5, strobe: true } as unknown as CueInput,
    { time: 16, section: 'bridge', sectionStart: 16, sectionEnd: 24, intensity: 'medium', color: '#00ff00', colors: ['#00ff00'], energy: 0.4, movement: 'wave', movementAmplitude: 48, movementSpeed: 0.8 } as unknown as CueInput,
  ];
}

describe('autoscript — le dimmer de timeline ne tient jamais la fixture éteinte', () => {
  it('rejoue le loop : aucun échantillon dimmer à 0 sur toute la timeline', () => {
    const timelines = cuesToAutoloopTimelineList(cues(), [fixture()], new Map([['test-mh', DEF]]), [{ id: 'u1' }], 32, 120, {});
    expect(timelines.length, 'au moins une timeline générée').toBeGreaterThan(0);

    let blackSamples = 0;
    let totalSamples = 0;
    let emittedDimmer = 0;

    for (const timeline of timelines) {
      const out: Record<number, number> = {};
      const engine = new AutoloopPlaybackEngine({ send: (ch) => { for (const a in ch) out[Number(a)] = ch[a]; } }, 120);
      engine.load(timeline);
      engine.trigger();
      for (let beat = 0; beat <= 128; beat += 1) {
        engine.onBarBeat(Math.floor(beat / 4), beat % 4);
        totalSamples++;
        const dim = out[DIMMER_ADDR];
        if (dim !== undefined) {
          emittedDimmer++;
          if (dim === 0) blackSamples++;
        }
        // Reset entre frames pour ne lire que la frame courante.
        for (const a in out) delete out[Number(a)];
      }
    }

    expect(
      blackSamples,
      `la timeline a tenu le dimmer à 0 sur ${blackSamples}/${totalSamples} échantillons (fixture ÉTEINTE) — le dimmer doit être porté par le tick live, pas la timeline`,
    ).toBe(0);
  });

  it('la timeline PORTE toujours le dimmer (feature respiration + multi-têtes préservées) et atteint la cible', () => {
    const timelines = cuesToAutoloopTimelineList(cues(), [fixture()], new Map([['test-mh', DEF]]), [{ id: 'u1' }], 32, 120, {});
    let maxDimmer = 0;
    let dimmerKeyCount = 0;
    for (const timeline of timelines) {
      for (const k of timeline.keys) {
        if (Number(k.channel) === DIMMER_ADDR) {
          dimmerKeyCount++;
          maxDimmer = Math.max(maxDimmer, k.value);
        }
      }
    }
    // La feature « dimmer de timeline » (respiration, propagation led1..ledN,
    // remapping dimmerRange) est CONSERVÉE — le fix ne l'a pas supprimée.
    expect(dimmerKeyCount, 'la timeline doit porter le dimmer (respiration préservée)').toBeGreaterThan(0);
    // Et elle atteint la cible d'intensité (section « very-high » → ~255), pas un
    // plafond bas : la respiration plongeon-bref-retour maintient la fixture allumée.
    expect(maxDimmer, 'le dimmer doit atteindre la cible de section (très lumineux)').toBeGreaterThan(200);
  });
});
