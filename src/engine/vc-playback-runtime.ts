/**
 * Virtual Console — runtime des actions « playback ».
 *
 * Ces actions vivaient dans le composant React `VCButtonWidget`
 * (src/views/PerformanceView.tsx), sous forme de closures + `useState`/`useRef`
 * locaux. Conséquence : elles n'existaient QUE si la tuile était montée
 * (page VC active). D'où deux limitations :
 *   - le pilotage MIDI ne marchait que si la console était à l'écran
 *     (avertissement dans `midi-actions.ts`) ;
 *   - le Remote LAN (télécommande) ne pouvait pas les déclencher du tout
 *     (`vcButtonPress` renvoyait `false`).
 *
 * Ce module sort la logique du composant React :
 *   - l'état de lecture (preset actif, audio, rAF, mutex audio) vit au niveau
 *     module — donc indépendant de ce qui est affiché ;
 *   - `vcPlaybackPress(widgetId, press)` est le point d'entrée unique ;
 *   - le preset en cours est exposé par `vcPlaybackGetSongPreset()` ; un hôte
 *     unique (`<VcPlaybackHost>`) le rend via `<SongPresetPlayer>`.
 *
 * Dépendances **unidirectionnelles** : ce module n'importe JAMAIS
 * `virtual-console-runtime.ts` (c'est l'inverse). `virtual-console-runtime.ts`
 * délègue ici les actions playback et notifie le registre `activeIds`.
 *
 * ─── CONTRAT ────────────────────────────────────────────────────────────────
 * `vcPressWidget(widgetId, press)` (dans virtual-console-runtime.ts) est le
 * point d'entrée public. `vcPlaybackPress` implémente la famille « playback ».
 */

import { useShowStore, findBestSongPreset, type SongPreset } from '../stores/showStore';
import { usePerformStore, type ConsoleWidget } from '../stores/performStore';
import { dmxBridge } from '../utils/dmx-bridge';
import { mergeShowUniverses, mergeShowPatches } from '../utils/show-merge';

/**
 * Sources DMX dédiées aux LECTURES de la console virtuelle.
 *
 * Pourquoi des sources séparées de `'vc'` (qui porte les contrôles opérateur :
 * scènes, faders, canaux DMX) ?
 *   - `dmxBridge.write(sourceId, …)` REMPLACE la contribution de la source
 *     sur l'univers. Partager `'vc'` entre les faders et la lecture du show
 *     faisait qu'un frame de show effaçait les faders (et inversement) ;
 *   - l'extinction de la lecture (`vcZeroAllUniverses`) ne doit PAS sortir
 *     les faders de l'opérateur.
 *
 * Deux sources distinctes pour deux flux distincts :
 *   - `'vc-playback'` : audioAutoScript (cues DMX pilotées par l'audio) ;
 *   - `'vc-show'`      : widget « Play Show » (lecture d'un `.lmshow`).
 *   Un show et un audioAutoScript peuvent tourner en même temps : avec une
 *   source unique, le premier frame écrit REMPLAÇAIT l'autre (write =
 *   remplacement de la contribution de la source).
 *
 * Priorités 78/77 : sous les contrôles opérateur `'vc'` (80) — l'opérateur
 * garde la main — mais au-dessus du contenu (HTP 35..45).
 */
export const VC_PLAYBACK_SOURCE_ID = 'vc-playback';
export const VC_SHOW_SOURCE_ID = 'vc-show';
try { dmxBridge.registerSource(VC_PLAYBACK_SOURCE_ID, 'ltp', 78); } catch { /* arbitre indisponible */ }
try { dmxBridge.registerSource(VC_SHOW_SOURCE_ID, 'ltp', 77); } catch { /* arbitre indisponible */ }
import { decodeAudioUrl, audioUrlToBytes } from '../utils/audio-cache';
import { resolveAudioUrlCached } from '../utils/project-audio';
import { loadFixtureDefinitions, type CueInput } from '../hooks/dmx-cues';
import {
  computeDmxForCue,
  computeColorTrackColors,
  computeStrobeTrackOverrides,
  computeDimmerTrackOverrides,
  computeChaserTrackOverrides,
  computeShowTrackOverrides,
  computeSceneTrackOverrides,
} from '../hooks/dmx-playback';
import { computeEfxOverrides, computeFixtureTrackOverrides } from '../hooks/fixture-tracks';
import { applyEfxPanTiltOverrides, collectEfxPanTiltOffsets } from './efx-dmx';
import { analyzeAudioBuffer, type TrackAnalysis } from '../hooks/audio-analysis';
import { startAutoLoop, stopAutoLoop } from './auto-loop-player';
import { startBankLoop, stopBankLoop } from './bank-loop-player';
import { injectAutoscriptScenes, readLastProjectSceneConfig } from './autoscript-scenes';
import i18n from '../i18n';

// ═══════════════════════════════════════════════════════════
// Mutex audio — une seule source audio à la fois (toutes tuiles)
// ═══════════════════════════════════════════════════════════

type AudioPlaybackController = {
  stop: () => void;
  widgetId: string;
};

const _activeAudioRegistry: AudioPlaybackController[] = [];

/** Stoppe et désenregistre TOUTES les lectures audio en cours. */
export function stopAllAudioPlayback(): void {
  for (const ctl of _activeAudioRegistry.splice(0)) {
    try { ctl.stop(); } catch { /* best effort */ }
  }
  // Arrête aussi la lecture de show globale (widget loadShow).
  if (typeof window !== 'undefined' && (window as any).__lm_perfPlayActive) {
    try { (window as any).__lm_perfStopPlayback?.(); } catch { /* best effort */ }
  }
}

/** Enregistre une nouvelle lecture audio (stoppe les autres d'abord). */
export function registerAudioPlayback(widgetId: string, stop: () => void): () => void {
  stopAllAudioPlayback();
  const ctl: AudioPlaybackController = { stop, widgetId };
  _activeAudioRegistry.push(ctl);
  return () => {
    const idx = _activeAudioRegistry.indexOf(ctl);
    if (idx >= 0) _activeAudioRegistry.splice(idx, 1);
  };
}

// ═══════════════════════════════════════════════════════════
// Mise à zéro des univers (fin de lecture)
// ═══════════════════════════════════════════════════════════

