/**
 * show-ai-builder — validation déterministe des plans IA du Show Manager.
 *
 * Le LLM traduit une demande en JSON ; validateShowPlan assainit de façon
 * DÉTERMINISTE (temps bornés à la durée, ressources résolues sur les
 * bibliothèques RÉELLES, slots de banques 1-32) — jamais deviné, rejet avec motif.
 */
import { describe, it, expect } from 'vitest';
import { validateShowPlan, buildShowSystemPrompt, type ShowAiContext } from '../utils/show-ai-builder';

const CTX: ShowAiContext = {
  duration: 120,
  scenes: [
    { id: 's1', name: 'Intro mélancolique' },
    { id: 's2', name: 'Drop Rouge Intensité' },
  ],
  chasers: [
    { id: 'c1', name: 'Chaser Refrain' },
  ],
  effects: [
    { id: 'e1', name: 'Circle Wash', pattern: 'circle' },
  ],
  matrices: [
    { id: 'm1', name: 'Wall Washer Matrice', pattern: 'chase' },
  ],
  bankPacks: [
    { id: 'default', label: 'Défaut' },
    { id: 'edm', label: 'EDM / Festival' },
    { id: 'hiphop', label: 'Hip-Hop' },
  ],
  bankLabels: ['Couleurs', 'Effets', 'Matrice RGB', 'Mix'],
};

describe('validateShowPlan — ressources utilisateur', () => {
  it('scène : nom exact → resourceId résolu', () => {
    const r = validateShowPlan({
      entries: [{ type: 'scene', debut: 10, fin: 40, scene: 'Drop Rouge Intensité' }],
    }, CTX);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].kind).toBe('scene');
    expect(r.entries[0].resourceId).toBe('s2');
    expect(r.entries[0].time).toBe(10);
    expect(r.entries[0].endTime).toBe(40);
  });

  it('scène : correspondance floue (accents/casse)', () => {
    const r = validateShowPlan({
      entries: [{ type: 'scene', debut: 0, fin: 10, scene: 'intro melancolique' }],
    }, CTX);
    expect(r.entries[0].resourceId).toBe('s1');
  });

  it('scène inventée → rejet', () => {
    const r = validateShowPlan({
      entries: [{ type: 'scene', debut: 0, fin: 10, scene: 'Ambiance Mariage' }],
    }, CTX);
    expect(r.entries).toHaveLength(0);
    expect(r.dropped[0].reason).toMatch(/scène inconnue/i);
  });

  it('chaser : résolution + alias de type (chase)', () => {
    const r = validateShowPlan({
      entries: [{ type: 'chase', debut: 45, fin: 75, chaser: 'chaser refrain' }],
    }, CTX);
    expect(r.entries[0].resourceId).toBe('c1');
  });

  it('effet : résolution par nom', () => {
    const r = validateShowPlan({
      entries: [{ type: 'efx', debut: 0, fin: 20, effet: 'circle wash' }],
    }, CTX);
    expect(r.entries[0].resourceId).toBe('e1');
  });

  it('matrice : résolution par nom + alias de type (rgb)', () => {
    const r = validateShowPlan({
      entries: [{ type: 'rgb', debut: 20, fin: 50, matrice: 'wall washer matrice' }],
    }, CTX);
    expect(r.entries[0].kind).toBe('matrix');
    expect(r.entries[0].resourceId).toBe('m1');
  });

  it('matrice inconnue → rejet', () => {
    const r = validateShowPlan({
      entries: [{ type: 'matrix', debut: 0, fin: 10, matrice: 'Grille XYZ' }],
    }, CTX);
    expect(r.entries).toHaveLength(0);
    expect(r.dropped[0].reason).toMatch(/matrice inconnue/i);
  });
});

