// ─── Pont genCues → generateAutoscript ──────────────────────────────────────
//
// Convertit les cues audio-réactives (CueInput de genCues) en AutoscriptInput
// pour profiter du générateur de timeline optimisé (multi-pixel, strobe dédié,
// validation univers, section-aware LRU, etc.).
//
// Le flux devient :
//   genCues (audio-reactive) → cuesToAutoscriptInput → generateAutoscript → AutoloopTimeline
//                                    ↓
//                         AutoloopPlaybackEngine (rejeu DMX direct)

import {
  PositionCue,
  AttributeCue,
  FixtureCategory,
  MovementShape,
  BEATS_PER_BAR,
} from './autoloop-types';
import { generateAutoscript, type AutoscriptInput } from './autoscript-generator';
import { toAutoloopFixtures } from './autoloop-runtime';
import { evalLightScript, validateLightScript } from './lightscript';
import { getSeratoAnalysis, seratoToAutoscript, type SeratoAnalysis } from './serato-bridge';
import type { PatchedFixture } from '../stores/showStore';
import type { DmxFixtureDefinition } from '../hooks/dmx-cues';
import type { CueInput } from '../hooks/dmx-cues';

/** Durée autoscript adaptée au morceau, sur la grille supportée par Autoloop. */
export function resolveAutoscriptTargetBars(
  cues: CueInput[],
  bpm: number,
  durationSeconds?: number,
): 8 | 16 | 32 | 64 | 128 {
  const cueEnd = cues.reduce((end, cue) => Math.max(
    end,
    Number((cue as any).sectionEnd ?? (cue as any).endTime ?? cue.time ?? 0),
  ), 0);
  const duration = Math.max(0, Number(durationSeconds ?? 0), cueEnd);
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const barsNeeded = Math.max(1, Math.ceil((duration * safeBpm / 60) / BEATS_PER_BAR));
  const choices = [8, 16, 32, 64, 128] as const;
  return choices.find((bars) => bars >= barsNeeded) ?? 128;
}

/**
 * Mapping des patterns de mouvement genCues → PositionCue.shape
 * (effect-engine utilise les mêmes noms que MovementPattern).
 */
function mapMovementPattern(pattern: string): MovementShape {
  if (pattern === 'figure8') return 'figure_eight';
  const supported: ReadonlySet<string> = new Set<MovementShape>([
    'circle', 'figure_eight', 'square', 'zigzag', 'sweep', 'wave', 'bounce',
    'pulse', 'static', 'spiral', 'heartbeat', 'randomWalk', 'panOnly',
    'tiltOnly', 'diamond', 'intro', 'verse', 'chorus', 'bridge', 'drop', 'outro',
  ]);
  return supported.has(pattern) ? pattern as MovementShape : 'circle';
}

/**
 * Convertit une intensité textuelle en niveau DMX 0-255.
 */
function intensityToDmx(intensity: string): number {
  const map: Record<string, number> = {
    'very-high': 255,
    high: 220,
    medium: 180,
    low: 120,
    'very-low': 60,
  };
  return map[intensity] ?? 180;
}

/**
 * Construit l'energyCurve (énergie 0-1 par beat) à partir des cues audio.
 * Utilisée par generateAutoscript pour moduler la cadence de changement de couleur.
 */
function buildEnergyCurve(
  cues: CueInput[],
  targetBars: number,
  bpm: number,
): number[] {
  const lengthBeats = targetBars * BEATS_PER_BAR;
  const curve = new Array(lengthBeats).fill(0.5);

  // On échantillonne l'énergie des cues sur la grille de beats
  for (const cue of cues) {
    if (typeof cue.energy !== 'number') continue;
    const beat = Math.floor((cue.time / (60 / bpm)) * BEATS_PER_BAR);
    if (beat >= 0 && beat < lengthBeats) {
      curve[beat] = Math.max(curve[beat], cue.energy);
    }
  }

  // Lissage léger (moyenne glissante 3 beats)
  const smoothed = new Array(lengthBeats).fill(0.5);
  for (let i = 0; i < lengthBeats; i++) {
    let sum = 0, count = 0;
    for (let j = Math.max(0, i - 1); j <= Math.min(lengthBeats - 1, i + 1); j++) {
      sum += curve[j];
      count++;
    }
    smoothed[i] = sum / count;
  }
  return smoothed;
}