/**
 * Envoie un zéro sur chaque univers du projet (flush matériel) puis RELÂCHE
 * la source de lecture.
 *
 * Séquence : zeros (le matériel reçoit le noir) → release (les autres
 * moteurs — quickshow, preset, show manager — reprennent la main).
 *
 * ⚠️ L'ordre compte : `dmxBridge.write` flush les zéros au matériel ;
 * `release` seul n'écrit rien (buffer vide → le matériel garderait la
 * dernière valeur → les lumières resteraient allumées).
 *
 * ⚠️ Ne PAS laisser les zeros en place : la source de lecture est en LTP, elle
 * garderait la main sur les 512 canaux et bloquerait TOUS les autres
 * moteurs après le show. ⚠️ Ne PAS toucher à la source `'vc'` : elle porte
 * les faders/scènes de l'opérateur — elle n'est donc PAS relâchée (un
 * release effacerait l'état des faders jusqu'au prochain mouvement).
 *
 * @param sourceId source à remettre à zéro et relâcher (défaut : couche
 *                 opérateur `'vc'`, qui n'est PAS relâchée).
 */
export function vcZeroAllUniverses(sourceId: string = 'vc'): void {
  try {
    const s = useShowStore.getState();
    const z: Record<number, number> = {};
    for (let i = 1; i <= 512; i++) z[i] = 0;
    // Tous les univers du projet (pas seulement ceux qui portent des
    // fixtures) : un show peut utiliser un univers sans fixture patchée.
    const count = Math.max(s.universes.length, 1);
    for (let uniNum = 0; uniNum < count; uniNum++) {
      try { dmxBridge.write(sourceId, uniNum, z); } catch { /* best effort */ }
    }
    if (sourceId !== 'vc') {
      try { dmxBridge.release(sourceId); } catch { /* best effort */ }
    }
  } catch { /* best effort */ }
}

// ═══════════════════════════════════════════════════════════
// Registre des tuiles « allumées » (feedback LED + Remote)
// ═══════════════════════════════════════════════════════════

const activeIds = new Set<string>();
const activeListeners = new Set<(widgetId: string, active: boolean) => void>();

function notifyActive(widgetId: string, active: boolean): void {
  for (const cb of activeListeners) {
    try { cb(widgetId, active); } catch { /* listener défaillant */ }
  }
}

/**
 * Marque une tuile comme active/inactive. Utilisé par la famille « simple »
 * (virtual-console-runtime) pour un registre unifié.
 */
export function vcPlaybackSetActive(widgetId: string, active: boolean): void {
  const was = activeIds.has(widgetId);
  if (was === active) return;
  if (active) activeIds.add(widgetId);
  else activeIds.delete(widgetId);
  notifyActive(widgetId, active);
}

/** La tuile est-elle « allumée » (run ou lecture en cours) ? */
export function vcPlaybackIsActive(widgetId: string): boolean {
  return activeIds.has(widgetId);
}

/** Ids de toutes les tuiles allumées (instantané pour le snapshot Remote). */
export function vcPlaybackActiveIds(): string[] {
  return [...activeIds];
}

/** Abonnement aux changements d'état « allumée ». */
export function vcPlaybackSubscribe(cb: (widgetId: string, active: boolean) => void): () => void {
  activeListeners.add(cb);
  return () => { activeListeners.delete(cb); };
}

// ═══════════════════════════════════════════════════════════
// État de lecture
// ═══════════════════════════════════════════════════════════

interface PlaybackState {
  /** Preset en cours (playSong) — rendu par <VcPlaybackHost>. */
  songPreset: SongPreset | null;
  /** Widget-id propriétaire de la lecture preset. */
  songPresetWidgetId: string | null;
  /** Handle audio de l'audioAutoScript en cours. */
  autoAudio: { stop: () => void } | null;
  /** rAF de l'audioAutoScript. */
  autoRaf: number;
  /** Désabonnement du mutex audio. */
  unregisterAudio: (() => void) | null;
  /** Régénération de cues en cours (garde anti double-clic). */
  regenerating: boolean;
  /** Intention de lecture (annulée si l'utilisateur reclique pendant la régén). */
  playIntent: boolean;
}

const state: PlaybackState = {
  songPreset: null,
  songPresetWidgetId: null,
  autoAudio: null,
  autoRaf: 0,
  unregisterAudio: null,
  regenerating: false,
  playIntent: false,
};

const songListeners = new Set<(preset: SongPreset | null) => void>();

function notifySong(preset: SongPreset | null): void {
  for (const cb of songListeners) {
    try { cb(preset); } catch { /* listener défaillant */ }
  }
}

/** Preset en cours de lecture (null si aucun). */
export function vcPlaybackGetSongPreset(): SongPreset | null {
  return state.songPreset;
}

/** Abonnement au changement de preset en cours. */
export function vcPlaybackSubscribeSong(cb: (preset: SongPreset | null) => void): () => void {
  songListeners.add(cb);
  return () => { songListeners.delete(cb); };
}

/** Fin naturelle du preset (le player a fini) → on éteint la tuile. */
export function vcPlaybackSongEnded(): void {
  const widgetId = state.songPresetWidgetId;
  state.songPreset = null;
  state.songPresetWidgetId = null;
  notifySong(null);
  if (widgetId) vcPlaybackSetActive(widgetId, false);
}

/** Réinitialisation complète (changement de projet, purge). */
export function vcPlaybackReset(): void {
  try { stopAllAudioPlayback(); } catch { /* best effort */ }
  if (state.autoRaf) {
    try { cancelAnimationFrame(state.autoRaf); } catch { /* noop */ }
  }
  state.autoRaf = 0;
  state.autoAudio = null;
  state.unregisterAudio = null;
  state.regenerating = false;
  state.playIntent = false;
  state.songPreset = null;
  state.songPresetWidgetId = null;
  notifySong(null);
  for (const id of [...activeIds]) vcPlaybackSetActive(id, false);
}

// ═══════════════════════════════════════════════════════════
// audioAutoScript — génération des cues depuis l'analyse audio
// ═══════════════════════════════════════════════════════════

/**
 * Génère les cues (mirroring de QuickShow) pour l'audioAutoScript.
 * Déplacé depuis `PerformanceView.genCuesLocal` pour que le runtime playback
 * n'ait plus besoin de la vue.
 */
