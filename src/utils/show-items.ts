/**
 * Durées des blocs ajoutés aux pistes de show.
 *
 * Règle : la section créée respecte la durée programmée de la ressource
 * (chaser 10 s → bloc 10 s, scène 5 s → bloc 5 s). Replis si absente :
 * scène infinie (0) → 10 s, chaser/matrice → 10 s, EFX (continu, sans durée
 * propre) → 4 s, défaut 5 s. Testé (show-item-duration).
 */
import type { ShowTrack } from '../stores/showStore';

export function showItemDuration(trackType: ShowTrack['type'], duration?: number): number {
  if (Number.isFinite(duration) && (duration as number) > 0) return duration as number;
  if (trackType === 'efx') return 4000;
  if (trackType === 'chaser' || trackType === 'matrix' || trackType === 'bankloop') return 10000;
  if (trackType === 'scene') return 10000;
  return 5000;
}

/** Durée initiale d'un bloc Scene Track de QuickShow, en secondes. */
export function sceneEntryDurationSeconds(durationMs?: number): number {
  return Number.isFinite(durationMs) && (durationMs as number) > 0
    ? (durationMs as number) / 1000
    : 10;
}

export interface ResizedShowItem {
  startTime: number;
  duration: number;
}

/**
 * Redimensionne un bloc sans jamais inverser ses bornes.
 * `deltaMs` est le déplacement de la souris projeté sur la timeline.
 */
export function resizeShowItem(
  startTime: number,
  duration: number,
  edge: 'left' | 'right',
  deltaMs: number,
  minDuration = 200,
): ResizedShowItem {
  const min = Math.max(1, minDuration);
  const delta = Number.isFinite(deltaMs) ? deltaMs : 0;
  const endTime = startTime + Math.max(min, duration);
  if (edge === 'right') {
    return { startTime, duration: Math.max(min, duration + delta) };
  }
  const nextStart = Math.max(0, Math.min(endTime - min, startTime + delta));
  return { startTime: nextStart, duration: endTime - nextStart };
}
