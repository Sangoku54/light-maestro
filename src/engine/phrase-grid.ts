// ─── Phrase Grid — détection de structure musicale ──────────────────────────
//
// Détecte les "phrases" musicales (intro, verse, chorus, drop, etc.) à partir
// de l'energyCurve, des downbeats et des onsets. Les phrases sont des blocs
// de 8/16/32 bars typiques de la musique électronique (EDM, house, techno…).
//
// Usage : aligner les cues de couleur/mouvement sur les limites de phrases
// plutôt que sur une grille régulière (effet "pro DJ" plutôt que "métronome").

import type { TrackAnalysis } from '../hooks/audio-analysis';

/** Type de phrase musicale. */
export type PhraseType = 'intro' | 'verse' | 'chorus' | 'build' | 'drop' | 'bridge' | 'outro';

/** Une phrase musicale détectée. */
export interface Phrase {
  /** Type de phrase. */
  type: PhraseType;
  /** Temps de début (secondes). */
  startTime: number;
  /** Temps de fin (secondes). */
  endTime: number;
  /** Énergie moyenne de la phrase (0..1). */
  energy: number;
  /** Confiance de la détection (0..1). */
  confidence: number;
  /** Durée en bars (1 bar = 4 beats). */
  bars: number;
}

/** Grille de phrases détectées pour une piste. */
export interface PhraseGrid {
  /** Phrases triées chronologiquement. */
  phrases: Phrase[];
  /** Tempo détecté (BPM). */
  bpm: number;
  /** Durée totale de la piste (secondes). */
  duration: number;
  /** Méthode de détection utilisée. */
  method: 'energy_peaks' | 'downbeat_grouping' | 'hybrid';
}

/** Options de détection. */
export interface PhraseGridOptions {
  /** Durée minimale d'une phrase en bars (défaut 4). */
  minBars?: number;
  /** Durée maximale d'une phrase en bars (défaut 64). */
  maxBars?: number;
  /** Seuil de confiance minimal (0..1, défaut 0.3). */
  minConfidence?: number;
  /** Méthode de détection préférée. */
  method?: 'energy_peaks' | 'downbeat_grouping' | 'hybrid';
}

/**
 * Détecte les phrases musicales à partir de l'analyse audio.
 *
 * Algorithme hybride :
 * 1. **energy_peaks** : détecte les pics d'énergie (drops) et les creux (breaks)
 *    dans l'energyCurve pour segmenter en blocs de 8/16/32 bars.
 * 2. **downbeat_grouping** : groupe les downbeats en phrases musicales standard
 *    (intro 4-8 bars, verse 8-16, chorus 8-16, drop 8-16, outro 4-8).
 * 3. **hybrid** : combine les deux méthodes pour améliorer la confiance.
 *
 * @param analysis Analyse audio de la piste.
 * @param options Options de détection.
 * @returns PhraseGrid avec les phrases détectées.
 */
export function detectPhraseGrid(
  analysis: TrackAnalysis | null | undefined,
  options: PhraseGridOptions = {},
): PhraseGrid {
  const {
    minBars = 4,
    maxBars = 64,
    minConfidence = 0.3,
    method = 'hybrid',
  } = options;

  if (!analysis || !analysis.duration || analysis.duration <= 0) {
    return { phrases: [], bpm: analysis?.bpm || 120, duration: 0, method };
  }

  const bpm = analysis.bpm || 120;
  const duration = analysis.duration;
  const beatDur = 60 / bpm;
  const barDur = beatDur * 4;

  // Méthode 1 : energy_peaks — détection des pics/creux d'énergie
  const energyPeaks = method === 'downbeat_grouping' ? [] : detectEnergyPeaks(analysis, barDur, minBars, maxBars);

  // Méthode 2 : downbeat_grouping — groupement des downbeats
  const downbeatPhrases = method === 'energy_peaks' ? [] : groupDownbeats(analysis, barDur, minBars, maxBars);

  // Fusion des méthodes
  const allPhrases = method === 'hybrid'
    ? mergePhrases(energyPeaks, downbeatPhrases, duration)
    : method === 'energy_peaks'
      ? energyPeaks
      : downbeatPhrases;

  // Filtre par confiance minimale
  const filtered = allPhrases.filter((p) => p.confidence >= minConfidence);

  // Trie chronologique
  filtered.sort((a, b) => a.startTime - b.startTime);

  // Assigne les types de phrases
  const typed = assignPhraseTypes(filtered, duration);

  return {
    phrases: typed,
    bpm,
    duration,
    method,
  };
}

/**
 * Détecte les pics d'énergie (drops) et creux (breaks) pour segmenter.
 */