export function genCuesLocal(a: TrackAnalysis): CueInput[] {
  const cues: CueInput[] = [];
  if (!a.sections || a.sections.length === 0) return cues;

  const bpm = a.bpm || 120;
  const beatDuration = 60 / bpm;
  const barDuration = beatDuration * 4; // 4/4
  const sceneDuration = barDuration * 2; // 2 mesures par scène

  const PALETTES: Record<string, string[]> = {
    intro:  ['#1a5276', '#2980b9', '#3498db', '#5dade2', '#85c1e9'],
    verse:  ['#6c3483', '#8e44ad', '#a569bd', '#bb8fce', '#d2b4de'],
    chorus: ['#922b21', '#c0392b', '#e74c3c', '#f1948a', '#f5b7b1'],
    bridge: ['#0e6251', '#117a65', '#148f77', '#1abc9c', '#48c9b0'],
    drop:   ['#ffffff', '#f39c12', '#e67e22', '#d35400', '#ff0000'],
    outro:  ['#1b2631', '#2c3e50', '#5d6d7e', '#85929e', '#aeb6bf'],
  };

  const MOVEMENTS: Record<string, string> = {
    intro: 'static', verse: 'sweep', chorus: 'circle',
    bridge: 'wave', drop: 'pulse', outro: 'static',
  };

  const sections = a.sections;
  let globalCueIdx = 0;

  for (const section of sections) {
    const sectionStart = section.startTime;
    const sectionEnd = section.endTime;
    const sectionEnergy = section.energy;
    const colors = PALETTES[section.type] || PALETTES.intro;
    const movement = MOVEMENTS[section.type] || 'sweep';

    let sceneTime = sectionStart;
    let sceneIdx = 0;
    while (sceneTime < sectionEnd) {
      const nextSceneTime = Math.min(sceneTime + sceneDuration, sectionEnd);

      const eCurve = a.energyCurve;
      const eCurveLen = eCurve?.length || 1;
      const energyIdx = Math.min(
        Math.floor((sceneTime / a.duration) * eCurveLen),
        eCurveLen - 1,
      );
      const localEnergy = eCurve?.[energyIdx] ?? sectionEnergy;

      const intensity = localEnergy > 0.7 ? 'high' : localEnergy > 0.4 ? 'medium' : 'low';
      const isStrobeSection = section.type === 'drop' ||
        (section.type === 'chorus' && localEnergy > 0.65);
      const colorIndex = (globalCueIdx + sceneIdx) % colors.length;

      const cuesPerScene = 4;
      for (let i = 0; i < cuesPerScene; i++) {
        const cueTime = sceneTime + (i / cuesPerScene) * (nextSceneTime - sceneTime);

        const cueColors: string[] = [];
        for (let c = 0; c < Math.min(3, colors.length); c++) {
          cueColors.push(colors[(colorIndex + c) % colors.length]);
        }

        cues.push({
          time: cueTime,
          section: section.type,
          effect: section.type === 'drop' ? 'strobe' : 'none',
          intensity,
          energy: localEnergy,
          colors: cueColors,
          color: cueColors[0] || '#ffffff',
          strobe: isStrobeSection && i % 2 === 0,
          movement: movement as CueInput['movement'],
          colorTemp: section.type === 'intro' || section.type === 'outro' ? 'cool'
            : section.type === 'chorus' || section.type === 'drop' ? 'warm'
            : 'neutral',
          strobeProbability: isStrobeSection ? 0.7 : 0,
          dimmerPulseOnBeat: section.type === 'drop',
          colorShiftSpeed: section.type === 'chorus' ? 0.6
            : section.type === 'drop' ? 0.8
            : 0.3,
        });
      }

      sceneTime = nextSceneTime;
      sceneIdx++;
      globalCueIdx++;
    }
  }

  return cues;
}

// ═══════════════════════════════════════════════════════════
// Actions playback
// ═══════════════════════════════════════════════════════════

/** Lance la lecture audio + le script DMX de l'audioAutoScript. */
/**
 * Signature de la configuration des univers (id, type, port, Art-Net, sACN,
 * canaux) — sert à décider si le moteur DMX déjà lancé peut être conservé au
 * lancement d'un widget (même config → skip du stop/start = instantané) ou
 * doit être resynchronisé (projet changé → ports possiblement différents →
 * sinon le DMX partirait au mauvais endroit).
 */
let _lastEngineSyncSig = '';
function engineUniverseSignature(): string {
  try {
    const us = useShowStore.getState().universes || [];
    return us.map((u: any) => [
      u.id, u.type, u.serialPort || '', u.artnetIP || '',
      u.artnetUniverse ?? '', u.sacnUniverse ?? '', u.channels ?? '',
    ].join('|')).join(';');
  } catch { return ''; }
}

