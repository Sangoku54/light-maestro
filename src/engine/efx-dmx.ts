import type { PatchedFixture } from '../stores/showStore';
import type { DmxFixtureDefinition } from '../hooks/dmx-cues';
import { analyzeChannels } from './fixture-analyzer';

export interface EfxPanTiltOffsets {
  pan: number[];
  tilt: number[];
  universeIdx: number;
}

export type EfxPanTiltOverrides = ReadonlyMap<string, { pan: number; tilt: number }>;

/**
 * Précalcule les canaux pan/tilt pilotés par les pistes EFX.
 *
 * Les fixtures dont l'univers n'existe pas sont ignorées : les réécrire sur
 * l'univers 0 parasiterait des canaux appartenant à d'autres fixtures.
 */
export function collectEfxPanTiltOffsets(
  patchedFixtures: readonly PatchedFixture[],
  fixtureDefs: ReadonlyMap<string, DmxFixtureDefinition>,
  universeIds: readonly string[],
): Map<string, EfxPanTiltOffsets> {
  const result = new Map<string, EfxPanTiltOffsets>();
  for (const fixture of patchedFixtures) {
    const def = fixtureDefs.get(fixture.fixtureDefId);
    if (!def) continue;
    const universeIdx = universeIds.indexOf(String(fixture.universeId));
    if (universeIdx < 0) continue;
    const analysis = analyzeChannels(fixture, def);
    result.set(fixture.id, {
      pan: analysis.panOffsets,
      tilt: analysis.tiltOffsets,
      universeIdx,
    });
  }
  return result;
}

/**
 * Applique une position EFX à TOUS les moteurs pan/tilt de chaque fixture.
 * Retourne une nouvelle frame : le résultat de computeDmxForCue n'est pas muté.
 */
export function applyEfxPanTiltOverrides(
  channelValues: Readonly<Record<number, number>>,
  universe: number,
  patchedFixtures: readonly PatchedFixture[],
  offsets: ReadonlyMap<string, EfxPanTiltOffsets>,
  overrides: EfxPanTiltOverrides,
): Record<number, number> {
  const out: Record<number, number> = { ...channelValues };
  for (const fixture of patchedFixtures) {
    const pt = overrides.get(fixture.id);
    if (!pt) continue;
    const fixtureOffsets = offsets.get(fixture.id);
    if (!fixtureOffsets || fixtureOffsets.universeIdx !== universe) continue;
    for (const offset of fixtureOffsets.pan) {
      out[fixture.startAddress + offset] = pt.pan;
    }
    for (const offset of fixtureOffsets.tilt) {
      out[fixture.startAddress + offset] = pt.tilt;
    }
  }
  return out;
}
