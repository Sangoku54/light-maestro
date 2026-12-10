/**
 * show-file.ts — Construction du payload d'un fichier `.lmshow`.
 *
 * BUG CORRIGÉ : « l'audio d'un show n'est pas sauvegardé »
 * ──────────────────────────────────────────────────────────
 * À la sauvegarde d'un projet (`.lmproj`), les blobs audio sont externalisés
 * (`externalizeProjectAudio`) : le store ne garde plus que `audioRef`
 * (clé `audio-<hash>`), le contenu vit dans le userData / l'enveloppe.
 *
 * Le `.lmshow`, lui, est un fichier AUTONOME censé porter son audio. En
 * copiant les tracks du store telles quelles, il n'embarquait que la
 * RÉFÉRENCE (`audioRef`) → le show était muet partout ailleurs, et muet
 * partout si le userData était nettoyé.
 *
 * Correction : à l'écriture du `.lmshow`, chaque item audio est RÉSOLU
 * (base64 direct OU blob `audioRef` relu du userData) et le contenu est
 * embarqué dans le fichier. Le `.lmshow` redevient autonome.
 */

import { lastAudioLoad } from './last-audio';
import { audioSourceForShowItem, resolveAudioUrlWithFallback } from './project-audio';

export interface ShowFilePayloadInput {
  /** Le show à sauvegarder (store). */
  show: any;
  /** Scènes du store. */
  scenes?: any[];
  sceneFolders?: any[];
  chasers?: any[];
  cueLists?: any[];
  effects?: any[];
  patchedFixtures?: any[];
  universes?: any[];
  fixtureGroups?: any[];
  fixturePositions?: any;
  /** Définitions de fixtures custom embarquées. */
  customFixtures?: any;
  /** Presets utilisés comme secours pour retrouver les blobs audio. */
  songPresets?: any[];
  /** Refuse l'export si une piste audio reste introuvable (ShowManager). */
  strictAudio?: boolean;
}

/**
 * Construit le payload JSON d'un `.lmshow`, audio INCLUS (résolu).
 */
export async function buildShowFilePayload(input: ShowFilePayloadInput): Promise<any> {
  const show = input.show || {};
  const tracks: any[] = [];
  const hasAudioItems = !!(show.audioFileBase64 || show.audioRef)
    || (Array.isArray(show.tracks) ? show.tracks : [])
      .some((track: any) => track?.type === 'audio' && (track.items?.length ?? 0) > 0);
  const audioItems = (Array.isArray(show.tracks) ? show.tracks : [])
    .filter((track: any) => track?.type === 'audio')
    .flatMap((track: any) => track.items ?? []);
  const allAudioEmbedded = audioItems.every((item: any) =>
    typeof item.audioFileBase64 === 'string' && item.audioFileBase64.length > 0,
  ) && !show.audioRef;
  // Ne recharge le registre complet que si une source n'est pas déjà embarquée.
  const lastAudio = hasAudioItems && !allAudioEmbedded ? await lastAudioLoad() : {};
  const missingAudio: string[] = [];

  for (const track of Array.isArray(show.tracks) ? show.tracks : []) {
    const items: any[] = [];
    for (const item of Array.isArray(track?.items) ? track.items : []) {
      let audio: string | null = null;
      if (track.type === 'audio') {
        try {
          const source = audioSourceForShowItem(item, input.songPresets);
          audio = await resolveAudioUrlWithFallback(source, {
            siblings: input.songPresets,
            lastAudio,
            name: source.name ?? item.name,
          });
        } catch {
          audio = null;
        }
      }
      if (audio) {
        const { audioFileBase64: _b, audioRef: _r, ...rest } = item;
        items.push({ ...rest, audioFileBase64: audio });
      } else {
        if (track.type === 'audio') missingAudio.push(item.name || item.resourceId || item.id);
        // Audio introuvable : on conserve la référence (le fichier reste
        // jouable sur la machine qui a le blob).
        items.push(item);
      }
    }
    tracks.push({ ...track, items });
  }
  // Audio au niveau du show (champ historique) : mêmes secours que les pistes,
  // et strictAudio couvre aussi ce champ quand il est déclaré mais introuvable.
  let showAudio: string | null = null;
  try {
    showAudio = await resolveAudioUrlWithFallback(show, {
      siblings: input.songPresets,
      lastAudio,
      name: show.name,
    });
  } catch {
    showAudio = null;
  }
  if (input.strictAudio && (show.audioFileBase64 || show.audioRef) && !showAudio) {
    missingAudio.push(`${show.name || show.id} (audio du show)`);
  }
  if (input.strictAudio && missingAudio.length > 0) {
    throw new Error(
      `Export annulé : audio introuvable pour ${missingAudio.map((name) => `« ${name} »`).join(', ')}. `
      + 'Réimportez le fichier audio avant de sauvegarder le show.',
    );
  }

  const payload: any = {
    id: show.id,
    name: show.name,
    duration: show.duration,
    tracks,
    audioFileBase64: showAudio ?? show.audioFileBase64,
    audioFileName: show.audioFileName,
    musicians: show.musicians,
    stageScene: show.stageScene,
    scenes: input.scenes ?? [],
    sceneFolders: input.sceneFolders ?? [],
    chasers: input.chasers ?? [],
    cueLists: input.cueLists ?? [],
    effects: input.effects ?? [],
    patchedFixtures: input.patchedFixtures ?? [],
    universes: input.universes ?? [],
    fixtureGroups: input.fixtureGroups ?? [],
    fixturePositions: input.fixturePositions ?? {},
    fixtureHeightUnit: 'm',
    customFixtures: input.customFixtures,
    format: 'lightmaestro/show',
  };
  if (!showAudio) {
    delete payload.audioFileBase64;
    // Mode non strict : conserve la référence historique au lieu de la perdre.
    if (show.audioRef) payload.audioRef = show.audioRef;
  }
  return payload;
}