function startAudioAutoScript(widgetId: string, config: any, cues: any[]): void {
  if (!cues || cues.length === 0) {
    console.warn('[VC audioAutoScript] aucun cue à jouer');
    return;
  }
  console.log('[VC audioAutoScript] démarrage', config.audioFileName, 'cues:', cues.length);

  let audioCtx: AudioContext | null = null;
  let audioSrc: AudioBufferSourceNode | null = null;
  const audioPlayOffset = 0;

  const stopAudio = () => {
    try { audioSrc?.stop(); } catch { /* noop */ }
    try { audioCtx?.close(); } catch { /* noop */ }
    audioSrc = null;
    audioCtx = null;
  };

  state.autoAudio = { stop: stopAudio };
  state.unregisterAudio = registerAudioPlayback(widgetId, () => {
    try { cancelAnimationFrame(state.autoRaf); } catch { /* noop */ }
    state.autoRaf = 0;
    stopAudio();
    state.autoAudio = null;
    vcZeroAllUniverses(VC_PLAYBACK_SOURCE_ID);
    vcPlaybackSetActive(widgetId, false);
  });

  let startTime = 0;
  let firstFrameDone = false;
  const firedCues = new Set<string>();

  // Le moteur DMX doit tourner (et le fail-safe blackout levé) avant la
  // première frame, sinon les écritures partent dans le vide.
  void (async () => {
    try {
      const api = (window as any).lightMaestro?.dmx;
      if (api) {
        const running = await api.isRunning().catch(() => false);
        if (!running) await api.start().catch(() => {});
      }
    } catch { /* silencieux */ }
  })();

  const fireAutoDmx = () => {
    const elapsed = (performance.now() - startTime) / 1000;
    if (!firstFrameDone) {
      firstFrameDone = true;
      vcZeroAllUniverses(VC_PLAYBACK_SOURCE_ID);
    }
    for (const cue of cues) {
      const key = `${cue.time.toFixed(2)}-${cue.universe}`;
      if (firedCues.has(key)) continue;
      if (elapsed >= cue.time && Object.keys(cue.channelValues).length > 0) {
        firedCues.add(key);
        try { dmxBridge.write(VC_PLAYBACK_SOURCE_ID, cue.universe, cue.channelValues); } catch { /* noop */ }
      }
    }
    const playing = audioSrc !== null ||
      (performance.now() - startTime) < (cues[cues.length - 1]?.time ?? 0) * 1000 + 2000;
    if (playing) state.autoRaf = requestAnimationFrame(fireAutoDmx);
  };

  const beginPlayback = () => {
    startTime = performance.now();
    fireAutoDmx();
  };

  void (async () => {
    try {
      audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
      if (audioCtx.state === 'suspended') await audioCtx.resume();
      const buffer = await decodeAudioUrl(config.audioDataUrl);
      if (!buffer || !audioCtx || audioCtx.state === 'closed') { beginPlayback(); return; }
      audioSrc = audioCtx.createBufferSource();
      audioSrc.buffer = buffer;
      audioSrc.connect(audioCtx.destination);
      audioSrc.onended = () => {
        try { cancelAnimationFrame(state.autoRaf); } catch { /* noop */ }
        state.autoRaf = 0;
        vcZeroAllUniverses(VC_PLAYBACK_SOURCE_ID);
        state.autoAudio = null;
        if (state.unregisterAudio) { state.unregisterAudio(); state.unregisterAudio = null; }
        vcPlaybackSetActive(widgetId, false);
      };
      audioSrc.start(0, audioPlayOffset);
      beginPlayback();
    } catch {
      // Audio en échec — on joue quand même le script DMX sur l'horloge virtuelle.
      beginPlayback();
    }
  })();
}

/**
 * Analyse audio + génération des cues DMX d'un widget audioAutoScript — SANS
 * moteur DMX ni lecture. Le résultat est mis en cache dans `config`
 * (`audioAnalysis` + `audioCues`, persistés dans le projet).
 *
 * Le buffer décodé passe par `decodeAudioUrl` (cache partagé module-wide) :
 * l'analyse et la lecture réutilisent le MÊME buffer — zéro re-décodage.
 *
 * Retourne true si `config.audioCues` est prêt.
 */
async function computeAudioAutoScriptData(config: any): Promise<boolean> {
  // 1. Analyse audio (buffer décodé mis en cache partagé).
  let analysis = config.audioAnalysis;
  if (!analysis?.sections?.length) {
    const buffer = await decodeAudioUrl(config.audioDataUrl);
    if (!buffer) return false;
    // fileSize : estimation base64 (~0.75 × longueur URL) — sert uniquement
    // aux métadonnées (bitrate), pas à l'analyse elle-même.
    const approxBytes = Math.round((config.audioDataUrl?.length ?? 0) * 0.75);
    analysis = await analyzeAudioBuffer(buffer, config.audioFileName || 'audio.mp3', approxBytes);
    config.audioAnalysis = analysis;
  }

  // 2. Génération des cues DMX.
  const fitState = useShowStore.getState();
  if (!fitState.patchedFixtures?.length) return false;
  const defs = await loadFixtureDefinitions(
      fitState.patchedFixtures.map((f: any) => f.fixtureDefId),
    );

    // Récupérer les tracks du preset (config contient le preset)
    const preset = config as any;
    const colorTracks = preset.colorTracks ?? [];
    const strobeTracks = preset.strobeTracks ?? [];
    const dimmerTracks = preset.dimmerTracks ?? [];
    const chaserTracks = preset.chaserTracks ?? [];
    const sceneTracks = preset.sceneTracks ?? [];
    const showTracks = preset.showTracks ?? [];
    const efxTracks = preset.efxTracks ?? [];
    const fixtureTracks = preset.fixtureTracks ?? [];
    const fxOffsets = efxTracks.length > 0
      ? collectEfxPanTiltOffsets(
        fitState.patchedFixtures,
        defs,
        fitState.universes.map((u: any) => String(u.id)),
      )
      : null;

    const cueInputs = genCuesLocal(analysis);
    // Scènes utilisateur : MÊME injection que QuickShow (logique partagée
    // engine/autoscript-scenes). genCuesLocal (generator legacy) les ignorait
    // → « les scènes utilisateur ne sont pas lues dans l'autoscript » sur la
    // console live. L'intention (enabled/poids/graine) vient du dernier
    // saveProject QuickShow ; la bibliothèque vient du store live.
    const sceneCfg = readLastProjectSceneConfig();
    if (sceneCfg?.enabled) {
      injectAutoscriptScenes(cueInputs, {
        enabled: true,
        weight: sceneCfg.weight,
        seed: sceneCfg.seed,
        scenes: (fitState.scenes ?? []) as any,
      });
    }
    const cues: any[] = [];
    for (const ci of cueInputs) {
      // Compute all track overrides for this cue (same as QuickShow)
      const fto = computeFixtureTrackOverrides(fixtureTracks, ci.time, fitState.patchedFixtures, fitState.fixtureGroups);
      const ctc = computeColorTrackColors(colorTracks, ci.time, fitState.patchedFixtures, fitState.fixtureGroups);
      const sto = computeStrobeTrackOverrides(strobeTracks, ci.time, fitState.patchedFixtures, fitState.fixtureGroups);
      const dto = computeDimmerTrackOverrides(dimmerTracks, ci.time, fitState.patchedFixtures, fitState.fixtureGroups);
      const cho = computeChaserTrackOverrides(chaserTracks, fitState.chasers, fitState.scenes, ci.time, fitState.patchedFixtures, fitState.fixtureGroups);
      const showCtl = computeShowTrackOverrides(showTracks, fitState.shows, fitState.scenes, fitState.chasers, ci.time, fitState.patchedFixtures, fitState.fixtureGroups, { effects: fitState.effects, fixtureDefs: defs, matrices: preset.matrices });
      const sceneCtl = computeSceneTrackOverrides(sceneTracks, fitState.scenes, ci.time, fitState.patchedFixtures, fitState.fixtureGroups);
      // Merge show + scene into cho (same priority logic as QuickShow)
      for (const [fid, cmap] of showCtl.entries()) {
        const existing = cho.get(fid);
        if (!existing) { cho.set(fid, cmap); continue; }
        const out: Record<number, number> = { ...existing };
        for (const [a, v] of Object.entries(cmap)) out[Number(a)] = v;
        cho.set(fid, out);
      }
      for (const [fid, cmap] of sceneCtl.entries()) {
        const existing = cho.get(fid);
        if (!existing) { cho.set(fid, cmap); continue; }
        const out: Record<number, number> = { ...existing };
        for (const [a, v] of Object.entries(cmap)) out[Number(a)] = v;
        cho.set(fid, out);
      }
      const efxPt = efxTracks.length > 0
        ? computeEfxOverrides(efxTracks, ci.time, fitState.effects, fitState.patchedFixtures, fitState.fixtureGroups)
        : null;

      for (const r of computeDmxForCue(
        ci as any,
        fitState.patchedFixtures,
        defs,
        fitState.universes,
        undefined, // tierMultipliers
        fto,
        ctc, sto, dto, undefined, undefined, cho,
        undefined, // strobeLimit
      )) {
        // Les pistes EFX priment sur le mouvement générique de la cue, sur
        // tous les moteurs pan/tilt (même mapping que le snapshot QuickShow).
        const channelValues = efxPt && efxPt.size > 0 && fxOffsets
          ? applyEfxPanTiltOverrides(r.channelValues, r.universe, fitState.patchedFixtures, fxOffsets, efxPt)
          : r.channelValues;
        cues.push({
          time: ci.time,
          section: ci.section,
          universe: r.universe,
          channelValues,
          fixtureNames: [],
          fixtureCount: fitState.patchedFixtures.length,
          effect: ci.effect,
          colors: ci.colors,
        });
      }
    }
    config.audioCues = cues;
    console.log('[VC audioAutoScript]', cues.length, 'cues régénérés');
    return true;
}

