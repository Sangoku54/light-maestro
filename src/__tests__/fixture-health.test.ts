/**
 * fixture-health — CAPACITÉ UNIVERSELLE (tout utilisateur, tout projet, 0…N
 * fixtures). Testée avec des fixtures SYNTHÉTIQUES génériques : aucune
 * hypothèse sur un projet, un nombre de fixtures ou des defs particulières.
 *
 * Garanties :
 *  - empreinte stable (même def/mode) et sensible (canal modifié → change) ;
 *  - détection added / modified / removed entre deux lancements ;
 *  - 0 fixture, 1 fixture, N fixtures : aucun cas ne casse ;
 *  - audit de santé : canal parlant non piloté signalé, sélecteur/macro non.
 */
import { describe, it, expect } from 'vitest';
import {
  fixtureFingerprint, snapshotFixtures, diffFixtures, auditFixturesHealth,
} from '../engine/fixture-health';
import { analyzeChannels } from '../engine/fixture-analyzer';
import type { PatchedFixture } from '../stores/showStore';
import type { DmxFixtureDefinition, DmxFixtureChannel } from '../hooks/dmx-cues';

// ── Defs synthétiques génériques ─────────────────────────────────────────────
const ch = (name: string, type: DmxFixtureChannel['type'], offset: number, caps?: DmxFixtureChannel['capabilities']): DmxFixtureChannel =>
  ({ name, type, offset, capabilities: caps });

// Par RGB propre : tous les canaux ont un rôle → tous écrits.
const cleanPar: DmxFixtureDefinition = {
  id: 'synth-par', manufacturer: 'Synth', model: 'Par', modes: [
    { name: 'm', channels: [ch('Dimmer', 'Intensity', 0), ch('Red', 'Colour', 1), ch('Green', 'Colour', 2), ch('Blue', 'Colour', 3)] },
  ],
};
// Même def + un canal « Widget » de type inconnu, sans caps, hors nom bénin :
// le moteur ne l'écrira jamais → canal parlant MUET (silent-risk).
const flawedDef: DmxFixtureDefinition = {
  id: 'synth-flaw', manufacturer: 'Synth', model: 'Flaw', modes: [
    { name: 'm', channels: [
      ch('Dimmer', 'Intensity', 0), ch('Red', 'Colour', 1), ch('Green', 'Colour', 2), ch('Blue', 'Colour', 3),
      ch('Widget', 'Whatever' as DmxFixtureChannel['type'], 4),
    ] },
  ],
};
// Def « modifiée » : le canal Red devient un canal d'EFFET (plus un rouge).
const modifiedPar: DmxFixtureDefinition = {
  id: 'synth-par', manufacturer: 'Synth', model: 'Par', modes: [
    { name: 'm', channels: [ch('Dimmer', 'Intensity', 0), ch('Color Effect', 'Effect', 1), ch('Green', 'Colour', 2), ch('Blue', 'Colour', 3)] },
  ],
};

const pf = (id: string, defId: string, extra: Partial<PatchedFixture> = {}): PatchedFixture => ({
  id, manufacturer: 'Synth', model: defId, fixtureType: 'wash', modeIndex: 0, modeName: 'm',
  universeId: 'u1', startAddress: 1, channelCount: 4, name: id, tier: 'primary', fixtureDefId: defId,
  ...extra,
} as PatchedFixture);

const defsOf = (...defs: DmxFixtureDefinition[]) => {
  const m = new Map<string, DmxFixtureDefinition>();
  for (const d of defs) m.set(d.id, d);
  return (id: string) => m.get(id);
};

describe('fixtureFingerprint — empreinte stable et sensible', () => {
  it('stable pour la même def/mode (deux appels)', () => {
    const p = pf('f1', 'synth-par');
    expect(fixtureFingerprint(p, cleanPar)).toBe(fixtureFingerprint(p, cleanPar));
  });

  it('change quand la def est modifiée (canal Red → Color Effect)', () => {
    const p = pf('f1', 'synth-par');
    expect(fixtureFingerprint(p, cleanPar)).not.toBe(fixtureFingerprint(p, modifiedPar));
  });

  it('change selon le mode (modeIndex différent)', () => {
    const p0 = pf('f1', 'synth-par', { modeIndex: 0 });
    const p1 = pf('f1', 'synth-par', { modeIndex: 1 });
    expect(fixtureFingerprint(p0, cleanPar)).not.toBe(fixtureFingerprint(p1, cleanPar));
  });

  it('def non résolue → empreinte quand même calculée (ne casse pas)', () => {
    const p = pf('f1', 'inconnue');
    expect(typeof fixtureFingerprint(p, undefined)).toBe('string');
  });
});

