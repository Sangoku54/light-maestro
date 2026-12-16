/**
 * show-playback.ts — Moteur de lecture d'un show (scènes / chasers / EFX / audio).
 *
 * POURQUOI CE MODULE EXISTE
 * ─────────────────────────
 * Le Show Manager (`src/views/ShowManager.tsx`) et le widget « Play Show »
 * (`src/engine/vc-playback-runtime.ts` → `src/views/PerformanceView.tsx`)
 * jouaient DEUX implémentations distinctes du même moteur. Elles avaient
 * divergé :
 *
 *   - le Show Manager fusionnait tous les items actifs dans UNE frame DMX
 *     (max par canal) ;
 *   - le widget écrivait CHAQUE item séparément.
 *
 * Or `dmxBridge.write(sourceId, …)` REMPLACE la contribution de la source
 * sur l'univers (ce n'est pas un merge) : le widget écrasait donc la scène
 * précédente par la suivante, et un item EFX (qui n'écrit que pan/tilt)
 * EFFAÇAIT le dimmer de la scène → les fixtures restaient éteintes.
 * Avec plusieurs pistes de scènes simultanées (cas réel : `strobe.lmshow`,
 * 6 pistes à t=0), le widget n'affichait que la DERNIÈRE scène.
 *
 * Ce module est la source de vérité unique : une fonction pure qui calcule
 * la frame DMX d'un show à un instant donné. Les deux hôtes l'utilisent, avec
 * une seule écriture par frame → plus de divergence possible.
 *
 * La fonction est pure (aucun accès au store, au DOM ou au matériel) : elle
 * est testable avec les données réelles des `.lmshow`.
 */

import { crossfadeSceneChannels, holdMissingChannels } from '../hooks/dmx-playback';
import { generateEfxPanTilt } from '../hooks/fixture-tracks';
import { AutoloopPlaybackEngine } from './autoloop-engine';
import type { AutoloopTimeline } from './autoloop-types';

export interface ShowPlaybackItem {
  id: string;
  startTime: number;
  duration: number;
  resourceId: string;
  fadeIn: number;
  fadeOut: number;
  name: string;
  audioFileBase64?: string;
  audioRef?: string;
}

export interface ShowPlaybackTrack {
  id: string;
  name: string;
  type: 'scene' | 'chaser' | 'efx' | 'audio' | 'matrix' | 'bankloop';
  items: ShowPlaybackItem[];
  muted: boolean;
  solo?: boolean;
}

export interface ShowPlaybackScene {
  id: string;
  name: string;
  channels: Record<number, number>;
}

export interface ShowPlaybackChaserStep {
  sceneId: string;
  fadeIn: number;
  hold: number;
  fadeOut: number;
}

export interface ShowPlaybackChaser {
  id: string;
  name: string;
  steps: ShowPlaybackChaserStep[];
  direction?: 'forward' | 'backward' | 'bounce';
  /** Tempo du chaser en BPM (120 = vitesse nominale). */
  speed?: number;
}

export interface ShowPlaybackEffect {
  id: string;
  name: string;
  pattern: any;
  width: number;
  height: number;
  rotation: number;
  speed: number;
  xOffset: number;
  yOffset: number;
  spread?: number;
  fixtureIds: string[];
}

export interface ShowPlaybackFixture {
  id: string;
  fixtureDefId: string;
  startAddress: number;
  channelCount: number;
  modeIndex: number;
}

export interface ShowPlaybackContext {
  scenes: ShowPlaybackScene[];
  chasers: ShowPlaybackChaser[];
  effects: ShowPlaybackEffect[];
  patchedFixtures: ShowPlaybackFixture[];
  /** Définitions de fixtures (pan/tilt) pour les EFX — optionnel. */
  fixtureDefs?: Map<string, any>;
  /**
   * Slots de banques pré-programmées (4 × 32) pour les pistes `bankloop`.
   * Clé = `resourceId` de l'item (`bank:<banque>:<slot>`), valeur = timeline
   * Autoloop du slot (même matrice que la page AutoLoops / l'autoscript).
   */
  bankLoops?: Map<string, AutoloopTimeline>;
  /** BPM de lecture des boucles de banque (défaut 120). */
  bankLoopBpm?: number;
}