/**
 * Active l'audioAutoScript d'un widget : lancement INSTANTANE si analyse +
 * cues déjà en cache (préchauffés au chargement du projet ou au clic
 * précédent), sinon calcul à la volée puis lecture.
 */
async function activateAudioAutoScript(widgetId: string, config: any): Promise<void> {
  if (state.regenerating) return;
  state.regenerating = true;
  state.playIntent = true;

  try {
    // ⚡ Lancement instantané : cues DMX + analyse déjà en cache → lecture directe.
    if (config.audioCues?.length > 0 && config.audioAnalysis?.sections?.length > 0) {
      console.log('[VC audioAutoScript] ⚡ cues DMX en cache — lancement instantané');
      if (state.playIntent) startAudioAutoScript(widgetId, config, config.audioCues);
      return;
    }

    // 1. Moteur DMX — REDÉMARRAGE UNIQUEMENT si nécessaire.
    //    stop() + addUniverse() + start() sur matériel réel = des secondes
    //    (réouverture des ports série). Sauté si le moteur tourne déjà AVEC LA
    //    MÊME CONFIG D'UNIVERS — mais si le projet a changé d'univers (port
    //    série / Art-Net différents), un moteur périmé enverrait le DMX au
    //    mauvais endroit → signature comparée, redémarrage sinon.
    const api = (window as any).lightMaestro?.dmx;
    if (api) {
      try {
        const running = await api.isRunning().catch(() => false);
        const sig = engineUniverseSignature();
        if (!running || sig !== _lastEngineSyncSig) {
          const universes = useShowStore.getState().universes;
          if (universes.length > 0) {
            await api.stop().catch(() => {});
            await Promise.all(universes.map((u: any) => api.addUniverse({
              id: u.id, name: u.name, type: u.type, output: true, input: false,
              channels: u.channels, serialPort: (u as any).serialPort || '',
              artnetIP: (u as any).artnetIP ?? '', artnetSubnet: (u as any).artnetSubnet ?? 0,
              artnetUniverse: (u as any).artnetUniverse ?? 0,
              sacnUniverse: (u as any).sacnUniverse ?? 1, sacnPriority: (u as any).sacnPriority ?? 100,
            }).catch(() => {})));
            await api.start().catch(() => {});
            _lastEngineSyncSig = sig;
            console.log('[VC audioAutoScript] moteur DMX prêt');
          }
        }
      } catch { /* silencieux */ }
    }

    // 2. Analyse + cues (cache config).
    const ready = await computeAudioAutoScriptData(config);
    if (!ready) {
      console.warn('[VC audioAutoScript] préparation impossible — reprise sur les cues existants');
      if (state.playIntent) startAudioAutoScript(widgetId, config, config.audioCues ?? []);
      return;
    }
    if (state.playIntent) startAudioAutoScript(widgetId, config, config.audioCues);
  } catch (err) {
    console.error('[VC audioAutoScript] régénération échouée, repli', err);
    if (state.playIntent) startAudioAutoScript(widgetId, config, config.audioCues ?? []);
  } finally {
    state.regenerating = false;
  }
}

// ═══════════════════════════════════════════════════════════
// PRÉCHAUFFAGE — lancement instantané au clic pendant un concert
// ═══════════════════════════════════════════════════════════

/** Widgets déjà préchauffés (clé : widgetId|taille audio) — pas de double travail. */
const _prewarmedWidgets = new Set<string>();
let _prewarmRunning = false;

/**
 * Préchauffe TOUS les widgets audioAutoScript : décodage audio (buffer en
 * cache partagé) + analyse + cues DMX — SÉQUENTIELLEMENT (un widget à la
 * fois : le pic mémoire reste borné, le cache LRU des buffers évite l'OOM).
 *
 * Appelée automatiquement à chaque changement de la liste de widgets
 * (chargement de projet, ajout/import de widget — voir l'abonnement plus
 * bas). Au clic pendant le concert : tout est en cache → lancement instantané.
 */