/**
 * Extrait les PositionCue uniques par section depuis les cues genCues.
 * Une section = un pattern de mouvement cohérent.
 */
function extractPositionCues(cues: CueInput[]): PositionCue[] {
  const seen = new Map<string, PositionCue>();

  for (const cue of cues) {
    if (!cue.movement || !cue.movementAmplitude) continue;

    // Clé unique par section + pattern
    const key = `${cue.sectionStart ?? 0}-${cue.movement}`;
    if (seen.has(key)) continue;

    const shape = mapMovementPattern(cue.movement);
    const speed = Math.max(0.05, Math.min(2.0, (cue.movementSpeed ?? 1.0) * (Math.PI / 2)));
    const radius = Math.max(1, Math.min(128, Math.round(cue.movementAmplitude / 2)));

    seen.set(key, {
      id: `pos-${key}`,
      shape,
      speed,
      phase: 0,
      radius,
      centerPan: 128,
      centerTilt: 128,
    });
  }

  return Array.from(seen.values());
}

/**
 * Extrait les AttributeCue (couleur) depuis les cues genCues.
 * Une couleur par section (changement à la frontière de section).
 */
function extractColorCues(cues: CueInput[]): AttributeCue[] {
  const seen = new Map<string, AttributeCue>();

  for (const cue of cues) {
    if (!cue.color) continue;

    const sectionKey = `${cue.sectionStart ?? 0}-${cue.section}`;
    if (seen.has(sectionKey)) continue;

    const rgb = hexToRgb(cue.color);
    seen.set(sectionKey, {
      id: `color-${sectionKey}`,
      attribute: 'color',
      values: { red: rgb[0], green: rgb[1], blue: rgb[2] },
      rampBeats: 2, // fondu 2 beats au changement de section
      interpolate: true,
    });
  }

  return Array.from(seen.values());
}

/**
 * Extrait les dimmerCues (respiration d'intensité) depuis les cues genCues.
 * Une cue par section avec l'intensité moyenne de la section.
 */
function extractDimmerCues(cues: CueInput[]): AttributeCue[] {
  const sectionIntensity = new Map<string, number[]>();

  for (const cue of cues) {
    const key = `${cue.sectionStart ?? 0}-${cue.section}`;
    const arr = sectionIntensity.get(key) ?? [];
    arr.push(intensityToDmx(cue.intensity));
    sectionIntensity.set(key, arr);
  }

  const cues_out: AttributeCue[] = [];
  let idx = 0;
  for (const [key, values] of sectionIntensity) {
    const avg = Math.round(values.reduce((a, b) => a + b, 0) / values.length);
    cues_out.push({
      id: `dimmer-${idx++}`,
      attribute: 'dimmer',
      values: { dimmer: avg, intensity: avg },
      rampBeats: 4, // respiration lente
      interpolate: true,
    });
  }
  return cues_out;
}

/**
 * Extrait les strobeCues depuis les cues genCues.
 * Une cue par section où strobe=true.
 */
function extractStrobeCues(cues: CueInput[]): AttributeCue[] {
  const seen = new Set<string>();
  const cues_out: AttributeCue[] = [];

  for (const cue of cues) {
    if (!cue.strobe) continue;
    const key = `${cue.sectionStart ?? 0}-${cue.section}`;
    if (seen.has(key)) continue;
    seen.add(key);

    cues_out.push({
      id: `strobe-${key}`,
      attribute: 'strobe',
      values: { strobe: 255, shutter: 255 },
      rampBeats: 0, // snap immédiat
      interpolate: false,
    });
  }
  return cues_out;
}

