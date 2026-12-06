/**
 * SongPresetPlayer — full live playback of a saved Song Preset for the
 * Virtual Console "Play Preset" widget.
 *
 * Unlike the old discrete-cue snapshot playback, this uses the same
 * `useDmxPlayback` engine as QuickShow's live playback, fed with the preset's
 * authored sections + every track type (fixture / color / strobe / dimmer / EFX)
 * + manual cues. Movement animates continuously (30fps), so the widget plays the
 * preset "intégralement" — including user-added tracks.
 * 
 * Audio is preloaded on mount for instant playback on click.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useShowStore, type SongPreset } from '../stores/showStore';
import { useAppStore } from '../stores/appStore';
import { useRgbMatrixStore } from '../stores/rgbmatrixStore';
import { loadFixtureDefinitions } from '../hooks/dmx-cues';
import { useDmxPlayback } from '../hooks/dmx-playback';
import { genCues } from '../views/QuickShowView';
import { dmxBridge } from '../utils/dmx-bridge';
import { decodeAudioUrl } from '../utils/audio-cache';
import { resolveAudioUrl } from '../utils/project-audio';
import { lastAudioLoad } from '../utils/last-audio';
import { cuesToAutoloopTimelineList, resolveAutoscriptTargetBars } from '../engine/autoscript-bridge';
import type { AutoloopTimeline } from '../engine/autoloop-types';
import { resolveSongPresetRuntime } from '../engine/song-preset-playback';
import { registerAudioPlayback } from '../engine/vc-playback-runtime';
import { importCustomFixtureDefs } from '../utils/custom-fixtures';

/**
 * Resolve the playback clock for one frame.
 *
 * Rule: a playback clock must NEVER depend on a single unguaranteed source
 * (an audio element may be missing, still decoding, or blocked by autoplay
 * policy). When the audio does not actually play, the virtual wall-clock
 * takes over so the show ALWAYS advances.
 */
export function resolvePlaybackTime(
  hasAudio: boolean,
  audioPaused: boolean,
  audioCurrentTime: number,
  startWallMs: number,
  nowMs: number,
): number {
  if (hasAudio && !audioPaused) {
    return audioCurrentTime;
  }
  return (nowMs - startWallMs) / 1000;
}

function zeroDmx(universes?: Array<{ id: string }>) {
  try {
    const s = useShowStore.getState();
    const uniIds = (universes ?? s.universes).map((u: any) => String(u.id));
    const z: Record<number, number> = {};
    for (let i = 1; i <= 512; i++) z[i] = 0;
    // Push zeros FIRST (the hardware receives the blackout), THEN release the
    // source (other engines regain control). Releasing first would let another
    // source win the channels before the zeros are written.
    // Boucle sur les univers, pas sur les fixtures : le blackout reste requis
    // même si le patch vient d'être vidé avant l'arrêt du widget.
    for (let uniNum = 0; uniNum < uniIds.length; uniNum++) {
      try { dmxBridge.write('song-preset', uniNum, z); } catch {}
    }
    dmxBridge.release('song-preset');
  } catch {}
}

