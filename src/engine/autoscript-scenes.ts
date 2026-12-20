/**
 * autoscript-scenes — injection DES SCÈNES UTILISATEUR dans l'autoscript.
 *
 * Logique PARTAGÉE entre QuickShow (genCues) et la console virtuelle VC
 * (computeAudioAutoScriptData / handleGenerate) : les deux surfaces doivent
 * piocher LES MÊMES scènes aux MÊMES cues pour un même réglage — avant, seul
 * QuickShow injectait les scènes (la VC régénérait via genCuesLocal, qui les
 * ignorait → « les scènes utilisateur ne sont pas lues dans l'autoscript »
 * sur la console live).
 *
 * Le RNG est une copie STRICTE de l'ancien bloc inline de genCues
 * (mulberry32 + hash, graine `scenes|${seed}|${ids}`) : la sélection est
 * identique au bit près — aucun cue existant ne change.
 */

export interface AutoscriptSceneInput {
  id: string;
  name?: string;
  channels?: Record<number, number> | null;
}

export interface AutoscriptSceneOptions {
  /** useScenesInAutoscript (chip QuickShow). */
  enabled: boolean;
  /** 0-100 — défaut 30 (scenesAutoscriptWeight). */
  weight?: number;
  /** regenSeed QuickShow (stabilité entre régénérations). */
  seed?: number | string;
  /** Bibliothèque de scènes utilisateur (showStore.scenes). */
  scenes: AutoscriptSceneInput[];
}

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
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return h;
}

/**
 * Injecte `forcedSceneId/Name/Channels` dans les cues sélectionnés (RNG
 * pondéré, même graine que QuickShow). Retourne le nombre de cues injectées
 * (diagnostic + tests). Les scènes SANS canaux ne sont jamais injectées
 * (rien à jouer) mais consomment leur tirage au sort — comportement historique
 * préservé à l'identique.
 */
export function injectAutoscriptScenes(cues: any[], opts: AutoscriptSceneOptions): number {
  if (!opts?.enabled || !Array.isArray(cues) || cues.length === 0) return 0;
  const scenes = Array.isArray(opts.scenes) ? opts.scenes : [];
  if (scenes.length === 0) return 0;
  const weight = Math.max(0, Math.min(100, opts.weight ?? 30)) / 100;
  if (weight <= 0) return 0;
  // Graine STRICTEMENT identique à l'ancien bloc inline de genCues
  // (liste NON filtrée — la consommation du RNG doit être identique).
  const sceneRng = mulberry32(hash(`scenes|${opts.seed ?? ''}|${scenes.map((scene) => scene?.id ?? '').join(',')}`));
  let injected = 0;
  for (const cue of cues) {
    if (!cue || typeof cue !== 'object') continue;
    if (sceneRng() < weight) {
      const sc = scenes[Math.floor(sceneRng() * scenes.length)];
      if (sc && sc.channels && Object.keys(sc.channels).length > 0) {
        // Les canaux RÉELS de la scène voyagent avec la cue : le moteur les
        // applique aux fixtures couvertes (computeDmxForCue + tick live).
        (cue as any).forcedSceneId = sc.id;
        (cue as any).forcedSceneName = sc.name;
        (cue as any).forcedSceneChannels = { ...sc.channels };
        injected++;
      }
    }
  }
  return injected;
}

/**
 * Réglage scènes du DERNIER projet QuickShow sauvegardé
 * (localStorage `light-maestro:lastProject`, écrit à chaque saveProject).
 * La console VC n'a pas ses propres réglages autoscript : elle hérite de
 * l'intention de l'utilisateur telle qu'enregistrée depuis QuickShow
 * (enabled + poids + graine). La bibliothèque de scènes vient TOUJOURS du
 * store live (fitState.scenes) — seule l'intention vient du dernier save.
 * Défensif : absent / illisible → null (aucune injection, comportement
 * historique inchangé).
 */
export function readLastProjectSceneConfig(): { enabled: boolean; weight: number; seed?: number | string } | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem('light-maestro:lastProject');
    if (!raw) return null;
    const qs = JSON.parse(raw)?.quickShow;
    if (!qs || typeof qs !== 'object') return null;
    const seed = (qs as any).regenSeed;
    return {
      enabled: !!(qs as any).useScenesInAutoscript,
      weight: typeof (qs as any).scenesAutoscriptWeight === 'number' ? (qs as any).scenesAutoscriptWeight : 30,
      ...(typeof seed === 'number' || typeof seed === 'string' ? { seed } : {}),
    };
  } catch {
    return null;
  }
}
