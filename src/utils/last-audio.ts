/**
 * Registre du « dernier bon audio » par nom de preset, persistant (IPC,
 * userData/last-audio.json — évite le quota de localStorage pour ~78 Mo de
 * base64). Permet :
 * - à un ré-export depuis une session fraîche de réutiliser le dernier audio
 *   connu (sinon l'export écrirait un .lmpreset SANS son et écraserait le bon) ;
 * - au chargement d'un .lmpreset devenu sans son de restaurer l'audio depuis
 *   ce cache ;
 * - à la LECTURE (widget) de récupérer l'audio quand l'entrée du store l'a
 *   perdu (doublon muet, projet sauvé après écrasement).
 */

export type LastAudioEntry = { base64: string; fileName?: string; ts: string };

/**
 * Plafond d'une entrée du registre : au-delà, le contenu est trop gros pour
 * vivre dans un JSON unique (180 Mo aujourd'hui, 1 Go demain) — on s'appuie
 * sur le blob userData dédié. 30 Mo de b64 ≈ 22 Mo de WAV/MP3 : les MP3
 * standards (~10 Mo) restent couverts, les WAV studio (90+ Mo) sont purgés.
 */
export const MAX_REGISTRY_B64 = 30 * 1024 * 1024;

// Le registre est mémoïsé par session QUAND IL EST NON VIDE : sur une machine
// réelle il peut peser 180 Mo+ (le base64 COMPLET de chaque audio connu — un
// seul WAV fait 125 Mo). Sans mémo, chaque appel (Play, ajout d'un item,
// formes d'onde, exports QuickShow) relisait et reparsait le fichier via IPC
// → renderer gelé plusieurs secondes à chaque lecture.
// Un registre VIDE (machine neuve) n'est PAS mémoïsé : le fichier est alors
// minuscule, et re-le lire garde la vue fraîche (les `lastAudioRemember`
// passés par un autre chemin restent visibles). `lastAudioRemember` mute et
// resauvegarde le même objet → la mémo non vide reste cohérente.
let _registry: Record<string, LastAudioEntry> | null = null;

export async function lastAudioLoad(): Promise<Record<string, LastAudioEntry>> {
  if (_registry) return _registry;
  try {
    const api = (window as any).lightMaestro?.lastAudio;
    const m = await api?.load();
    const reg = m && typeof m === 'object' ? (m as Record<string, LastAudioEntry>) : {};
    if (Object.keys(reg).length > 0) _registry = reg;
    return reg;
  } catch {
    return {};
  }
}

/**
 * Efface la mémo de session (la prochaine `lastAudioLoad` relit le fichier).
 * Sert aux tests qui re-mockent l'IPC `lastAudio:load` en cours de session ;
 * en production, un même processus mute et resauvegarde le même objet →
 * la mémo reste cohérente sans invalidation.
 */
export function lastAudioInvalidate(): void {
  _registry = null;
}

export async function lastAudioRemember(name: string, base64: string | undefined, fileName?: string) {
  if (!base64) return;
  try {
    const api = (window as any).lightMaestro?.lastAudio;
    if (!api) return;
    const map = await lastAudioLoad();
    // Plafond par entrée : un WAV lourd (125 Mo de b64) ne doit pas faire
    // gonfler le registre jusqu'à 1 Go — la source primaire de ce contenu est
    // le blob userData (`audio-<hash>.json`) et l'enveloppe .lmproj ; le
    // registre n'est que le filet de secours (les MP3 ~10 Mo y restent).
    if (base64.length <= MAX_REGISTRY_B64) {
      map[name] = { base64, fileName, ts: new Date().toISOString() };
    }
    for (const k of Object.keys(map)) {
      if ((map[k]?.base64?.length ?? 0) > MAX_REGISTRY_B64) delete map[k];
    }
    await api.save(map);
  } catch { /* non-bloquant */ }
}