export interface ShowPlaybackFrame {
  /** Canaux DMX (adresse absolue → 0..255) à écrire pour cette frame. */
  merged: Record<number, number>;
  /** Items chaser en cours (pour purger la mémoire de tenue). */
  activeChaserIds: Set<string>;
  /** Items matrix en cours (le moteur RGB matrix les rend). */
  activeMatrixIds: Set<string>;
  /** Items audio dont la lecture doit être (re)démarrée à cet instant. */
  audioItems: ShowPlaybackItem[];
  /** Items audio sortis de leur plage (la lecture doit être arrêtée). */
  endedAudioItems: ShowPlaybackItem[];
}

/** Mémoire de tenue des chasers : itemId → derniers canaux bruts envoyés. */
export type ChaserHoldMap = Map<string, Record<number, number>>;

/**
 * Runtime des boucles de banque (pistes `bankloop`) : itemId → moteur Autoloop.
 *
 * Comme pour les chasers (`held`), le moteur est STATEFUL (phase du loop) : il
 * doit survivre d'une frame à l'autre. Chaque hôte (Show Manager, widget
 * Performance) conserve sa propre Map ; les appels sans Map dédiée partagent
 * `sharedBankLoopRuntime` (chemin Show Track de l'autoscript).
 */
export interface BankLoopRuntime {
  engine: AutoloopPlaybackEngine;
  frame: () => Record<number, number>;
  resourceId: string;
}
export type BankLoopRuntimeMap = Map<string, BankLoopRuntime>;

const sharedBankLoopRuntime: BankLoopRuntimeMap = new Map();

/** Runtime partagé (Show Track autoscript / appels sans hôte dédié). */
export function getSharedBankLoopRuntime(): BankLoopRuntimeMap {
  return sharedBankLoopRuntime;
}

/**
 * Compare la frame précédente à la frame courante.
 *
 * PROBLÈME : `dmxBridge.write(sourceId, …)` REMPLACE la contribution de la
 * source. Un canal qui disparaît de la frame est donc retiré du buffer
 * arbitré… mais le MATÉRIEL ne reçoit PAS de zéro pour lui (le moteur n'écrit
 * que les canaux présents dans le buffer). Conséquence : la fixture du step
 * précédent d'un chaser reste ALLUMÉE, et les canaux d'une scène qui se
 * termine restent figés à leur dernière valeur.
 *
 * CORRECTION : on renvoie
 *   - `payload` : la frame courante + un zéro pour chaque canal disparu
 *     (le matériel reçoit réellement le noir) ;
 *   - `released` : les canaux disparus, à RELÂCHER juste après l'écriture
 *     (sinon la source, en LTP, garde la main sur ces canaux à 0 et bloque
 *     les sources de contenu HTP).
 */
export function diffShowFrame(
  prev: Record<number, number> | undefined | null,
  next: Record<number, number>,
): { payload: Record<number, number>; released: number[] } {
  const payload: Record<number, number> = { ...next };
  const released: number[] = [];
  if (prev) {
    for (const addrStr of Object.keys(prev)) {
      const addr = Number(addrStr);
      if (!(addr in next)) {
        payload[addr] = 0;
        released.push(addr);
      }
    }
  }
  return { payload, released };
}

/**
 * Calcule la frame DMX d'un show à l'instant `timeMs`.
 *
 * @param tracks   pistes du show
 * @param ctx      scènes / chasers / EFX / patch resolves
 * @param timeMs   position de lecture (ms depuis le début du show)
 * @param held     mémoire de tenue des chasers (mutée — à conserver entre frames)
 * @param bankRuntime moteurs des boucles de banque (mutés — à conserver entre frames)
 */
