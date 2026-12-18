/**
 * ai-show-builder — noyau DÉTERMINISTE de la fenêtre AI.
 * Le LLM est externe (non testable sans clé) ; ce qui compte pour la
 * sécurité du live : validatePlan ne laisse passer QUE des entrées saines
 * (temps bornés, couleurs hex, cotes dans les plages, fixtures/effets
 * réels, blackout toujours ciblé).
 */
import { describe, it, expect } from 'vitest';
import {
  validatePlan, fuzzyFindName, extractJson, buildSystemPrompt, normName,
  type AiContext,
} from '../utils/ai-show-builder';

const CTX: AiContext = {
  duration: 240,
  bpm: 128,
  sections: [
    { type: 'intro', start: 0, end: 15 },
    { type: 'verse', start: 15, end: 45 },
    { type: 'chorus', start: 45, end: 75 },
  ],
  fixtures: [
    { id: 'f1', name: 'Gobo light #1', tier: 'primary', type: 'moving_head' },
    { id: 'f2', name: 'Stage Wash #1', tier: 'secondary', type: 'led_par' },
    { id: 'f3', name: 'Wash RGB', tier: 'tertiary', type: 'wash' },
  ],
  effects: [
    { id: 'e1', name: 'Circle Wash', pattern: 'circle' },
    { id: 'e2', name: 'Strobe Flash', pattern: 'strobe' },
  ],
};

describe('validatePlan — assainissement déterministe', () => {
  it('plan valide : entrées complètes conservées et triées', () => {
    const raw = {
      entries: [
        { type: 'dimmer', debut: 45, fin: 75, valeur: 80, fixtures: ['Wash RGB'] },
        { type: 'color', debut: 0, fin: 15, couleur: '#0000FF', fixtures: ['wash'] },
      ],
    };
    const r = validatePlan(raw, CTX);
    expect(r.entries).toHaveLength(2);
    expect(r.dropped).toHaveLength(0);
    // Tri chronologique
    expect(r.entries[0].kind).toBe('color');
    expect(r.entries[1].kind).toBe('dimmer');
    expect(r.entries[0].color).toBe('#0000ff'); // normalisé minuscules
    expect(r.entries[1].value).toBe(80);
    // « wash » → CATÉGORIE : tous les washs (f2 Stage Wash #1 + f3 Wash RGB)
    expect(r.entries[0].fixtureIds).toEqual(['f2', 'f3']);
    // Nom exact → f3 seul (pas d'expansion catégorie sur un nom précis)
    expect(r.entries[1].fixtureIds).toEqual(['f3']);
  });

  it('temps bornés à [0, duration] même si le LLM déborde', () => {
    const raw = { entries: [{ type: 'color', debut: -50, fin: 9999, couleur: '#ff0000' }] };
    const r = validatePlan(raw, CTX);
    expect(r.entries[0].time).toBe(0);
    expect(r.entries[0].endTime).toBe(240);
  });

  it('couleur invalide → rejet avec raison', () => {
    const raw = { entries: [{ type: 'color', debut: 0, fin: 10, couleur: 'rouge' }] };
    const r = validatePlan(raw, CTX);
    expect(r.entries).toHaveLength(0);
    expect(r.dropped[0].reason).toMatch(/couleur/i);
  });

  it('effet inconnu → rejet (jamais deviné)', () => {
    const raw = { entries: [{ type: 'efx', debut: 0, fin: 10, effet: 'Explosion nucleaire' }] };
    const r = validatePlan(raw, CTX);
    expect(r.entries).toHaveLength(0);
    expect(r.dropped[0].reason).toMatch(/effet inconnu/i);
  });

  it('effet reconnu par correspondance floue', () => {
    const raw = { entries: [{ type: 'efx', debut: 0, fin: 10, effet: 'circle wash' }] };
    const r = validatePlan(raw, CTX);
    expect(r.entries[0].effectId).toBe('e1');
    expect(r.entries[0].pattern).toBe('circle');
  });

  it('blackout SANS cibles valides → rejet (sécurité : jamais tout éteindre)', () => {
    const r1 = validatePlan({ entries: [{ type: 'blackout', debut: 0, fin: 10 }] }, CTX);
    expect(r1.entries).toHaveLength(0);
    const r2 = validatePlan({ entries: [{ type: 'blackout', debut: 0, fin: 10, fixtures: ['Fixture inexistante'] }] }, CTX);
    expect(r2.entries).toHaveLength(0);
    const r3 = validatePlan({ entries: [{ type: 'blackout', debut: 0, fin: 10, fixtures: ['Gobo light'] }] }, CTX);
    expect(r3.entries).toHaveLength(1);
    expect(r3.entries[0].fixtureIds).toEqual(['f1']);
  });

  it('dimmer/strobe : cotes bornées', () => {
    const r = validatePlan({
      entries: [
        { type: 'dimmer', debut: 0, fin: 10, valeur: 450 },
        { type: 'strobe', debut: 0, fin: 10, vitesse: 999 },
      ],
    }, CTX);
    expect(r.entries[0].value).toBe(100);
    expect(r.entries[1].speed).toBe(25);
  });

  it('JSON sans entries → tout rejeté proprement', () => {
    const r = validatePlan({ foo: 1 }, CTX);
    expect(r.entries).toHaveLength(0);
    expect(r.dropped).toHaveLength(1);
  });
});

