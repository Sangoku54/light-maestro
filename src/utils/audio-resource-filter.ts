/**
 * Filtre des ressources audio RÉELLEMENT exploitables dans le ShowManager.
 *
 * Le bouton ♫ (popover « Add item ») et les chips du panneau bas listaient TOUS
 * les `songPresets`, y compris ceux dont l'audio a disparu (blob `audioRef`
 * supprimé, preset sauvegardé sans son). Cliquer dessus créait un item muet —
 * « tout cela est obsolète ! soit la piste audio existe vraiment, soit ce
 * bouton n'a pas lieu d'être ».
 *
 * Un preset est listé si et seulement si sa chaîne de résolution aboutit :
 *   1. base64 embarqué (`audioFileBase64` / `audioDataBase64`) non vide ;
 *   2. sinon `audioRef` dont le blob userData existe (`storage.has` — existsSync
 *      côté main, donc pas de lecture des dizaines de Mo) ;
 *   3. sinon le registre last-audio porte encore l'audio (clé = nom du preset
 *      OU nom du fichier — les deux y sont enregistrés selon le chemin).
 *
 * Le filtrage est ASYNC (vérifications IPC) mais ne charge AUCUN octet audio.
 */
import { lastAudioLoad, type LastAudioEntry } from './last-audio';

export interface AudioPresetLike {
  name?: string;
  audioFileName?: string;
  audioFileBase64?: string;
  audioDataBase64?: string;
  audioRef?: string;
}

export interface AudioFilterDeps {
  /** Existence d'un blob userData (défaut : IPC storage.has). */
  has?: (key: string) => Promise<boolean>;
  /** Registre last-audio déjà chargé (défaut : lastAudioLoad()). */
  registry?: Record<string, LastAudioEntry>;
}

/** Un preset a-t-il un audio exploitable ? (aucune donnée lue, juste des tests) */
export async function audioPresetAvailable(
  preset: AudioPresetLike | null | undefined,
  deps: AudioFilterDeps = {},
): Promise<boolean> {
  if (!preset) return false;
  const direct = preset.audioFileBase64 || preset.audioDataBase64;
  if (typeof direct === 'string' && direct.length > 0) return true;

  const ref = preset.audioRef;
  if (typeof ref === 'string' && ref.length > 0) {
    const has = deps.has || (async (k: string): Promise<boolean> => {
      try {
        const api = (window as any).lightMaestro?.storage;
        if (!api?.has) return false;
        return !!(await api.has(k));
      } catch { return false; }
    });
    try {
      if (await has(ref)) return true;
    } catch { /* blob illisible → on tente le secours registre */ }
  }

  const registry = deps.registry ?? await lastAudioLoad();
  for (const key of [preset.name, preset.audioFileName]) {
    if (!key) continue;
    const b64 = registry[key]?.base64;
    if (typeof b64 === 'string' && b64.length > 0) return true;
  }
  return false;
}

/**
 * Ne garde que les presets avec un audio réellement disponible.
 * L'ordre et les objets sont conservés (pas de copie mutée).
 */
export async function filterAvailableAudioPresets<T extends AudioPresetLike>(
  presets: T[] | null | undefined,
  deps: AudioFilterDeps = {},
): Promise<T[]> {
  if (!presets || presets.length === 0) return [];
  const registry = deps.registry ?? await lastAudioLoad();
  const out: T[] = [];
  for (const p of presets) {
    if (await audioPresetAvailable(p, { ...deps, registry })) out.push(p);
  }
  return out;
}