export const SongPresetPlayer: React.FC<{
  preset: SongPreset;
  onEnded: () => void;
}> = ({ preset, onEnded }) => {
  const app = useAppStore();
  const dryRunMode = useAppStore((state) => state.dmxDryRun);
  // Reset audioActive to false when the song preset player mounts,
  // preventing interference from normal scene playback (which may set
  // audioActive = true). This ensures song presets always start with
  // a clean audio state.
  // Note: must use useEffect to avoid calling setState during render.
  useEffect(() => {
    app.setQuickShow({ audioActive: false });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const currentPatchedFixtures = useShowStore((s) => s.patchedFixtures);
  const patchedFixtures = (preset.patchedFixtures?.length ?? 0) > 0 ? preset.patchedFixtures! : currentPatchedFixtures;
  const currentFixturePositions = useShowStore((s) => s.fixturePositions);
  const fixturePositions = preset.fixturePositions ?? currentFixturePositions;
  const fixturePositionsRef = useRef(fixturePositions);
  fixturePositionsRef.current = fixturePositions;
  const stageDims = useShowStore((s) => s.stageDims);
  const stageDimsRef = useRef(stageDims);
  stageDimsRef.current = stageDims;
  const stageDecks = useShowStore((s) => s.stageDecks);
  const stageDecksRef = useRef(stageDecks);
  stageDecksRef.current = stageDecks;
  const currentUniverses = useShowStore((s) => s.universes);
  const universes = (preset.universes?.length ?? 0) > 0 ? preset.universes! : currentUniverses;
  const fixtureGroups = useShowStore((s) => s.fixtureGroups);
  const effects = useShowStore((s) => s.effects);

  const [cues, setCues] = useState<any[]>([]);
  const [defs, setDefs] = useState<Map<string, any>>(new Map());
  const currentTimeRef = useRef(0);
  const totalDurRef = useRef(0);
  const [isAudioLoading, setIsAudioLoading] = useState(true);
  const [isAudioReady, setIsAudioReady] = useState(false);
  
  // Preloaded audio refs for instant playback
  const audioBufferRef = useRef<AudioBuffer | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const audioSrcRef = useRef<AudioBufferSourceNode | null>(null);
  const startWallRef = useRef(0);
  const audioStartTimeRef = useRef(0);

  const overrideCuesRef = useRef<any[]>([]);
  // Fixtures décochées dans l'autoscript QuickShow : le widget doit les
  // ignorer exactement comme le playback live (même ref moteur).
  const disabledFixturesRef = useRef<Set<string>>(new Set());
  const fixtureTracksRef = useRef<any[]>([]);
  const efxTracksRef = useRef<any[]>([]);
  const effectsRef = useRef<any[]>([]);
  const fixtureGroupsRef = useRef<any[]>([]);
  const colorTracksRef = useRef<any[]>([]);
  const strobeTracksRef = useRef<any[]>([]);
  const dimmerTracksRef = useRef<any[]>([]);
  const chaserTracksRef = useRef<any[]>([]);
  const showTracksRef = useRef<any[]>([]);
  const sceneTracksRef = useRef<any[]>([]);
  const chasersRef = useRef<any[]>([]);
  const showsRef = useRef<any[]>([]);
  const scenesRef = useRef<any[]>([]);
  const matrixTracksRef = useRef<any[]>([]);
  const blackoutTracksRef = useRef<any[]>([]);
  const matricesRef = useRef<any[]>([]);

  // Keep live store refs in sync (used by the playback engine each frame)
  // (preset.disabledFixtures est un tableau sérialisé — les vieux presets n'ont pas le champ → tout joue).
  disabledFixturesRef.current = new Set(
    Array.isArray((preset as any).disabledFixtures)
      ? (preset as any).disabledFixtures
      : (preset as any).disabledFixtures instanceof Set
        ? [...(preset as any).disabledFixtures]
        : [],
  );
  const runtime = resolveSongPresetRuntime(preset, {
    effects,
    fixtureGroups,
    chasers: useShowStore.getState().chasers,
    shows: useShowStore.getState().shows,
    scenes: useShowStore.getState().scenes,
    matrices: useRgbMatrixStore.getState().matrices,
  });
  fixtureTracksRef.current = runtime.fixtureTracks;
  efxTracksRef.current = runtime.efxTracks;
  colorTracksRef.current = runtime.colorTracks;
  strobeTracksRef.current = runtime.strobeTracks;
  dimmerTracksRef.current = runtime.dimmerTracks;
  chaserTracksRef.current = runtime.chaserTracks;
  showTracksRef.current = runtime.showTracks;
  sceneTracksRef.current = runtime.sceneTracks;
  matrixTracksRef.current = runtime.matrixTracks;
  blackoutTracksRef.current = runtime.blackoutTracks;
  effectsRef.current = runtime.effects;
  fixtureGroupsRef.current = runtime.fixtureGroups;
  chasersRef.current = runtime.chasers;
  showsRef.current = runtime.shows;
  scenesRef.current = runtime.scenes;
  matricesRef.current = runtime.matrices;

  // Build the cue list (from authored sections) + load fixture defs on mount
  useEffect(() => {
    let alive = true;
    const qs = { ...((preset.quickShow as any) || {}), seratoAnalysis: (preset as any).seratoAnalysis };
    const analysis = (preset.trackAnalysis as any) || undefined;
    const bpm = (preset as any).playbackBpm || analysis?.bpm || 120;
    const beatDivision = qs.beatDivision || 4;
    const key = (qs as any).regenSeed ?? 0;

    overrideCuesRef.current = [];

    let cueList: any[] = [];
    try {
      cueList = genCues(preset.sections || [], bpm, beatDivision, qs, preset.manualCues || [], key, analysis);
    } catch (e) {
      console.error('SongPresetPlayer: genCues failed', e);
    }
    console.warn(`[PlaySong] ${cueList.length} cues générés pour "${(preset as any)?.name ?? ''}"`);
    if (alive) setCues(cueList);

    // Total show duration = max(cue ends, all track entry ends, audio length) —
    // used to end playback. Les cues n'ont pas de endTime (juste time), donc
    // sans analysis.duration la fin serait coupée au début du dernier cue.
    let maxEnd = 0;
    for (const c of cueList) maxEnd = Math.max(maxEnd, Number(c?.endTime ?? c?.time ?? 0));
    if (Number.isFinite(analysis?.duration ?? NaN)) {
      maxEnd = Math.max(maxEnd, Number(analysis.duration));
    }
    for (const trs of [
      runtime.chaserTracks,
      runtime.showTracks,
      runtime.sceneTracks,
      runtime.colorTracks,
      runtime.dimmerTracks,
      runtime.strobeTracks,
      runtime.efxTracks,
      runtime.fixtureTracks,
      runtime.matrixTracks,
      runtime.blackoutTracks,
    ]) {
      for (const t of Array.isArray(trs) ? trs : []) {
        for (const e of (t as any)?.entries || []) maxEnd = Math.max(maxEnd, Number(e?.endTime ?? 0));
      }
    }
    totalDurRef.current = maxEnd;

    (async () => {
      if (patchedFixtures.length > 0) {
        try {
          await importCustomFixtureDefs((preset as any).customFixtures);
          const d = await loadFixtureDefinitions(
            patchedFixtures.map((f: any) => f.fixtureDefId)
          );
          if (alive) setDefs(d);
        } catch (e) {
          console.error('SongPresetPlayer: loadFixtureDefinitions failed', e);
        }
      }
    })();

    return () => {
      alive = false;
    };
  }, [preset]);

  // Une seule horloge : elle attend le buffer, démarre l'audio, puis aligne le
  // DMX sur audioCtx.currentTime. Sans audio, l'horloge murale prend le relais.
  useEffect(() => {
    let rafId = 0;
    let cancelled = false;
    let ready = false;
    let hasAudio = false;
    let audioWasRunning = false;
    currentTimeRef.current = 0;
    audioBufferRef.current = null;
    setIsAudioLoading(true);
    setIsAudioReady(false);

    const stop = () => {
      if (cancelled) return;
      cancelled = true;
      cancelAnimationFrame(rafId);
      zeroDmx(universes);
      if (audioSrcRef.current) { try { audioSrcRef.current.stop(); } catch {} }
      if (audioCtxRef.current) { try { audioCtxRef.current.close(); } catch {} }
      onEnded();
    };

    const unregisterAudio = registerAudioPlayback(`song-preset-${(preset as any).id}`, stop);

    const raf = () => {
      if (cancelled) return;
      if (!ready) { rafId = requestAnimationFrame(raf); return; }
      const audioCtx = audioCtxRef.current;
      const audioRunning = hasAudio && audioCtx?.state === 'running';
      if (audioRunning && audioCtx) {
        if (!audioWasRunning) {
          // Reprise : conserve la progression murale au lieu de revenir en arrière.
          audioStartTimeRef.current = audioCtx.currentTime - currentTimeRef.current;
        }
        const audioTime = audioCtx.currentTime - audioStartTimeRef.current;
        startWallRef.current = performance.now() - audioTime * 1000;
        currentTimeRef.current = resolvePlaybackTime(true, false, audioTime, startWallRef.current, performance.now());
      } else {
        currentTimeRef.current = resolvePlaybackTime(hasAudio, true, 0, startWallRef.current, performance.now());
      }
      audioWasRunning = !!audioRunning;
      const total = totalDurRef.current;
      if (total > 0 && currentTimeRef.current >= total) { stop(); return; }
      rafId = requestAnimationFrame(raf);
    };
    rafId = requestAnimationFrame(raf);

    void (async () => {
      try {
        let audioUrl = await resolveAudioUrl(preset as any);
        if (!audioUrl) {
          const siblings = useShowStore.getState().songPresets.filter(
            (p: any) => p.name === (preset as any)?.name && p.id !== (preset as any)?.id,
          );
          for (const sibling of siblings) {
            audioUrl = await resolveAudioUrl(sibling as any);
            if (audioUrl) break;
          }
        }
        if (!audioUrl) {
          const last = (await lastAudioLoad())[(preset as any)?.name];
          if (last?.base64) audioUrl = last.base64;
        }
        if (cancelled) return;

        if (audioUrl) {
          const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
          audioCtxRef.current = audioCtx;
          if (audioCtx.state === 'suspended') await audioCtx.resume();
          const buffer = await decodeAudioUrl(audioUrl);
          if (!buffer) throw new Error('audio decode failed');
          if (cancelled || audioCtx.state === 'closed') return;
          audioBufferRef.current = buffer;
          totalDurRef.current = Math.max(totalDurRef.current, buffer.duration);
          const source = audioCtx.createBufferSource();
          source.buffer = buffer;
          source.connect(audioCtx.destination);
          source.onended = stop;
          audioSrcRef.current = source;
          audioStartTimeRef.current = audioCtx.currentTime;
          startWallRef.current = performance.now();
          source.start(0, 0);
          hasAudio = true;
        } else {
          startWallRef.current = performance.now();
        }
      } catch {
        if (!cancelled) startWallRef.current = performance.now();
      }
      if (!cancelled) {
        ready = true;
        setIsAudioLoading(false);
        setIsAudioReady(true);
      }
    })();

    return () => {
      unregisterAudio();
      cancelled = true;
      cancelAnimationFrame(rafId);
      zeroDmx(universes);
      if (audioSrcRef.current) { try { audioSrcRef.current.stop(); } catch {} }
      if (audioCtxRef.current) { try { audioCtxRef.current.close(); } catch {} }
    };
    // onEnded est stable fonctionnellement ; ne pas redémarrer l'audio sur un rerender parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset]);

  const presetBpm = (preset as any).playbackBpm || (preset.trackAnalysis as any)?.bpm || 120;
  const autoloopTimelines = useMemo<AutoloopTimeline[]>(() => {
    const serialized = (preset as any).autoloopTimelines;
    if (Array.isArray(serialized) && serialized.length > 0) {
      return serialized
        .map((entry: any) => entry?.timeline)
        .filter((timeline: any) => timeline && Array.isArray(timeline.keys));
    }
    if (cues.length === 0 || defs.size === 0 || patchedFixtures.length === 0) return [];
    try {
      const enabled = patchedFixtures.filter((fixture) => !disabledFixturesRef.current.has(fixture.id));
      return cuesToAutoloopTimelineList(
        cues,
        enabled,
        defs,
        universes,
        resolveAutoscriptTargetBars(cues, presetBpm, (preset.trackAnalysis as any)?.duration),
        presetBpm,
        fixturePositions,
      );
    } catch (error) {
      console.warn('[PlaySong] optimized timeline generation failed; using legacy playback', error);
      return [];
    }
  }, [preset, cues, defs, patchedFixtures, universes, presetBpm, fixturePositions]);

  // The full live playback engine (same one QuickShow uses)
  useDmxPlayback({
    isPlaying: isAudioReady && !isAudioLoading,
    currentTimeRef,
    cues,
    patchedFixtures,
    fixtureDefs: defs,
    universes,
    dmxOutputEnabled: true,
    dryRunMode,
    arbiterSource: 'song-preset',
    disabledFixturesRef,
    overrideCuesRef,
    fixtureTracksRef,
    efxTracksRef,
    effectsRef,
    fixtureGroupsRef,
    colorTracksRef,
    strobeTracksRef,
    dimmerTracksRef,
    chaserTracksRef,
    chasersRef,
    showTracksRef,
    showsRef,
    sceneTracksRef,
    scenesRef,
    matrixTracksRef,
    matricesRef,
    blackoutTracksRef,
    fixturePositionsRef,
    stageDimsRef,
    stageDecksRef,
    autoloopTimelines,
    autoloopBpm: presetBpm,
  });

  return null;
};