export function vcPrewarmWidgets(): void {
  if (_prewarmRunning) return;
  _prewarmRunning = true;
  void (async () => {
    try {
      const widgets = usePerformStore.getState().vcWidgets ?? [];
      for (const w of widgets as any[]) {
        const config = w?.config;
        if (w?.type !== 'button') continue;
        const kind = config?.actionType;

        // ── audioAutoScript : décodage + analyse + cues DMX ──
        if (kind === 'audioAutoScript') {
          if (typeof config?.audioDataUrl !== 'string' || config.audioDataUrl.length === 0) continue;
          const key = `${w.id}|audioAutoScript|${config.audioDataUrl.length}`;
          if (_prewarmedWidgets.has(key)) continue;
          _prewarmedWidgets.add(key);
          try {
            await decodeAudioUrl(config.audioDataUrl);
            await computeAudioAutoScriptData(config);
            console.log('[VC prewarm] widget prêt (audioAutoScript) :', config.audioFileName || w.id);
          } catch { /* ignoré — le clic recalculera */ }
          continue;
        }

        // ── loadShow : résolution URLs audio + décodage buffers ──
        if (kind === 'loadShow') {
          const showId = config.showId;
          const showName = config.showName;
          let show: any = config.showData;
          if (!show || !Array.isArray(show.tracks)) {
            show = useShowStore.getState().shows.find((s: any) =>
              s.id === showId || s.name === showName,
            );
          }
          if (!show || !Array.isArray(show.tracks)) continue;
          const audioItems = show.tracks
            .filter((t: any) => t.type === 'audio')
            .flatMap((t: any) => t.items ?? []);
          if (audioItems.length === 0) continue;
          const key = `${w.id}|loadShow|${show.id ?? showName ?? ''}|${audioItems.length}`;
          if (_prewarmedWidgets.has(key)) continue;
          _prewarmedWidgets.add(key);
          try {
            for (const item of audioItems) {
              const url = await resolveAudioUrlCached(item);
              if (url) await decodeAudioUrl(url);
            }
            console.log('[VC prewarm] widget prêt (loadShow) :', show.name ?? showId, `(${audioItems.length} audio)`);
          } catch { /* ignoré */ }
          continue;
        }

        // ── playSong : résolution preset song ──
        if (kind === 'playSong') {
          if (!config.songId) continue;
          const key = `${w.id}|playSong|${config.songId}|${config.songName ?? ''}`;
          if (_prewarmedWidgets.has(key)) continue;
          _prewarmedWidgets.add(key);
          try {
            const songPresets = useShowStore.getState().songPresets;
            const preset = findBestSongPreset(songPresets, config.songId, config.songName);
            if (preset) {
              console.log('[VC prewarm] widget prêt (playSong) :', preset.name ?? config.songId);
            }
          } catch { /* ignoré */ }
          continue;
        }

        // ── autoLoop : génération loop (loadFixtureDefinitions + generateLoopFromRecipe) ──
        if (kind === 'autoLoop') {
          if (!config.autoLoopRecipe) continue;
          const key = `${w.id}|autoLoop|${JSON.stringify(config.autoLoopRecipe).length}`;
          if (_prewarmedWidgets.has(key)) continue;
          _prewarmedWidgets.add(key);
          try {
            const store = useShowStore.getState();
            const patchedFixtures: any[] = store.patchedFixtures;
            if (patchedFixtures?.length) {
              const ids = [...new Set(patchedFixtures.map((f: any) => f.fixtureDefId))];
              const defs = await loadFixtureDefinitions(ids);
              const { generateLoopFromRecipe } = await import('./auto-loops');
              generateLoopFromRecipe(config.autoLoopRecipe, patchedFixtures, defs);
            }
            console.log('[VC prewarm] widget prêt (autoLoop) :', w.id);
          } catch { /* ignoré */ }
          continue;
        }

        // ── bankLoop : construction banques thématiques (getThemedBanks) ──
        if (kind === 'bankLoop') {
          if (config.bankIndex === undefined || config.bankSlot === undefined) continue;
          const key = `${w.id}|bankLoop|${config.bankIndex}|${config.bankSlot}`;
          if (_prewarmedWidgets.has(key)) continue;
          _prewarmedWidgets.add(key);
          try {
            const { getThemedBanks } = await import('./bank-loop-player');
            await getThemedBanks();
            console.log('[VC prewarm] widget prêt (bankLoop) :', w.id, `bank=${config.bankIndex} slot=${config.bankSlot}`);
          } catch { /* ignoré */ }
          continue;
        }

        // ── scene / chaser / blackout / grandMaster / dmxChannel : quasi-instantanés ──
        // Pas de préchauffage nécessaire (lookup store + setup run < 1ms)
      }
    } finally {
      _prewarmRunning = false;
    }
  })();
}

// Préchauffage auto à chaque changement de la liste de widgets (chargement
// projet, ajout, import). Debounce 800 ms : les déplacements de tuiles
// (vcSetWidgets à chaque drag) ne déclenchent qu'un seul passage — et le set
// _prewarmedWidgets rend les passages suivants no-op.
if (typeof window !== 'undefined') {
  let _prewarmTimer: ReturnType<typeof setTimeout> | 0 = 0;
  usePerformStore.subscribe((s: any, prev: any) => {
    if (s?.vcWidgets !== prev?.vcWidgets) {
      clearTimeout(_prewarmTimer as number);
      _prewarmTimer = setTimeout(() => vcPrewarmWidgets(), 800) as unknown as ReturnType<typeof setTimeout>;
    }
  });
}

