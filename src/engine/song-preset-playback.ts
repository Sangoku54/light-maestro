// Contrat unique de lecture d'un SongPreset dans le widget VC.
//
// Les nouveaux presets transportent leurs pistes ET les ressources référencées.
// Le store courant n'est qu'un repli de compatibilité pour les anciens presets :
// une ressource explicitement sérialisée (même vide) ne doit jamais être remplacée
// par une ressource homonyme ou sans rapport du projet actuellement ouvert.

export const SONG_PRESET_SCHEMA_VERSION = 2;
// v3 : les timelines sérialisées AVANT les correctifs gobo (strobe ouvert,
// zones JITTER/COLOR SWITCH exclues), prisme (anti-rotation), laser
// (dynamique par slot) et hanging sont régénérées à la lecture au lieu d'être
// rejouées telles quelles — un vieux preset hérite ainsi des correctifs sans
// régénération manuelle (sections/pistes/réglages conservés).
export const AUTOSCRIPT_TIMELINE_VERSION = 3;

/** Seules les timelines du moteur actuel sont réutilisées sans régénération. */
export function shouldUseSerializedTimelines(preset: any): boolean {
  return Array.isArray(preset?.autoloopTimelines) &&
    preset.autoloopTimelines.length > 0 &&
    preset.timelineVersion === AUTOSCRIPT_TIMELINE_VERSION;
}

export interface SongPresetRuntimeResources {
  effects?: any[];
  fixtureGroups?: any[];
  scenes?: any[];
  chasers?: any[];
  shows?: any[];
  matrices?: any[];
}

function embedded<T>(presetValue: T[] | undefined, currentValue: T[] | undefined): T[] {
  if (Array.isArray(presetValue)) return presetValue;
  return Array.isArray(currentValue) ? currentValue : [];
}

function tracks(preset: any, name: string): any[] {
  return Array.isArray(preset?.[name]) ? preset[name] : [];
}

/** Résout toutes les données que SongPresetPlayer transmet à useDmxPlayback. */
export function resolveSongPresetRuntime(preset: any, current: SongPresetRuntimeResources = {}) {
  return {
    fixtureTracks: tracks(preset, 'fixtureTracks'),
    efxTracks: tracks(preset, 'efxTracks'),
    colorTracks: tracks(preset, 'colorTracks'),
    strobeTracks: tracks(preset, 'strobeTracks'),
    dimmerTracks: tracks(preset, 'dimmerTracks'),
    chaserTracks: tracks(preset, 'chaserTracks'),
    showTracks: tracks(preset, 'showTracks'),
    sceneTracks: tracks(preset, 'sceneTracks'),
    matrixTracks: tracks(preset, 'matrixTracks'),
    blackoutTracks: tracks(preset, 'blackoutTracks'),
    effects: embedded(preset?.effects, current.effects),
    fixtureGroups: embedded(preset?.fixtureGroups, current.fixtureGroups),
    scenes: embedded(preset?.scenes, current.scenes),
    chasers: embedded(preset?.chasers, current.chasers),
    shows: embedded(preset?.shows, current.shows),
    matrices: embedded(preset?.matrices, current.matrices),
  };
}

export type SongPresetRuntime = ReturnType<typeof resolveSongPresetRuntime>;

/** Sérialise le même contrat que celui consommé par resolveSongPresetRuntime. */
export function serializeSongPresetRuntime(source: any): SongPresetRuntime {
  return resolveSongPresetRuntime(source, {});
}

/**
 * Réimport : normalise les pistes, mais préserve l'ABSENCE des ressources dans
 * les anciens presets. Un tableau vide est un choix explicite du nouveau format ;
 * `undefined` autorise le repli sur le projet courant dans le widget.
 */
export function deserializeSongPresetRuntime(source: any): SongPresetRuntime {
  const runtime = serializeSongPresetRuntime(source);
  for (const field of ['effects', 'fixtureGroups', 'scenes', 'chasers', 'shows', 'matrices'] as const) {
    runtime[field] = Array.isArray(source?.[field]) ? source[field] : undefined;
  }
  return runtime;
}
