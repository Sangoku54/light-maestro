import type { FixtureChannelAnalysis } from './fixture-analyzer';

/** Canaux qu'une piste authored contrôle déjà dans la frame courante. */
export interface AutoscriptChannelPriority {
  all?: boolean;
  movement?: boolean;
  color?: boolean;
  dimmer?: boolean;
  strobe?: boolean;
  channels?: ReadonlySet<number>;
}

function add(target: Set<number>, base: number, offset: number | null | undefined): void {
  if (offset !== null && offset !== undefined) target.add(base + offset);
}

/** Découpe une fixture en familles de canaux pour la priorité par canal. */
export function fixtureChannelFamilies(fa: FixtureChannelAnalysis, base = fa.fixture.startAddress) {
  const movement = new Set<number>();
  const color = new Set<number>();
  const dimmer = new Set<number>();
  const strobe = new Set<number>();
  for (const offset of fa.panOffsets) add(movement, base, offset);
  for (const offset of fa.tiltOffsets) add(movement, base, offset);
  for (const offset of fa.panFineOffsets) add(movement, base, offset);
  for (const offset of fa.tiltFineOffsets) add(movement, base, offset);
  for (const offset of fa.rgbOffsets ?? []) add(color, base, offset);
  for (const segment of fa.rgbSegments) {
    for (const offset of [
      segment.r, segment.g, segment.b, segment.w, segment.a, segment.uv,
      segment.rFine, segment.gFine, segment.bFine, segment.wFine,
    ]) add(color, base, offset);
  }
  for (const offset of [fa.wheelOffset, fa.laserColorGateOffset]) add(color, base, offset);
  for (const offset of Object.values(fa.cmyOffsets)) add(color, base, offset);
  for (const offset of fa.whitePixels) add(color, base, offset);
  for (const channel of fa.extraColourChannels) add(color, base, channel.offset);
  for (const offset of fa.auxColourChannels) add(color, base, offset);
  for (const channel of fa.laserGateOffsets) add(color, base, channel.offset);
  for (const offset of [fa.intensityOffset, fa.intensityFineOffset]) add(dimmer, base, offset);
  for (const offset of fa.ledIntensityOffsets) add(dimmer, base, offset);
  add(strobe, base, fa.strobeOffset);
  add(strobe, base, fa.shutterOffset);
  return { movement, color, dimmer, strobe };
}

/** RGB-only : dimmer/strobe simulés doivent masquer les canaux d'émission. */
export function applyEmissionFallbackMask(
  families: ReturnType<typeof fixtureChannelFamilies>,
  priority: AutoscriptChannelPriority,
  explicit: Set<number>,
): void {
  if (priority.dimmer && families.dimmer.size === 0) {
    for (const address of families.color) explicit.add(address);
  }
  if (priority.strobe && families.strobe.size === 0) {
    for (const address of families.color) explicit.add(address);
  }
}

/** true = la timeline optimisée peut écrire ce canal dans cette frame. */
export function optimizedChannelAllowed(
  address: number,
  families: ReturnType<typeof fixtureChannelFamilies>,
  priority: AutoscriptChannelPriority,
): boolean {
  if (priority.all || priority.channels?.has(address)) return false;
  if (priority.movement && families.movement.has(address)) return false;
  if (priority.color && families.color.has(address)) return false;
  if (priority.dimmer && families.dimmer.has(address)) return false;
  if (priority.strobe && families.strobe.has(address)) return false;
  return true;
}
