/**
 * autoscript-scenes — injection partagée des scènes utilisateur (QuickShow + VC).
 *
 * Bug utilisateur : « les scènes utilisateur ne sont pas correctement lues
 * dans l'autoscript » — QuickShow injectait les scènes (forcedSceneChannels),
 * mais la console virtuelle VC régénérait via genCuesLocal qui les ignorait.
 * Le helper partagé garantit la MÊME sélection des deux côtés.
 *
 * Garanties verrouillées ici :
 *  - parité bit à bit avec l'ancien bloc inline de genCues (RNG identique) ;
 *  - scènes sans canaux jamais injectées ;
 *  - poids 0 / bibliothèque vide = aucune injection ;
 *  - déterminisme (même graine → mêmes cues) ;
 *  - lecture défensive du dernier projet (localStorage).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { injectAutoscriptScenes, readLastProjectSceneConfig } from '../engine/autoscript-scenes';

const SCENES = [
  { id: 'sc1', name: 'Intro bleue', channels: { 1: 200, 2: 30, 3: 90 } },
  { id: 'sc2', name: 'Drop rouge', channels: { 10: 255, 11: 0 } },
  { id: 'sc3', name: 'Vide', channels: {} as Record<number, number> },
];

const mkCues = (n: number) => Array.from({ length: n }, (_, i) => ({ time: i * 0.5, section: 'verse' }));

describe('injectAutoscriptScenes — parité avec l\'ancien bloc inline de genCues', () => {
  // Copie STRICTE de l'algorithme historique (avant extraction du module).
  function mulberry32(a: number): () => number {
    return () => {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function hash(s: string): number {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    return h;
  }
  function legacyInject(cues: any[], enabled: boolean, weightPct: number, seed: any, scenes: typeof SCENES) {
    if (enabled && Array.isArray(scenes) && scenes.length > 0) {
      const weight = Math.max(0, Math.min(100, weightPct)) / 100;
      const sceneRng = mulberry32(hash(`scenes|${seed ?? ''}|${scenes.map((scene) => scene.id).join(',')}`));
      for (const cue of cues) {
        if (sceneRng() < weight) {
          const sc = scenes[Math.floor(sceneRng() * scenes.length)];
          if (sc && sc.channels && Object.keys(sc.channels).length > 0) {
            (cue as any).forcedSceneId = sc.id;
            (cue as any).forcedSceneName = sc.name;
            (cue as any).forcedSceneChannels = { ...sc.channels };
          }
        }
      }
    }
  }

  it('sélection identique au bit près (30 cues, 3 scènes dont une vide, poids 47)', () => {
    const legacy = mkCues(30);
    const modern = mkCues(30);
    legacyInject(legacy, true, 47, 'seed-x', SCENES);
    injectAutoscriptScenes(modern, { enabled: true, weight: 47, seed: 'seed-x', scenes: SCENES });
    expect(modern).toEqual(legacy);
  });

  it('parité aussi en poids 100 et graine numérique', () => {
    const legacy = mkCues(12);
    const modern = mkCues(12);
    legacyInject(legacy, true, 100, 42, SCENES);
    injectAutoscriptScenes(modern, { enabled: true, weight: 100, seed: 42, scenes: SCENES });
    expect(modern).toEqual(legacy);
    // Poids 100 : chaque cue dont le tirage tombe sur une scène AVEC canaux
    // est injectée ; sc3 (vide) consomme son tirage sans injecter.
    const injected = modern.filter((c: any) => c.forcedSceneId).length;
    expect(injected).toBeGreaterThan(0);
    for (const c of modern) {
      if ((c as any).forcedSceneId) expect((c as any).forcedSceneId).not.toBe('sc3');
    }
  });
});

describe('injectAutoscriptScenes — garanties', () => {
  it('désactivé → aucune injection', () => {
    const cues = mkCues(5);
    const n = injectAutoscriptScenes(cues, { enabled: false, weight: 100, scenes: SCENES });
    expect(n).toBe(0);
    for (const c of cues) expect((c as any).forcedSceneId).toBeUndefined();
  });

  it('poids 0 → aucune injection', () => {
    const cues = mkCues(5);
    const n = injectAutoscriptScenes(cues, { enabled: true, weight: 0, scenes: SCENES });
    expect(n).toBe(0);
  });

  it('bibliothèque vide → aucune injection', () => {
    const cues = mkCues(5);
    const n = injectAutoscriptScenes(cues, { enabled: true, weight: 100, scenes: [] });
    expect(n).toBe(0);
  });

  it('scène sans canaux jamais injectée', () => {
    const cues = mkCues(20);
    injectAutoscriptScenes(cues, {
      enabled: true, weight: 100, seed: 's',
      scenes: [{ id: 'empty', name: 'Vide', channels: {} }],
    });
    for (const c of cues) {
      expect((c as any).forcedSceneId).toBeUndefined();
      expect((c as any).forcedSceneChannels).toBeUndefined();
    }
  });

  it('canaux copiés (pas de référence partagée avec la bibliothèque)', () => {
    const cues = mkCues(3);
    injectAutoscriptScenes(cues, { enabled: true, weight: 100, seed: 's', scenes: [SCENES[1]] });
    const withScene = cues.find((c: any) => c.forcedSceneId);
    expect(withScene).toBeDefined();
    (withScene as any).forcedSceneChannels[10] = 0;
    expect(SCENES[1].channels[10]).toBe(255); // bibliothèque intacte
  });

  it('déterminisme : même graine + mêmes scènes → même sélection', () => {
    const a = mkCues(25);
    const b = mkCues(25);
    injectAutoscriptScenes(a, { enabled: true, weight: 55, seed: 'det', scenes: SCENES });
    injectAutoscriptScenes(b, { enabled: true, weight: 55, seed: 'det', scenes: SCENES });
    expect(a.map((c: any) => c.forcedSceneId)).toEqual(b.map((c: any) => c.forcedSceneId));
  });

  it('graine différente → sélection différente (au moins une cue)', () => {
    const a = mkCues(25);
    const b = mkCues(25);
    injectAutoscriptScenes(a, { enabled: true, weight: 55, seed: 'graine-1', scenes: SCENES });
    injectAutoscriptScenes(b, { enabled: true, weight: 55, seed: 'graine-2', scenes: SCENES });
    expect(a.map((c: any) => c.forcedSceneId)).not.toEqual(b.map((c: any) => c.forcedSceneId));
  });
});

describe('readLastProjectSceneConfig — lecture défensive du dernier projet', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const stubLS = (value: string | null) => {
    const store = new Map<string, string>();
    if (value !== null) store.set('light-maestro:lastProject', value);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    });
  };

  it('quickShow présent → enabled/poids/graine lus', () => {
    stubLS(JSON.stringify({ quickShow: { useScenesInAutoscript: true, scenesAutoscriptWeight: 65, regenSeed: 7 } }));
    const cfg = readLastProjectSceneConfig();
    expect(cfg).toEqual({ enabled: true, weight: 65, seed: 7 });
  });

  it('poids absent → défaut 30', () => {
    stubLS(JSON.stringify({ quickShow: { useScenesInAutoscript: true } }));
    expect(readLastProjectSceneConfig()?.weight).toBe(30);
  });

  it('chip désactivé → enabled false (la VC n\'injectera pas)', () => {
    stubLS(JSON.stringify({ quickShow: { useScenesInAutoscript: false } }));
    expect(readLastProjectSceneConfig()?.enabled).toBe(false);
  });

  it('JSON cassé / clé absente / quickShow absent → null', () => {
    stubLS('{pas du json');
    expect(readLastProjectSceneConfig()).toBeNull();
    stubLS(JSON.stringify({ other: 1 }));
    expect(readLastProjectSceneConfig()).toBeNull();
    stubLS(null);
    expect(readLastProjectSceneConfig()).toBeNull();
  });

  it('localStorage indisponible → null (jamais d\'exception)', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(readLastProjectSceneConfig()).toBeNull();
  });
});