function detectEnergyPeaks(
  analysis: TrackAnalysis,
  barDur: number,
  minBars: number,
  maxBars: number,
): Phrase[] {
  const energyCurve = analysis.energyCurve || analysis.rmsCurve || [];
  if (energyCurve.length < 10) return [];

  const duration = analysis.duration || 0;
  const step = Math.max(1, Math.floor(energyCurve.length / 200));
  const smoothed: number[] = [];
  for (let i = 0; i < energyCurve.length; i += step) {
    let sum = 0, count = 0;
    for (let j = Math.max(0, i - step); j < Math.min(energyCurve.length, i + step); j++) {
      sum += energyCurve[j]; count++;
    }
    smoothed.push(sum / count);
  }

  const mean = smoothed.reduce((a, b) => a + b, 0) / smoothed.length;
  const peaks: number[] = [];
  const valleys: number[] = [];

  for (let i = 1; i < smoothed.length - 1; i++) {
    if (smoothed[i] > smoothed[i - 1] && smoothed[i] > smoothed[i + 1] && smoothed[i] > mean * 1.15) {
      peaks.push(i / smoothed.length);
    }
    if (smoothed[i] < smoothed[i - 1] && smoothed[i] < smoothed[i + 1] && smoothed[i] < mean * 0.7) {
      valleys.push(i / smoothed.length);
    }
  }

  const boundaries = [0, ...peaks, ...valleys, 1].sort((a, b) => a - b);
  const phrases: Phrase[] = [];

  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    const bars = Math.round((end - start) * duration / barDur);

    if (bars < minBars || bars > maxBars) continue;

    const midEnergy = smoothed[Math.floor(((start + end) / 2) * smoothed.length)] || mean;
    const confidence = Math.min(1, midEnergy / mean);

    phrases.push({
      type: 'verse', // type provisoire, assigné plus tard
      startTime: start * duration,
      endTime: end * duration,
      energy: midEnergy,
      confidence,
      bars,
    });
  }

  return phrases;
}

/**
 * Groupe les downbeats en phrases musicales standard.
 */
function groupDownbeats(
  analysis: TrackAnalysis,
  barDur: number,
  minBars: number,
  maxBars: number,
): Phrase[] {
  const downbeats = analysis.downbeats || [];
  if (downbeats.length < 4) return [];

  const duration = analysis.duration || 0;
  const phrases: Phrase[] = [];

  // Groupe par blocs de 8 bars (typique EDM)
  const groupSize = 8 * barDur;
  for (let i = 0; i < downbeats.length - 1; i += 8) {
    const start = downbeats[i];
    const end = downbeats[Math.min(i + 8, downbeats.length - 1)];
    const bars = Math.round((end - start) / barDur);

    if (bars < minBars || bars > maxBars) continue;

    // Énergie moyenne de la phrase
    const midTime = (start + end) / 2;
    const frameIdx = Math.floor((midTime / duration) * (analysis.energyCurve?.length || 100));
    const energy = analysis.energyCurve?.[frameIdx] ?? 0.5;

    phrases.push({
      type: 'verse', // type provisoire
      startTime: start,
      endTime: end,
      energy,
      confidence: 0.7, // confiance élevée pour downbeat grouping
      bars,
    });
  }

  return phrases;
}

/**
 * Fusionne les phrases de deux méthodes (déduplique les chevauchements).
 */
function mergePhrases(
  peaks: Phrase[],
  downbeats: Phrase[],
  duration: number,
): Phrase[] {
  const merged: Phrase[] = [...peaks];

  for (const dp of downbeats) {
    // Vérifie si cette phrase chevauche une phrase existante
    const overlap = merged.some((p) => dp.startTime < p.endTime && dp.endTime > p.startTime);
    if (!overlap) {
      merged.push(dp);
    }
  }

  return merged.sort((a, b) => a.startTime - b.startTime);
}

/**
 * Assigne les types de phrases (intro, verse, chorus, drop, outro) selon
 * la position dans la piste et l'énergie.
 */
function assignPhraseTypes(phrases: Phrase[], duration: number): Phrase[] {
  if (phrases.length === 0) return phrases;

  const typed = [...phrases];
  const totalDuration = duration || phrases[phrases.length - 1]?.endTime || 1;

  for (let i = 0; i < typed.length; i++) {
    const p = typed[i];
    const pos = p.startTime / totalDuration;
    const nextPos = (i + 1 < typed.length ? typed[i + 1].startTime : p.endTime) / totalDuration;

    // Première phrase = intro
    if (i === 0 && pos < 0.1) {
      p.type = 'intro';
      continue;
    }

    // Dernière phrase = outro
    if (i === typed.length - 1 && pos > 0.85) {
      p.type = 'outro';
      continue;
    }

    // Pic d'énergie élevé = drop ou chorus
    if (p.energy > 0.8 && p.confidence > 0.6) {
      p.type = 'drop';
      continue;
    }

    // Énergie moyenne-haute = chorus
    if (p.energy > 0.6) {
      p.type = 'chorus';
      continue;
    }

    // Énergie faible = bridge ou verse
    if (p.energy < 0.3) {
      p.type = 'bridge';
      continue;
    }

    // Par défaut = verse
    p.type = 'verse';
  }

  return typed;
}

/**
 * Trouve la phrase qui contient un temps donné.
 */
export function phraseAtTime(grid: PhraseGrid, time: number): Phrase | null {
  for (const p of grid.phrases) {
    if (time >= p.startTime && time < p.endTime) return p;
  }
  return null;
}

/**
 * Vérifie si un temps est proche d'une limite de phrase (±0.5s).
 */
export function isNearPhraseBoundary(grid: PhraseGrid, time: number, tolerance = 0.5): boolean {
  for (const p of grid.phrases) {
    if (Math.abs(p.startTime - time) <= tolerance) return true;
    if (Math.abs(p.endTime - time) <= tolerance) return true;
  }
  return false;
}

/**
 * Convertit une PhraseGrid en format compatible avec genCues (sections).
 */
export function phraseGridToSections(grid: PhraseGrid): Array<{
  type: string;
  startTime: number;
  endTime: number;
  energy: number;
}> {
  return grid.phrases.map((p) => ({
    type: p.type,
    startTime: p.startTime,
    endTime: p.endTime,
    energy: p.energy,
  }));
}