/**
 * Convertit hex → RGB [0-255].
 */
function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return [r, g, b];
}

/**
 * Point d'entrée principal : convertit les cues genCues en timeline autoscript.
 *
 * @param cues — sortie de `genCues` (cues audio-réactives)
 * @param patchedFixtures — fixtures patchées du store
 * @param fixtureDefs — définitions de fixtures (Map id → DmxFixtureDefinition)
 * @param universes — liste des univers DMX
 * @param targetBars — durée du loop en bars (8, 16, 32, 64, 128)
 * @param bpm — tempo pour le verrouillage beat
 * @returns Map<category, AutoloopTimeline> — une timeline par catégorie présente
 */
export function cuesToAutoloopTimelineList(
  cues: CueInput[],
  patchedFixtures: PatchedFixture[],
  fixtureDefs: Map<string, DmxFixtureDefinition>,
  universes: { id: string }[],
  targetBars: number = 16,
  bpm: number = 120,
  positions?: Record<string, { centerPan?: number; centerTilt?: number }>,
): import('./autoloop-types').AutoloopTimeline[] {
  const autoloopFixtures = toAutoloopFixtures(patchedFixtures, fixtureDefs, universes, positions);
  const targets = [...new Set(autoloopFixtures.map((f) => `${f.category}|${f.universe}`))];
  const energyCurve = buildEnergyCurve(cues, targetBars, bpm);
  const positionCues = extractPositionCues(cues);
  const colorCues = extractColorCues(cues);
  const dimmerCues = extractDimmerCues(cues);
  const strobeCues = extractStrobeCues(cues);
  const result: import('./autoloop-types').AutoloopTimeline[] = [];

  for (const target of targets) {
    const [category, universeText] = target.split('|');
    const universe = Number(universeText);
    const targetFixtures = autoloopFixtures.filter((f) => f.category === category && f.universe === universe);
    if (targetFixtures.length === 0) continue;
    result.push(generateAutoscript({
      targetBars,
      fixtures: targetFixtures,
      category: category as FixtureCategory,
      universe,
      positionCues,
      attributeCues: colorCues,
      dimmerCues,
      strobeCues,
      energyCurve,
      rules: { minColorRepeatBars: 2, colorChangeEveryBars: 4 },
    }));
  }
  return result;
}

/** API historique : une timeline par catégorie pour les banques mono-univers. */
export function cuesToAutoloopTimelines(
  cues: CueInput[],
  patchedFixtures: PatchedFixture[],
  fixtureDefs: Map<string, DmxFixtureDefinition>,
  universes: { id: string }[],
  targetBars: number = 16,
  bpm: number = 120,
  positions?: Record<string, { centerPan?: number; centerTilt?: number }>,
): Map<FixtureCategory, import('./autoloop-types').AutoloopTimeline> {
  const result = new Map<FixtureCategory, import('./autoloop-types').AutoloopTimeline>();
  for (const timeline of cuesToAutoloopTimelineList(
    cues, patchedFixtures, fixtureDefs, universes, targetBars, bpm, positions,
  )) result.set(timeline.category, timeline);
  return result;
}

/**
 * Version simplifiée pour usage direct dans QuickShowView :
 * prend les mêmes paramètres que genCues et retourne les timelines prêtes à jouer.
 */
export interface QuickShowAutoscriptInput {
  sections: any[];
  bpm: number;
  beatDivision: number;
  cfg: any;
  manualCues: any[];
  regenSeed?: number | string;
  analysis?: any | null;
  scenes?: any[];
}

export async function quickShowToAutoloopTimelines(
  input: QuickShowAutoscriptInput,
  patchedFixtures: PatchedFixture[],
  fixtureDefs: Map<string, DmxFixtureDefinition>,
  universes: { id: string }[],
  targetBars: number = 16,
  positions?: Record<string, { centerPan?: number; centerTilt?: number }>,
): Promise<Map<FixtureCategory, import('./autoloop-types').AutoloopTimeline>> {
  // Import dynamique pour éviter les dépendances circulaires
  const { genCues } = await import('../views/QuickShowView');

  const cues = genCues(
    input.sections,
    input.bpm,
    input.beatDivision,
    input.cfg,
    input.manualCues,
    input.regenSeed,
    input.analysis,
    input.scenes,
  );

  return cuesToAutoloopTimelines(cues, patchedFixtures, fixtureDefs, universes, targetBars, input.bpm, positions);
}