/** Active le widget « loadShow » (lecture d'un show depuis un fichier). */
async function activateLoadShow(widgetId: string, config: any): Promise<void> {
  try {
    // Toggle : si déjà en lecture → arrêt.
    if ((window as any).__lm_perfPlayActive) {
      (window as any).__lm_perfStopPlayback?.();
      stopAllAudioPlayback();
      return;
    }
    stopAllAudioPlayback();

    let p = config.showData;
    // `config.showData` est STRIPPÉ à la sauvegarde du projet (gros binaire) :
    // le widget ne garde que showId/showName. On retombe alors sur le store.
    if (!p || !Array.isArray(p.tracks)) {
      const storeShows = useShowStore.getState().shows;
      const fromStore = storeShows.find((s: any) =>
        s.id === config.showId || s.name === config.showName,
      ) as any;
      if (fromStore && Array.isArray(fromStore.tracks)) p = fromStore;
    }
    if (!p) {
      const r = await window.lightMaestro?.dialog?.openFile?.([{
        name: i18n.t('dialogs.filterShow'),
        extensions: ['lmshow', 'lmproj'],
      }]);
      if (!r?.content) return;
      p = JSON.parse(r.content);
    }

    const { importCustomFixtureDefs } = await import('../utils/custom-fixtures');
    await importCustomFixtureDefs(p?.customFixtures);
    const s = useShowStore.getState();
    if (p.scenes) s.setScenes(p.scenes);
    if (p.chasers) s.setChasers(p.chasers);
    if (p.cueLists) s.setCueLists(p.cueLists);
    if (p.effects) {
      s.setEffects(p.effects.map((e: any) => ({
        ...e,
        fixtureIds: e.fixtureIds || e.fixtures || [],
      })));
    }
    if (p.fixtureGroups || p.groups) s.setFixtureGroups(p.fixtureGroups || p.groups);
    // Les univers portent le ROUTAGE DE SORTIE (port USB-DMX / Art-Net / sACN)
    // : le show ne doit PAS les remplacer, sinon le moteur DMX resynchronise
    // sur un port inexistant et la sortie physique MEURT (l'audio, lui, continue
    // de jouer → « le widget ne joue que l'audio »).
    // Fusion : la config live gagne, les univers inconnus sont ajoutés.
    if (p.universes) s.setShowUniverses(mergeShowUniverses(s.universes, p.universes));
    // Même logique pour le patch : les fixtures du show s'ajoutent aux fixtures
    // live (même id → version du show). Un show sans patch ne vide jamais le rig.
    const showFixtures = p.patchedFixtures
      || (p.fixtures && Array.isArray(p.fixtures)
        ? p.fixtures.map((f: any) => ({
          id: f.id,
          fixtureDefId: f.definitionId || f.fixtureDefId,
          manufacturer: f.manufacturer || '',
          model: f.model || '',
          fixtureType: f.fixtureType || '',
          modeIndex: f.modeIndex ?? 0,
          modeName: f.modeName || '',
          universeId: typeof f.universe === 'number'
            ? `universe-${f.universe + 1}`
            : (f.universeId || 'universe-1'),
          startAddress: f.startAddress ?? 1,
          channelCount: f.channelCount ?? 1,
          name: f.name || '',
          tier: f.tier || 'primary',
        }))
        : undefined);
    s.setPatchedFixtures(mergeShowPatches(s.patchedFixtures, showFixtures));
    const { loadFixturePositionsMeters } = await import('../utils/fixture-height');
    if (p.fixturePositions) {
      s.setFixturePositions(loadFixturePositionsMeters(p) ?? {});
    }
    if (p.songPresets) s.setSongPresets(p.songPresets);
    if (p.quickShow) (window as any).__lm_setQuickShow?.(p.quickShow);
    // Audio au niveau du show (champ historique) : on ne le joue que si le
    // show n'a AUCUNE piste audio — sinon il se superpose au son des items
    // (double lecture) et masque le diagnostic « le widget ne joue que
    // l'audio ».
    const hasAudioTrack = (p.tracks || []).some((t: any) =>
      t.type === 'audio' && (t.items || []).length > 0);
    if (!hasAudioTrack && p.audioFileBase64 && p.audioFileName) {
      try {
        // audioUrlToBytes accepte le base64 nu (fetch() d'un base64 nu
        // échouait SILENCIEUSEMENT avant : le widget restait muet).
        const bytes = await audioUrlToBytes(p.audioFileBase64);
        if (bytes) {
          const file = new File([bytes], p.audioFileName, { type: 'audio/wav' });
          (window as any).__lm_loadAudioFile?.(file);
        }
      } catch { /* audio indisponible */ }
    }

    if (p.tracks || p.format?.startsWith('lightmaestro/show')) {
      const showData = {
        id: p.id || `loaded-${Date.now()}`,
        name: p.name || config.showName || 'Loaded Show',
        duration: p.duration ?? 60000,
        tracks: p.tracks || [],
        audioFileBase64: p.audioFileBase64,
        audioFileName: p.audioFileName,
      };
      s.setShows([...s.shows.filter((sh: any) => sh.id !== showData.id), showData]);
      // Diagnostic : un item dont la ressource (scène/chaser/EFX) est
      // absente ne produit AUCUNE lumière. Sans ce log, le symptôme est
      // « le widget ne joue que l'audio » sans piste.
      try {
        const st = useShowStore.getState();
        const sceneIds = new Set(st.scenes.map((x: any) => x.id));
        const chaserIds = new Set(st.chasers.map((x: any) => x.id));
        const effectIds = new Set(st.effects.map((x: any) => x.id));
        let items = 0;
        let missing = 0;
        for (const t of showData.tracks || []) {
          for (const it of t.items || []) {
            items++;
            if (t.type === 'scene' && !sceneIds.has(it.resourceId)) missing++;
            else if (t.type === 'chaser' && !chaserIds.has(it.resourceId)) missing++;
            else if (t.type === 'efx' && !effectIds.has(it.resourceId)) missing++;
          }
        }
        console.warn(
          `[VC loadShow] « ${showData.name} » — ${showData.tracks.length} piste(s), ${items} item(s), ` +
          `${missing} ressource(s) introuvable(s), ${st.patchedFixtures.length} fixture(s) patchée(s), ` +
          `univers: ${st.universes.map((u: any) => `${u.id}=${u.serialPort || u.type}`).join(', ') || 'aucun'}`,
        );
      } catch { /* diagnostic best-effort */ }
      (window as any).__lm_perfPlayActive = true;
      (window as any).__lm_perfPlayShow = showData;
      window.dispatchEvent(new Event('lm-perf-play-show'));
    } else {
      useShowStore.getState();
      const { useAppStore } = await import('../stores/appStore');
      useAppStore.getState().setMode?.('quick');
      (window as any).__lm_triggerPlay?.();
    }
  } catch (err) {
    console.error('[VC loadShow] échec :', err);
  }
}

/**
 * Active le widget playback. Retourne false si le widget n'existe pas ou si
 * son `actionType` n'est pas de cette famille.
 */
