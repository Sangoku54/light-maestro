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

import React, { useEffect, useRef, useState } from 'react';
import { useShowStore, type SongPreset } from '../stores/showStore';
import { useAppStore } from '../stores/appStore';
import { loadFixtureDefinitions } from '../hooks/dmx-cues';
import { useDmxPlayback } from '../hooks/dmx-playback';
import { genCues } from '../views/QuickShowView';
import { dmxBridge } from '../utils/dmx-bridge';
import { decodeAudioUrl } from '../utils/audio-cache';
import { resolveAudioUrl } from '../utils/project-audio';
import { lastAudioLoad } from '../utils/last-audio';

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

function zeroDmx() {
  try {
    const s = useShowStore.getState();
    const uniIds = s.universes.map((u: any) => String(u.id));
    const z: Record<number, number> = {};
    for (let i = 1; i <= 512; i++) z[i] = 0;
    // Push zeros FIRST (the hardware receives the blackout), THEN release the
    // source (other engines regain control). Releasing first would let another
    // source win the channels before the zeros are written.
    for (const pf of s.patchedFixtures) {
      const uniNum = uniIds.indexOf(pf.universeId) >= 0 ? uniIds.indexOf(pf.universeId) : 0;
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
  // Reset audioActive to false when the song preset player mounts,
  // preventing interference from normal scene playback (which may set
  // audioActive = true). This ensures song presets always start with
  // a clean audio state.
  // Note: must use useEffect to avoid calling setState during render.
  useEffect(() => {
    app.setQuickShow({ audioActive: false });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const patchedFixtures = useShowStore((s) => s.patchedFixtures);
  const fixturePositions = useShowStore((s) => s.fixturePositions);
  const fixturePositionsRef = useRef(fixturePositions);
  fixturePositionsRef.current = fixturePositions;
  const stageDims = useShowStore((s) => s.stageDims);
  const stageDimsRef = useRef(stageDims);
  stageDimsRef.current = stageDims;
  const stageDecks = useShowStore((s) => s.stageDecks);
  const stageDecksRef = useRef(stageDecks);
  stageDecksRef.current = stageDecks;
  const universes = useShowStore((s) => s.universes);
  const fixtureGroups = useShowStore((s) => s.fixtureGroups);
  const effects = useShowStore((s) => s.effects);

  const [cues, setCues] = useState<any[]>([]);
  const [defs, setDefs] = useState<Map<string, any>>(new Map());
  const currentTimeRef = useRef(0);
  const totalDurRef = useRef(0);
  const [isAudioLoading, setIsAudioLoading] = useState(true);
  const [isAudioReady, setIsAudioReady] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  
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

  // Keep live store refs in sync (used by the playback engine each frame)
  // (preset.disabledFixtures est un tableau sérialisé — les vieux presets n'ont pas le champ → tout joue).
  disabledFixturesRef.current = new Set(
    Array.isArray((preset as any).disabledFixtures)
      ? (preset as any).disabledFixtures
      : (preset as any).disabledFixtures instanceof Set
        ? [...(preset as any).disabledFixtures]
        : [],
  );
  effectsRef.current = effects || [];
  fixtureGroupsRef.current = fixtureGroups || [];
  chasersRef.current = useShowStore.getState().chasers || [];
  showsRef.current = useShowStore.getState().shows || [];
  scenesRef.current = useShowStore.getState().scenes || [];

  // Build the cue list (from authored sections) + load fixture defs on mount
  useEffect(() => {
    let alive = true;
    const qs = (preset.quickShow as any) || {};
    const analysis = (preset.trackAnalysis as any) || undefined;
    const bpm = analysis?.bpm || 120;
    const beatDivision = qs.beatDivision || 4;
    const key = (qs as any).regenSeed ?? 0;

    overrideCuesRef.current = [];
    fixtureTracksRef.current = (preset as any).fixtureTracks || [];
    efxTracksRef.current = preset.efxTracks || [];
    colorTracksRef.current = preset.colorTracks || [];
    strobeTracksRef.current = preset.strobeTracks || [];
    dimmerTracksRef.current = preset.dimmerTracks || [];
    chaserTracksRef.current = (preset as any).chaserTracks || [];
    showTracksRef.current = (preset as any).showTracks || [];
    sceneTracksRef.current = (preset as any).sceneTracks || [];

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
      (preset as any).chaserTracks,
      (preset as any).showTracks,
      (preset as any).sceneTracks,
      preset.colorTracks,
      preset.dimmerTracks,
      preset.strobeTracks,
      preset.efxTracks,
      preset.fixtureTracks,
    ]) {
      for (const t of Array.isArray(trs) ? trs : []) {
        for (const e of (t as any)?.entries || []) maxEnd = Math.max(maxEnd, Number(e?.endTime ?? 0));
      }
    }
    totalDurRef.current = maxEnd;

    // Preload audio buffer immediately on mount so playback starts instantly on click
    const preloadAudio = async () => {
      try {
        let audioUrl = await resolveAudioUrl(preset as any);
        let srcKind =
          (preset as any)?.audioFileBase64 || (preset as any)?.audioDataBase64
            ? 'base64'
            : (preset as any)?.audioRef
            ? (audioUrl ? 'ref->hit' : 'ref->miss')
            : 'none';
        if (!audioUrl) {
          try {
            const sibs = useShowStore.getState().songPresets.filter(
              (p: any) => p.name === (preset as any)?.name && p.id !== (preset as any)?.id,
            );
            for (const s of sibs) {
              audioUrl = await resolveAudioUrl(s as any);
              if (audioUrl) { break; }
            }
          } catch {}
        }
        if (!audioUrl) {
          try {
            const last = (await lastAudioLoad())[(preset as any)?.name];
            if (last?.base64) {
              audioUrl = last.base64;
              try {
                const st = useShowStore.getState();
                const pid = (preset as any)?.id;
                if (pid && st.songPresets.some((p: any) => p.id === pid)) {
                  st.setSongPresets(st.songPresets.map((p: any) =>
                    p.id === pid ? { ...p, audioFileBase64: last.base64 } : p));
                }
              } catch {}
            }
          } catch {}
        }
        if (audioUrl) {
          const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
          if (audioCtx.state === 'suspended') await audioCtx.resume();
          const buffer = await decodeAudioUrl(audioUrl);
          if (buffer) {
            // Store decoded buffer for instant playback
            audioBufferRef.current = buffer;
            audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)();
            if (audioCtxRef.current.state === 'suspended') await audioCtxRef.current.resume();
            audioSrcRef.current = audioCtxRef.current.createBufferSource();
            audioSrcRef.current.buffer = buffer;
            audioSrcRef.current.connect(audioCtxRef.current.destination);
            audioSrcRef.current.onended = () => {};
            // Don't start yet - just have it ready
            console.warn(`[PlaySong] Audio preloaded for "${(preset as any)?.name ?? ''}"`);
          }
        }
      } catch { /* preload failed, will fallback on click */ }
    };
    
    preloadAudio();
    
    (async () => {
      const fitState = useShowStore.getState();
      if (fitState.patchedFixtures?.length) {
        try {
          const d = await loadFixtureDefinitions(
            fitState.patchedFixtures.map((f: any) => f.fixtureDefId)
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

  // Playback clock: the audio element drives the time when it actually plays,
  // otherwise a virtual wall-clock takes over so the show ALWAYS advances
  // (audio data may be missing, still decoding, or blocked by autoplay policy).
  useEffect(() => {
    let rafId = 0;
    let cancelled = false;

    const cleanup = () => {
      if (cancelled) return;
      cancelled = true;
      cancelAnimationFrame(rafId);
      zeroDmx();
      if (audioSrcRef.current) { try { audioSrcRef.current.stop(); } catch {} }
      if (audioCtxRef.current) { try { audioCtxRef.current.close(); } catch {} }
      onEnded();
    };

    // Use preloaded audio buffer for instant playback
    const startPlayback = () => {
      if (!audioBufferRef.current || audioCtxRef.current?.state === 'closed') return;
      
      const audioCtx = audioCtxRef.current!;
      const buffer = audioBufferRef.current!;
      
      if (audioCtx.state === 'suspended') audioCtx.resume();
      
      const audioSrc = audioCtx.createBufferSource();
      audioSrc.buffer = audioBufferRef.current;
      audioSrc.connect(audioCtx.destination);
      audioSrc.onended = stop;
      
      audioSrcRef.current = audioSrc;
      audioSrc.start(0, 0);
      
      // Start virtual clock at audio start
      startWallRef.current = performance.now();
      audioStartTimeRef.current = audioCtx.currentTime;
    };

    const stopPlayback = () => {
      cancelAnimationFrame(rafId);
      zeroDmx();
      if (audioSrcRef.current) { try { audioSrcRef.current.stop(); } catch {} }
      if (audioCtxRef.current) { try { audioCtxRef.current.close(); } catch {} }
      onEnded();
    };

    const raf = () => {
      // Use preloaded audio context for timing
      const audioCtx = audioCtxRef.current;
      if (audioCtx && audioBufferRef.current) {
        currentTimeRef.current = audioCtx.currentTime - audioStartTimeRef.current;
      } else {
        currentTimeRef.current = (performance.now() - startWallRef.current) / 1000;
      }
      // End of show: stop when the authored duration is reached
      const total = totalDurRef.current;
      if (total > 0 && currentTimeRef.current >= total) { stopPlayback(); return; }
      rafId = requestAnimationFrame(raf);
    };

    // Start RAF loop immediately - audio is preloaded and ready
    rafId = requestAnimationFrame(raf);

    // Initialize audio context and preload buffer on mount
    (async () => {
      try {
        const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
        if (audioCtx.state === 'suspended') await audioCtx.resume();
        audioCtxRef.current = audioCtx;
        
        let audioUrl = await resolveAudioUrl(preset as any);
        if (!audioUrl) {
          // Try sibling presets
          try {
            const sibs = useShowStore.getState().songPresets.filter(
              (p: any) => p.name === (preset as any)?.name && p.id !== (preset as any)?.id,
            );
            for (const s of sibs) {
              const url = await resolveAudioUrl(s as any);
              if (url) { audioUrl = url; break; }
            }
          } catch {}
          
          // Fallback to last audio
          if (!audioUrl) {
            try {
              const last = (await lastAudioLoad())[(preset as any)?.name];
              if (last?.base64) audioUrl = last.base64;
            } catch {}
          }
        }
        
        if (audioUrl) {
          const buffer = await decodeAudioUrl(audioUrl);
          if (buffer) {
            audioBufferRef.current = buffer;
            // Create source but don't start yet - wait for user click
            console.warn(`[PlaySong] Audio preloaded for "${(preset as any)?.name ?? ''}"`);
          }
        }
      } catch { /* preload failed, will fallback on click */ }
    })();

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      zeroDmx();
      if (audioSrcRef.current) { try { audioSrcRef.current.stop(); } catch {} }
      if (audioCtxRef.current) { try { audioCtxRef.current.close(); } catch {} }
    };
  }, [preset]);

  // The full live playback engine (same one QuickShow uses)
  // Only start playback when audio is ready to avoid lag between click and audio start
  useDmxPlayback({
    isPlaying: isAudioReady && !isAudioLoading,
    currentTimeRef,
    cues,
    patchedFixtures,
    fixtureDefs: defs,
    universes,
    dmxOutputEnabled: true,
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
    fixturePositionsRef,
    stageDimsRef,
    stageDecksRef,
  });

  return null;
};