describe('validatePlan — expansion catégorie (les wash = tous les washs)', () => {
  it('« wash » cible toutes les fixtures dont le nom contient wash', () => {
    const r = validatePlan({
      entries: [{ type: 'color', debut: 0, fin: 10, couleur: '#ff0000', fixtures: ['wash'] }],
    }, CTX);
    expect(r.entries[0].fixtureIds).toEqual(['f2', 'f3']);
    expect(r.entries[0].fixtureNames).toEqual(['Stage Wash #1', 'Wash RGB']);
  });

  it('un nom précis reste unique (pas d\'expansion)', () => {
    const r = validatePlan({
      entries: [{ type: 'color', debut: 0, fin: 10, couleur: '#ff0000', fixtures: ['Stage Wash #1'] }],
    }, CTX);
    expect(r.entries[0].fixtureIds).toEqual(['f2']);
  });

  it('plusieurs queries : union des cibles (ordre de découverte), doublons dédupliqués', () => {
    const r = validatePlan({
      entries: [{ type: 'dimmer', debut: 0, fin: 10, valeur: 50, fixtures: ['Wash RGB', 'wash'] }],
    }, CTX);
    // 'Wash RGB' (exact → f3) puis 'wash' (catégorie → f2, f3 déjà vu)
    expect(r.entries[0].fixtureIds).toEqual(['f3', 'f2']);
  });

  it('type de fixture matché (« par » → type contient)', () => {
    const ctx2: AiContext = {
      ...CTX,
      fixtures: [
        { id: 'p1', name: 'LED Bar 1', tier: 'primary', type: 'led_par' },
        { id: 'p2', name: 'Spot 1', tier: 'primary', type: 'moving_head' },
      ],
    };
    const r = validatePlan({
      entries: [{ type: 'color', debut: 0, fin: 10, couleur: '#00ff00', fixtures: ['led par'] }],
    }, ctx2);
    expect(r.entries[0].fixtureIds).toEqual(['p1']);
  });
});

describe('fuzzyFindName', () => {
  it('exact → contains → mots-clés', () => {
    const names = ['Gobo light #1', 'Stage Wash #1', 'Wash RGB'];
    expect(fuzzyFindName('Wash RGB', names)).toBe('Wash RGB');
    expect(fuzzyFindName('wash', names)).toBe('Stage Wash #1'); // premier contains
    expect(fuzzyFindName('gobo', names)).toBe('Gobo light #1');
    expect(fuzzyFindName('rgb wash', names)).toBe('Wash RGB'); // mots-clés (2/2)
    expect(fuzzyFindName('xyz inconnu', names)).toBeNull();
  });

  it('insensible aux accents et à la casse', () => {
    expect(fuzzyFindName('WASH', ['Wash RGB'])).toBe('Wash RGB');
    expect(normName('Éclair #1')).toBe('eclair 1');
  });
});

describe('extractJson', () => {
  it('JSON brut', () => {
    expect(extractJson('{"entries":[]}')).toEqual({ entries: [] });
  });
  it('fences markdown', () => {
    expect(extractJson('Voici:\n```json\n{"entries":[1]}\n```\nvoilà')).toEqual({ entries: [1] });
  });
  it('texte avec objet imbriqué', () => {
    expect(extractJson('blabla {"a":{"b":1}} trailing')).toEqual({ a: { b: 1 } });
  });
  it('aucun JSON → erreur', () => {
    expect(() => extractJson('désolé')).toThrow();
  });
});

describe('buildSystemPrompt', () => {
  it('embarque durée, bpm, sections, fixtures, effets réels', () => {
    const p = buildSystemPrompt(CTX);
    expect(p).toContain('240');       // durée
    expect(p).toContain('128');       // bpm
    expect(p).toContain('chorus');    // sections
    expect(p).toContain('Gobo light #1');
    expect(p).toContain('Circle Wash');
    expect(p).toContain('JSON');
  });
});