/** Variante multi-univers consommée par la lecture live et les presets. */
export async function quickShowToAutoloopTimelineList(
  input: QuickShowAutoscriptInput,
  patchedFixtures: PatchedFixture[],
  fixtureDefs: Map<string, DmxFixtureDefinition>,
  universes: { id: string }[],
  targetBars: number = 16,
  positions?: Record<string, { centerPan?: number; centerTilt?: number }>,
): Promise<import('./autoloop-types').AutoloopTimeline[]> {
  const { genCues } = await import('../views/QuickShowView');
  const cues = genCues(
    input.sections, input.bpm, input.beatDivision, input.cfg, input.manualCues,
    input.regenSeed, input.analysis, input.scenes,
  );
  return cuesToAutoloopTimelineList(cues, patchedFixtures, fixtureDefs, universes, targetBars, input.bpm, positions);
}

/**
 * Détecte la présence de contenu authored (diagnostic et tests de priorité).
 * La lecture utilise ensuite le masque par canal de dmx-playback : une piste
 * ne désactive que les familles de canaux qu'elle contrôle réellement.
 */
export function hasAuthoredTrackOverrides(source: any): boolean {
  if (!source) return false;
  if ((source.manualCues?.length ?? 0) > 0) return true;
  const trackNames = [
    'fixtureTracks', 'efxTracks', 'colorTracks', 'strobeTracks', 'dimmerTracks',
    'chaserTracks', 'showTracks', 'sceneTracks', 'matrixTracks', 'blackoutTracks',
  ];
  return trackNames.some((name) => (source[name] ?? []).some((track: any) =>
    (track?.entries?.length ?? 0) > 0 ||
    (track?.movementBlocks?.length ?? 0) > 0 ||
    (track?.dimmerBlocks?.length ?? 0) > 0 ||
    (track?.colorBlocks?.length ?? 0) > 0 ||
    (track?.strobeBlocks?.length ?? 0) > 0 ||
    Object.keys(track?.channelOverrides ?? {}).length > 0,
  ));
}

/**
 * Génère des timelines à partir d'un script LightScript (DSL événementiel).
 *
 * @param script Script LightScript (ex: "onBeat(1) { color('#ff0000'); }")
 * @param patchedFixtures Fixtures patchées
 * @param fixtureDefs Définitions de fixtures
 * @param universes Univers DMX
 * @param targetBars Durée du loop en bars
 * @param bpm Tempo
 * @returns Map<category, AutoloopTimeline> — timelines prêtes à jouer
 */
export function lightScriptToAutoloopTimelines(
  script: string,
  patchedFixtures: PatchedFixture[],
  fixtureDefs: Map<string, DmxFixtureDefinition>,
  universes: { id: string }[],
  targetBars: number = 16,
  bpm: number = 120,
): Map<FixtureCategory, import('./autoloop-types').AutoloopTimeline> {
  // Validation du script
  const validation = validateLightScript(script);
  if (!validation.valid) {
    throw new Error(`LightScript invalid: ${validation.error}`);
  }

  // Convertir fixtures patchées → AutoloopFixture
  const autoloopFixtures = toAutoloopFixtures(patchedFixtures, fixtureDefs, universes);

  // Grouper par catégorie
  const categories = [...new Set(autoloopFixtures.map((f) => f.category))] as FixtureCategory[];

  // Évaluer le script LightScript pour obtenir les cues
  const scriptInput = evalLightScript(script, {
    targetBars,
    bpm,
    fixtures: autoloopFixtures,
    category: categories[0] || 'Wash_Primary',
  });

  // Générer une timeline par catégorie
  const result = new Map<FixtureCategory, import('./autoloop-types').AutoloopTimeline>();

  for (const category of categories) {
    const categoryFixtures = autoloopFixtures.filter((f) => f.category === category);
    if (categoryFixtures.length === 0) continue;

    const timeline = generateAutoscript({
      targetBars,
      fixtures: categoryFixtures,
      category,
      positionCues: scriptInput.positionCues,
      attributeCues: scriptInput.attributeCues,
      dimmerCues: scriptInput.dimmerCues,
      strobeCues: scriptInput.strobeCues,
      rules: scriptInput.rules,
    });

    result.set(category, timeline);
  }

  return result;
}