describe('validateShowPlan — banques pré-programmées (6 packs × 4 × 32)', () => {
  it('pack par id + banque par libellé + slot → resourceId bank:', () => {
    const r = validateShowPlan({
      entries: [{ type: 'bankloop', debut: 0, fin: 30, pack: 'EDM', banque: 'Effets', slot: 5 }],
    }, CTX);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].kind).toBe('bankloop');
    expect(r.entries[0].resourceId).toBe('bank:edm:1:4');
    expect(r.entries[0].name).toContain('Effets');
  });

  it('pack par libellé complet + banque par index (1-4) + slot par défaut', () => {
    const r = validateShowPlan({
      entries: [{ type: 'bankloop', debut: 30, fin: 60, pack: 'Hip-Hop', banque: 2 }],
    }, CTX);
    expect(r.entries[0].resourceId).toBe('bank:hiphop:1:0');
  });

  it('slot borné 1-32 (0 ou 99 clampés)', () => {
    const a = validateShowPlan({ entries: [{ type: 'bankloop', debut: 0, fin: 5, pack: 'default', banque: 'Mix', slot: 0 }] }, CTX);
    const b = validateShowPlan({ entries: [{ type: 'bankloop', debut: 0, fin: 5, pack: 'default', banque: 'Mix', slot: 99 }] }, CTX);
    expect(a.entries[0].resourceId).toBe('bank:default:3:0');
    expect(b.entries[0].resourceId).toBe('bank:default:3:31');
  });

  it('pack inconnu → rejet', () => {
    const r = validateShowPlan({
      entries: [{ type: 'bankloop', debut: 0, fin: 5, pack: 'Techno Hard', banque: 'Effets' }],
    }, CTX);
    expect(r.entries).toHaveLength(0);
    expect(r.dropped[0].reason).toMatch(/pack/i);
  });

  it('banque inconnue → rejet', () => {
    const r = validateShowPlan({
      entries: [{ type: 'bankloop', debut: 0, fin: 5, pack: 'EDM', banque: 'Fumée' }],
    }, CTX);
    expect(r.entries).toHaveLength(0);
    expect(r.dropped[0].reason).toMatch(/banque/i);
  });
});

describe('validateShowPlan — temps et robustesse', () => {
  it('temps bornés à la durée du show', () => {
    const r = validateShowPlan({
      entries: [{ type: 'scene', debut: -5, fin: 9999, scene: 'Intro mélancolique' }],
    }, CTX);
    expect(r.entries[0].time).toBe(0);
    expect(r.entries[0].endTime).toBe(120);
  });

  it('fin < début → fin recalée (fin > début)', () => {
    const r = validateShowPlan({
      entries: [{ type: 'scene', debut: 50, fin: 20, scene: 'Drop Rouge Intensité' }],
    }, CTX);
    expect(r.entries[0].endTime).toBeGreaterThan(r.entries[0].time);
  });

  it('JSON sans entries → rejet global', () => {
    const r = validateShowPlan({ foo: 1 }, CTX);
    expect(r.entries).toHaveLength(0);
    expect(r.dropped.length).toBeGreaterThan(0);
  });

  it('type inconnu → rejet', () => {
    const r = validateShowPlan({
      entries: [{ type: 'laser', debut: 0, fin: 10 }],
    }, CTX);
    expect(r.entries).toHaveLength(0);
    expect(r.dropped[0].reason).toMatch(/type inconnu/i);
  });

  it('note du LLM transmise (aperçu transparent)', () => {
    const r = validateShowPlan({
      entries: [{ type: 'efx', debut: 0, fin: 10, effet: 'circle wash' }],
      note: 'Introduction douce puis montée',
    }, CTX);
    expect(r.note).toBe('Introduction douce puis montée');
  });

  it('entries triées par temps', () => {
    const r = validateShowPlan({
      entries: [
        { type: 'scene', debut: 60, fin: 90, scene: 'Drop Rouge Intensité' },
        { type: 'scene', debut: 0, fin: 30, scene: 'Intro mélancolique' },
      ],
    }, CTX);
    expect(r.entries[0].time).toBe(0);
    expect(r.entries[1].time).toBe(60);
  });
});

describe('buildShowSystemPrompt', () => {
  it('injecte durée, bibliothèques et packs de banques', () => {
    const p = buildShowSystemPrompt(CTX);
    expect(p).toContain('120');
    expect(p).toContain('Intro mélancolique');
    expect(p).toContain('Chaser Refrain');
    expect(p).toContain('EDM');
    expect(p).toContain('bankloop');
  });
});
