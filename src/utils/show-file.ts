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

import { resolveAudioUrl } from './project-audio';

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
}

/**
 * Construit le payload JSON d'un `.lmshow`, audio INCLUS (résolu).
 */
export async function buildShowFilePayload(input: ShowFilePayloadInput): Promise<any> {
  const show = input.show || {};
  const tracks: any[] = [];

  for (const track of Array.isArray(show.tracks) ? show.tracks : []) {
    const items: any[] = [];
    for (const item of Array.isArray(track?.items) ? track.items : []) {
      // Résolution : base64 direct OU blob `audioRef` (userData).
      let audio: string | null = null;
      try {
        audio = await resolveAudioUrl(item);
      } catch {
        audio = null;
      }
      if (audio) {
        const { audioFileBase64: _b, audioRef: _r, ...rest } = item;
        items.push({ ...rest, audioFileBase64: audio });
      } else {
        // Audio introuvable : on conserve la référence (le fichier reste
        // jouable sur la machine qui a le blob).
        items.push(item);
      }
    }
    tracks.push({ ...track, items });
  }

  // Audio au niveau du show (champ historique) : résolu lui aussi.
  let showAudio: string | null = null;
  try {
    showAudio = await resolveAudioUrl(show);
  } catch {
    showAudio = null;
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
  if (!showAudio) delete payload.audioFileBase64;
  return payload;
}