export function vcPlaybackActivate(widgetId: string): boolean {
  const widget = usePerformStore.getState().vcWidgets.find((w) => w.id === widgetId);
  if (!widget || widget.type !== 'button') return false;
  const config = (widget.config ?? {}) as any;
  const kind = config.actionType;

  if (kind === 'loadShow') {
    vcPlaybackSetActive(widgetId, true);
    void activateLoadShow(widgetId, config);
    return true;
  }

  if (kind === 'playSong') {
    if (!config.songId) return false;
    const songPresets = useShowStore.getState().songPresets;
    const preset = findBestSongPreset(songPresets, config.songId, config.songName);
    if (!preset) {
      console.warn('[VC playSong] preset introuvable', config.songId);
      return false;
    }
    // Toggle : si ce preset est déjà en lecture → arrêt.
    if (state.songPresetWidgetId === widgetId) {
      vcPlaybackStopSongPreset();
      return true;
    }
    // Un autre preset tournait → on l'arrête avant de démarrer celui-ci.
    if (state.songPreset) vcPlaybackStopSongPreset();
    stopAllAudioPlayback();
    state.songPreset = preset;
    state.songPresetWidgetId = widgetId;
    notifySong(preset);
    vcPlaybackSetActive(widgetId, true);
    return true;
  }

  if (kind === 'audioAutoScript') {
    if (!config.audioDataUrl) return false;
    // Toggle : si déjà en lecture → arrêt.
    if (state.autoAudio) {
      vcPlaybackDeactivate(widgetId);
      return true;
    }
    vcPlaybackSetActive(widgetId, true);
    void activateAudioAutoScript(widgetId, config);
    return true;
  }

  if (kind === 'autoLoop') {
    if (!config.autoLoopRecipe) return false;
    vcPlaybackSetActive(widgetId, true);
    void startAutoLoop(widgetId, config.autoLoopRecipe).catch(() => {});
    return true;
  }

  if (kind === 'bankLoop') {
    if (config.bankIndex === undefined || config.bankSlot === undefined) return false;
    vcPlaybackSetActive(widgetId, true);
    void startBankLoop(widgetId, config.bankIndex, config.bankSlot).catch(() => {});
    return true;
  }

  return false;
}

/** Arrête le preset en cours (sans toucher aux autres lectures). */
export function vcPlaybackStopSongPreset(): void {
  state.songPreset = null;
  const widgetId = state.songPresetWidgetId;
  state.songPresetWidgetId = null;
  notifySong(null);
  if (widgetId) vcPlaybackSetActive(widgetId, false);
}

/** Lance un SongPreset par son ID (sans widget — pour MIDI/Remote). */
export function vcPlaySongPresetById(presetId: string): void {
  const songPresets = useShowStore.getState().songPresets;
  const preset = findBestSongPreset(songPresets, presetId);
  if (!preset) {
    console.warn('[VC playSong] preset introuvable', presetId);
    return;
  }
  // Si ce preset est déjà en lecture → arrêt (toggle).
  if (state.songPresetWidgetId === `remote-${presetId}`) {
    vcPlaybackStopSongPreset();
    return;
  }
  // Un autre preset tournait → on l'arrête avant de démarrer celui-ci.
  if (state.songPreset) vcPlaybackStopSongPreset();
  stopAllAudioPlayback();
  state.songPreset = preset;
  state.songPresetWidgetId = `remote-${presetId}`;
  notifySong(preset);
  vcPlaybackSetActive(`remote-${presetId}`, true);
}

/** Désactive (arrête) le widget playback. */
export function vcPlaybackDeactivate(widgetId: string): void {
  const widget = usePerformStore.getState().vcWidgets.find((w) => w.id === widgetId);
  const config = (widget?.config ?? {}) as any;
  const kind = config.actionType;

  state.playIntent = false;

  if (kind === 'playSong' && state.songPresetWidgetId === widgetId) {
    vcPlaybackStopSongPreset();
    return;
  }

  if (kind === 'audioAutoScript') {
    if (state.autoRaf) {
      try { cancelAnimationFrame(state.autoRaf); } catch { /* noop */ }
      state.autoRaf = 0;
    }
    if (state.autoAudio) {
      try { state.autoAudio.stop(); } catch { /* noop */ }
      state.autoAudio = null;
    }
    if (state.unregisterAudio) {
      try { state.unregisterAudio(); } catch { /* noop */ }
      state.unregisterAudio = null;
    }
    vcZeroAllUniverses(VC_PLAYBACK_SOURCE_ID);
    vcPlaybackSetActive(widgetId, false);
    return;
  }

  if (kind === 'autoLoop') {
    stopAutoLoop(widgetId);
    vcPlaybackSetActive(widgetId, false);
    return;
  }

  if (kind === 'bankLoop') {
    stopBankLoop(widgetId);
    vcPlaybackSetActive(widgetId, false);
    return;
  }

  if (kind === 'loadShow') {
    if ((window as any).__lm_perfPlayActive) {
      try { (window as any).__lm_perfStopPlayback?.(); } catch { /* noop */ }
    }
    stopAllAudioPlayback();
    vcPlaybackSetActive(widgetId, false);
    return;
  }

  vcPlaybackSetActive(widgetId, false);
}

/**
 * Point d'entrée de la famille « playback ».
 * @param press true = appui (activation ou bascule), false = relâchement.
 * @returns false si le widget n'est pas de cette famille.
 */
export function vcPlaybackPress(widgetId: string, press: boolean): boolean {
  const widget = usePerformStore.getState().vcWidgets.find((w) => w.id === widgetId);
  if (!widget || widget.type !== 'button') return false;
  const kind = (widget.config ?? {}).actionType;
  const isPlaybackKind =
    kind === 'loadShow' ||
    kind === 'playSong' ||
    kind === 'audioAutoScript' ||
    kind === 'autoLoop' ||
    kind === 'bankLoop';
  if (!isPlaybackKind) return false;

  const isFlash = widget.config?.flashMode === 'flash';

  if (isFlash) {
    if (press) {
      vcPlaybackActivate(widgetId);
    } else {
      vcPlaybackDeactivate(widgetId);
    }
    return true;
  }

  if (press) {
    // Bouton toggle : si déjà allumé → on éteint, sinon on allume.
    if (vcPlaybackIsActive(widgetId)) vcPlaybackDeactivate(widgetId);
    else vcPlaybackActivate(widgetId);
  }
  // Release ignorée (sémantique toggle).
  return true;
}