/**
 * Génère des timelines à partir d'une analyse Serato DJ Pro.
 *
 * Lit les fichiers .analysis de Serato pour extraire beatgrid, BPM, sections,
 * puis génère des cues compatibles avec notre autoscript.
 *
 * @param audioFile Chemin du fichier audio à analyser
 * @param patchedFixtures Fixtures patchées
 * @param fixtureDefs Définitions de fixtures
 * @param universes Univers DMX
 * @param targetBars Durée du loop en bars
 * @param bpm Tempo (fallback si pas de BPM Serato)
 * @returns Map<category, AutoloopTimeline> — timelines prêtes à jouer
 */
export function seratoToAutoloopTimelines(
  audioFile: string,
  patchedFixtures: PatchedFixture[],
  fixtureDefs: Map<string, DmxFixtureDefinition>,
  universes: { id: string }[],
  targetBars: number = 16,
  bpm: number = 120,
): Map<FixtureCategory, import('./autoloop-types').AutoloopTimeline> {
  // 1. Lire l'analyse Serato
  const analysis = getSeratoAnalysis(audioFile);
  if (!analysis) {
    console.warn('No Serato analysis found for', audioFile);
    return new Map();
  }

  // 2. Convertir en sections compatibles autoscript
  const sections = seratoToAutoscript(analysis);
  const seratoBpm = analysis.bpm ?? bpm;

  // 3. Convertir fixtures patchées → AutoloopFixture
  const autoloopFixtures = toAutoloopFixtures(patchedFixtures, fixtureDefs, universes);

  // 4. Grouper par catégorie
  const categories = [...new Set(autoloopFixtures.map((f) => f.category))] as FixtureCategory[];

  // 5. Générer une timeline par catégorie avec les sections Serato
  const result = new Map<FixtureCategory, import('./autoloop-types').AutoloopTimeline>();

  for (const category of categories) {
    const categoryFixtures = autoloopFixtures.filter((f) => f.category === category);
    if (categoryFixtures.length === 0) continue;

    // Utiliser les sections Serato pour générer les cues
    const cues = sections.map((section, i) => ({
      time: section.startTime,
      section: section.type,
      sectionStart: section.startTime,
      sectionEnd: section.endTime,
      effect: `${section.type} #${i + 1}`,
      intensity: section.energy > 0.7 ? 'high' : section.energy > 0.4 ? 'medium' : 'low',
      colors: ['#ff0000', '#00ff00', '#0000ff'], // palette par défaut
      color: ['#ff0000', '#00ff00', '#0000ff'][i % 3],
      strobe: section.type === 'drop' && section.energy > 0.7,
      energy: section.energy,
      movement: section.type === 'drop' ? 'spiral' : section.type === 'chorus' ? 'circle' : 'sweep',
      movementAmplitude: 64 + section.energy * 64,
      movementSpeed: 1.0 + section.energy,
      bpm: seratoBpm,
    }));

    const timeline = generateAutoscript({
      targetBars,
      fixtures: categoryFixtures,
      category,
      positionCues: [],
      attributeCues: [],
      energyCurve: sections.map((s) => s.energy),
      rules: {
        minColorRepeatBars: 2,
        colorChangeEveryBars: 4,
      },
    });

    result.set(category, timeline);
  }

  return result;
}