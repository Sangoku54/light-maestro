import { describe, expect, it } from 'vitest';
import { fixtureChannelValues, fixtureDiagnosticIssues, fixtureUniverseIndex } from '../engine/diagnostics';

const fixture = {
  id: 'fx', fixtureDefId: 'mh', manufacturer: 'Test', model: 'MH', fixtureType: 'moving_head',
  modeIndex: 0, modeName: 'm', universeId: 'u1', startAddress: 10,
  channelCount: 3, name: 'FX', tier: 'primary',
} as any;
const definition = {
  id: 'mh', manufacturer: 'Test', model: 'MH',
  modes: [{ name: 'm', channels: [{ name: 'Dimmer', type: 'Intensity', offset: 0 }] }],
} as any;

describe('diagnostic intégré', () => {
  it('ne signale aucune anomalie sur une fixture correctement configurée', () => {
    expect(fixtureDiagnosticIssues({
      fixture, definition, universes: [{ id: 'u1' }], dryRun: false, outputRunning: true,
    })).toEqual([]);
  });

  it('signale définition/mode/univers/DRY/sortie et désactivation', () => {
    const issues = fixtureDiagnosticIssues({
      fixture: { ...fixture, enabled: false, modeIndex: 4 },
      definition,
      universes: [{ id: 'u2' }],
      dryRun: true,
      outputRunning: false,
    });
    expect(issues.some((issue) => issue.includes('Mode 4'))).toBe(true);
    expect(issues.some((issue) => issue.includes('désactivée'))).toBe(true);
    expect(issues.some((issue) => issue.includes('u1'))).toBe(true);
    expect(issues.some((issue) => issue.includes('DRY RUN'))).toBe(true);
    expect(issues.some((issue) => issue.includes('arrêté'))).toBe(true);
  });

  it('extrait les octets exacts par adresse, y compris Uint8Array et records creux', () => {
    expect(fixtureUniverseIndex(fixture, [{ id: 'u2' }, { id: 'u1' }])).toBe(1);
    const dense = new Uint8Array(512);
    dense[9] = 255;
    dense[10] = 128;
    dense[11] = 64;
    expect(fixtureChannelValues(fixture, { 1: dense }, 1)).toEqual({ 10: 255, 11: 128, 12: 64 });
    expect(fixtureChannelValues(fixture, { 1: { 10: 200, 12: 50 } }, 1)).toEqual({ 10: 200, 11: 0, 12: 50 });
  });
});