describe('diffFixtures — détection added / modified / removed (universelle)', () => {
  const A = { id: 'a', name: 'Fixture A', fingerprint: 'fp-a' };
  const B = { id: 'b', name: 'Fixture B', fingerprint: 'fp-b' };
  const C = { id: 'c', name: 'Fixture C', fingerprint: 'fp-c' };

  it('premier lancement (pas de précédent) : tout est « added »', () => {
    const changes = diffFixtures([A, B], undefined);
    expect(changes.map((c) => c.kind)).toEqual(['added', 'added']);
  });

  it('aucun changement : liste vide', () => {
    const changes = diffFixtures([A, B], { a: 'fp-a', b: 'fp-b' });
    expect(changes).toEqual([]);
  });

  it('fixture ajoutée → added', () => {
    const changes = diffFixtures([A, B, C], { a: 'fp-a', b: 'fp-b' });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: 'added', fixtureId: 'c' });
  });

  it('fixture modifiée (empreinte changée) → modified', () => {
    const changes = diffFixtures([A, { ...B, fingerprint: 'fp-b-NEUF' }], { a: 'fp-a', b: 'fp-b' });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: 'modified', fixtureId: 'b' });
  });

  it('fixture supprimée → removed', () => {
    const changes = diffFixtures([A], { a: 'fp-a', b: 'fp-b' });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: 'removed', fixtureId: 'b' });
  });

  it('mélange ajouté+modifié+supprimé en UN lancement : ordre stable (added, modified, removed)', () => {
    const changes = diffFixtures([A, { ...B, fingerprint: 'new' }, C], { a: 'fp-a', b: 'fp-b', d: 'fp-d' });
    expect(changes.map((c) => c.kind)).toEqual(['added', 'modified', 'removed']);
  });

  it('0 fixture : rien ne casse (projet vide)', () => {
    expect(diffFixtures([], { a: 'fp-a' })).toHaveLength(1); // a supprimée
    expect(diffFixtures([], undefined)).toEqual([]);
  });

  it('100 fixtures : passe sans erreur (universalité)', () => {
    const current = Array.from({ length: 100 }, (_, i) => ({ id: `f${i}`, name: `F${i}`, fingerprint: `fp${i}` }));
    // previous : f0 avait « old » (→ modified), f50 avait « fp50 » (→ inchangé).
    // Les 98 autres (f1..f49, f51..f99) sont absentes de previous → added.
    const previous: Record<string, string> = { f0: 'old', f50: 'fp50' };
    const changes = diffFixtures(current, previous);
    expect(changes.filter((c) => c.kind === 'modified')).toHaveLength(1);
    expect(changes.filter((c) => c.kind === 'added')).toHaveLength(98);
    expect(changes.filter((c) => c.kind === 'removed')).toHaveLength(0);
    expect(changes).toHaveLength(99); // 98 added + 1 modified, f50 absent (inchangé)
  });
});

describe('snapshotFixtures + auditFixturesHealth — bout en bout universel', () => {
  it('snapshot : une entrée par fixture, empreintes présentes', () => {
    const { map, entries } = snapshotFixtures([pf('a', 'synth-par'), pf('b', 'synth-flaw')], defsOf(cleanPar, flawedDef));
    expect(entries).toHaveLength(2);
    expect(Object.keys(map)).toEqual(['a', 'b']);
  });

  it('projet propre : aucun problème de santé', () => {
    const { issues } = auditFixturesHealth([pf('a', 'synth-par', { channelCount: 4 })], defsOf(cleanPar), analyzeChannels);
    expect(issues).toEqual([]);
  });

  it('canal parlant muet → fixture signalée (avec le bon id + canal)', () => {
    const { issues } = auditFixturesHealth(
      [pf('le-laser', 'synth-flaw', { channelCount: 5 })],
      defsOf(flawedDef),
      analyzeChannels,
    );
    expect(issues).toHaveLength(1);
    expect(issues[0].fixtureId).toBe('le-laser');
    expect(issues[0].deadChannels.some((d) => d.name === 'Widget')).toBe(true);
  });

  it('détection de modification entre deux lancements (le scénario utilisateur, en générique)', () => {
    // Fixture a : def stable (synth-flaw). Fixture b : sa def « synth-par » passe
    // d'un par RGB propre (N) à un par modifié Red→Color Effect (N+1). L'empreinte
    // de b change → « modified » ; a inchangée.
    const snapN = snapshotFixtures(
      [pf('a', 'synth-flaw'), pf('b', 'synth-par')],
      defsOf(cleanPar, flawedDef), // synth-par → cleanPar, synth-flaw → flawedDef
    );
    const snapN1 = snapshotFixtures(
      [pf('a', 'synth-flaw'), pf('b', 'synth-par')],
      (id) => (id === 'synth-par' ? modifiedPar : id === 'synth-flaw' ? flawedDef : undefined),
    );
    const changes = diffFixtures(snapN1.entries, snapN.map);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: 'modified', fixtureId: 'b' });
  });
});
