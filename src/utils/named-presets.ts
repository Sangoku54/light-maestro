import { normalizeAudioUrl } from './audio-cache';
import type { SongPreset } from '../stores/showStore';

/** Remplace toutes les anciennes versions d'un preset portant ce nom, puis
 * ajoute la nouvelle version. Un nom reste donc UNIQUE dans presets.json. */
export function upsertNamedPreset<T extends { name: string }>(list: readonly T[], preset: T): T[] {
  return [...list.filter((entry) => entry.name !== preset.name), preset];
}

/** Convertit une entrée `{name,timestamp,data}` de presets.json en SongPreset
 * consommable par les widgets VC. Toutes les pistes et l'audio sont préservés. */
export function savedEntryToSongPreset(entry: any, existing?: SongPreset): SongPreset {
  const data = entry?.data ?? entry ?? {};
  const audio = normalizeAudioUrl(data.audioDataBase64 || data.audioFileBase64)
    || existing?.audioFileBase64
    || undefined;
  const analysis = data.analysis || data.trackAnalysis || null;
  return {
    id: existing?.id || entry.id || `qs-${encodeURIComponent(entry.name)}`,
    name: entry.name,
    audioFileBase64: audio || '',
    ...(!audio && existing?.audioRef ? { audioRef: existing.audioRef } : {}),
    audioFileName: analysis?.fileName || existing?.audioFileName || entry.name,
    dmxCues: data.dmxCues || [],
    quickShow: data.quickShow || {},
    trackAnalysis: analysis,
    sections: data.sections || [],
    efxTracks: data.efxTracks || [],
    manualCues: data.manualCues || [],
    fixtureTracks: data.fixtureTracks || [],
    colorTracks: data.colorTracks || [],
    strobeTracks: data.strobeTracks || [],
    dimmerTracks: data.dimmerTracks || [],
    chaserTracks: data.chaserTracks || [],
    showTracks: data.showTracks || [],
    sceneTracks: data.sceneTracks || [],
    disabledFixtures: data.disabledFixtures || [],
    musicians: data.musicians,
    stageScene: data.stageScene,
    view3D: data.view3D,
    createdAt: existing?.createdAt || entry.createdAt || entry.timestamp || new Date().toISOString(),
    // Ressources additionnelles utilisées par les fixtures/EFX (conservées en
    // données libres même si SongPreset ne les type pas toutes).
    ...(data.effects ? { effects: data.effects } : {}),
    ...(data.fixtureGroups ? { fixtureGroups: data.fixtureGroups } : {}),
    ...(data.patchedFixtures ? { patchedFixtures: data.patchedFixtures } : {}),
  } as SongPreset;
}

/** Hydrate le store VC depuis presets.json, sans dupliquer les noms et en
 * préservant les entrées du projet qui ne figurent pas dans ce fichier. */
export function mergeSavedSongPresets(entries: any[], current: SongPreset[]): SongPreset[] {
  const names = new Set(entries.map((entry) => entry.name));
  const hydrated = entries.map((entry) => savedEntryToSongPreset(
    entry,
    current.find((preset) => preset.name === entry.name),
  ));
  return [...current.filter((preset) => !names.has(preset.name)), ...hydrated];
}
