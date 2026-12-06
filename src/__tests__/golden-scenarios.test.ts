import { describe, expect, it } from 'vitest';
import { GOLDEN_SCENARIO_IDS, runAllGoldenScenarios, runGoldenScenario } from '../engine/golden-scenarios';
import { assertGoldenFrames } from '../engine/dmx-recorder';

describe('bibliothèque de scénarios dorés', () => {
  it('exécute les six scénarios sans anomalie', () => {
    expect(GOLDEN_SCENARIO_IDS).toHaveLength(6);
    for (const result of runAllGoldenScenarios()) {
      expect(result.issues, result.id).toEqual([]);
    }
  });

  it('détecte une divergence dans une frame de section', () => {
    const result = runGoldenScenario('section-change');
    result.recording.frames[0].channels[3] = 0;
    expect(() => assertGoldenFrames(result.recording, [
      { sequence: 0, universe: 0, channels: { 3: 255, 4: 0, 5: 0 } },
      { sequence: 1, universe: 0, channels: { 3: 0, 4: 255, 5: 0 } },
    ])).toThrow(/channel 3/);
  });

  it('produit bien une frame mixte EFX + matrice', () => {
    const result = runGoldenScenario('show-efx-matrix');
    const channels = result.recording.frames[0].channels;
    expect(channels[5]).toBe(255);
    expect(channels[1]).toBeTypeOf('number');
    expect(channels[2]).toBeTypeOf('number');
  });
});