export function computeShowFrame(
  tracks: ShowPlaybackTrack[] | undefined | null,
  ctx: ShowPlaybackContext,
  timeMs: number,
  held: ChaserHoldMap = new Map(),
  bankRuntime?: BankLoopRuntimeMap,
): ShowPlaybackFrame {
  const merged: Record<number, number> = {};
  const activeChaserIds = new Set<string>();
  const activeMatrixIds = new Set<string>();
  const activeBankLoopIds = new Set<string>();
  const bankRt = bankRuntime ?? sharedBankLoopRuntime;
  const bankLoopBpm = ctx.bankLoopBpm && ctx.bankLoopBpm > 0 ? ctx.bankLoopBpm : 120;
  const audioItems: ShowPlaybackItem[] = [];
  const endedAudioItems: ShowPlaybackItem[] = [];

  const merge = (vals: Record<number, number>) => {
    for (const [addrStr, v] of Object.entries(vals)) {
      const a = Number(addrStr);
      const prev = merged[a];
      if (prev === undefined || v > prev) merged[a] = v;
    }
  };

  const scenes = ctx.scenes || [];
  const chasers = ctx.chasers || [];
  const effects = ctx.effects || [];
  const patchedFixtures = ctx.patchedFixtures || [];
  const fixtureDefs = ctx.fixtureDefs;
  const axisChannels = new Set<number>();
  for (const fixture of patchedFixtures) {
    const channels = fixtureDefs?.get(fixture.fixtureDefId)?.modes?.[fixture.modeIndex]?.channels ?? [];
    channels.forEach((channel: any, offset: number) => {
      const type = String(channel.type || '').toLowerCase();
      if (type === 'pan' || type === 'tilt') axisChannels.add(fixture.startAddress + offset);
    });
  }

  const activeTracks = (tracks || []).some((track) => track.solo && !track.muted)
    ? (tracks || []).filter((track) => track.solo && !track.muted)
    : (tracks || []);
  for (const track of activeTracks) {
    if (track.muted) continue;
    for (const item of track.items || []) {
      const itemStart = item.startTime;
      const itemEnd = item.startTime + item.duration;

      if (timeMs < itemStart || timeMs > itemEnd) {
        if (track.type === 'audio') endedAudioItems.push(item);
        continue;
      }

      const elapsed = timeMs - itemStart;
      const fadeInEnd = item.fadeIn || 0;
      const fadeOutStart = item.duration - (item.fadeOut || 0);

      let intensity = 1;
      if (elapsed < fadeInEnd && fadeInEnd > 0) intensity = elapsed / fadeInEnd;
      else if (elapsed > fadeOutStart && item.fadeOut > 0) intensity = 1 - (elapsed - fadeOutStart) / item.fadeOut;

      // ── Audio ──────────────────────────────────────────────────────────
      // L'audio n'écrit rien en DMX : le moteur audio de l'hôte s'en charge.
      // On ne fait que signaler les items à démarrer.
      if (track.type === 'audio') {
        audioItems.push(item);
      }

      // ── Scène ─────────────────────────────────────────────────────────
      if (track.type === 'scene') {
        const scene = scenes.find((s) => s.id === item.resourceId);
        if (scene?.channels) {
          const faded: Record<number, number> = {};
          for (const [addr, val] of Object.entries(scene.channels)) {
            faded[Number(addr)] = Math.round(Number(val) * intensity);
          }
          merge(faded);
        }
      }

      // ── Chaser ────────────────────────────────────────────────────────
      // Crossfade dipless entre steps : l'ancien step glisse vers le suivant
      // (interpolation des canaux) au lieu de sauter (saccade) ou de
      // plunged à 0 (creux au noir).
      if (track.type === 'chaser') {
        const chaser = chasers.find((c) => c.id === item.resourceId);
        if (chaser && chaser.steps && chaser.steps.length > 0) {
          const durs = chaser.steps.map((s) => s.fadeIn + s.hold + s.fadeOut);
          const totalCycle = durs.reduce((a, b) => a + b, 0);
          if (totalCycle <= 0) continue;
          const speedRatio = Math.max(0.01, (chaser.speed ?? 120) / 120);
          const forward = (elapsed * speedRatio) % totalCycle;
          const direction = chaser.direction ?? 'forward';
          const cyclePos = direction === 'backward'
            ? (totalCycle - forward) % totalCycle
            : direction === 'bounce'
              ? (() => {
                  const period = (elapsed * speedRatio) % (2 * totalCycle);
                  return period <= totalCycle ? period : 2 * totalCycle - period;
                })()
              : forward;
          let accumulated = 0;
          let stepIdx = 0;
          for (let i = 0; i < durs.length; i++) {
            if (cyclePos < accumulated + durs[i]) { stepIdx = i; break; }
            accumulated += durs[i];
            stepIdx = i;
          }
          const n = chaser.steps.length;
          const step = chaser.steps[stepIdx];
          const stepDur = durs[stepIdx];
          const stepElapsed = cyclePos - accumulated;
          const prev = chaser.steps[(stepIdx - 1 + n) % n];
          const next = chaser.steps[(stepIdx + 1) % n];
          const tIn = Math.min(step.fadeIn || 0, prev.fadeOut || 0);
          const tOut = Math.min(step.fadeOut || 0, next.fadeIn || 0);
          const sc = scenes.find((s) => s.id === step.sceneId);
          const scPrev = scenes.find((s) => s.id === prev.sceneId);
          const scNext = scenes.find((s) => s.id === next.sceneId);
          const heldVals = held.get(item.id);
          activeChaserIds.add(item.id);
          const rememberRaw = (raw: Record<number, number>) => {
            held.set(item.id, { ...raw });
          };
          if (sc?.channels && tIn > 0 && stepElapsed < tIn && scPrev?.channels) {
            const rawPrev = holdMissingChannels(scPrev.channels, heldVals);
            const rawCur = holdMissingChannels(sc.channels, heldVals);
            rememberRaw(rawCur);
            merge(crossfadeSceneChannels(rawPrev, rawCur, stepElapsed / tIn, intensity, heldVals, axisChannels));
          } else if (sc?.channels && tOut > 0 && stepElapsed > stepDur - tOut && scNext?.channels) {
            const rawCur = holdMissingChannels(sc.channels, heldVals);
            const rawNext = holdMissingChannels(scNext.channels, heldVals);
            rememberRaw(rawCur);
            merge(crossfadeSceneChannels(rawCur, rawNext, (stepElapsed - (stepDur - tOut)) / tOut, intensity, heldVals, axisChannels));
          } else {
            let si = 1;
            if (stepElapsed < step.fadeIn && step.fadeIn > 0) si = stepElapsed / step.fadeIn;
            else if (stepElapsed > stepDur - step.fadeOut && step.fadeOut > 0) si = 1 - (stepElapsed - stepDur + step.fadeOut) / step.fadeOut;
            if (sc) {
              const raw = holdMissingChannels(
                Object.fromEntries(Object.entries(sc.channels).map(([addr, val]) => [Number(addr), Number(val) * si])),
                heldVals,
              );
              rememberRaw(raw);
              const faded: Record<number, number> = {};
              for (const [addr, val] of Object.entries(raw)) faded[Number(addr)] = Math.round(Number(val) * intensity);
              merge(faded);
            }
          }
        }
      }

      // ── Matrix ────────────────────────────────────────────────────────
      // La matrice est rendue par le moteur global (rgb-matrix) : il suffit
      // de l'activer pendant la plage de l'item.
      if (track.type === 'matrix') {
        activeMatrixIds.add(item.resourceId);
      }

      // ── Bank Loop (slots 4 × 32 pré-programmés) ───────────────────────
      // Rejoue la timeline Autoloop du slot pendant la plage de l'item, avec
      // le MÊME moteur que la page AutoLoops / l'autoscript
      // (AutoloopPlaybackEngine, sortie capturée puis fusionnée max/canal).
      // La phase est déduite du temps écoulé DANS L'ITEM : un seek ou une
      // relecture retombe exactement sur le même rendu (déterministe).
      if (track.type === 'bankloop') {
        const timeline = ctx.bankLoops?.get(item.resourceId);
        if (timeline) {
          let entry = bankRt.get(item.id);
          if (!entry || entry.resourceId !== item.resourceId) {
            let loopFrame: Record<number, number> = {};
            const engine = new AutoloopPlaybackEngine({ send: (channels) => { loopFrame = channels; } }, bankLoopBpm);
            engine.load(timeline);
            engine.trigger();
            engine.onBarBeat(0, 0);
            entry = { engine, frame: () => loopFrame, resourceId: item.resourceId };
            bankRt.set(item.id, entry);
          }
          entry.engine.bpm = bankLoopBpm;
          const totalBeats = (elapsed / 1000) * bankLoopBpm / 60;
          const bar = Math.floor(totalBeats / 4);
          entry.engine.onBarBeat(bar, totalBeats - bar * 4);
          const faded: Record<number, number> = {};
          for (const [addrStr, v] of Object.entries(entry.frame())) {
            const a = Number(addrStr);
            // Le fadeIn/fadeOut de l'item dose l'intensité lumineuse, JAMAIS
            // le pan/tilt (un axe fondu vers 0 enverrait la tête au neutre).
            faded[a] = axisChannels.has(a) ? v : Math.round(v * intensity);
          }
          merge(faded);
          activeBankLoopIds.add(item.id);
        }
      }

      // ── EFX ───────────────────────────────────────────────────────────
      if (track.type === 'efx') {
        const effect = effects.find((e) => e.id === item.resourceId);
        if (effect && (effect.fixtureIds || []).length > 0) {
          const targetFixtures = patchedFixtures.filter((f) => effect.fixtureIds.includes(f.id));
          const efxSpread = effect.spread ?? 0;
          for (let efi = 0; efi < targetFixtures.length; efi++) {
            const pf = targetFixtures[efi];
            const tBase = (elapsed / 1000 * (effect.speed || 0.5) * 2) / (Math.PI * 2);
            const tCycles = targetFixtures.length > 1 && efxSpread > 0
              ? tBase + (efi * efxSpread) / targetFixtures.length
              : tBase;
            const { pan: dmxPan, tilt: dmxTilt } = generateEfxPanTilt(
              effect.pattern,
              tCycles,
              effect.width || 1,
              effect.height || 1,
              effect.rotation || 0,
              effect.xOffset || 0,
              effect.yOffset || 0,
            );
            const def = fixtureDefs?.get(pf.fixtureDefId);
            const mode = def?.modes?.[pf.modeIndex];
            if (!mode) continue;
            let panOff = -1, tiltOff = -1, panFineOff = -1, tiltFineOff = -1, dimmerOff = -1;
            const channels = mode.channels || [];
            for (let ci = 0; ci < channels.length; ci++) {
              const ch = channels[ci];
              const type = String(ch.type || '').toLowerCase();
              const name = String(ch.name || '').toLowerCase();
              if (type === 'pan') {
                if (name.includes('fine')) panFineOff = ci;
                else panOff = ci;
              }
              if (type === 'tilt') {
                if (name.includes('fine')) tiltFineOff = ci;
                else tiltOff = ci;
              }
              if (type === 'intensity') dimmerOff = ci;
            }
            if (panOff < 0 && tiltOff < 0) continue;
            const vals: Record<number, number> = {};
            // Le dimmer est écrit avec l'EFX : sans lui, la fixture ne
            // s'allume pas (et, en LTP, il effacerait la valeur de scène).
            if (dimmerOff >= 0) vals[pf.startAddress + dimmerOff] = Math.round(255 * intensity);
            if (panOff >= 0) vals[pf.startAddress + panOff] = dmxPan;
            if (tiltOff >= 0) vals[pf.startAddress + tiltOff] = dmxTilt;
            if (panFineOff >= 0) vals[pf.startAddress + panFineOff] = dmxPan;
            if (tiltFineOff >= 0) vals[pf.startAddress + tiltFineOff] = dmxTilt;
            merge(vals);
          }
        }
      }
    }
  }

  // Purge la mémoire de tenue des items chaser sortis de plage.
  // Copie des clés AVANT itération : une Map.delete pendant l'itération
  // peut invalider l'itérateur dans certains moteurs JS.
  for (const id of [...held.keys()]) {
    if (!activeChaserIds.has(id)) held.delete(id);
  }
  // Purge des moteurs de boucles de banque sortis de plage : leurs canaux
  // disparaissent de la frame → diffShowFrame les met à zéro puis les relâche.
  for (const id of [...bankRt.keys()]) {
    if (!activeBankLoopIds.has(id)) bankRt.delete(id);
  }

  return { merged, activeChaserIds, activeMatrixIds, audioItems, endedAudioItems };
}
