import type { FixtureChannelAnalysis } from './fixture-analyzer';
import { clampPanZoneDmx, clampTiltZoneDmx } from './dmx-movement';
import type { PatchedFixture } from '../stores/showStore';

export interface FramePosition {
  x: number;
  y: number;
  zeroPan?: number;
  zeroTilt?: number;
  mountMode?: string;
  tilt?: number;
}

/** Clamp final après EFX, scènes, shows et timelines (sauf visées exemptées). */
export function clampFramePanTilt(
  channels: Record<number, number>,
  fixtures: FixtureChannelAnalysis[],
  positions: Record<string, FramePosition | undefined>,
  exemptFixtureIds: ReadonlySet<string> = new Set(),
): void {
  for (const fa of fixtures) {
    const fixture = fa.fixture;
    if (exemptFixtureIds.has(fixture.id)) continue;
    const base = fixture.startAddress;
    const position = positions[fixture.id];
    for (const offset of fa.panOffsets) {
      const address = base + offset;
      if (channels[address] === undefined) continue;
      // PAN UNIFIÉ (16/12/2026) : clampPanZoneDmx applique désormais la MÊME
      // zone ±90° (autour du centre mécanique = heading) à tous les montages —
      // plus de branche hanging [0;127,5]. Le clamp final miroite donc le clamp
      // 3D (`clampPanZone`) pour hang comme pour ground : parité préservée, et
      // le balayage autoscript (déjà borné par clampPanUnified au tick) ne peut
      // pas être ré-aplati par ce clamp final.
      channels[address] = Math.round(clampPanZoneDmx(channels[address], fa.panMaxDeg ?? 540, position?.zeroPan, position?.mountMode));
    }
    for (const offset of fa.tiltOffsets) {
      const address = base + offset;
      if (channels[address] === undefined) continue;
      channels[address] = Math.round(clampTiltZoneDmx(
        channels[address], fa.tiltMaxDeg ?? 180,
        position?.mountMode, position?.tilt, position?.zeroTilt,
      ));
    }
    for (const offset of fa.panFineOffsets) if (offset !== null) channels[base + offset] = 0;
    for (const offset of fa.tiltFineOffsets) if (offset !== null) channels[base + offset] = 0;
  }
}

/** Fade d'extinction : ne déplace jamais les moteurs pendant le fade. */
export function applyEmissionFade(
  channels: Record<number, number>,
  fixtures: FixtureChannelAnalysis[],
  factor: number,
): void {
  const safeFactor = Math.max(0, Math.min(1, factor));
  for (const fa of fixtures) {
    const base = fa.fixture.startAddress;
    const axes = new Set<number>();
    for (const offset of [...fa.panOffsets, ...fa.tiltOffsets]) axes.add(base + offset);
    for (const offset of [...fa.panFineOffsets, ...fa.tiltFineOffsets]) {
      if (offset !== null) axes.add(base + offset);
    }
    for (let address = base; address < base + fa.fixture.channelCount; address++) {
      if (axes.has(address) || channels[address] === undefined) continue;
      channels[address] = Math.round(channels[address] * safeFactor);
    }
  }
}

/** Blackout final absolu : aucune passe ne peut rallumer la fixture ensuite. */
export function applyFinalBlackout(
  channels: Record<number, number>,
  fixtures: FixtureChannelAnalysis[],
  activeFixtureIds: ReadonlySet<string>,
): void {
  for (const fa of fixtures) {
    if (!activeFixtureIds.has(fa.fixture.id)) continue;
    const base = fa.fixture.startAddress;
    for (let address = base; address < base + fa.fixture.channelCount; address++) channels[address] = 0;
  }
}

/** IDs de fixtures avec un blackout actif dans la frame. */
export function activeBlackoutIds(
  fixtures: PatchedFixture[],
  overrides: Map<string, { active: boolean }> | null | undefined,
): Set<string> {
  const ids = new Set<string>();
  for (const fixture of fixtures) if (overrides?.get(fixture.id)?.active) ids.add(fixture.id);
  return ids;
}
