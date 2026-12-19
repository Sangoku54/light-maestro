/**
 * ai-show-builder — noyau DÉTERMINISTE de la fenêtre AI.
 * Le LLM est externe (non testable sans clé) ; ce qui compte pour la
 * sécurité du live : validatePlan ne laisse passer QUE des entrées saines
 * (temps bornés, couleurs hex, cotes dans les plages, fixtures/effets
 * réels, blackout toujours ciblé).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  validatePlan, fuzzyFindName, extractJson, buildSystemPrompt, normName,
  extractOnsetTimes, chatCompletion, repairTruncatedJson,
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
  scenes: [
    { id: 's1', name: 'Intro mélancolique' },
    { id: 's2', name: 'Drop Rouge Intensité' },
  ],
  chasers: [
    { id: 'c1', name: 'Chaser Refrain' },
    { id: 'c2', name: 'Montée Bleue' },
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

  it('embarque les onsets audio et la règle d alignement + les motifs de mouvement', () => {
    const p = buildSystemPrompt({ ...CTX, onsets: [5.2, 16.3] });
    expect(p).toContain('5.2');
    expect(p).toContain('16.3');
    expect(p).toContain('onsets_audio_detectes');
    expect(p).toContain('movement');
    expect(p).toContain('sweep');
  });
});

describe('extractOnsetTimes — transitoires audio → temps', () => {
  it('regroupe les frames actives contiguës en un événement (centre)', () => {
    // 10 Hz : frames 50-52 actives (5.0-5.2 s) → centre ≈ 5.1 s
    const curve = new Array(100).fill(0);
    curve[50] = 1; curve[51] = 1; curve[52] = 1;
    const times = extractOnsetTimes(curve);
    expect(times).toHaveLength(1);
    expect(times[0]).toBeCloseTo(5.1, 1);
  });

  it('deux rafales séparées → deux événements', () => {
    const curve = new Array(200).fill(0);
    curve[49] = 1; // ~5.0 s
    curve[159] = 1; curve[160] = 1; // ~16 s
    const times = extractOnsetTimes(curve);
    expect(times).toHaveLength(2);
    expect(times[0]).toBeCloseTo(4.9, 1);
    // centre de la rafale 15.95 → arrondi 0.1 s → 16.0
    expect(times[1]).toBeGreaterThanOrEqual(15.9);
    expect(times[1]).toBeLessThanOrEqual(16.1);
  });

  it('courbe vide / absente → []', () => {
    expect(extractOnsetTimes(undefined)).toEqual([]);
    expect(extractOnsetTimes([])).toEqual([]);
  });

  it('décimation uniforme au-delà du max (répartition temporelle préservée)', () => {
    // 500 événements → max 10 : le dernier doit rester proche de la fin
    const curve: number[] = [];
    for (let i = 0; i < 5000; i++) curve.push(i % 10 === 0 ? 1 : 0);
    const times = extractOnsetTimes(curve, 10);
    expect(times).toHaveLength(10);
    expect(times[0]).toBeLessThanOrEqual(0.5);
    expect(times[9]).toBeGreaterThan(45);
  });
});

describe('validatePlan — scènes utilisateur', () => {
  it('nom exact → sceneId résolu', () => {
    const r = validatePlan({
      entries: [{ type: 'scene', debut: 45, fin: 75, scene: 'Drop Rouge Intensité' }],
    }, CTX);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].kind).toBe('scene');
    expect(r.entries[0].sceneId).toBe('s2');
    expect(r.entries[0].sceneName).toBe('Drop Rouge Intensité');
  });

  it('correspondance floue (accents/casse/mots-clés)', () => {
    const r = validatePlan({
      entries: [
        { type: 'scene', debut: 0, fin: 15, scene: 'intro melancolique' },
        { type: 'scene', debut: 45, fin: 75, scene: 'drop rouge' },
      ],
    }, CTX);
    expect(r.entries[0].sceneId).toBe('s1');
    expect(r.entries[1].sceneId).toBe('s2');
  });

  it('scène inventée → rejet (jamais devinée)', () => {
    const r = validatePlan({
      entries: [{ type: 'scene', debut: 0, fin: 10, scene: 'Ambiance Mariage' }],
    }, CTX);
    expect(r.entries).toHaveLength(0);
    expect(r.dropped[0].reason).toMatch(/scène inconnue/i);
  });

  it('bibliothèque vide → rejet explicite', () => {
    const r = validatePlan({
      entries: [{ type: 'scene', debut: 0, fin: 10, scene: 'Intro mélancolique' }],
    }, { ...CTX, scenes: [] });
    expect(r.entries).toHaveLength(0);
    expect(r.dropped[0].reason).toMatch(/aucune scène/i);
  });
});

describe('validatePlan — chasers utilisateur', () => {
  it('nom exact → chaserId résolu', () => {
    const r = validatePlan({
      entries: [{ type: 'chaser', debut: 45, fin: 75, chaser: 'Chaser Refrain' }],
    }, CTX);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].kind).toBe('chaser');
    expect(r.entries[0].chaserId).toBe('c1');
    expect(r.entries[0].chaserName).toBe('Chaser Refrain');
  });

  it('correspondance floue + alias de type (chase)', () => {
    const r = validatePlan({
      entries: [{ type: 'chase', debut: 15, fin: 45, chaser: 'montee bleue' }],
    }, CTX);
    expect(r.entries[0].chaserId).toBe('c2');
  });

  it('chaser inventé → rejet (jamais deviné)', () => {
    const r = validatePlan({
      entries: [{ type: 'chaser', debut: 0, fin: 10, chaser: 'Chaser Mariage' }],
    }, CTX);
    expect(r.entries).toHaveLength(0);
    expect(r.dropped[0].reason).toMatch(/chaser inconnu/i);
  });

  it('bibliothèque vide → rejet explicite', () => {
    const r = validatePlan({
      entries: [{ type: 'chaser', debut: 0, fin: 10, chaser: 'Chaser Refrain' }],
    }, { ...CTX, chasers: [] });
    expect(r.entries).toHaveLength(0);
    expect(r.dropped[0].reason).toMatch(/aucun chaser/i);
  });
});

describe('validatePlan — mouvement', () => {
  it('motif exact conservé + amplitude par défaut 70', () => {
    const r = validatePlan({
      entries: [{ type: 'movement', debut: 5, fin: 8, motif: 'sweep' }],
    }, CTX);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].movementPattern).toBe('sweep');
    expect(r.entries[0].movementAmplitude).toBe(70);
  });

  it('synonymes français résolus (hélicoptère → sweep, huit → figure8)', () => {
    const r = validatePlan({
      entries: [
        { type: 'movement', debut: 5, fin: 8, motif: 'hélicoptère' },
        { type: 'movement', debut: 9, fin: 12, motif: 'Huit' },
        { type: 'movement', debut: 13, fin: 16, motif: 'balayage' },
      ],
    }, CTX);
    expect(r.entries.map(e => e.movementPattern)).toEqual(['sweep', 'figure8', 'sweep']);
  });

  it('motif inconnu → rejet avec raison', () => {
    const r = validatePlan({
      entries: [{ type: 'movement', debut: 5, fin: 8, motif: 'danse macabre' }],
    }, CTX);
    expect(r.entries).toHaveLength(0);
    expect(r.dropped[0].reason).toMatch(/motif inconnu/i);
  });

  it('amplitude bornée 0-100, vitesse bornée 0.1-8', () => {
    const r = validatePlan({
      entries: [
        { type: 'movement', debut: 0, fin: 5, motif: 'wave', amplitude: 450, vitesse: 99 },
        { type: 'movement', debut: 5, fin: 10, motif: 'circle', amplitude: -20 },
      ],
    }, CTX);
    expect(r.entries[0].movementAmplitude).toBe(100);
    expect(r.entries[0].movementSpeed).toBe(8);
    expect(r.entries[1].movementAmplitude).toBe(0);
  });

  it('mouvement sur les wash : cibles résolues par catégorie', () => {
    const r = validatePlan({
      entries: [{ type: 'movement', debut: 5, fin: 8, motif: 'sweep', fixtures: ['wash'] }],
    }, CTX);
    expect(r.entries[0].fixtureIds).toEqual(['f2', 'f3']);
  });
});

describe('repairTruncatedJson — réponse modèle coupée', () => {
  it('tronqué en plein tableau → blocs complets récupérés', () => {
    const tronque = '{"entries":[{"type":"color","debut":0,"fin":5,"couleur":"#ff0000"},{"type":"col';
    const r = repairTruncatedJson(tronque);
    expect(r).not.toBeNull();
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].couleur).toBe('#ff0000');
  });

  it('tronqué dans le SEUL bloc (chaîne ouverte) → rien de récupérable (null)', () => {
    const tronque = '{"entries":[{"type":"color","debut":0,"fin":5,"couleur":"#00ff00","libelle":"mon b';
    // Aucun bloc ENTIER : null → l'appelant affiche une erreur claire au lieu
    // d'un plan vide trompeur. Le bloc inachevé n'est jamais deviné.
    expect(repairTruncatedJson(tronque)).toBeNull();
  });

  it('tronqué après un bloc complet + second bloc inachevé → 1 bloc récupéré', () => {
    const tronque = '{"entries":[{"type":"color","debut":0,"fin":5,"couleur":"#00ff00"},{"libelle":"mon b';
    const r = repairTruncatedJson(tronque);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].couleur).toBe('#00ff00');
  });

  it('accolade dans une chaîne échappée : pas de faux cut', () => {
    const tronque = '{"entries":[{"type":"color","debut":0,"fin":5,"couleur":"#ff0000","libelle":"} pas ici"},{"typ';
    const r = repairTruncatedJson(tronque);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].libelle).toBe('} pas ici');
  });

  it('JSON valide → retourné tel quel', () => {
    expect(repairTruncatedJson('{"entries":[]}')).toEqual({ entries: [] });
  });

  it('ruble sans aucune structure JSON → null', () => {
    expect(repairTruncatedJson('désolé, je ne peux pas')).toBeNull();
  });

  it('racine tableau tronquée → éléments complets récupérés', () => {
    const r = repairTruncatedJson('[{"type":"color","debut":0,"fin":5},{"type":"di');
    expect(Array.isArray(r)).toBe(true);
    expect(r).toHaveLength(1);
  });

  it('extractJson accepte une racine tableau (avant : échec)', () => {
    expect(extractJson('[{"type":"color"},{"type":"dimmer"}]')).toHaveLength(2);
  });

  it('tronqué → relance max_tokens 4096 → plan ENTIER, sans drapeau', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: any) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      const content = body.max_tokens
        ? '{"entries":[{"type":"color","debut":0,"fin":5,"couleur":"#ff0000"},{"type":"color","debut":6,"fin":9,"couleur":"#00ff00"}]}'
        : '{"entries":[{"type":"color","debut":0,"fin":5,"couleur":"#ff0000"},{"type":"col';
      return {
        ok: true, status: 200,
        json: async () => ({ choices: [{ message: { content }, finish_reason: body.max_tokens ? 'stop' : 'length' }] }),
      };
    }));
    const raw = await chatCompletion({ baseUrl: 'https://x.test/v1', apiKey: 'k', model: 'm' } as any, 'sys', 'user');
    expect(calls).toHaveLength(2);
    // 1ʳᵉ requête : AUCUN max_tokens (les configs existantes gardent leur comportement).
    expect(calls[0].max_tokens).toBeUndefined();
    // Relance : plus d'output demandé.
    expect(calls[1].max_tokens).toBe(4096);
    expect(raw.__lm_truncated).toBeUndefined();
    const plan = validatePlan(raw, CTX);
    expect(plan.entries).toHaveLength(2);
    expect(plan.note).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('bout en bout : chatCompletion réparé → validatePlan avertit dans la note', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({
        choices: [{
          message: { content: '{"entries":[{"type":"color","debut":0,"fin":5,"couleur":"#ff0000"},{"type":"col' },
          finish_reason: 'length',
        }],
      }),
    })));
    const raw = await chatCompletion({ baseUrl: 'https://x.test/v1', apiKey: 'k', model: 'm' } as any, 'sys', 'user');
    expect(raw.__lm_truncated).toBe(true);
    const plan = validatePlan(raw, CTX);
    expect(plan.entries).toHaveLength(1);
    expect(plan.note).toMatch(/coupée/i);
    vi.unstubAllGlobals();
  });
});

describe('chatCompletion — erreurs provider actionnables', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const CFG = { baseUrl: 'https://x.test/v1', apiKey: 'k', model: 'm' };

  const stubHttp = (status: number, body = '') => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status, text: async () => body,
    })));
  };

  it('401/403 → message clé refusée', async () => {
    stubHttp(401, 'invalid key');
    await expect(chatCompletion(CFG as any, 'sys', 'user')).rejects.toThrow(/Clé API refusée/i);
  });

  it('404 → message « nom du modèle » (piège Agnes vécu)', async () => {
    stubHttp(404, 'model not available for your group');
    await expect(chatCompletion(CFG as any, 'sys', 'user')).rejects.toThrow(/NOM DU MODÈLE/);
  });

  it('429 → message limite de débit', async () => {
    stubHttp(429);
    await expect(chatCompletion(CFG as any, 'sys', 'user')).rejects.toThrow(/Limite de débit/i);
  });

  it('réponse vide → message explicite', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: '   ' }, finish_reason: 'stop' }] }),
    })));
    await expect(chatCompletion(CFG as any, 'sys', 'user')).rejects.toThrow(/Réponse vide/i);
  });

  it('réponse coupée (finish_reason=length) → message max_tokens', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }),
    })));
    await expect(chatCompletion(CFG as any, 'sys', 'user')).rejects.toThrow(/max_tokens/i);
  });

  it('succès → JSON extrait (fences markdown tolérées)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: '```json\n{"entries":[]}\n```' }, finish_reason: 'stop' }] }),
    })));
    const r = await chatCompletion(CFG as any, 'sys', 'user');
    expect(r).toEqual({ entries: [] });
  });
});
