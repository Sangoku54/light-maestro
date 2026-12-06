import type { DmxFixtureDefinition } from '../hooks/dmx-cues';
import type { PatchedFixture } from '../stores/showStore';

export interface FixtureDiagnosticContext {
  fixture: PatchedFixture;
  definition?: DmxFixtureDefinition;
  universes: Array<{ id: string }>;
  dryRun: boolean;
  outputRunning: boolean;
}

export function fixtureDiagnosticIssues(context: FixtureDiagnosticContext): string[] {
  const issues: string[] = [];
  if (!context.definition) issues.push('Définition fixture non résolue');
  else if (!context.definition.modes[context.fixture.modeIndex]) {
    issues.push(`Mode ${context.fixture.modeIndex} absent de la définition`);
  }
  if (context.fixture.enabled === false) issues.push('Fixture désactivée dans le patch');
  if (!context.universes.some((universe) => universe.id === context.fixture.universeId)) {
    issues.push(`Univers ${context.fixture.universeId} absent du projet`);
  }
  if (context.dryRun) issues.push('DRY RUN : aucune sortie matérielle');
  if (!context.outputRunning) issues.push('Moteur DMX arrêté ou indisponible');
  return issues;
}

export function fixtureUniverseIndex(fixture: PatchedFixture, universes: Array<{ id: string }>): number {
  return universes.findIndex((universe) => String(universe.id) === String(fixture.universeId));
}

export function fixtureChannelValues(
  fixture: PatchedFixture,
  universeData: Record<number, Record<number, number> | Uint8Array | undefined>,
  universeIndex: number,
): Record<number, number> {
  const data = universeData[universeIndex];
  const values: Record<number, number> = {};
  for (let offset = 0; offset < fixture.channelCount; offset++) {
    const address = fixture.startAddress + offset;
    if (data instanceof Uint8Array) values[address] = data[address - 1] ?? 0;
    else if (data && typeof data === 'object') values[address] = data[address] ?? 0;
  }
  return values;
}
