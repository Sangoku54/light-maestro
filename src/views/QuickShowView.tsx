
import React, { useCallback, useState, useEffect, useRef, useMemo } from 'react';
import { clampRect } from '../components/clampedpopup';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n';
import { Save, FolderOpen, Download, RefreshCw, Undo2, Redo2, Trash2, Zap, ZapOff, Pencil, Plus, Palette, Sun, Layers, Upload, Music, Crosshair, Snowflake, Sparkles, Play, Pause, Square, SkipBack, SkipForward, Wrench, Library as LibraryIcon } from 'lucide-react';
import { useAppStore, type CustomPalette, type ColorPreset } from '../stores/appStore';
import { useShowStore, type PatchedFixture, type SongPreset, type View3DState } from '../stores/showStore';
import { useRgbMatrixStore } from '../stores/rgbmatrixStore';
import { collectActiveMatrixIds, renderMatrixFrame, syncMatrixEnabled, restoreMatrixEnabled } from '../hooks/rgb-matrix-playback';
import { useClockStore } from '../stores/clockStore';
import { RichTooltip } from '../components/RichTooltip';
import { ColorPickerModal } from '../components/ColorPickerModal';
import { AudioFileUpload, useAudioFileLoader } from '../hooks/useAudioFileLoader';
import { TrackAnalysis, TrackSection, SECTION_COLORS, keyToPalette, SectionAnalysis, AtmosphereType } from '../hooks/audio-analysis';
import type { GenreProfile } from '../hooks/audio-analysis';
import { computeFixtureTrackOverrides, computeEfxOverrides, createFixtureTrack, type FixtureTrack, type MovementBlock } from '../hooks/fixture-tracks';
import { loadFixtureDefinitions, clearFixtureDefCache, type DmxCue, type DmxFixtureDefinition, SECTION_MIN_INTENSITY } from '../hooks/dmx-cues';
import { findIncompatibleFixtures } from '../hooks/rgb-matrix-playback';
import { useDmxPlayback, computeDmxForCue, computeColorTrackColors, type ColorTrackRef, type DimmerTrackRef, computeDimmerTrackOverrides, computeStrobeTrackOverrides, computeChaserTrackOverrides, type ChaserTrackRef, computeSceneTrackOverrides, computeShowTrackOverrides } from '../hooks/dmx-playback';
import { analyzeChannels } from '../engine/fixture-analyzer';
import { applyEfxPanTiltOverrides, collectEfxPanTiltOffsets } from '../engine/efx-dmx';
import { dmxBridge } from '../utils/dmx-bridge';
import { halfDegToDmxOffset, SPATIAL_BY_SECTION } from '../engine/dmx-movement';
import { setSectionChain } from '../engine/autoscript-loops';
import { buildSectionEnvelope, setSectionEnvelopes, median, type SectionEnvelope } from '../engine/autoscript-envelopes';
import { intensityBand } from '../engine/dmx-color';
import { normalizeRoster, type MusicianRoster } from '../utils/musicians';
import { collectCustomFixtureDefs, importCustomFixtureDefs } from '../utils/custom-fixtures';
import { pickAudioUrl, audioBufferToWavDataUrl } from '../utils/audio-cache';
import { resolveAudioUrlWithFallback, resolveProjectAudio } from '../utils/project-audio';
import { mapAllInOneToSections, parseAllInOneJson } from '../utils/allinone-import';
import { appendTimedEntry } from '../utils/timeline-entry';
import { formatTimeInput, parseTimeInput } from '../utils/time-input';
import { sceneEntryDurationSeconds } from '../utils/show-items';
import { upsertNamedPreset } from '../utils/named-presets';
import { lastAudioLoad, lastAudioRemember } from '../utils/last-audio';
import { cuesToAutoloopTimelineList, quickShowToAutoloopTimelineList, resolveAutoscriptTargetBars } from '../engine/autoscript-bridge';
import type { AutoloopTimeline } from '../engine/autoloop-types';
import { AUTOSCRIPT_TIMELINE_VERSION, deserializeSongPresetRuntime, SONG_PRESET_SCHEMA_VERSION, serializeSongPresetRuntime } from '../engine/song-preset-playback';
import { useAutoscriptTimelines } from '../hooks/use-autoscript-timelines';
import { detectPhraseGrid, phraseAtTime, isNearPhraseBoundary } from '../engine/phrase-grid';
import { getSeratoAnalysis, loadSeratoAnalysis, seratoToAutoscript, type SeratoAnalysis } from '../engine/serato-bridge';
import { MasterClockBar } from '../components/MasterClockBar';
import type { StageScene } from '../stores/showStore';
import { AutoLoopsPanel } from './AutoLoopsPanel';
import { AiShowPanel } from '../components/AiShowPanel';
import { extractOnsetTimes, type AiContext, type AiPlanResult, type AiPlanEntry } from '../utils/ai-show-builder';
import { QuickResourceLibrary, type QuickLibraryKind } from '../components/QuickResourceLibrary';
import { THEME_PACKS } from '../engine/autoloop-themes';
import { Stage3D } from './Stage3D';
import TrackTimeline from './TrackTimeline';
import type { EfxTrack, EfxTrackEntry, ColorTrack, ColorTrackEntry, StrobeTrack, StrobeTrackEntry, DimmerTrack, DimmerTrackEntry, ChaserTrack, ChaserTrackEntry, ShowTrack, ShowTrackEntry, SceneTrack, SceneTrackEntry, MatrixTrack, MatrixTrackEntry, BlackoutTrack, BlackoutTrackEntry } from './TrackTimeline';

type EnrichedCue = DmxCue;

/**
 * Lecture d'un champ de temps des modales d'édition de blocs.
 * Le champ affiche « M:SS.D » (MÊME format que la timeline — cf. formatTimeInput)
 * mais accepte aussi les secondes brutes (« 83.4 », virgule française comprise).
 * Saisie invalide → valeur PRÉCÉDENTE (jamais de NaN écrit dans le show).
 */
const readTimeInput = (id: string, fallback: number): number => {
  const el = document.getElementById(id) as HTMLInputElement | null;
  if (!el) return fallback;
  const v = parseTimeInput(el.value);
  return v === null ? fallback : v;
};

/**
 * Score d'un palier d'intensité (0..1).
 *
 * Utilisé pour (a) le fondu de frontière historique et (b) le niveau
 * nominal de l'enveloppe CONTINUE du dimmer : on prend la médiane des
 * paliers de la section, pas le dernier palier rencontré (sinon le dimmer
 * repartirait de zéro à chaque frontière de section).
 */
const INTENSITY_SCORE: Record<string, number> = { 'very-low': 0.1, low: 0.25, medium: 0.5, high: 0.8, 'very-high': 0.95 };

/** Inverse de INTENSITY_SCORE : un score → un palier d'intensité. */
const scoreToIntensity = (s: number): string =>
  s >= 0.875 ? 'very-high' : s >= 0.65 ? 'high' : s >= 0.375 ? 'medium' : s >= 0.175 ? 'low' : 'very-low';

/**
 * Rythme de resélection du pattern de mouvement, en BEATS.
 *
 * Avant : toutes les 4 CUES. Or la densité des cues varie fortement
 * (drop = 2,2 → une cue toutes les 0,23 s à 120 BPM) → le pattern
 * changeait toutes les 0,9 s : la tête repartait de zéro à chaque
 * changement, d'où les mouvements « pourris ».
 * Maintenant : un changement tous les 8 beats (2 mesures) → un nouveau
 * mouvement qui tombe sur une frontière musicale.
 */
const RESEED_BEATS: Record<string, number> = { drop: 8, chorus: 8, build: 8 };

/* ─── PromptModal ─────────────────────────────────────────
 * Electron 21+ no longer supports window.prompt(). This inline
 * modal replaces it for the few places that ask for a name.
 */
const PromptModal: React.FC<{
  title: string;
  initial?: string;
  placeholder?: string;
  onCancel: () => void;
  onOk: (value: string) => void;
}> = ({ title, initial = '', placeholder = '', onCancel, onOk }) => {
  const { t } = useTranslation();
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  const submit = () => { if (value.trim()) onOk(value.trim()); };
  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={onCancel}
      onKeyDown={(e) => { if (e.key === 'Escape') onCancel(); }}
    >
      <div
        className="bg-[#12121a] border border-gray-700 rounded-xl shadow-2xl w-[320px] max-w-[95vw] p-4"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="text-sm font-semibold text-gray-200 mb-3">{title}</p>
        <input
          ref={ref}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
          placeholder={placeholder}
          className="w-full px-2 py-1.5 bg-gray-800/50 border border-gray-700 rounded text-xs text-gray-200 outline-none focus:border-purple-500/60"
        />
        <div className="flex justify-end gap-2 mt-4">
          <button
            onClick={onCancel}
            className="px-3 py-1 rounded text-xs text-gray-400 hover:bg-gray-800/60 transition-colors"
          >
            {t('common.cancel')}
          </button>
          <button
            onClick={submit}
            className="px-3 py-1 rounded text-xs font-medium bg-purple-600/40 text-purple-200 hover:bg-purple-600/60 border border-purple-500/40 transition-colors"
          >
            {t('quickshow.ok')}
          </button>
        </div>
      </div>
    </div>
  );
};

/* ─── Helpers ──────────────────────────────────────────── */

/**
 * Registre du « dernier bon audio » par nom de preset, persistant (IPC,
 * userData/last-audio.json — évite la quota de localStorage pour ~78 Mo de
 * base64). Permet :
 *  - à un ré-export depuis une session fraîche de réutiliser le dernier audio
 *    connu (sinon l'export écrirait un .lmpreset SANS son et écraserait le bon) ;
 *  - au chargement d'un .lmpreset devenu sans son de restaurer l'audio depuis
 *    cette cache.
 */


/** Extrait le base64 audio d'une entrée de preset (format enveloppe ou plat). */
function presetAudioOf(p: { data?: any } | undefined): string {
  if (!p) return '';
  const d = (p as any).data?.audioDataBase64 || (p as any).audioFileBase64 || '';
  return typeof d === 'string' ? d : '';
}

function audioConfirmNoAudio(name: string): boolean {
  // eslint-disable-next-line no-restricted-globals
  return window.confirm(i18n.t('quickshow.noAudioConfirm', { name }));
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  // Couleur invalide ou trop courte : retourner du blanc plutôt que NaN.
  if (h.length < 6) return [255, 255, 255];
  const r = parseInt(h.substring(0, 2), 16);
  const g = parseInt(h.substring(2, 4), 16);
  const b = parseInt(h.substring(4, 6), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return [255, 255, 255];
  return [r, g, b];
}

/* ─── Preset DMX cue baking (widget "Play Preset" snapshot) ───
 * Bakes ALL timeline track types (fixture / color / strobe / dimmer / efx)
 * into a static cue snapshot, so the Virtual Console widget plays the preset
 * exactly as authored in QuickShow (including user-added tracks).
 */
function buildPresetDmxCues(
  currentCues: any[],
  pf: any[],
  uni: any[],
  fDefs: Map<string, any>,
  tierMultipliers: { primary: number; secondary: number; tertiary: number },
  fixtureTracksRef: React.MutableRefObject<FixtureTrack[]>,
  colorTracksRef: React.MutableRefObject<ColorTrack[]>,
  strobeTracksRef: React.MutableRefObject<StrobeTrack[]>,
  dimmerTracksRef: React.MutableRefObject<DimmerTrackRef[]>,
  efxTracksRef: React.MutableRefObject<EfxTrack[]>,
  effectsRef: React.MutableRefObject<any[]>,
  fixtureGroupsRef: React.MutableRefObject<{ id: string; fixtureIds: string[] }[]>,
  chaserTracksRef: React.MutableRefObject<ChaserTrackRef[]>,
  chasersRef: React.MutableRefObject<any[]>,
  scenesRef: React.MutableRefObject<any[]>,
  showTracksRef: React.MutableRefObject<any[]>,
  showsRef: React.MutableRefObject<any[]>,
  sceneTracksRef: React.MutableRefObject<any[]>,
  matricesRef?: React.MutableRefObject<any[]>,
): DmxCue[] {
  const out: DmxCue[] = [];
  if (!(currentCues.length > 0 && pf.length > 0 && fDefs.size > 0)) return out;
  const uniIds = uni.map((u: any) => String(u.id));
  const fg = fixtureGroupsRef.current as any;

  // Precompute pan/tilt channel offsets per fixture (only needed for EFX tracks)
  const hasEfx = efxTracksRef.current.length > 0;
  const fxOffsets = hasEfx ? collectEfxPanTiltOffsets(pf, fDefs, uniIds) : null;

  for (const cue of currentCues) {
    try {
      const overrides = computeFixtureTrackOverrides(fixtureTracksRef.current, cue.time, pf, fg);
      const ctc = computeColorTrackColors(colorTracksRef.current as any, cue.time, pf, fg);
      const sto = computeStrobeTrackOverrides(strobeTracksRef.current as any, cue.time, pf, fg);
      const dto = computeDimmerTrackOverrides(dimmerTracksRef.current as any, cue.time, pf, fg);
      const cho = computeChaserTrackOverrides(chaserTracksRef.current as any, chasersRef.current as any, scenesRef.current as any, cue.time, pf, fg);
      // Show + Scene takeovers baked into the snapshot too, with the same priority
      // as the live engine on shared fixtures: chaser < show < scene. Merge is
      // channel-level so unrelated chaser/show channels survive the takeover.
      const mergeCtl = (src: Map<string, Record<number, number>>) => {
        for (const [fid, cmap] of src.entries()) {
          const existing = cho.get(fid);
          if (!existing) { cho.set(fid, cmap); continue; }
          const out: Record<number, number> = { ...existing };
          for (const [a, v] of Object.entries(cmap)) out[Number(a)] = v;
          cho.set(fid, out);
        }
      };
      const showCtl = computeShowTrackOverrides(showTracksRef.current as any, showsRef.current as any, scenesRef.current as any, chasersRef.current as any, cue.time, pf, fg, { effects: effectsRef.current, fixtureDefs: fDefs, matrices: matricesRef?.current });
      mergeCtl(showCtl);
      const sceneCtl = computeSceneTrackOverrides(sceneTracksRef.current as any, scenesRef.current as any, cue.time, pf, fg);
      mergeCtl(sceneCtl);
      const efxPt = hasEfx
        ? computeEfxOverrides(efxTracksRef.current as any, cue.time, effectsRef.current, pf, fg)
        : null;
      const computed = computeDmxForCue(cue, pf, fDefs, uni as any, tierMultipliers, overrides, ctc, sto, dto, undefined, undefined, cho);
      for (const c of computed) {
        // Apply EFX track pan/tilt overrides (not handled by computeDmxForCue)
        const channelValues = efxPt && efxPt.size > 0 && fxOffsets
          ? applyEfxPanTiltOverrides(c.channelValues, c.universe, pf, fxOffsets, efxPt)
          : { ...c.channelValues };
        out.push({ time: cue.time, section: cue.section, universe: c.universe, channelValues, fixtureNames: [], fixtureCount: 0, effect: cue.effect, colors: cue.colors || [] });
      }
    } catch { /* skip individual cue errors */ }
  }
  return out;
}

function mulberry32(a: number): () => number {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return h;
}

function rotateHue(hex: string, degree: number): string {
  const [r, g, b] = hexToRgb(hex);
  const hsl = (r2: number, g2: number, b2: number): [number, number, number] => {
    const max = Math.max(r2, g2, b2), min = Math.min(r2, g2, b2);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l / 255];
    const d = max - min;
    const s = l > 127.5 ? d / (510 - max - min) : d / (max + min);
    let h2 = 0;
    if (max === r2) h2 = ((g2 - b2) / d + (g2 < b2 ? 6 : 0)) * 60;
    else if (max === g2) h2 = ((b2 - r2) / d + 2) * 60;
    else h2 = ((r2 - g2) / d + 4) * 60;
    return [h2, s, l / 255];
  };
  const [h, s, l] = hsl(r, g, b);
  const newH = (h + degree + 360) % 360;
  const toRgb = (h2: number, s2: number, l2: number): [number, number, number] => {
    const c = (1 - Math.abs(2 * l2 - 1)) * s2;
    const x = c * (1 - Math.abs(((h2 / 60) % 2) - 1));
    const m = l2 - c / 2;
    let r3 = 0, g3 = 0, b3 = 0;
    if (h2 < 60) { r3 = c; g3 = x; b3 = 0; }
    else if (h2 < 120) { r3 = x; g3 = c; b3 = 0; }
    else if (h2 < 180) { r3 = 0; g3 = c; b3 = x; }
    else if (h2 < 240) { r3 = 0; g3 = x; b3 = c; }
    else if (h2 < 300) { r3 = x; g3 = 0; b3 = c; }
    else { r3 = c; g3 = 0; b3 = x; }
    return [Math.round((r3 + m) * 255), Math.round((g3 + m) * 255), Math.round((b3 + m) * 255)];
  };
  const [nr, ng, nb] = toRgb(newH, s, l);
  return '#' + [nr, ng, nb].map(v => v.toString(16).padStart(2, '0')).join('');
}

function complementaryPair(hex: string): [string, string] {
  return [hex, rotateHue(hex, 180)];
}

function resolvePaletteColors(paletteName: string, cfg?: any): string[] {
  // Schéma 'user' : palette personnalisée stockée dans cfg.userPreset.
  if (paletteName === 'user' && Array.isArray(cfg?.userPreset) && cfg.userPreset.length > 0) {
    return cfg.userPreset;
  }
  const autoKey = cfg?.detectedKey;
  const autoPal = autoKey ? keyToPalette[autoKey] : undefined;
  const pal = paletteName === 'auto' ? (autoPal || 'party') : paletteName;

  const palettes: Record<string, string[]> = {
    ballad: ['#ffb3ba', '#ffdfba', '#ffffba', '#baffc9', '#bae1ff', '#e8baff'],
    dance: ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff', '#ff00ff'],
    disco: ['#ff0a54', '#ff7096', '#ffd60a', '#5cf64a', '#00b4d8', '#7209b7'],
    techno: ['#00ff88', '#00c8ff', '#6400ff', '#ff0064', '#00e5ff', '#cc00ff'],
    rock: ['#ef4444', '#f97316', '#eab308', '#22c55e', '#3b82f6', '#8b5cf6'],
    rnb: ['#ff6b6b', '#ffd93d', '#6bcb77', '#4d96ff', '#c084fc', '#ff99cc'],
    reggaeton: ['#facc15', '#ef4444', '#22c55e', '#3b82f6', '#a855f7', '#f97316'],
    latino: ['#f59e0b', '#ef4444', '#22c55e', '#3b82f6', '#ec4899', '#facc15'],
    electro: ['#00ffff', '#ff00ff', '#ffff00', '#ff8800', '#00ff88', '#cc00ff'],
    house: ['#ff0064', '#ffc800', '#00c8ff', '#00ff88', '#a855f7', '#ff4500'],
    dubstep: ['#00ffaa', '#8b00ff', '#ff0044', '#00d4ff', '#ff8800', '#ccff00'],
    hiphop: ['#ff6600', '#ffcc00', '#ff0064', '#00c8ff', '#6400ff', '#ff0088'],
    funk: ['#ff0064', '#ffc800', '#00ff88', '#ff6600', '#6400ff', '#ffcc00'],
    warm: ['#ffb347', '#ff7f50', '#ff6347', '#ffd700', '#ff8c00', '#dc143c'],
    cool: ['#00bfff', '#1e90ff', '#7b68ee', '#00ced1', '#3cb371', '#4682b4'],
    party: ['#ff0064', '#ffc800', '#00c8ff', '#00ff88', '#6400ff', '#ff4500'],
    monochrome: ['#ffffff', '#e5e5e5', '#cccccc', '#999999', '#666666', '#333333'],
    neon: ['#ff0064', '#00ffcc', '#cc00ff', '#ffff00', '#00ff88', '#ff6600'],
    pastel: ['#ffb3ba', '#ffdfba', '#ffffba', '#baffc9', '#bae1ff', '#e8baff'],
  };

  return palettes[pal] || palettes['dance'];
}

function getSectionProfile(section: string, cfg: any): {
  intensity: string;
  colors: string[];
  color: string;
  strobe: boolean;
  movement: string;
  colorTemp: 'warm' | 'neutral' | 'cool';
  strobeProbability: number;
  dimmerPulseOnBeat: boolean;
} {
  const pal = resolvePaletteColors(cfg.colorScheme || 'auto', cfg);
  const baseIntensity: Record<string, string> = {
    intro: 'low', verse: 'medium', chorus: 'high', bridge: 'low', drop: 'very-high', outro: 'low', build: 'medium',
  };
  const baseStrobe: Record<string, boolean> = {
    intro: false, verse: false, chorus: true, bridge: false, drop: true, outro: false, build: false,
  };
  const baseMovement: Record<string, string> = {
    intro: 'static', verse: 'sweep', chorus: 'circle', bridge: 'figure8', drop: 'bounce', outro: 'sweep', build: 'spiral',
  };
  const baseColorTemp: Record<string, string> = {
    intro: 'cool', verse: 'neutral', chorus: 'warm', bridge: 'cool', drop: 'warm', outro: 'cool', build: 'neutral',
  };
  const sectionColors = cfg.customPalette?.[section] && cfg.customPalette[section].length > 0
    ? cfg.customPalette[section]
    : pal;
  const movementMap: Record<string, string> = { smooth: 'wave', sharp: 'zigzag', dynamic: 'sweep' };
  return {
    intensity: cfg.intensity !== 'dynamic' ? cfg.intensity : (cfg.sectionAware ? (baseIntensity[section] || 'medium') : cfg.intensity || 'dynamic'),
    colors: sectionColors,
    color: sectionColors[0] || '#ff0064',
    strobe: cfg.sectionAware ? (baseStrobe[section] || false) : false,
    movement: cfg.movement !== 'dynamic' ? (movementMap[cfg.movement] || cfg.movement) : (cfg.sectionAware ? (baseMovement[section] || 'sweep') : 'sweep'),
    colorTemp: (baseColorTemp[section] || 'neutral') as 'warm' | 'neutral' | 'cool',
    strobeProbability: baseStrobe[section] ? 0.8 : 0.2,
    dimmerPulseOnBeat: section === 'drop' || section === 'chorus',
  };
}

function getBeatInterval(bpm: number, beatDivision: number): number {
  return (60 / bpm) * (4 / beatDivision);
}

function generateEffects(
  section: string,
  time: number,
  bpm: number,
  beatDivision: number,
  cfg: any,
): any[] {
  const profile = getSectionProfile(section, cfg);
  const interval = getBeatInterval(bpm, beatDivision);
  const effects: any[] = [];
  if (profile.strobe) {
    effects.push({ time, type: 'strobe', speed: bpm * 2 });
  }
  if (profile.dimmerPulseOnBeat) {
    effects.push({ time, type: 'dimmer-pulse', bpm, interval });
  }
  return effects;
}

function applySectionChange(
  sections: TrackSection[],
  startTime: number,
  endTime: number,
  newType: TrackSection['type'],
): TrackSection[] {
  const sorted = [...sections].sort((a, b) => a.startTime - b.startTime);
  const newSections: TrackSection[] = [];
  for (const s of sorted) {
    if (s.endTime <= startTime || s.startTime >= endTime) {
      newSections.push({ ...s });
      continue;
    }
    if (s.startTime < startTime) {
      newSections.push({ ...s, endTime: startTime });
    }
    newSections.push({
      type: newType,
      startTime: Math.max(s.startTime, startTime),
      endTime: Math.min(s.endTime, endTime),
      energy: s.energy,
      color: SECTION_COLORS[newType] || '#4b5563',
    });
    if (s.endTime > endTime) {
      newSections.push({ ...s, startTime: endTime });
    }
  }
  return newSections.sort((a, b) => a.startTime - b.startTime);
}

/** Merge adjacent sections of the same type into one continuous section */
function mergeAdjacentSections(sections: TrackSection[]): TrackSection[] {
  if (sections.length <= 1) return sections;
  const sorted = [...sections].sort((a, b) => a.startTime - b.startTime);
  const merged: TrackSection[] = [];
  for (const s of sorted) {
    const last = merged[merged.length - 1];
    if (last && last.type === s.type && last.endTime >= s.startTime - 0.01) {
      // Extend the last section instead of pushing a new one
      last.endTime = Math.max(last.endTime, s.endTime);
    } else {
      merged.push({ ...s });
    }
  }
  return merged;
}

function expandEntityToCues(
  entityType: string,
  entityId: string,
  startTime: number,
  endTime: number,
  sections: TrackSection[],
  bpm: number,
  beatDivision: number,
  cfg: any,
  scenes: any[],
  chasers: any[],
  cueLists: any[],
  effects: any[],
): any[] {
  const cues: any[] = [];
  const dur = endTime - startTime;
  const interval = getBeatInterval(bpm, beatDivision);

  if (entityType === 'scene') {
    const scene = scenes.find((s: any) => s.id === entityId);
    if (scene) {
      for (let t = startTime; t < endTime; t += interval) {
        cues.push({
          time: t,
          section: 'scene',
          effect: scene.name,
          intensity: 'high',
          colors: ['#ffffff'],
          color: '#ffffff',
          strobe: false,
          entityId,
          entityType: 'scene',
        });
      }
    }
  } else if (entityType === 'chaser') {
    const chaser = chasers.find((c: any) => c.id === entityId);
    if (chaser && chaser.steps.length > 0) {
      const stepDur = dur / chaser.steps.length;
      chaser.steps.forEach((step: any, i: number) => {
        cues.push({
          time: startTime + i * stepDur,
          section: 'chaser',
          effect: `${chaser.name}/${step.sceneId}`,
          intensity: 'high',
          colors: ['#ff0064'],
          color: '#ff0064',
          strobe: true,
          entityId,
          entityType: 'chaser',
        });
      });
    }
  } else if (entityType === 'cuelist') {
    const cl = cueLists.find((c: any) => c.id === entityId);
    if (cl && cl.cues.length > 0) {
      const cueDur = dur / cl.cues.length;
      cl.cues.forEach((cue: any, i: number) => {
        cues.push({
          time: startTime + i * cueDur,
          section: 'cuelist',
          effect: `${cl.name} #${i + 1}`,
          intensity: 'high',
          colors: ['#ff0064'],
          color: '#ff0064',
          strobe: false,
          entityId,
          entityType: 'cuelist',
        });
      });
    }
  } else if (entityType === 'efx') {
    const efx = effects.find((e: any) => e.id === entityId);
    if (efx) {
      const numCues = Math.max(1, Math.floor(dur / interval));
      for (let i = 0; i < numCues; i++) {
        cues.push({
          time: startTime + i * interval,
          section: 'efx',
          effect: efx.name,
          intensity: 'high',
          colors: ['#00c8ff'],
          color: '#00c8ff',
          strobe: false,
          entityId,
          entityType: 'efx',
        });
      }
    }
  }


  return cues;
}

export function genCues(
  sections: TrackSection[],
  bpm: number,
  beatDivision: number,
  cfg: any,
  manualCues: DmxCue[],
  regenSeed?: number | string,
  analysis?: TrackAnalysis | null,
  scenes?: Array<{ id: string; name: string; channels: Record<number, number> }>,
  audioFile?: { file?: File; path?: string },
): any[] {
  const cues: any[] = [];
  const interval = getBeatInterval(bpm, beatDivision);
  const genre = cfg.musicStyle || 'dance';
  const basePal = resolvePaletteColors(cfg.colorScheme || 'auto', cfg);
  const audioReactive = cfg.audioReactive !== false && !!analysis;

  // ── Audio feature helpers ──
  const getFrameIdx = (time: number): number => {
    if (!analysis?.duration) return -1;
    const curveLen = analysis.rmsCurve?.length || 100;
    return Math.min(curveLen - 1, Math.max(0, Math.floor((time / analysis.duration) * curveLen)));
  };
  const getFeature = (time: number) => {
    const fi = getFrameIdx(time);
    if (fi < 0) return null;
    return {
      rms: analysis!.rmsCurve?.[fi] ?? 0.5,
      centroid: analysis!.spectralCentroidCurve?.[fi] ?? 0.5,
      onset: analysis!.onsetCurve?.[fi] ?? 0,
      energy: analysis!.energyCurve?.[fi] ?? 0.5,
      bass: analysis!.lowCurve?.[fi] ?? 0.3,
      mid: analysis!.midCurve?.[fi] ?? 0.3,
      high: analysis!.highCurve?.[fi] ?? 0.3,
    };
  };
  const isDownbeat = (time: number): boolean => {
    if (!analysis?.downbeats) return false;
    for (const db of analysis.downbeats) { if (Math.abs(db - time) < 0.06) return true; }
    return false;
  };
  const getBeatIndex = (time: number): number => {
    if (!analysis?.beats) return -1;
    for (let i = 0; i < analysis.beats.length; i++) {
      if (Math.abs(analysis.beats[i] - time) < 0.06) return i;
    }
    return -1;
  };

  if (audioReactive) {
    // ═══════════════════════════════════════════════════════
    // AUDIO-REACTIVE ENGINE v2
    // ═══════════════════════════════════════════════════════
    const seedSrc = sections.map(s => s.type + s.startTime).join('') + (regenSeed ?? '');
    const rng = mulberry32(hash(seedSrc));
    let prevColor = basePal[0];
    let prevIntensity = 'medium';
    let cueGlobalIdx = 0; // across all sections, guarantees palette[3] (green) is reached
    // ── Transitions de section : fondu d'intensité sur les 2 premiers beats ──
    // À un changement de section, le dimmer démarre à l'intensité de la section
    // précédente et rejoint progressivement la cible (fini les snaps aux frontières).
    let prevSectionIntensity: number | null = null;
    let lastSectionType = '';

    // ── Phrase Grid : détection de structure musicale (8/16/32 bars) ──
    // Aligner les cues sur les limites de phrases plutôt que sur une grille
    // régulière (effet "pro DJ" plutôt que "métronome").
    const phraseGrid = cfg.phraseAware !== false ? detectPhraseGrid(analysis) : null;
    const usePhraseGrid = phraseGrid && phraseGrid.phrases.length > 0;

    // ── Serato Bridge : utilisation de l'analyse Serato DJ Pro ──
    // Si un fichier .analysis Serato existe pour l'audio, l'utiliser pour
    // enrichir la génération de cues (beatgrid, BPM, sections).
    let seratoAnalysis: SeratoAnalysis | null = (cfg as any)?.seratoAnalysis ?? null;
    let useSerato = !!seratoAnalysis;
    if (!useSerato && audioReactive && audioFile && audioFile.file) {
      const seratoAnalysisResult = getSeratoAnalysis(audioFile.file.path);
      if (seratoAnalysisResult) {
        seratoAnalysis = seratoAnalysisResult;
        useSerato = true;
      }
    }
    // Convertir l'analyse Serato en sections compatibles genCues
    const seratoSections = useSerato ? seratoToAutoscript(seratoAnalysis!) : [];

    // ── Genre + atmosphere extraction for movement selection ──
    // cfg.musicStyle explicitly overrides detected genre
    let detectedGenre = 'dance', detectedAtmosphere = '';
    try {
      const g = analysis ? JSON.parse(analysis.genre || '{}') : {};
      detectedGenre = cfg.musicStyle || g.genre || genre;
      detectedAtmosphere = analysis?.atmosphere || '';
    } catch { detectedGenre = genre; }

    // ── Movement pattern selector: audio-driven, genre-aware ──
    const selectMovementPattern = (secType: string, featRms: number, featCentroid: number, featBass: number, isBeatStrong: boolean, isDropAnticipation: boolean, cueIdx: number): string => {
      // Pool of patterns per section type
      const pools: Record<string, string[]> = {
        intro:  ['static', 'panOnly', 'tiltOnly', 'wave'],
        verse:  ['sweep', 'wave', 'figure8', 'randomWalk', 'tiltOnly'],
        chorus: ['circle', 'diamond', 'spiral', 'sweep', 'figure8'],
        bridge: ['static', 'figure8', 'wave', 'randomWalk'],
        drop:   ['bounce', 'heartbeat', 'zigzag', 'diamond', 'circle'],
        outro:  ['sweep', 'wave', 'randomWalk', 'panOnly'],
        build:  ['sweep', 'figure8', 'spiral', 'circle', 'pulse'],
      };
      let pool = pools[secType] || ['sweep', 'circle', 'wave'];

      // Genre bias: add/remove patterns based on genre character
      switch (detectedGenre) {
        case 'techno':    pool = [...pool, 'circle', 'spiral']; pool = pool.filter(p => p !== 'randomWalk'); break;
        case 'house':     pool = [...pool, 'circle', 'wave']; break;
        case 'dubstep':   pool = [...pool, 'heartbeat', 'zigzag']; pool = pool.filter(p => p !== 'static' && p !== 'panOnly'); break;
        case 'drum_and_bass': pool = [...pool, 'zigzag', 'bounce']; pool = pool.filter(p => p !== 'static'); break;
        case 'hiphop':    pool = [...pool, 'static', 'panOnly']; pool = pool.filter(p => p !== 'circle' && p !== 'spiral'); break;
        case 'rock':      pool = [...pool, 'zigzag', 'randomWalk']; break;
        case 'metal':     pool = [...pool, 'zigzag', 'diamond', 'heartbeat']; pool = pool.filter(p => p !== 'static' && p !== 'wave'); break;
        case 'ballad':    pool = [...pool, 'static', 'panOnly']; pool = pool.filter(p => p !== 'zigzag' && p !== 'bounce'); break;
        case 'funk':      pool = [...pool, 'figure8', 'wave']; break;
        case 'disco':     pool = [...pool, 'circle', 'diamond']; break;
        case 'rnb':       pool = [...pool, 'wave', 'tiltOnly']; break;
        case 'electro':   pool = [...pool, 'diamond', 'spiral']; break;
        case 'jazz':      pool = [...pool, 'randomWalk', 'static']; pool = pool.filter(p => p !== 'zigzag' && p !== 'bounce'); break;
        case 'reggaeton': pool = [...pool, 'bounce', 'heartbeat']; break;
        case 'latino':    pool = [...pool, 'bounce', 'figure8']; break;
      }

      // Atmosphere bias
      switch (detectedAtmosphere) {
        case 'energetic':  pool = [...pool, 'circle', 'diamond']; break;
        case 'dark':       pool = [...pool, 'spiral', 'wave']; pool = pool.filter(p => p !== 'circle' && p !== 'diamond'); break;
        case 'aggressive': pool = [...pool, 'zigzag', 'heartbeat', 'bounce']; pool = pool.filter(p => p !== 'static' && p !== 'wave' && p !== 'panOnly'); break;
        case 'dreamy':     pool = [...pool, 'wave', 'spiral']; pool = pool.filter(p => p !== 'zigzag' && p !== 'bounce' && p !== 'heartbeat'); break;
        case 'groovy':     pool = [...pool, 'figure8', 'wave', 'circle']; break;
        case 'epic':       pool = [...pool, 'spiral', 'diamond', 'circle']; break;
        case 'uplifting':  pool = [...pool, 'circle', 'wave', 'sweep']; break;
      }

      // Movement style bias (menu 'smooth'/'sharp'/'dynamic') — applied on top of genre/atmosphere
      if (cfg.movement === 'smooth') {
        pool = pool.filter(p => !['zigzag','heartbeat','bounce','diamond'].includes(p));
        if (pool.length === 0) pool = ['wave','sweep','figure8','static'];
      } else if (cfg.movement === 'sharp') {
        pool = pool.filter(p => !['static','panOnly','wave','tiltOnly'].includes(p));
        if (pool.length === 0) pool = ['zigzag','heartbeat','bounce','diamond'];
      }

      // BPM bias: fast→more aggressive, slow→more gentle
      if (detectedGenre === 'dubstep' || detectedGenre === 'drum_and_bass' || bpm > 150) {
        if (!isDropAnticipation) pool = pool.filter(p => p !== 'static');
      }
      if (bpm < 85) {
        pool = pool.filter(p => p !== 'zigzag' && p !== 'heartbeat' && p !== 'bounce');
        if (!pool.includes('static')) pool.push('static');
      }

      // Audio feature bias: centroid/energy/rms influence selection
      if (isBeatStrong && (featRms > 0.5 || isDropAnticipation)) {
        const strongPrefs = ['bounce', 'heartbeat', 'zigzag', 'diamond', 'circle'];
        const hasStrong = pool.some(p => strongPrefs.includes(p));
        if (hasStrong && !isDropAnticipation) pool = pool.filter(p => p !== 'static' && p !== 'panOnly');
      }
      if (featRms < 0.2 && !isDropAnticipation) {
        pool = pool.filter(p => p !== 'bounce' && p !== 'zigzag' && p !== 'heartbeat');
        if (!pool.includes('static')) pool.push('static');
      }

      // Dedupe and select — varie par cue (i) pour éviter la monotonie intra-section
      const deduped = [...new Set(pool)];
      // Ajoute square/pulse aux pools où ils manquaient (chorus/drop)
      if (secType === 'chorus' && !deduped.includes('square')) deduped.push('square');
      if (secType === 'drop' && !deduped.includes('pulse')) deduped.push('pulse');
      const hashKey = `${secType}_${detectedGenre}_${detectedAtmosphere}_${regenSeed ?? 0}_${cueIdx}`;
      const h = hash(hashKey);
      // Resélection forcée toutes les 6 cues pour éviter qu'une section entière reste sur le même pattern
      const jitter = (cueIdx % 6 === 0) ? (cueIdx * 7) : 0;
      const idx = Math.abs(h + jitter + Math.floor(featRms * 7 + featCentroid * 11 + rng() * 13) + cueIdx * 3) % deduped.length;
      return deduped[idx];
    };

    // Spatial choreography selector: per-section stage gesture (wave/circle/expand/...).
    // The real stage positions turn the chosen movement into a scene-wide pattern
    // (vague L-R, cercle, expansion depuis le centre, alternance pair/impair).
    const selectSpatialPattern = (secType: string, featRms: number, movement: string): string => {
      // Ne coupe jamais totalement l'intro — même en statique, une vague lente reste plus vivante que 'off'
      if (featRms < 0.15) return 'off';
      if (movement === 'static' && secType === 'intro') return 'wave';
      if (secType === 'verse' && featRms > 0.55) return 'circle';
      if (secType === 'drop' && detectedGenre === 'house') return 'circle';
      return SPATIAL_BY_SECTION[secType] || 'off';
    };

    // Detect build→drop boundary for anticipation effect
    const dropStartTimes = new Set<number>();
    for (let si = 1; si < sections.length; si++) {
      if (sections[si].type === 'drop' && sections[si-1].type === 'build') {
        dropStartTimes.add(sections[si].startTime);
      }
    }

    // --- Differenciation par section (palette, cycle, intensite, strobe) ---
    // Identite visuelle propre a chaque type de section : les autres logiciels
    // (les logiciels DJ...) varient couleurs + energie + densite par
    // section ; ici on fixe des palettes/cycles/boost dedies.
    const DEFAULT_SECTION_PALETTES: Record<string, string[]> = {
      intro:  ['#334155', '#475569', '#64748b', '#1e293b'],
      verse:  ['#1e90ff', '#00ced1', '#4682b4', '#0ea5e9'],
      chorus: ['#ff0064', '#ffc800', '#ff4500', '#ff8c00'],
      bridge: ['#7b68ee', '#8a2be2', '#4b0082', '#a855f7'],
      drop:   ['#ff0000', '#ff6600', '#ffff00', '#ff2d2d'],
      outro:  ['#1e3a5f', '#223a5e', '#1a2744'],
      build:  ['#ff8c00', '#ff4500', '#ff0064', '#ffaa00'],
    };
    const SECTION_CYCLE_MULT: Record<string, number> = { intro: 0.4, verse: 0.7, chorus: 1.4, bridge: 0.5, drop: 1.8, outro: 0.3, build: 1.0 };
    const SECTION_INTENSITY_BOOST: Record<string, number> = { intro: 0.8, verse: 0.9, chorus: 1.1, drop: 1.3, outro: 0.7, bridge: 0.85, build: 1.05 };
    const SECTION_STROBE_PROB: Record<string, number> = { drop: 0.9, chorus: 0.6, build: 0.35 };
    // Densite par section : les tiers de fixtures actives (couches).
    // Intro = rien que le primary -> le show respire ; drop = tout le monde.
    const ACTIVE_TIERS: Record<string, string[]> = {
      intro: ['primary'],
      verse: ['primary', 'secondary'],
      chorus: ['primary', 'secondary', 'tertiary'],
      bridge: ['primary'],
      build: ['primary', 'secondary'],
      drop: ['primary', 'secondary', 'tertiary'],
      outro: ['primary'],
    };
    // More professional contrast: density (trigger rate), color hold time per section type
    const SECTION_DENSITY: Record<string, number> = { intro: 0.65, verse: 0.9, chorus: 1.7, bridge: 0.85, drop: 2.2, outro: 0.55, build: 1.4 };
    const SECTION_HOLD_BEATS: Record<string, number> = { intro: 22, verse: 14, chorus: 5, bridge: 12, drop: 3, outro: 26, build: 7 };

    for (const section of sections) {
      const dur = section.endTime - section.startTime;
      // Per-section custom palette override
      // Palette : override custom > palette auto par section > base palette.
      // La palette par section ne sapplique que sur colorScheme auto (defaut) ;
      // un schema choisi par l'utilisateur garde son identite sur toutes les sections.
      const sectionPal = (cfg.customPalette?.[section.type]?.length > 0)
        ? cfg.customPalette[section.type]
        : (cfg.colorScheme === 'auto' && DEFAULT_SECTION_PALETTES[section.type])
          ? DEFAULT_SECTION_PALETTES[section.type]
          : basePal;
      // Rotation de palette par régénération : le bouton Régénérer décale le
      // point de départ des couleurs de chaque section (seed 0/absent =
      // comportement historique inchangé). Le cyclage est conservé, seules
      // les teintes de départ changent — variation visible immédiate.
      const seedKey = regenSeed ?? 0;
      const regenColorShift = (!seedKey || seedKey === '0' || sectionPal.length < 2)
        ? 0
        : Math.abs(hash(`${section.type}_${section.startTime}_${seedKey}_color`)) % sectionPal.length;
      const density = SECTION_DENSITY[section.type] || 1;
      const localInterval = interval / density;
      const numCues = Math.max(1, Math.floor(dur / localInterval));
      const holdBeats = SECTION_HOLD_BEATS[section.type] || 12;
      const isNextDrop = dropStartTimes.has(section.endTime);

      // Continuité du mouvement : UN pattern de base par section (sauf haute énergie)
      // Sélectionné une seule fois (features du milieu de section).
      // Pour drop/chorus/build on re-sélectionne périodiquement pour du tranché sans saccades.
      const midFeature = getFeature(section.startTime + dur / 2);
      const sectionRms = midFeature?.rms ?? 0.5;
      const sectionCentroid = midFeature?.centroid ?? 0.5;
      const sectionBass = midFeature ? midFeature.bass / Math.max(0.01, midFeature.mid + midFeature.high) : 1;
      let sectionMovement = selectMovementPattern(section.type, sectionRms, sectionCentroid, sectionBass, false, false, 0);
      // Resélection du pattern sur un rythme MUSICAL (8 beats), plus sur un
      // nombre de cues (qui dépendait de la densité de section → jusqu'à
      // 1,1 changement/seconde en drop).
      const reseedBeats = RESEED_BEATS[section.type] ?? 0;
      let reseedBlock = 0;
      // Pattern Courant de la section : il doit PERSISTER entre deux
      // resélections (sinon la cue suivante retombait sur le pattern de
      // section → le motif basculait aller-retour toutes les 0,2 s).
      let currentMovement = sectionMovement;

      for (let i = 0; i < numCues; i++) {
        const t = section.startTime + i * localInterval;
        if (t >= section.endTime) break;

        // Phrase Grid : ajuste le temps de la cue pour l'aligner sur la limite
        // de phrase la plus proche (effet "pro DJ" plutôt que "métronome").
        let adjustedTime = t;
        if (usePhraseGrid) {
          const phrase = phraseAtTime(phraseGrid!, t);
          if (phrase && phrase.type === 'drop') {
            // Pour les drops, on colle au début de la phrase (impact max).
            adjustedTime = phrase.startTime;
          } else if (phrase && phrase.type === 'chorus') {
            // Pour les refrains, on colle au milieu de la phrase.
            adjustedTime = phrase.startTime + (phrase.endTime - phrase.startTime) / 2;
          }
          // Sinon on garde le temps d'origine (verse, intro, outro).
        }

        // ── BEAT SNAP : aligner la cue sur le beat le plus proche ──
        // La grille régulière (i * localInterval) ne tombe pas forcément sur les
        // vrais beats. On recentre chaque cue sur le beat détecté le plus proche
        // (rayon ±120ms) pour que les changements de couleur/intensité/mouvement
        // tombent EXACTEMENT sur les beats (pas d'effet "métronome décalé").
        if (analysis?.beats && analysis.beats.length > 0) {
          const SNAP_RADIUS = 0.12; // ±120ms
          let closestBeat = adjustedTime;
          let minDist = SNAP_RADIUS;
          for (const beatTime of analysis.beats) {
            const dist = Math.abs(beatTime - adjustedTime);
            if (dist < minDist) {
              minDist = dist;
              closestBeat = beatTime;
            }
          }
          adjustedTime = closestBeat;
        }

        const feat = getFeature(adjustedTime);
        const onDownbeat = isDownbeat(adjustedTime);
        const beatIdx = getBeatIndex(adjustedTime);
        const beatStrong = beatIdx >= 0 && analysis!.beatStrengths?.[beatIdx] === 'strong';

        // Règle 1 : RMS → intensité réelle (sauf si l'utilisateur force un niveau via le menu Intensité)
        const rms = feat?.rms ?? 0.5;
        // Boost nominal par section : a mix egal, un drop atteint very-high
        // bien plus tot qu un intro (seuils RMS decales).
        const rmsInt = Math.min(1, rms * (SECTION_INTENSITY_BOOST[section.type] ?? 1));
        let intensity: string;
        if (cfg.intensity && cfg.intensity !== 'dynamic') {
          intensity = cfg.intensity; // niveau forcé (very-low…very-high) — 'dynamic' = piloté par l'audio
        } else if (rmsInt > 0.75) intensity = 'very-high';
        else if (rmsInt > 0.50) intensity = 'high';
        else if (rmsInt > 0.25) intensity = 'medium';
        else if (rmsInt > 0.10) intensity = 'low';
        else intensity = 'very-low';

        const centroid = feat?.centroid ?? 0.5;
        const onset = feat?.onset ?? 0;
        const bassRatio = feat ? feat.bass / Math.max(0.01, feat.mid + feat.high) : 1;

        // Règle 2 : Downbeat → guaranteed full palette cycle
        // Each downbeat advances to the next color, centroid biases ±20% (neighbor swap)
        const changeNow = onDownbeat || onset > 0.2 || i === 0;
        // Strobe piloté par l'énergie ET l'attaque réelle du beat : un pic d'onset
        // (attaque percussive) déclenche le flash même hors « beatStrong », et un
        // onset très fort (peak drop) déclenche sur toute section énergique.
        // Sinon, retombe sur la règle historique (drop/chorus/build + beat fort + rms).
        const onsetTriggersStrobe = onset > 0.55;
        const isStrongSection = (section.type === 'drop' || section.type === 'chorus' || section.type === 'build');
        const strobe =
          (isStrongSection && beatStrong && rms > 0.35) ||
          (onsetTriggersStrobe && (isStrongSection || rms > 0.5));

        // Règle 3 : Drop anticipation (build→drop)
        const beatsUntilDrop = isNextDrop ? Math.floor((section.endTime - adjustedTime) / (60 / bpm)) : 999;
        const dropAnticipation = beatsUntilDrop <= 2 && beatsUntilDrop >= 0;

        // Section energy curve
        const sectionProgress = dur > 0 ? (adjustedTime - section.startTime) / dur : 0;
        let sectionEnergyMult = 1;
        switch (section.type) {
          case 'intro': sectionEnergyMult = 0.3 + sectionProgress * 0.4; break;
          case 'verse': sectionEnergyMult = 0.5 + sectionProgress * 0.3; break;
          case 'chorus': sectionEnergyMult = 0.8 + Math.sin(sectionProgress * Math.PI) * 0.2; break;
          case 'drop': sectionEnergyMult = 0.9 + Math.sin(sectionProgress * Math.PI) * 0.1; break;
          case 'bridge': sectionEnergyMult = 0.4 + Math.sin(sectionProgress * Math.PI) * 0.3; break;
          case 'build': sectionEnergyMult = 0.4 + sectionProgress * (dropAnticipation ? 0.7 : 0.55); break;
          case 'outro': sectionEnergyMult = 0.3 + (1 - sectionProgress) * 0.3; break;
        }

        // Color cycle : UNE couleur par section, changement toutes les N beats selon section.
        // Drop/chorus changent vite (tranché), verse/intro tiennent plus longtemps.
        const beatDur = localInterval * beatDivision / 4; // durée d'un temps (s) — utilise local pour densité
        const sectionColorIdx = Math.floor((adjustedTime - section.startTime) / (holdBeats * beatDur));
        const paletteIdx = (sectionColorIdx + regenColorShift) % Math.max(1, sectionPal.length);
        prevColor = sectionPal[paletteIdx];
        // Gradient interpolation: blend start→end color across section duration
        const gradient = cfg.customGradients?.[section.type] as { start: string; end: string } | undefined;
        if (gradient && gradient.start !== gradient.end) {
          const [sr, sg, sb] = hexToRgb(gradient.start);
          const [er, eg, eb] = hexToRgb(gradient.end);
          const sectionProgressNorm = dur > 0 ? (adjustedTime - section.startTime) / dur : 0;
          const g = sectionProgressNorm;
          const rr = Math.round(sr + (er - sr) * g);
          const rg = Math.round(sg + (eg - sg) * g);
          const rb = Math.round(sb + (eb - sb) * g);
          prevColor = '#' + [rr, rg, rb].map(v => v.toString(16).padStart(2, '0')).join('');
        }
        // Transition d'intensité entre sections : fondu sur ~2 beats locaux (fade-in)
        // depuis l'intensité de la fin de la section précédente (pas de snap).
        let fadedIntensity = intensity;
        if (lastSectionType !== section.type) {
          prevSectionIntensity = (lastSectionType === '') ? null : (INTENSITY_SCORE[prevIntensity] ?? 0.5);
          lastSectionType = section.type;
        }
        if (prevSectionIntensity !== null) {
          const fadeT = Math.min(1, (adjustedTime - section.startTime) / (2 * localInterval));
          const targetScore = INTENSITY_SCORE[intensity] ?? 0.5;
          fadedIntensity = scoreToIntensity(prevSectionIntensity + (targetScore - prevSectionIntensity) * fadeT);
        }
        prevIntensity = fadedIntensity;

        // Energy: RMS + section + drop anticipation boost
        let energy = Math.max(0.05, Math.min(0.99, rms * sectionEnergyMult * 0.85 + 0.15));
        if (dropAnticipation) {
          // Anticipation: energy dips slightly before the drop
          energy = Math.max(0.1, energy * (1 - (beatsUntilDrop / 2) * 0.3));
        }

        const colorTemp: 'warm' | 'neutral' | 'cool' =
          centroid < 0.35 ? 'warm' : centroid > 0.65 ? 'cool' : 'neutral';

        // Reselection for high-energy sections to create sharp contrast between sections
        // while still giving heads time to move. Low energy sections keep stable pattern.
        // Le changement tombe sur une frontière de 8 beats (2 mesures).
        let movement = currentMovement;
        if (reseedBeats > 0) {
          const beatPos = (adjustedTime - section.startTime) / (60 / bpm);
          const block = Math.floor(beatPos / reseedBeats);
          if (block > reseedBlock) {
            reseedBlock = block;
            currentMovement = selectMovementPattern(section.type, rms, centroid, bassRatio, beatStrong, dropAnticipation, cueGlobalIdx + i);
          }
          movement = currentMovement;
        }

        // Amplitude: DMX-scale (0-255), audio-driven, section-scaled + jitter par cue pour éviter l'uniformité
        // Center is 128, so amplitude=128 means full edge-to-edge sweep.
        // Values capped at 128 to prevent DMX overflow (excess just saturates at 0/255).
        const baseAmp = (() => {
          switch (section.type) {
            case 'intro': return 32 + rms * 48;
            case 'outro': return 28 + rms * 42;
            case 'verse': return 65 + rms * 52;
            case 'chorus': return 92 + bassRatio * 52;
            case 'drop': return 118 + bassRatio * 35;
            case 'bridge': return 52 + rms * 58;
            case 'build': return dropAnticipation
              ? 108 + (1 - beatsUntilDrop / 2) * 32
              : 52 + sectionProgress * 72;
            default: return 70;
          }
        })();
        const ampJitter = (Math.sin(i * 1.7) * 9 + (rng() - 0.5) * 18);
        const movementAmplitude = Math.min(128, Math.max(10, Math.round(baseAmp + ampJitter)));

        const movementSpeed = (() => {
          // Sharper per-section speed signatures + bigger range for contrast
          let baseSpeed: number;
          switch (section.type) {
            case 'drop': baseSpeed = 0.9 + sectionCentroid * 1.4; break;
            case 'chorus': baseSpeed = 0.7 + sectionCentroid * 1.05; break;
            case 'build': baseSpeed = 0.55 + sectionCentroid * 0.85; break;
            case 'verse': baseSpeed = 0.32 + sectionCentroid * 0.5; break;
            case 'intro': case 'outro': baseSpeed = 0.18 + sectionCentroid * 0.32; break;
            case 'bridge': baseSpeed = 0.26 + sectionCentroid * 0.6; break;
            default: baseSpeed = 0.38 + sectionCentroid * 0.55;
          }
          let s = baseSpeed;
          if (dropAnticipation) s *= 1.7;
          if (beatStrong) s *= 1.09 + Math.sin(adjustedTime * Math.PI * 2) * 0.045;
          if (section.type === 'drop' || section.type === 'chorus') s *= 1.18;
          return Math.max(0.1, Math.min(4.0, s));
        })();

        cues.push({
          time: adjustedTime,
          section: section.type,
          // Bornes de section : permettent au moteur de lire une VRAIE boucle
          // de mouvement (voir engine/autoscript-loops) calée sur les beats.
          sectionStart: section.startTime,
          sectionEnd: section.endTime,
          effect: `${section.type} #${i + 1}`,
          intensity: dropAnticipation && !(cfg.intensity && cfg.intensity !== 'dynamic') ? 'high' : prevIntensity,
          colors: sectionPal,
          color: prevColor,
          strobe: dropAnticipation ? false : strobe, // no strobe during anticipation
          energy,
          movement,
          movementAmplitude,
          movementSpeed,
          spatialPattern: selectSpatialPattern(section.type, energy, movement),
          colorTemp,
          strobeProbability: dropAnticipation ? 0 : (SECTION_STROBE_PROB[section.type] ?? (beatStrong ? 0.8 : 0.15)),
          dimmerPulseOnBeat: section.type === 'drop' || section.type === 'chorus',
          bpm,
          activeTiers: ACTIVE_TIERS[section.type],
          musicStyle: genre,
          dropAnticipation: dropAnticipation || undefined,
        });
      }
    }

    // ── Serato Bridge : ajouter les cues dérivées de l'analyse Serato ──
    // Si une analyse Serato est disponible, on ajoute les cues dérivées
    // de l'analyse Serato en plus des cues normales.
    if (useSerato && seratoSections.length > 0) {
      for (const seratoSection of seratoSections) {
        // Créer une cue basée sur la section Serato
        const seratoCue = {
          time: seratoSection.startTime,
          section: seratoSection.type,
          sectionStart: seratoSection.startTime,
          sectionEnd: seratoSection.endTime,
          effect: `Serato ${seratoSection.type}`,
          intensity: seratoSection.energy > 0.7 ? 'high' : seratoSection.energy > 0.4 ? 'medium' : 'low',
          colors: basePal,
          color: basePal[0],
          strobe: seratoSection.type === 'drop' && seratoSection.energy > 0.7,
          energy: seratoSection.energy,
          movement: seratoSection.type === 'drop' ? 'spiral' : seratoSection.type === 'chorus' ? 'circle' : 'sweep',
          movementAmplitude: 64 + seratoSection.energy * 64,
          movementSpeed: 1.0 + seratoSection.energy,
          spatialPattern: selectSpatialPattern(seratoSection.type, seratoSection.energy, 'sweep'),
          colorTemp: 'neutral',
          strobeProbability: seratoSection.type === 'drop' ? 0.9 : 0,
          dimmerPulseOnBeat: seratoSection.type === 'drop' || seratoSection.type === 'chorus',
          bpm: seratoAnalysis?.bpm || bpm,
          activeTiers: ACTIVE_TIERS[seratoSection.type] || ['primary'],
          musicStyle: genre,
          serato: true, // marqueur pour identifier les cues Serato
        };
        cues.push(seratoCue);
      }
    }

  } else {
    // ═══════════════════════════════════════════════════════
    // LEGACY: cycle-based (non-audio-reactive)
    // ═══════════════════════════════════════════════════════
    const seedSrc = genre + (cfg.colorScheme || '') + sections.map(s => s.type + s.startTime).join('') + (regenSeed ?? '');
    const rng = mulberry32(hash(seedSrc));

    for (const section of sections) {
      const profile = getSectionProfile(section.type, cfg);
      const customColors = cfg.customPalette?.[section.type];
      const sectionPal = (customColors && customColors.length > 0) ? customColors : basePal;

      const dur = section.endTime - section.startTime;
      const numCues = Math.max(1, Math.floor(dur / interval));
      const beatOffset = Math.floor(rng() * 4);

      const sectionEnergyMap: Record<string, number> = {
        intro: 0.15, verse: 0.35, chorus: 0.7, bridge: 0.2, drop: 0.95, outro: 0.1, build: 0.5,
      };

      for (let i = 0; i < numCues; i++) {
        const t = section.startTime + i * interval;
        if (t >= section.endTime) break;

        const baseEnergy = sectionEnergyMap[section.type] ?? 0.4;
        const energy = baseEnergy + rng() * 0.2;
        const colorIdx = i % sectionPal.length;
        const color = sectionPal[colorIdx];

        cues.push({
          time: t,
          section: section.type,
          sectionStart: section.startTime,
          sectionEnd: section.endTime,
          effect: `${section.type} #${i + 1}`,
          intensity: profile.intensity,
          colors: sectionPal,
          color,
          strobe: profile.strobe && (i + beatOffset) % Math.max(1, Math.floor(4 / beatDivision)) === 0,
          energy: Math.max(0.05, Math.min(0.99, energy)),
          movement: profile.movement,
          spatialPattern: SPATIAL_BY_SECTION[section.type] ?? 'off',
          colorTemp: profile.colorTemp,
          strobeProbability: profile.strobeProbability,
          dimmerPulseOnBeat: profile.dimmerPulseOnBeat,
          musicStyle: genre,
          bpm,
        });
      }
    }
  }

  // Manual cues (override) - common to both paths
  if (manualCues && manualCues.length > 0) {
    for (const mc of manualCues) {
      cues.push({
        time: mc.time,
        section: mc.section || 'manual',
        effect: mc.effect || 'Manual',
        intensity: 'high',
        colors: mc.colors,
        color: mc.colors[0] || '#ffffff',
        strobe: false,
        energy: 0.8,
        movement: 'static',
        colorTemp: 'neutral' as const,
        strobeProbability: 0,
        dimmerPulseOnBeat: false,
        musicStyle: genre,
        manual: true,
      });
    }
  }

  // Injecte les scènes utilisateur si activé (30% pondération par défaut)
  if (cfg?.useScenesInAutoscript && Array.isArray(scenes) && scenes.length > 0) {
    const weight = Math.max(0, Math.min(100, cfg.scenesAutoscriptWeight ?? 30)) / 100;
    const sceneRng = mulberry32(hash(`scenes|${regenSeed ?? ''}|${scenes.map((scene) => scene.id).join(',')}`));
    for (const cue of cues) {
      if (sceneRng() < weight) {
        const sc = scenes[Math.floor(sceneRng() * scenes.length)];
        if (sc && sc.channels && Object.keys(sc.channels).length > 0) {
          // Les canaux RÉELS de la scène voyagent avec la cue : le moteur les
          // applique aux fixtures couvertes (computeDmxForCue + tick live).
          // Avant : la scène était réduite à une couleur dérivée du hash de
          // son NOM (hslToHex ci-dessous supprimé) et `forcedSceneId` n'était
          // lu NULLE PART → les scènes programmées dans Configuration
          // n'étaient jamais jouées par l'autoscript.
          (cue as any).forcedSceneId = sc.id;
          (cue as any).forcedSceneName = sc.name;
          (cue as any).forcedSceneChannels = { ...sc.channels };
        }
      }
    }
  }

  const sorted = cues.sort((a, b) => a.time - b.time || Number((a as any).manual) - Number((b as any).manual));
  const deduped: typeof sorted = [];
  for (const cue of sorted) {
    const last = deduped[deduped.length - 1];
    if (!last || cue.time - last.time > 0.01) {
      deduped.push(cue);
    }
  }
  // Chaîne des sections + pattern de départ de chacune : le moteur construit
  // alors les boucles de mouvement section-aware et raccorde section → section
  // sur la valeur réelle (voir engine/autoscript-loops).
  const firstMovements: Record<number, string> = {};
  for (const cue of deduped) {
    if (cue.sectionStart === undefined || !cue.movement) continue;
    if (firstMovements[cue.sectionStart] === undefined) firstMovements[cue.sectionStart] = cue.movement;
  }

  // ── Enveloppes CONTINUES (vitesse + dimmer) ───────────────────────
  // Le moteur de rejeu lit ces enveloppes :
  //  - la VITESSE suit l'énergie locale (au lieu d'être figée par type
  //    de section → les mouvements étaient toujours rapides) ;
  //  - le DIMMER suit l'enveloppe RMS, respire au tempo et s'accentue sur
  //    les beats (au lieu de tenir par paliers → aucun contraste).
  const envelopeList: SectionEnvelope[] = [];
  const sectionEnvIds: Record<number, number> = {};
  const cuesBySection = new Map<number, any[]>();
  for (const cue of deduped) {
    if (typeof cue.sectionStart !== 'number') continue;
    const list = cuesBySection.get(cue.sectionStart) ?? [];
    list.push(cue);
    cuesBySection.set(cue.sectionStart, list);
  }
  let prevEndLevel: number | undefined;
  for (const section of sections) {
    const secCues = cuesBySection.get(section.startTime) ?? [];
    const scores = secCues.map((c: any) => INTENSITY_SCORE[c.intensity] ?? 0.5);
    // Niveau NOMINAL de la section : la médiane des paliers (pas le
    // dernier) → le dimmer repart du bon niveau à chaque frontière.
    const baseScore = scores.length > 0 ? median(scores) : 0.5;
    const band = intensityBand(scoreToIntensity(baseScore));
    const env = buildSectionEnvelope(analysis ?? { duration: 0 }, {
      sectionType: section.type,
      start: section.startTime,
      end: section.endTime,
      bpm,
      band,
      startLevel: prevEndLevel,
      floor: (SECTION_MIN_INTENSITY[section.type] ?? 60) / 255,
    });
    envelopeList.push(env);
    prevEndLevel = env.dimmer[env.dimmer.length - 1];
  }
  // Identifiants uniques : chaque cue porte celui de sa section → deux
  // shows peuvent coexister sans se voler leurs enveloppes.
  const envIds = setSectionEnvelopes(envelopeList);
  sections.forEach((section, i) => {
    const id = envIds[i];
    if (id === undefined) return;
    sectionEnvIds[section.startTime] = id;
    for (const cue of cuesBySection.get(section.startTime) ?? []) cue.envId = id;
  });
  // La chaîne des sections connaît les enveloppes (raccord section →
  // section : la boucle précédente utilise SA vitesse locale).
  setSectionChain(sections, firstMovements, sectionEnvIds);
  return deduped;
}

async function saveProject(
  analysis: TrackAnalysis | null,
  sections: TrackSection[],
  qs: any,
  audioFile: ReturnType<typeof useAudioFileLoader>,
  manualCues: DmxCue[],
  efxTracks: EfxTrack[],
  fixtureTracks: FixtureTrack[],
  colorTracks: ColorTrack[],
  strobeTracks: StrobeTrack[],
  dimmerTracks: DimmerTrack[],
  chaserTracks: ChaserTrack[],
  showTracks: ShowTrack[],
  sceneTracks: SceneTrack[],
  matrixTracks: MatrixTrack[],
  blackoutTracks: BlackoutTrack[],
  disabledFixtures: Set<string>,
): Promise<void> {
  if (!analysis) return;
  const store = useShowStore.getState();
  const runtime = serializeSongPresetRuntime({
    fixtureTracks, efxTracks, colorTracks, strobeTracks, dimmerTracks,
    chaserTracks, showTracks, sceneTracks, matrixTracks, blackoutTracks,
    effects: store.effects, fixtureGroups: store.fixtureGroups,
    scenes: store.scenes, chasers: store.chasers, shows: store.shows,
    matrices: useRgbMatrixStore.getState().matrices,
  });
  const data: any = {
    analysis,
    sections,
    quickShow: { ...qs, regenSeed: (qs as any).regenSeed ?? 0 },
    playbackBpm: (qs as any).playbackBpm ?? analysis.bpm ?? 120,
    schemaVersion: SONG_PRESET_SCHEMA_VERSION,
    timelineVersion: AUTOSCRIPT_TIMELINE_VERSION,
    ...runtime,
    patchedFixtures: [...store.patchedFixtures],
    universes: [...store.universes],
    fixturePositions: { ...store.fixturePositions },
    customFixtures: await collectCustomFixtureDefs(store.patchedFixtures),
    manualCues,
    disabledFixtures: [...disabledFixtures],
    audioFileName: analysis.fileName,
    timestamp: new Date().toISOString(),
    version: 1,
  };
  // Include audio base64 for full export
  const file = audioFile.file;
  if (file) {
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx > 0) data.audioDataBase64 = dataUrl.slice(commaIdx + 1);
    } catch (e) { console.error('Failed to encode audio for export:', e); }
  }

  // ── Auto-save to localStorage for next launch ──
  // Exclude audioDataBase64 - it can be 10+ MB and exceeds localStorage quota
  const { audioDataBase64: _, ...localData } = data;
  try {
    localStorage.setItem('light-maestro:lastProject', JSON.stringify(localData));
    console.log('[saveProject] Auto-saved to localStorage');
  } catch (e) {
    // localStorage full - try without large arrays
    try {
      const slim = { ...localData, manualCues: [], efxTracks: [], colorTracks: [], strobeTracks: [], dimmerTracks: [], chaserTracks: [], fixtureTracks: [] };
      localStorage.setItem('light-maestro:lastProject', JSON.stringify(slim));
      console.log('[saveProject] Auto-saved (slim) to localStorage');
    } catch (e2) {
      console.warn('[saveProject] Could not auto-save: localStorage full');
    }
  }

  // ── File download ──
  const json = JSON.stringify(data, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${analysis.fileName.replace(/\.[^.]+$/, '')}.lmpreset`;
  a.click();
  URL.revokeObjectURL(url);
}

async function saveShow(sections: TrackSection[], qs: any, efxTracks: EfxTrack[], colorTracks: ColorTrack[], strobeTracks: StrobeTrack[], dimmerTracks: DimmerTrack[], chaserTracks: ChaserTrack[], showTracks: ShowTrack[], sceneTracks: SceneTrack[], fixtureTracks: FixtureTrack[]) {
  const data = { sections, quickShow: qs, efxTracks, colorTracks, strobeTracks, dimmerTracks, chaserTracks, showTracks, sceneTracks, fixtureTracks, timestamp: new Date().toISOString(), version: 1 };
  const json = JSON.stringify(data, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.download = `lightmaestro-show-${Date.now()}.lmshow`;
  a.click();
  URL.revokeObjectURL(url);
}

async function loadProject(
  setQs: (qs: any) => void,
  audioFile: ReturnType<typeof useAudioFileLoader>,
  setSections: (secs: TrackSection[]) => void,
  setManualCues: (cues: DmxCue[]) => void,
  setEfxTracks: (tracks: EfxTrack[]) => void,
  setFixtureTracks: (tracks: FixtureTrack[]) => void,
  setColorTracks: (tracks: ColorTrack[]) => void,
  setStrobeTracks: (tracks: StrobeTrack[]) => void,
  setDimmerTracks: (tracks: DimmerTrack[]) => void,
  setChaserTracks: (tracks: ChaserTrack[]) => void,
  setShowTracks: (tracks: ShowTrack[]) => void,
  setSceneTracks: (tracks: SceneTrack[]) => void,
  setMatrixTracks: (tracks: MatrixTrack[]) => void,
  setBlackoutTracks: (tracks: BlackoutTrack[]) => void,
  setDisabledFixtures?: (ids: Set<string>) => void,
  setFixtureDefsRef?: React.Dispatch<React.SetStateAction<Map<string, DmxFixtureDefinition>>>,
): Promise<void> {
  return new Promise((resolve) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.lmpreset,.lmshow,.lmproj';
    inp.onchange = async () => {
      const file = inp.files?.[0];
      if (!file) { resolve(); return; }
      try {
        let data: any;
        let text: string;
        // Un .lmproj récent est un CONTENAIRE BINAIRE (LMZPROJ1) : le
        // manifeste JSON est à l'offset 12, et les blobs audio suivent.
        // JSON.parse sur le binaire échoue → on dépaquète par le main
        // process (protocole streaming, pas d'OOM), puis on aplati le
        // manifeste (showStore → racine) pour la suite du loadProject.
        const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
        const isEnvelope = head.length === 8 && String.fromCharCode(...head) === 'LMZPROJ1';
        if (isEnvelope) {
          const filePath = (file as any).path as string | undefined;
          const unpack = (window as any).lightMaestro?.project?.unpack;
          if (!filePath || typeof unpack !== 'function') {
            alert(
              'Ce fichier .lmproj est au format binaire (enveloppe) et cette version de Light Maestro ne sait pas le lire.\n'
              + 'Mets à jour l\'application (dernier build) ou utilise le menu « Ouvrir un projet ».',
            );
            resolve();
            return;
          }
          const r = await unpack(filePath);
          if (!r?.content) { resolve(); return; }
          text = r.content;
          data = JSON.parse(text);
          const manifest: any = data;
          // Le manifeste porte le rig/structure dans `showStore` et la config
          // QuickShow dans `appStore.quickShow` — on aplati pour le reste du
          // loadProject (qui attend la forme plate .lmpreset).
          data = {
            ...manifest.showStore,
            customFixtures: manifest.customFixtures,
            blobKeys: r.blobKeys,
            quickShow: manifest.appStore?.quickShow,
            projectName: manifest.appStore?.projectName,
            presetName: manifest.appStore?.presetName,
          };
          // Audio de l'enveloppe : les blobs (175 Mo ici) sont écrits dans le
          // userData par project:unpackAt — on résout les refs SANS les
          // materialiser, comme le fait le menu « Ouvrir un projet ».
          try {
            const storageApi = (window as any).lightMaestro?.storage;
            const getAudio = async (key: string): Promise<string | undefined> => {
              if (storageApi?.get) {
                try {
                  const stored = await storageApi.get(key);
                  const b64 = typeof stored === 'string' ? stored : stored?.audioFileBase64;
                  return typeof b64 === 'string' ? b64 : undefined;
                } catch { return undefined; }
              }
              return undefined;
            };
            const resolved = await resolveProjectAudio(
              data.songPresets ?? [],
              data.shows ?? [],
              getAudio,
            );
            data.shows = resolved.shows;
            data.songPresets = resolved.presets;
          } catch (e5) {
            console.warn('resolveProjectAudio failed in loadProject (.lmproj):', e5);
          }
          console.log('import .lmproj (enveloppe) : manifeste +', (r.blobKeys?.length ?? 0), 'blob(s) audio écrits dans le userData');
        } else {
          text = await file.text();
          data = JSON.parse(text);
        }
        // Ré-importer les fixtures custom embarquées dans le fichier (.lmproj /
        // .lmshow) AVANT que les fixtures patchées ne résolvent leurs
        // définitions (getDefinition). Sans cet import, def = fallback seul
        // mode (déjà corrigé), voire analyse vide pour les fixtures dont le
        // modeIndex > 0 (canaux [] → aucune chaîne écrite en lecture).
        try {
          await importCustomFixtureDefs(data.customFixtures);
        } catch (e3) {
          console.warn('importCustomFixtureDefs failed in loadProject:', e3);
        }
        // Le preset chargé est la référence : live et widget doivent utiliser
        // les MÊMES ressources, y compris lorsqu'un id existe déjà.
        const store = useShowStore.getState();
        const presetWins = <T extends { id: string }>(current: T[], incoming: any): T[] => {
          if (!Array.isArray(incoming)) return current;
          const byId = new Map(current.map((item) => [item.id, item]));
          for (const item of incoming) if (item?.id) byId.set(item.id, item);
          return [...byId.values()];
        };
        store.setScenes(presetWins(store.scenes, data.scenes));
        store.setChasers(presetWins(store.chasers, data.chasers));
        store.setShows(presetWins(store.shows, data.shows));
        if (Array.isArray(data.songPresets)) store.setSongPresets(presetWins(store.songPresets, data.songPresets));
        store.setEffects(presetWins(store.effects, data.effects));
        store.setFixtureGroups(presetWins(store.fixtureGroups, data.fixtureGroups));
        if (Array.isArray(data.matrices)) {
          const matrixStore = useRgbMatrixStore.getState();
          useRgbMatrixStore.setState({ matrices: presetWins(matrixStore.matrices, data.matrices) });
        }
        if (Array.isArray(data.patchedFixtures)) store.setPatchedFixtures(data.patchedFixtures);
        if (Array.isArray(data.universes)) store.setShowUniverses(data.universes);
        if (data.fixturePositions && typeof data.fixturePositions === 'object') {
          store.setFixturePositions(data.fixturePositions);
        }
        // Rafraîchir les définitions après restauration du rig.
        if (setFixtureDefsRef) {
          try {
            clearFixtureDefCache();
            const ids = [...new Set(useShowStore.getState().patchedFixtures.map((f: any) => f?.fixtureDefId).filter(Boolean))];
            const defs = await loadFixtureDefinitions(ids);
            setFixtureDefsRef(defs);
          } catch (e4) {
            console.warn('reload fixture defs failed in loadProject:', e4);
          }
        }
        if (data.quickShow) setQs(data.quickShow);
        // Set preset name from file (ou du projet pour un .lmproj enveloppe)
        const importedPresetName = data.quickShow?.name || data.projectName || file.name.replace(/\.(lmpreset|lmshow|lmproj)$/i, '');
        useAppStore.getState().setPresetName(importedPresetName);
        if (data.sections) setSections(data.sections);
        if (data.manualCues) setManualCues(data.manualCues);
        if (data.efxTracks) setEfxTracks(data.efxTracks);
        if (data.colorTracks) setColorTracks(data.colorTracks);
        if (data.strobeTracks) setStrobeTracks(data.strobeTracks);
        if (data.dimmerTracks) setDimmerTracks(data.dimmerTracks);
        if (data.chaserTracks) setChaserTracks(data.chaserTracks);
        if (data.showTracks) setShowTracks(data.showTracks);
        if (data.sceneTracks) setSceneTracks(data.sceneTracks);
        setMatrixTracks(data.matrixTracks ?? []);
        if (data.blackoutTracks) {
          // Migrate legacy blackout data: ensure every entry has fixtureIds,
          // and every track has targetFixtureIds (fallback for engine).
          const migrated = data.blackoutTracks.map((t: any) => {
            const ids = t.targetFixtureIds ?? [];
            const entries = (t.entries || []).map((e: any) => ({
              ...e,
              fixtureIds: e.fixtureIds ?? ids,
              fixtureNames: e.fixtureNames ?? [],
            }));
            return { ...t, entries, targetFixtureIds: ids.length > 0 ? ids : [...new Set(entries.flatMap((e: any) => e.fixtureIds ?? []))] };
          });
          setBlackoutTracks(migrated);
        }
        if (data.fixtureTracks) setFixtureTracks(data.fixtureTracks);
        if (setDisabledFixtures) setDisabledFixtures(data.disabledFixtures ? new Set(data.disabledFixtures) : new Set());
        if (data.analysis) {
          if (data.audioDataBase64) {
            try {
              // Safe: handle both raw base64 (legacy) and full data: URL (from export)
              const dataUrl = pickAudioUrl(data.audioDataBase64, null) || `data:audio/mpeg;base64,${data.audioDataBase64}`;
              await audioFile.restoreWithAudio(data.analysis, dataUrl);
            } catch (e2) {
              console.error('restoreWithAudio failed in loadProject:', e2);
              audioFile.restoreAnalysis(data.analysis);
            }
          } else {
            audioFile.restoreAnalysis(data.analysis);
          }
        }
      } catch (e) {
        console.error('Failed to load project:', e);
        // Jamais d'échec silencieux : un import raté doit être visible.
        alert(`Échec de l'import du fichier :\n${e instanceof Error ? e.message : String(e)}\n\nAstuce : pour un .lmproj, le menu « Ouvrir un projet » reste la voie royale.`);
      }
      resolve();
    };
    inp.click();
  });
}

/* ─── Chip component ────────────────────────────────── */

const Chip: React.FC<{
  active?: boolean;
  onClick?: () => void;
  label: string;
  color?: string;
  icon?: React.ReactNode;
  disabled?: boolean;
  tooltip?: string;
}> = ({ active, onClick, label, color, icon, disabled, tooltip }) => (
  <button
    title={tooltip}
    disabled={disabled}
    onClick={onClick}
    className={`px-2 py-0.5 rounded text-[10px] font-medium transition-colors flex items-center gap-1 ${
      active
        ? 'bg-purple-600/30 text-purple-300 border border-purple-500/50'
        : 'bg-gray-800/50 text-gray-400 border border-gray-700/50 hover:bg-gray-700/50 hover:text-gray-300'
    } ${disabled ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'}`}
  >
    {icon && <span className="text-[11px]">{icon}</span>}
    {label}
  </button>
);

/* ─── ColorTrackInsertMenu ────────────────────────── */

const COLOR_PALETTE = ['#FF0000','#FF6600','#FFCC00','#00FF00','#00FFFF','#0066FF','#9900FF','#FF00FF','#FFFFFF','#FF9999','#99FF99','#99CCFF','#FFB366','#FF66B2','#66FFB2','#B266FF'];

/** Identifie une entrée EFX par son id stable quand elle existe, sinon par time+endTime (anciens saves). */
export const sameEfxEntry = (a: EfxTrackEntry, b: EfxTrackEntry): boolean =>
  (a.id && b.id) ? a.id === b.id : (a.time === b.time && a.endTime === b.endTime);

/* ─── QuickShowView wrapper ─────────────────────────── */

export const QuickShowView: React.FC<{ audioFile: ReturnType<typeof useAudioFileLoader> }> = ({ audioFile }) => {
  const { t } = useTranslation();
  const tab = useAppStore(s => s.quickSidebarTab);
  return (
    <div className="h-full flex flex-col bg-[#0a0a0f]">
      <div style={{ display: tab === 'autoscript' ? 'flex' : 'none' }} className="h-full flex-col">
        <AutoScriptPanel audioFile={audioFile} />
      </div>
      <div style={{ display: tab === 'colors' ? 'flex' : 'none' }} className="h-full flex-col">
        <ColorPresetsPanel />
      </div>
      <div style={{ display: tab === 'loops' ? 'flex' : 'none' }} className="h-full flex-col">
        <AutoLoopsPanel />
      </div>
    </div>
  );
};

/* ─── ColorPresetsPanel ────────────────────────────── */

const BUILTIN_PALETTES: Record<string, string> = {
  auto: 'Auto (clé détectée)', dance: 'Dance', disco: 'Disco', techno: 'Techno',
  rock: 'Rock', rnb: 'R&B', reggaeton: 'Reggaeton', latino: 'Latino',
  electro: 'Electro', house: 'House', dubstep: 'Dubstep', hiphop: 'Hip-Hop',
  funk: 'Funk', ballad: 'Ballad', warm: 'Warm', cool: 'Cool',
  neon: 'Neon', pastel: 'Pastel', monochrome: 'Monochrome', party: 'Party',
};

const SECTION_TYPES: (keyof CustomPalette)[] = ['intro', 'verse', 'chorus', 'bridge', 'drop', 'outro', 'build'];

const ColorPresetsPanel: React.FC = () => {
  const { t } = useTranslation();
  const qs = useAppStore(s => s.quickShow);
  const setQs = useAppStore(s => s.setQuickShow);
  const setCustomPalette = useAppStore(s => s.setCustomPalette);
  const clearCustomPalette = useAppStore(s => s.clearCustomPalette);
  const addColorPreset = useAppStore(s => s.addColorPreset);
  const deleteColorPreset = useAppStore(s => s.deleteColorPreset);
  const [activeTab, setActiveTab] = useState<'live' | 'sections' | 'presets'>('live');
  const [promptOpen, setPromptOpen] = useState(false);
  const presets = qs.colorPresets || [];
  const customPal = qs.customPalette || { intro: [], verse: [], chorus: [], bridge: [], drop: [], outro: [], build: [] };

  // Resolve active palette colors
  const activeColors = useMemo(
    () => resolvePaletteColors(qs.colorScheme || 'auto', { musicStyle: qs.musicStyle, userPreset: qs.userPreset }),
    [qs.colorScheme, qs.musicStyle, qs.userPreset],
  );

  // Change a single color in the active palette (updates userPreset + switches to 'user' scheme)
  const handleActiveColorChange = useCallback((idx: number, color: string) => {
    const newColors = [...activeColors];
    newColors[idx] = color;
    setQs({ userPreset: newColors, colorScheme: 'user' });
  }, [activeColors, setQs]);

  // Modale couleur Light Maestro (les inputs natifs cachés + clic programmatique
  // ne déclenchent pas fiablement l'événement change sous Electron).
  const [colorModal, setColorModal] = useState<
    | { mode: 'add-active' }
    | { mode: 'edit-active'; idx: number }
    | { mode: 'add-section'; section: keyof CustomPalette }
    | { mode: 'edit-section'; section: keyof CustomPalette; idx: number }
    | null
  >(null);

  // Add a color to the active palette
  const handleAddActiveColor = useCallback(() => {
    setColorModal({ mode: 'add-active' });
  }, []);

  // Remove a color from the active palette
  const handleRemoveActiveColor = useCallback((idx: number) => {
    if (activeColors.length <= 1) return;
    const newColors = activeColors.filter((_, i) => i !== idx);
    setQs({ userPreset: newColors, colorScheme: 'user' });
  }, [activeColors, setQs]);

  // Change color scheme
  const handleColorSchemeChange = useCallback((scheme: string) => {
    setQs({
      colorScheme: scheme,
      // Reset userPreset when switching to a built-in palette so resolvePaletteColors works
      ...(scheme !== 'user' ? { userPreset: resolvePaletteColors(scheme, { musicStyle: qs.musicStyle }) } : {}),
    });
  }, [setQs, qs.musicStyle]);

  // Per-section: add a color
  const handleSectionAddColor = useCallback((sectionType: keyof CustomPalette) => {
    setColorModal({ mode: 'add-section', section: sectionType });
  }, []);

  // Per-section: edit a color
  const handleSectionColorEdit = useCallback((sectionType: keyof CustomPalette, idx: number) => {
    setColorModal({ mode: 'edit-section', section: sectionType, idx });
  }, []);

  // Per-section: remove a color
  const handleSectionColorRemove = useCallback((sectionType: keyof CustomPalette, idx: number) => {
    const arr = (customPal[sectionType] || []).filter((_, i) => i !== idx);
    setCustomPalette({ [sectionType]: arr });
  }, [customPal, setCustomPalette]);

  // Per-section: reset
  const handleSectionReset = useCallback((sectionType: keyof CustomPalette) => {
    setCustomPalette({ [sectionType]: [] });
  }, [setCustomPalette]);

  return (
    <div className="flex-1 flex flex-col overflow-y-auto">
      {/* Header */}
      <div className="p-4 pb-0">
        <h2 className="text-lg font-semibold text-gray-200 mb-3 flex items-center gap-2">
          <Palette className="w-5 h-5 text-pink-400" />
          {t('sidebar.colorPresets') || 'Gestionnaire de Palette'}
        </h2>

        {/* Tab switcher */}
        <div className="flex gap-0.5 bg-gray-800/30 rounded-lg p-0.5 mb-4">
          {(['live', 'sections', 'presets'] as const).map((key) => (
            <button
              key={key}
              onClick={() => setActiveTab(key)}
              className={`flex-1 px-3 py-1.5 rounded-md text-[11px] font-medium transition-colors ${
                activeTab === key
                  ? 'bg-purple-600/30 text-purple-300'
                  : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              {key === 'live' ? t('quickshow.paletteActiveTab') : key === 'sections' ? t('quickshow.paletteSectionsTab') : t('quickshow.palettePresetsTab')}
            </button>
          ))}
        </div>
      </div>

      {/* ── Tab: Palette Active ── */}
      {activeTab === 'live' && (
        <div className="px-4 pb-4 space-y-4">
          {/* Color scheme selector */}
          <div className="bg-[#0d0d14] border border-gray-800/50 rounded-lg p-3">
            <label className="text-[10px] text-gray-500 uppercase tracking-wider block mb-2">{t('quickshow.paletteStyle')}</label>
            <div className="flex flex-wrap gap-1">
              {Object.entries(BUILTIN_PALETTES).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => handleColorSchemeChange(key)}
                  className={`px-2 py-1 rounded text-[10px] transition-colors ${
                    qs.colorScheme === key
                      ? 'bg-purple-600/30 text-purple-300 border border-purple-500/40'
                      : 'bg-gray-800/40 text-gray-400 border border-gray-700/30 hover:bg-gray-700/40'
                  }`}
                >
                  {key === 'auto' ? t('quickshow.autoDetected') : label}
                </button>
              ))}
            </div>
          </div>

          {/* Active palette preview */}
          <div className="bg-[#0d0d14] border border-gray-800/50 rounded-lg p-3">
            <div className="flex items-center justify-between mb-3">
              <label className="text-[10px] text-gray-500 uppercase tracking-wider">
                {t('quickshow.activeColors')}
                <span className="text-gray-600 ml-1">
                  ({qs.colorScheme === 'user' ? t('quickshow.customized') : qs.colorScheme})
                </span>
              </label>
              <button
                onClick={handleAddActiveColor}
                className="px-2 py-0.5 rounded text-[10px] text-purple-400 border border-purple-500/30 hover:bg-purple-600/20 transition-colors"
              >
                {t('quickshow.addColorBtn')}
              </button>
            </div>
            <div className="flex flex-wrap gap-2 items-center">
              {activeColors.map((color, i) => (
                <div key={i} className="relative group">
                  <button
                    onClick={() => setColorModal({ mode: 'edit-active', idx: i })}
                    className="w-10 h-10 rounded-full border-2 border-gray-600 hover:border-purple-400 hover:scale-110 transition-all cursor-pointer shadow-lg"
                    style={{ backgroundColor: color }}
                    title={t('quickshow.clickToEdit')}
                  />
                  <button
                    onClick={(e) => { e.stopPropagation(); handleRemoveActiveColor(i); }}
                    className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-red-600/80 text-white text-[8px] flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity hover:bg-red-500"
                    title={t('common.delete')}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ── Tab: Par Section ── */}
      {activeTab === 'sections' && (
        <div className="px-4 pb-4 space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-[10px] text-gray-500 uppercase tracking-wider">
              {t('quickshow.customPaletteHint')}
            </p>
            <button
              onClick={() => clearCustomPalette()}
              className="px-2 py-0.5 rounded text-[10px] text-red-400 border border-red-500/20 hover:bg-red-600/10 transition-colors"
            >
              {t('common.resetAll')}
            </button>
          </div>
          {SECTION_TYPES.map(st => {
            const colors = customPal[st] || [];
            const hasCustom = colors.length > 0;
            return (
              <div key={st} className="bg-[#0d0d14] border border-gray-800/50 rounded-lg p-3">
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    <span
                      className="w-3 h-3 rounded-full"
                      style={{ backgroundColor: SECTION_COLORS[st] || '#4b5563' }}
                    />
                    <span className="text-xs font-medium text-gray-300 capitalize">{t(`autoscript.sectionTypes.${st}`, { defaultValue: st })}</span>
                    {!hasCustom && (
                      <span className="text-[9px] text-gray-600">{t('quickshow.globalPalette')}</span>
                    )}
                  </div>
                  <div className="flex gap-1">
                    <button
                      onClick={() => handleSectionAddColor(st)}
                      className="px-2 py-0.5 rounded text-[10px] text-purple-400 border border-purple-500/30 hover:bg-purple-600/20 transition-colors"
                    >
                      {t('quickshow.addColorShort')}
                    </button>
                    {hasCustom && (
                      <button
                        onClick={() => handleSectionReset(st)}
                        className="px-2 py-0.5 rounded text-[10px] text-red-400 border border-red-500/20 hover:bg-red-600/10 transition-colors"
                      >
                        {t('common.reset')}
                      </button>
                    )}
                  </div>
                </div>
                {hasCustom ? (
                  <div className="flex flex-wrap gap-2">
                    {colors.map((color, ci) => (
                      <div key={ci} className="relative group">
                        <button
                          onClick={() => handleSectionColorEdit(st, ci)}
                          className="w-9 h-9 rounded-full border-2 border-gray-600 hover:border-purple-400 hover:scale-110 transition-all cursor-pointer"
                          style={{ backgroundColor: color }}
                          title={t('quickshow.colorClickToEdit', { color })}
                        />
                        <button
                          onClick={(e) => { e.stopPropagation(); handleSectionColorRemove(st, ci); }}
                          className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-red-600/80 text-white text-[8px] flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity hover:bg-red-500"
                          title={t('common.delete')}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5 opacity-30">
                    {activeColors.slice(0, 4).map((color, i) => (
                      <span key={i} className="w-6 h-6 rounded-full border border-gray-700" style={{ backgroundColor: color }} />
                    ))}
                    <span className="text-[10px] text-gray-600 self-center ml-1">{t('quickshow.inherited')}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* ── Tab: Presets ── */}
      {activeTab === 'presets' && (
        <div className="px-4 pb-4 space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-[10px] text-gray-500 uppercase tracking-wider">
              {t('quickshow.savedPalettes')}
            </p>
            <button
              onClick={() => setPromptOpen(true)}
              className="px-2 py-0.5 rounded text-[10px] text-purple-400 border border-purple-500/30 hover:bg-purple-600/20 transition-colors"
            >
              {t('quickshow.saveActivePalette')}
            </button>
          </div>
          {presets.length === 0 ? (
            <div className="bg-[#0d0d14] border border-gray-800/50 rounded-lg p-6 text-center">
              <Palette className="w-8 h-8 text-gray-700 mx-auto mb-2" />
              <p className="text-xs text-gray-500">{t('quickshow.noSavedPreset')}</p>
              <p className="text-[10px] text-gray-600 mt-1">
                {t('quickshow.createPaletteHint')}
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {presets.map(p => (
                <div key={p.id} className="bg-[#0d0d14] border border-gray-800/50 rounded-lg p-3">
                  <div className="flex items-center gap-3">
                    <div className="flex gap-1">
                      {p.colors.slice(0, 6).map((c, i) => (
                        <span key={i} className="w-4 h-4 rounded-full border border-gray-600" style={{ backgroundColor: c }} />
                      ))}
                    </div>
                    <span className="text-sm text-gray-300 flex-1">{p.name}</span>
                    <button
                      onClick={() => {
                        // Apply this preset: switch to user scheme with these colors
                        setQs({ userPreset: p.colors, colorScheme: 'user' });
                      }}
                      className="text-[10px] px-2 py-1 bg-purple-600/20 rounded text-purple-300 hover:bg-purple-600/30 transition-colors"
                    >
                      {t('quickshow.apply')}
                    </button>
                    <button
                      onClick={() => deleteColorPreset(p.id)}
                      className="text-[10px] px-2 py-1 text-red-400 hover:bg-red-600/10 rounded transition-colors"
                    >
                      {t('common.delete')}
                    </button>
                  </div>
                  {/* Color hex codes */}
                  <div className="mt-2 flex flex-wrap gap-0.5">
                    {p.colors.map((c, i) => (
                      <code key={i} className="text-[8px] bg-gray-900/60 px-1 py-0.5 rounded text-gray-600 font-mono">{c}</code>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Footer hint */}
      <div className="px-4 py-2 border-t border-gray-800/30 mt-auto">
        <p className="text-[9px] text-gray-700">
          {t('quickshow.paletteSectionHint')}
        </p>
      </div>
      {promptOpen && (
        <PromptModal
          title={t('quickshow.presetNameTitle')}
          onCancel={() => setPromptOpen(false)}
          onOk={(name) => { addColorPreset(name, activeColors); setPromptOpen(false); }}
        />
      )}
      {colorModal && (() => {
        const initial =
          colorModal.mode === 'edit-active' ? (activeColors[colorModal.idx] || '#ffffff')
          : colorModal.mode === 'edit-section' ? ((customPal[colorModal.section] || [])[colorModal.idx] || '#ffffff')
          : colorModal.mode === 'add-section' ? (SECTION_COLORS[colorModal.section] || '#ff0064')
          : '#ffffff';
        const title =
          colorModal.mode === 'add-active' ? t('quickshow.addColorTitle')
          : colorModal.mode === 'edit-active' ? t('quickshow.editColorTitle')
          : colorModal.mode === 'add-section' ? t('quickshow.addColorSection', { section: colorModal.section })
          : t('quickshow.editColorSection', { section: colorModal.section });
        return (
          <ColorPickerModal
            title={title}
            initial={initial}
            onClose={() => setColorModal(null)}
            onPick={(color) => {
              if (colorModal.mode === 'add-active') {
                setQs({ userPreset: [...activeColors, color], colorScheme: 'user' });
              } else if (colorModal.mode === 'edit-active') {
                handleActiveColorChange(colorModal.idx, color);
              } else if (colorModal.mode === 'add-section') {
                const st = colorModal.section;
                setCustomPalette({ [st]: [...(customPal[st] || []).slice(0, 5), color] });
              } else {
                const st = colorModal.section;
                const arr = [...(customPal[st] || [])];
                arr[colorModal.idx] = color;
                setCustomPalette({ [st]: arr });
              }
              setColorModal(null);
            }}
          />
        );
      })()}
    </div>
  );
};

/* ─── AutoScriptPanel ───────────────────────────────── */

const AutoScriptPanel: React.FC<{ audioFile: ReturnType<typeof useAudioFileLoader> }> = ({ audioFile }) => {
  const { t } = useTranslation();
  const qs = useAppStore(s => s.quickShow);
  const setQs = useAppStore(s => s.setQuickShow);
  const [sections, setSections] = useState<TrackSection[]>([]);
  const [key, setKey] = useState(0);
  const [seratoRefresh, setSeratoRefresh] = useState(0);
  const [picker, setPicker] = useState<{ idx: number; x: number; y: number } | null>(null);

  const [gradientPicker, setGradientPicker] = useState(null);  const a = audioFile.analysis;
  const [hasEverHadAnalysis, setHasEverHadAnalysis] = useState(false);
  if (a && !hasEverHadAnalysis) setHasEverHadAnalysis(true);
  const stableAnalysis = useRef(a);
  if (a) stableAnalysis.current = a;
  const resolvedAnalysis = a || stableAnalysis.current;

  useEffect(() => {
    const filePath = (audioFile.file as any)?.path as string | undefined;
    if (!filePath) return;
    let alive = true;
    void loadSeratoAnalysis(filePath).then(() => {
      if (alive) setSeratoRefresh((value) => value + 1);
    });
    return () => { alive = false; };
  }, [audioFile.file]);

  // Sync detected genre from audio analysis to musicStyle — SAUF si l'utilisateur
  // a choisi un style manuellement (musicStyleManual) : la détection heuristique
  // est imperfecte (latino → rock) et ne doit PAS écraser une décision explicite.
  useEffect(() => {
    const ga = resolvedAnalysis;
    if (!ga) return;
    if (qs.musicStyleManual) return;
    try {
      const g = JSON.parse(ga.genre || '{}');
      if (g.genre && g.genre !== qs.musicStyle) {
        setQs({ musicStyle: g.genre });
      }
    } catch { /* ignore parse errors */ }
  }, [resolvedAnalysis]);

  const patchedFixtures = useShowStore(s => s.patchedFixtures);
  const fixtureGroups = useShowStore(s => s.fixtureGroups);
  const universes = useShowStore(s => s.universes);
  const fixturePositions = useShowStore(s => s.fixturePositions);
  const [selectedGroupId, setSelectedGroupId] = useState<string>('');
  const [dmxOutputEnabled, setDmxOutputEnabled] = useState(true);
  const dryRunMode = useAppStore((state) => state.dmxDryRun);
  const setDryRunMode = useAppStore((state) => state.setDmxDryRun);
  const [frozen, setFrozen] = useState(false);
  const frozenRef = useRef(false);
  const forceDropRef = useRef(false);
  const [dmxCues, setDmxCues] = useState<DmxCue[]>([]);
  const dmxCuesRef = useRef<DmxCue[]>([]);
  const lastDmxCuesRef = useRef<DmxCue[]>([]);
  // A/B comparison
  const [cuesB, setCuesB] = useState<any[]>([]);
  const [showB, setShowB] = useState(false);
  const [compareStyle, setCompareStyle] = useState<string>('house');
  const lastEnrichedCuesRef = useRef<EnrichedCue[]>([]);
  const overrideCuesRef = useRef<DmxCue[]>([]);
  const [syncMode, setSyncMode] = useState<'internal' | 'manual' | 'tap'>('internal');
  const [manualBpm, setManualBpm] = useState(128);
  const [showForceColor, setShowForceColor] = useState(false);
  const forceColorRef = useRef<HTMLDivElement>(null);
  const [showScenePicker, setShowScenePicker] = useState(false);
  const [showChaserPicker, setShowChaserPicker] = useState(false);
  const scenePickerRef = useRef<HTMLDivElement>(null);
  const chaserPickerRef = useRef<HTMLDivElement>(null);
  // Electron 21+ has no window.prompt() — inline modal for preset naming
  const [promptAction, setPromptAction] = useState<'save' | 'export' | null>(null);
  const [manualCues, setManualCues] = useState<DmxCue[]>([]);
  const [disabledFixtures, setDisabledFixtures] = useState<Set<string>>(new Set());
  const disabledFixturesRef = useRef<Set<string>>(new Set());
  // Vue 3D par preset (pont + musiciens)
  const [qsMusicians, setQsMusicians] = useState<MusicianRoster>({});
  const [qsStageScene, setQsStageScene] = useState<StageScene>('empty');
  // Camera + toolbar state of the floating 3D view. Persisted with the preset
  // so that reloading the preset restores the view the user configured.
  const [qsView3D, setQsView3D] = useState<View3DState | undefined>(undefined);
  disabledFixturesRef.current = disabledFixtures;
  const [efxTracks, setEfxTracks] = useState<EfxTrack[]>([]);
  const [colorTracks, setColorTracks] = useState<ColorTrack[]>([]);
  const colorTracksRef = useRef<ColorTrack[]>([]);
  colorTracksRef.current = colorTracks;
  const [strobeTracks, setStrobeTracks] = useState<StrobeTrack[]>([]);
  const strobeTracksRef = useRef<StrobeTrack[]>([]);
  strobeTracksRef.current = strobeTracks;
  const [dimmerTracks, setDimmerTracks] = useState<DimmerTrack[]>([]);
  const dimmerTracksRef = useRef<DimmerTrackRef[]>([]);
  dimmerTracksRef.current = dimmerTracks as any;
  const [chaserTracks, setChaserTracks] = useState<ChaserTrack[]>([]);
  const chaserTracksRef = useRef<ChaserTrackRef[]>([]);
  chaserTracksRef.current = chaserTracks as any;
  const [showTracks, setShowTracks] = useState<ShowTrack[]>([]);
  const showTracksRef = useRef<ShowTrack[]>([]);
  showTracksRef.current = showTracks as any;
  const [sceneTracks, setSceneTracks] = useState<SceneTrack[]>([]);
  const sceneTracksRef = useRef<SceneTrack[]>([]);
  sceneTracksRef.current = sceneTracks as any;
  const [matrixTracks, setMatrixTracks] = useState<MatrixTrack[]>([]);
  const matrixTracksRef = useRef<MatrixTrack[]>([]);
  matrixTracksRef.current = matrixTracks as any;
  const [blackoutTracks, setBlackoutTracks] = useState<BlackoutTrack[]>([]);
  const blackoutTracksRef = useRef<BlackoutTrack[]>([]);
  blackoutTracksRef.current = blackoutTracks as any;
  const matricesRef = useRef<any[]>([]);
  const [fixtureTracks, setFixtureTracks] = useState<FixtureTrack[]>([]);
  const fixtureTracksRef = useRef<FixtureTrack[]>([]);
  fixtureTracksRef.current = fixtureTracks;
  const fixtureGroupsRef = useRef<{ id: string; fixtureIds: string[] }[]>([]);
  fixtureGroupsRef.current = useShowStore.getState().fixtureGroups;
  const chasersRef = useRef<any[]>([]);
  chasersRef.current = useShowStore.getState().chasers;
  const scenesRef = useRef<any[]>([]);
  scenesRef.current = useShowStore.getState().scenes;
  const showsRef = useRef<any[]>([]);
  const efxTracksRef = useRef<EfxTrack[]>([]);
  efxTracksRef.current = efxTracks;
  const panTiltLimitsRef = useRef<{ pan: number; tilt: number; perFixture?: Record<string, { pan: number; tilt: number }> }>({ pan: 128, tilt: 128, perFixture: {} });
  panTiltLimitsRef.current = {
    pan: halfDegToDmxOffset(qs.panMaxDeg ?? 270, 'pan'),
    tilt: halfDegToDmxOffset(qs.tiltMaxDeg ?? 90, 'tilt'),
    perFixture: Object.fromEntries(
      patchedFixtures.map(pf => {
        const degPan = qs.forcedPanMaxDeg?.[pf.id] ?? qs.panMaxDeg ?? 270;
        const degTilt = qs.forcedTiltMaxDeg?.[pf.id] ?? qs.tiltMaxDeg ?? 90;
        return [pf.id, { pan: halfDegToDmxOffset(degPan, 'pan'), tilt: halfDegToDmxOffset(degTilt, 'tilt') }];
      }),
    ),
  };
  const effectsRef = useRef<any[]>([]);
  effectsRef.current = useShowStore.getState().effects;

  const setForcedPanMax = useCallback((fixtureId: string, deg: number | null) => {
    const m = { ...(qs.forcedPanMaxDeg || {}) };
    if (deg === null) delete m[fixtureId]; else m[fixtureId] = deg;
    setQs({ forcedPanMaxDeg: m });
  }, [qs.forcedPanMaxDeg, setQs]);
  const setForcedTiltMax = useCallback((fixtureId: string, deg: number | null) => {
    const m = { ...(qs.forcedTiltMaxDeg || {}) };
    if (deg === null) delete m[fixtureId]; else m[fixtureId] = deg;
    setQs({ forcedTiltMaxDeg: m });
  }, [qs.forcedTiltMaxDeg, setQs]);

  const fixtureDefsRef = useRef<Map<string, DmxFixtureDefinition>>(new Map());
  const cuesRef = useRef<any[]>([]);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [efxContextMenu, setEfxContextMenu] = useState<{ trackId: string; time: number; x: number; y: number } | null>(null);
  const [efxEntryMenu, setEfxEntryMenu] = useState<{ trackId: string; entry: EfxTrackEntry; x: number; y: number } | null>(null);
  const efxContextRef = useRef<HTMLDivElement>(null);
  const efxEntryMenuRef = useRef<HTMLDivElement>(null);

  const sceneEntities = useShowStore(s => s.scenes);
  const sceneFolders = useShowStore(s => s.sceneFolders);
  const chaserEntities = useShowStore(s => s.chasers);
  const showEntities = useShowStore(s => s.shows);
  showsRef.current = showEntities;
  const cueListEntities = useShowStore(s => s.cueLists);
  const effectEntities = useShowStore(s => s.effects).filter((e: any) => !e.id.startsWith('builtin-efx-'));
  const entitySceneList = useMemo(() => sceneEntities.map(s => ({ id: s.id, name: s.name, folder: s.folder })), [sceneEntities]);
  const entityChaserList = useMemo(() => chaserEntities.map(c => ({ id: c.id, name: c.name })), [chaserEntities]);
  const entityCueListList = useMemo(() => cueListEntities.map(cl => ({ id: cl.id, name: cl.name })), [cueListEntities]);
  const entityEffectList = useMemo(() => effectEntities.map(e => ({ id: e.id, name: e.name })), [effectEntities]);
  const matrixEntities = useRgbMatrixStore(s => s.matrices);
  const entityMatrixList = useMemo(
    () => matrixEntities.map(m => ({ id: m.id, name: m.name, groupId: m.groupId })),
    [matrixEntities],
  );
  matricesRef.current = matrixEntities as any;

  useEffect(() => {
    (window as any).__lm_loadAudioFile = async (file: File) => { await audioFile.loadFile(file); audioFile.play(); };
    (window as any).__lm_triggerPlay = () => { if (audioFile.isPlaying) audioFile.pause(); else audioFile.play(); };
    (window as any).__lm_setDmxCues = (cues: DmxCue[]) => { dmxCuesRef.current = cues; setDmxCues(cues); };
    (window as any).__lm_setQuickShow = (qs: any) => { setQs(qs); };
    return () => {
      delete (window as any).__lm_loadAudioFile;
      delete (window as any).__lm_triggerPlay;
      delete (window as any).__lm_setDmxCues;
      delete (window as any).__lm_setQuickShow;
    };
  }, [audioFile, a, sections, qs, setQs, setSections, manualCues, efxTracks, setEfxTracks]);

  const [tapBpm, setTapBpm] = useState(0);
  const tapRef = useRef<number[]>([]);
  const [fixtureDefs, setFixtureDefs] = useState<Map<string, DmxFixtureDefinition>>(new Map());

  // ── Alerte compatibilité matrice RGB (scènes pré-enregistrées) ──
  // Fixtures des groupes visés par les pistes matrix SANS canal RGB ni roue
  // couleur : elles resteront noires → bannière rouge très visible.
  const matrixTrackWarnings = useMemo(() => {
    const ids = new Set<string>();
    for (const t of matrixTracks) {
      for (const e of t.entries ?? []) if (e.matrixId) ids.add(e.matrixId);
    }
    const names: string[] = [];
    const seen = new Set<string>();
    const byId = new Map(patchedFixtures.map(f => [f.id, f]));
    for (const mid of ids) {
      const mx = matrixEntities.find((m: any) => m.id === mid);
      if (!mx) continue;
      const grp = fixtureGroups.find(g => g.id === mx.groupId);
      if (!grp) continue;
      const groupFixtures = grp.fixtureIds.map(id => byId.get(id)).filter(Boolean);
      for (const inc of findIncompatibleFixtures(groupFixtures as never[], (id) => fixtureDefs.get(id))) {
        if (!seen.has(inc.id)) { seen.add(inc.id); names.push(inc.name); }
      }
    }
    return names;
  }, [matrixTracks, matrixEntities, fixtureGroups, patchedFixtures, fixtureDefs]);

  // Moving-head fixtures (those with pan/tilt channels) — for per-head limit overrides
  const movingHeads = useMemo(() => {
    return patchedFixtures.filter(pf => {
      const def = fixtureDefs.get(pf.fixtureDefId);
      if (!def) return false;
      const fa = analyzeChannels(pf, def);
      return (fa.panOffsets?.length || 0) > 0 || (fa.tiltOffsets?.length || 0) > 0;
    });
  }, [patchedFixtures, fixtureDefs]);

  const firedRef = useRef<Set<string>>(new Set());

  /* ─── Undo/redo ──────────────────────────────────── */
  const undoHistoryRef = useRef<{ sections: TrackSection[]; manual: DmxCue[]; efx: EfxTrack[]; fixtureTracks: FixtureTrack[]; colorTracks: ColorTrack[]; strobeTracks: StrobeTrack[]; dimmerTracks: DimmerTrack[]; chaserTracks: ChaserTrack[]; showTracks: ShowTrack[]; sceneTracks: SceneTrack[]; blackoutTracks: BlackoutTrack[]; disabledFixtures: Set<string> }[]>([]);
  const redoHistoryRef = useRef<{ sections: TrackSection[]; manual: DmxCue[]; efx: EfxTrack[]; fixtureTracks: FixtureTrack[]; colorTracks: ColorTrack[]; strobeTracks: StrobeTrack[]; dimmerTracks: DimmerTrack[]; chaserTracks: ChaserTrack[]; showTracks: ShowTrack[]; sceneTracks: SceneTrack[]; blackoutTracks: BlackoutTrack[]; disabledFixtures: Set<string> }[]>([]);
  const canUndo = undoHistoryRef.current.length > 0;
  const canRedo = redoHistoryRef.current.length > 0;

  const pushHistory = useCallback(() => {
    undoHistoryRef.current.push({
      sections: [...sections],
      manual: [...manualCues],
      efx: [...efxTracks],
      fixtureTracks: [...fixtureTracks],
      colorTracks: [...colorTracks],
      strobeTracks: [...strobeTracks],
      dimmerTracks: [...dimmerTracks],
      chaserTracks: [...chaserTracks],
      showTracks: [...showTracks],
      sceneTracks: [...sceneTracks],
      blackoutTracks: [...blackoutTracks],
      disabledFixtures: new Set(disabledFixtures),
    });
    redoHistoryRef.current = [];
  }, [sections, manualCues, efxTracks, fixtureTracks, colorTracks, strobeTracks, dimmerTracks, chaserTracks, showTracks, sceneTracks, blackoutTracks, disabledFixtures]);

    const restoreState = (state: any) => {
    setSections(state.sections);
    setManualCues(state.manual);
    setEfxTracks(state.efx);
    setFixtureTracks(state.fixtureTracks);
    setColorTracks(state.colorTracks);
    setStrobeTracks(state.strobeTracks);
    setDimmerTracks(state.dimmerTracks);
    setChaserTracks(state.chaserTracks || []);
    setShowTracks(state.showTracks || []);
    setSceneTracks(state.sceneTracks || []);
    setBlackoutTracks(state.blackoutTracks || []);
    setDisabledFixtures(state.disabledFixtures || new Set<string>());
  };
  const saveState = () => ({
    sections: [...sections], manual: [...manualCues], efx: [...efxTracks],
    fixtureTracks: [...fixtureTracks], colorTracks: [...colorTracks],
    strobeTracks: [...strobeTracks], dimmerTracks: [...dimmerTracks],
    chaserTracks: [...chaserTracks], showTracks: [...showTracks], sceneTracks: [...sceneTracks],
    blackoutTracks: [...blackoutTracks],
    disabledFixtures: new Set(disabledFixtures),
  });

  const undo = useCallback(() => {
    const state = undoHistoryRef.current.pop();
    if (!state) return;
    redoHistoryRef.current.push(saveState());
    restoreState(state);
  }, [sections, manualCues, efxTracks, fixtureTracks, colorTracks, strobeTracks, dimmerTracks, chaserTracks, showTracks, sceneTracks, blackoutTracks, disabledFixtures]);

  const redo = useCallback(() => {
    const state = redoHistoryRef.current.pop();
    if (!state) return;
    undoHistoryRef.current.push(saveState());
    restoreState(state);
  }, [sections, manualCues, efxTracks, fixtureTracks, colorTracks, strobeTracks, dimmerTracks, chaserTracks, showTracks, sceneTracks, blackoutTracks]);

  // Keyboard shortcuts: Ctrl+Z / Ctrl+Y
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Ne pas voler Ctrl+Z/Y dans une saisie (textarea/input) : le panneau
      // AI doit garder l'undo natif de SON texte, pas l'undo des pistes.
      const tgt = e.target as HTMLElement | null;
      if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.tagName === 'SELECT' || tgt.isContentEditable)) return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'y') {
        e.preventDefault();
        redo();
      }
      // Ctrl+Shift+Z = redo (common alternative)
      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && e.shiftKey) {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [undo, redo]);

  const handleToggleFixture = useCallback((fixtureId: string) => {
    pushHistory();
    setDisabledFixtures(prev => {
      const next = new Set(prev);
      if (next.has(fixtureId)) { next.delete(fixtureId); }
      else { next.add(fixtureId); }
      return next;
    });
  }, [pushHistory]);

  const clearAudio = useCallback(() => {
    pushHistory();
    setSections([]);
    setManualCues([]);
    setEfxTracks([]);
    setColorTracks([]);
    setStrobeTracks([]);
    setDimmerTracks([]);
    setFixtureTracks([]);
    setDisabledFixtures(new Set());
    // Reset audio file + analysis
    audioFile.clear();
  }, [pushHistory, audioFile]);

  /* ─── Custom palettes ────────────────────────────── */
  const lastAnalysisGenreRef = useRef<string>('');

  useEffect(() => {
    if (resolvedAnalysis?.genre && resolvedAnalysis.genre !== lastAnalysisGenreRef.current) {
      lastAnalysisGenreRef.current = resolvedAnalysis.genre;
      try {
        const g = JSON.parse(resolvedAnalysis.genre);
        // Chaque nouvel audio (nouveau genre détecté) re-synchronise la palette
        // sur l'ambiance déterminée. Un choix manuel persiste tant qu'on garde
        // le même genre ; dès qu'un nouvel audio change d'ambiance, on le suit.
        // SAUF style manuel : la palette suit le choix de l'utilisateur (la
        // détection étant imperfecte, elle ne doit pas imposer son ambiance).
        if (qs.musicStyleManual && qs.musicStyle) {
          setQs({ colorScheme: qs.musicStyle });
        } else {
          setQs({ colorScheme: g.palette || 'auto' });
        }
      } catch {
        setQs({ colorScheme: 'auto' });
      }
    }
  }, [resolvedAnalysis]);

  const [customPal, setCustomPal] = useState<CustomPalette>(() => qs.customPalette || {
    intro: [], verse: [], chorus: [], bridge: [], drop: [], outro: [], build: [],
  });

  const triggerAddColor = useCallback((sectionType: keyof CustomPalette) => {
    const defaultColor = SECTION_COLORS[sectionType] || '#ff0064';
    const currentLen = (customPal[sectionType] || []).length;
    setPicker(null);
    setGradientPicker({ sectionType, colorIdx: currentLen, startColor: defaultColor, endColor: defaultColor, constantColor: false });
  }, [customPal]);


  const handleColorPick = useCallback((sectionType: string, colorIdx: number) => {
    const currentColor = (customPal[sectionType] || [])[colorIdx] || '#ff0000';
    setPicker(null);
    setGradientPicker({ sectionType, colorIdx, startColor: currentColor, endColor: currentColor, constantColor: false });
  }, [customPal]);

  // Remove a custom color from a section palette (right-click in picker)
  const removeCustomColor = useCallback((sectionType: string, colorIdx: number) => {
    const key = sectionType as keyof CustomPalette;
    const arr = (customPal[key] || []).filter((_, i) => i !== colorIdx);
    const newPal = { ...customPal, [key]: arr };
    setCustomPal(newPal);
    setQs({ customPalette: newPal });
  }, [customPal, setCustomPal, setQs]);

  // Reset one section's custom colors
  const resetSectionColors = useCallback((sectionType: string) => {
    const key = sectionType as keyof CustomPalette;
    const newPal = { ...customPal, [key]: [] };
    setCustomPal(newPal);
    setQs({ customPalette: newPal });
  }, [customPal, setCustomPal, setQs]);

  // Reset all custom colors
  const resetAllCustomColors = useCallback(() => {
    const empty: CustomPalette = { intro: [], verse: [], chorus: [], bridge: [], drop: [], outro: [], build: [] };
    setCustomPal(empty);
    setQs({ customPalette: empty, customGradients: {} });
  }, [setCustomPal, setQs]);


  const handleForceColor = useCallback((fixtureId: string, color: string) => {
    const fc = { ...(qs.forcedColors || {}), [fixtureId]: color };
    setQs({ forcedColors: fc });
  }, [qs.forcedColors, setQs]);

  const handleForceStrobe = useCallback((fixtureId: string, active: boolean) => {
    const fs = { ...(qs.forcedStrobe || {}), [fixtureId]: active };
    setQs({ forcedStrobe: fs });
  }, [qs.forcedStrobe, setQs]);

  /* ─── Pre load fixture defs ──────────────────────── */
  useEffect(() => {
    if (patchedFixtures.length === 0) return;
    const ids = [...new Set(patchedFixtures.map(f => f.fixtureDefId))];
    loadFixtureDefinitions(ids).then(setFixtureDefs).catch(() => {});
  }, [patchedFixtures]);

  /* ─── Section change handlers ────────────────────── */
  const onSelChange = useCallback((startTime: number, endTime: number, type: string) => {
    pushHistory();
    setSections(prev => applySectionChange(prev, startTime, endTime, type as TrackSection['type']));
  }, [pushHistory, setSections]);

  const changeType = useCallback((idx: number, type: TrackSection['type']) => {
    pushHistory();
    setSections(prev => prev.map((s, i) => i === idx ? { ...s, type, color: SECTION_COLORS[type] || '#4b5563' } : s));
  }, [pushHistory]);

  const [sectionModal, setSectionModal] = useState<{ idx: number } | null>(null);
  const onSectionClick = useCallback((idx: number) => {
    setSectionModal({ idx });
  }, []);

  /* ─── Structure IA — All-In-One systématique (option B, offline) ───
   * Par défaut : à chaque nouvel audio analysé, si l'outil externe est
   * dispo (python + all-in-one-infer), sa structure remplace celle du
   * moteur local. Sinon on garde le moteur local, sans bloquer.
   */
  // Par défaut : moteur interne SEUL — aucun Python lancé d'office.
  // L'auto-IA est un choix explicite (case « auto »), persisté en local.
  const [aiAuto, setAiAuto] = useState(() => {
    try { return localStorage.getItem('lm-ai-auto') === '1'; } catch { return false; }
  });
  /** Sections IA conservées à part + source affichée (bascule IA/Local sans recalcul). */
  const [aiSections, setAiSections] = useState<TrackSection[] | null>(null);
  const [sectionSource, setSectionSource] = useState<'ai' | 'local'>('ai');
  /** Modèle IA : ensemble précis (8 folds, lent) ou fold unique rapide (~8x plus vite). */
  const [aiModel, setAiModel] = useState(() => {
    try { return localStorage.getItem('lm-ai-model') || 'harmonix-all'; }
    catch { return 'harmonix-all'; }
  });
  const [aiStatus, setAiStatus] = useState<{ phase: 'idle' | 'checking' | 'running' | 'error'; msg: string }>({ phase: 'idle', msg: '' });
  /** Outil IA détecté (true), absent (false) ou pas encore vérifié (null).
   *  Quand il est là, l'UI ne parle que de Structure IA : le moteur local
   *  reste un filet invisible, jamais mentionné. */
  const [aiAvailable, setAiAvailable] = useState<boolean | null>(null);
  const aiAppliedKeyRef = useRef<string | null>(null);
  const aiRunningRef = useRef(false);
  /** Choix manuel explicite de l'utilisateur (bascule IA/Local) : l'auto ne l'écrase jamais. */
  const userPickedLocalRef = useRef(false);

  const applyAllInOneJson = useCallback((jsonText: string) => {
    const mapped = mapAllInOneToSections(parseAllInOneJson(jsonText), resolvedAnalysis?.duration);
    setAiSections(mergeAdjacentSections(mapped.sections));
    setSectionSource('ai');
    console.info(
      '[allinone-import]',
      mapped.sections.map((s) => `${s.type} ${s.startTime.toFixed(2)}-${s.endTime.toFixed(2)}`).join(' | '),
      `bpm=${mapped.bpm ?? '?'} beats=${mapped.beats?.length ?? 0}`,
    );
    pushHistory();
    setSections(mergeAdjacentSections(mapped.sections));
    if (resolvedAnalysis) {
      audioFile.patchAnalysis({
        sections: mapped.sections,
        ...(mapped.bpm !== undefined ? { bpm: Math.round(mapped.bpm) } : {}),
        ...(mapped.beats ? { beats: mapped.beats, beatPositions: mapped.beatPositions ?? mapped.beats } : {}),
        ...(mapped.downbeats ? { downbeats: mapped.downbeats } : {}),
      });
    }
    return mapped;
  }, [audioFile, pushHistory, resolvedAnalysis]);

  const runAiStructure = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = opts?.silent ?? false;
    if (!silent) userPickedLocalRef.current = false; // lancement manuel = l'utilisateur veut l'IA
    const api = (window as any).lightMaestro?.allinone;
    if (!api) {
      setAiAvailable(false);
      if (!silent) setAiStatus({ phase: 'error', msg: t('quickshow.aiDesktopRequired') });
      return;
    }
    if (!resolvedAnalysis || !audioFile.audioBuffer) {
      if (!silent) setAiStatus({ phase: 'error', msg: t('quickshow.aiLoadAudioFirst') });
      return;
    }
    if (aiRunningRef.current) return;
    aiRunningRef.current = true;
    try {
      if (!silent) setAiStatus({ phase: 'checking', msg: t('quickshow.aiCheckingTool') });
      const check = await api.check();
      if (!check?.ok) {
        setAiAvailable(false);
        if (!silent) setAiStatus({ phase: 'error', msg: t('quickshow.aiUnavailable', { detail: check?.detail || t('quickshow.aiToolMissing') }) });
        return;
      }
      setAiAvailable(true);
      setAiStatus({ phase: 'running', msg: t('quickshow.aiRunningMsg') });
      const wavDataUrl = audioBufferToWavDataUrl(audioFile.audioBuffer);
      const commaIdx = wavDataUrl.indexOf(',');
      const r = await api.analyze({
        wavBase64: commaIdx > 0 ? wavDataUrl.slice(commaIdx + 1) : wavDataUrl,
        fileName: resolvedAnalysis.fileName || 'audio.wav',
        model: aiModel,
      });
      if (!r?.ok || !r.json) {
        setAiStatus({ phase: 'error', msg: t('quickshow.aiFailed', { error: r?.error || t('quickshow.aiUnknownError') }) });
        fillLocalSections();
        return;
      }
      const mapped = applyAllInOneJson(r.json);
      aiAppliedKeyRef.current = `${resolvedAnalysis.fileName || ''}#${Math.round(resolvedAnalysis.duration || 0)}#${aiModel}`;
      setAiStatus({ phase: 'idle', msg: t('quickshow.aiApplied', { count: mapped.sections.length, cached: r.cached ? t('quickshow.aiCachedSuffix') : '' }) });
    } catch (e: any) {
      setAiStatus({ phase: 'error', msg: t('quickshow.aiFailed', { error: e?.message || e }) });
      fillLocalSections();
    } finally {
      aiRunningRef.current = false;
    }
  }, [aiModel, aiRunningRef, applyAllInOneJson, audioFile, fillLocalSections, resolvedAnalysis]);

  const cancelAiStructure = useCallback(() => {
    try { (window as any).lightMaestro?.allinone?.cancel?.(); } catch {}
    aiRunningRef.current = false;
    setAiStatus({ phase: 'idle', msg: t('quickshow.aiCancelled') });
    fillLocalSections();
  }, [fillLocalSections]);

  /* Bascule IA ↔ Local : les deux jeux sont gardés en mémoire, aucun recalcul.
   * L'historique (undo) couvre chaque bascule. */
  const switchSectionSource = useCallback((src: 'ai' | 'local') => {
    if (src === sectionSource) return;
    if (src === 'ai' && !aiSections) return;
    userPickedLocalRef.current = src === 'local';
    pushHistory();
    if (src === 'ai' && aiSections) setSections(aiSections);
    else fillLocalSections(true);
    setSectionSource(src);
  }, [aiSections, fillLocalSections, pushHistory, sectionSource]);

  // Nouveau morceau : on oublie le résultat IA précédent (l'auto le régénère si active).
  const audioKeyForSource = resolvedAnalysis
    ? `${resolvedAnalysis.fileName || ''}#${Math.round(resolvedAnalysis.duration || 0)}`
    : null;
  const lastAudioKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (audioKeyForSource && lastAudioKeyRef.current !== audioKeyForSource) {
      lastAudioKeyRef.current = audioKeyForSource;
      userPickedLocalRef.current = false;
      setAiSections(null);
      setSectionSource('ai');
    }
  }, [audioKeyForSource]);

  // Progression relayée par le main (stderr du script).
  useEffect(() => {
    const api = (window as any).lightMaestro?.allinone;
    if (!api?.onProgress) return;
    const off = api.onProgress((msg: string) => {
      if (aiRunningRef.current) setAiStatus({ phase: 'running', msg: t('quickshow.aiProgress', { msg }) });
    });
    return () => { try { off?.(); } catch {} };
  }, []);

  // Vérification de l'outil : UNIQUEMENT à la demande (clic « Structure IA »
  // ou lancement auto) — pas au montage, sinon chaque ouverture de l'onglet
  // démarre `python -c "import allin1_infer"` (PyTorch → 50 %+ CPU pour rien).

  // Systématique : lance l'IA à chaque nouvel audio (si auto + pas déjà appliqué).
  // Silencieux : si l'outil est absent, rien ne s'affiche, les sections restent telles quelles.
  useEffect(() => {
    if (!aiAuto || !resolvedAnalysis?.duration) return;
    if (userPickedLocalRef.current) return; // choix manuel Local : on n'écrase pas
    const key = `${resolvedAnalysis.fileName || ''}#${Math.round(resolvedAnalysis.duration)}#${aiModel}`;
    if (aiAppliedKeyRef.current === key || aiRunningRef.current) return;
    const t = setTimeout(() => { void runAiStructure({ silent: true }); }, 1500);
    return () => clearTimeout(t);
  }, [aiAuto, aiModel, resolvedAnalysis, runAiStructure]);

  /* ─── Preset file dialog loader ───────────────── */
  const [presetsDropdown, setPresetsDropdown] = useState(false);
  const [savedPresets, setSavedPresets] = useState<Array<{ name: string; timestamp: string; data?: any } & Partial<SongPreset>>>([]);
  const presetsBtnRef = useRef<HTMLButtonElement>(null);

  // Load saved preset list on mount
  useEffect(() => {
    (async () => {
      try {
        const api = (window as any).lightMaestro?.presets;
        if (api) {
          const list = await api.load();
          setSavedPresets(Array.isArray(list) ? list : []);
        }
      } catch {}
    })();
  }, []);

  /* ─── BPM ────────────────────────────────────────── */
  const masterBpm = useClockStore((s) => s.bpm);
  const masterSource = useClockStore((s) => s.source);
  const effectiveBpm = useMemo(() => {
    // Master Clock a priorité quand Link/MIDI/Tap est actif, sinon QuickShow syncMode/analyse
    if (masterSource === 'link' || masterSource === 'midi' || masterSource === 'tap') return masterBpm;
    if (syncMode === 'manual') return manualBpm;
    if (syncMode === 'tap' && tapBpm > 0) return tapBpm;
    return resolvedAnalysis?.bpm || masterBpm || 120;
  }, [syncMode, manualBpm, tapBpm, resolvedAnalysis, masterBpm, masterSource]);

  /* ─── Import structure All-In-One (option B, offline) ───
   * JSON produit par `python scripts/allinone_import.py song.wav` :
   * on remplace les sections + la grille tempo/temps de l'analyse locale,
   * on garde forme d'onde et courbes d'énergie déjà chargées.
   */
  const importAllInOneFile = useCallback(() => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.onchange = async () => {
      const pf = inp.files?.[0];
      if (!pf) return;
      try {
        const text = await pf.text();
        const probe = parseAllInOneJson(text);
        const probeMapped = mapAllInOneToSections(probe, resolvedAnalysis?.duration);
        if (
          resolvedAnalysis?.duration &&
          Math.abs(resolvedAnalysis.duration - probeMapped.duration) > 0.5
        ) {
          console.warn(
            `[allinone-import] durée locale (${resolvedAnalysis.duration.toFixed(2)}s) ≠ JSON (${probeMapped.duration.toFixed(2)}s) : même fichier audio des deux côtés ?`,
          );
        }
        applyAllInOneJson(text);
        aiAppliedKeyRef.current = `${resolvedAnalysis?.fileName || ''}#${Math.round(resolvedAnalysis?.duration || 0)}#${aiModel}`;
        setAiStatus({ phase: 'idle', msg: t('quickshow.aiImported', { count: probeMapped.sections.length }) });
      } catch (e) {
        console.error('All-In-One import failed:', e);
        setAiStatus({ phase: 'error', msg: t('quickshow.aiImportFailed') });
      }
    };
    inp.click();
  }, [aiModel, applyAllInOneJson, resolvedAnalysis]);

  const loadPresetFile = useCallback(() => {
    return new Promise<void>((resolve) => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = '.lmpreset';
      inp.onchange = async () => {
        const pf = inp.files?.[0];
        if (!pf) { resolve(); return; }
        try {
          const text = await pf.text();
          const textSize = text.length;
          const data = JSON.parse(text);
          const presetName = data.quickShow?.name || pf.name.replace(/\.lmpreset$/i, '');
          useAppStore.getState().setPresetName(presetName);
          if (data.quickShow) setQs(data.quickShow);
          if (data.sections) setSections(data.sections);
          if (data.manualCues) setManualCues(data.manualCues);
          if (data.efxTracks) setEfxTracks(data.efxTracks);
          if (data.colorTracks) setColorTracks(data.colorTracks);
          if (data.strobeTracks) setStrobeTracks(data.strobeTracks);
          if (data.dimmerTracks) setDimmerTracks(data.dimmerTracks);
          if (data.fixtureTracks) setFixtureTracks(data.fixtureTracks);
          setChaserTracks(data.chaserTracks ?? []);
          setShowTracks(data.showTracks ?? []);
          setSceneTracks(data.sceneTracks ?? []);
          setMatrixTracks(data.matrixTracks ?? []);
          setBlackoutTracks(data.blackoutTracks ?? []);
          if (data.disabledFixtures) setDisabledFixtures(new Set(data.disabledFixtures)); else setDisabledFixtures(new Set());
          if (data.musicians) setQsMusicians(normalizeRoster(data.musicians));
          if (data.stageScene) setQsStageScene(data.stageScene as StageScene);
          const view3DPreset = data.view3D;
          setQsView3D(view3DPreset && typeof view3DPreset === 'object' ? view3DPreset as View3DState : undefined);
          let audioDataUrl = '';
          if (data.analysis) {
            // Audio robuste : un .lmpreset peut être sans audio embarqué (export
            // effectué sans que la forme d'onde soit rechargée dans la sidebar).
            // En secours on réutilise l'audio d'un preset du même nom déjà en
            // store (ex. chargé via le projet .lmproj) — on ne perd JAMAIS le son.
            const storeNow = useShowStore.getState();
            const existingAudio =
              (storeNow.songPresets.find(p => p.name === presetName) as any)?.audioFileBase64 ||
              presetAudioOf(savedPresets.find(p => p.name === presetName));
            const inFile = (data.audioDataBase64 as string) || '';
            const inStore = (existingAudio as string) || '';
            console.error(`[loadPresetFile] name="${presetName}" textSize=${textSize} inFileAudio=${inFile.length !== 0} inFileLen=${inFile.length} inStoreAudio=${inStore.length !== 0} inStoreLen=${inStore.length}`);
            audioDataUrl = pickAudioUrl(data.audioDataBase64, existingAudio) ?? '';
            // Dernier filet : le « dernier bon audio » enregistré pour ce nom
            // (IPC last-audio.json) quand ni le fichier ni le store n'ont le son.
            if (!audioDataUrl) {
              const lastGood = (await lastAudioLoad())[presetName]?.base64;
              if (lastGood) {
                audioDataUrl = lastGood;
                console.error(`[loadPresetFile] lastGoodAudio: len=${lastGood.length}`);
              }
            }
            const audioSrc = !audioDataUrl ? 'none'
              : audioDataUrl === inFile && inFile ? 'file'
              : audioDataUrl === inStore && inStore ? 'store' : 'lastGood';
            console.error(`[loadPresetFile] pickedAudio: ${audioDataUrl.length !== 0} len=${audioDataUrl.length} src=${audioSrc}`);
            if (audioDataUrl) {
              try {
                await audioFile.restoreWithAudio(data.analysis, audioDataUrl);
                console.error('[loadPresetFile] restoreWithAudio OK');
              } catch (e) {
                console.error('restoreWithAudio failed, falling back to restoreAnalysis:', e);
                audioFile.restoreAnalysis(data.analysis);
              }
            } else {
              // Le preset n'embarque aucun son : si la session a déjà le bon
              // audio chargé, on le GARDE (restoreAnalysis le jetterait avec
              // file=null/audioBuffer=null). Sinon on restaure l'analyse seule.
              const sessionName = audioFile.analysis?.fileName || audioFile.file?.name || '';
              const presetAudioName = data.analysis?.fileName || '';
              const sessionDur = audioFile.analysis?.duration || 0;
              const presetDur = data.analysis?.duration || 0;
              const sameAudio = (audioFile.file || audioFile.audioBuffer) &&
                (sessionName !== '' && sessionName === presetAudioName ||
                  (sessionDur > 0 && Math.abs(sessionDur - presetDur) < 1));
              if (sameAudio) {
                console.error('[loadPresetFile] NO AUDIO in file — keeping session audio, preset data applied on top');
              } else {
                console.error('[loadPresetFile] NO AUDIO anywhere — restoreAnalysis only. Rechargez le fichier audio dans la sidebar puis ré-exportez le preset pour ré-embarquer le son.');
                audioFile.restoreAnalysis(data.analysis);
              }
            }
            setHasEverHadAnalysis(true);
          }
          // Sync to showStore.songPresets (for VC widget) — ne jamais écraser
          // un audio existant par du vide, et garder un id stable pour que
          // les widgets qui référencent l'id restent branchés.
          const store = useShowStore.getState();
          const prevEntry = store.songPresets.find(p => p.name === presetName) as any;
          const keepAudio = audioDataUrl || prevEntry?.audioFileBase64 || undefined;
          const existing = store.songPresets.filter(p => p.name !== presetName);
          store.setSongPresets([...existing, {
            id: prevEntry?.id ?? `qs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name: presetName,
            audioFileBase64: keepAudio,
            ...(!keepAudio && prevEntry?.audioRef ? { audioRef: prevEntry.audioRef } : {}),
            audioFileName: data.analysis?.fileName || presetName,
            dmxCues: data.dmxCues || [],
            quickShow: data.quickShow,
            playbackBpm: data.playbackBpm || data.analysis?.bpm || 120,
            seratoAnalysis: data.seratoAnalysis,
            trackAnalysis: data.analysis,
            sections: data.sections || [],
            ...deserializeSongPresetRuntime(data),
            autoloopTimelines: data.autoloopTimelines || [],
            schemaVersion: data.schemaVersion || 1,
            timelineVersion: Array.isArray(data.autoloopTimelines) && data.autoloopTimelines.length > 0
              ? (data.timelineVersion || 0)
              : AUTOSCRIPT_TIMELINE_VERSION,
            patchedFixtures: data.patchedFixtures,
            universes: data.universes,
            fixturePositions: data.fixturePositions,
            customFixtures: data.customFixtures,
            manualCues: data.manualCues || [],
            disabledFixtures: data.disabledFixtures || [],
            musicians: data.musicians ? normalizeRoster(data.musicians) : undefined,
            stageScene: data.stageScene as StageScene | undefined,
            view3D: data.view3D && typeof data.view3D === 'object' ? data.view3D as View3DState : undefined,
            createdAt: new Date().toISOString(),
          }]);
          setKey(Number(data.quickShow?.regenSeed) || 0);
        } catch (e) {
          console.error('Failed to load preset file:', e);
        }
        resolve();
      };
      inp.click();
    });
  }, [audioFile, setQs, setSections, setManualCues, setEfxTracks, setFixtureTracks, savedPresets]);

  const handleSaveAsPreset = useCallback((name: string) => {
    const file = audioFile.file;
    (async () => {
      try {
        let audioDataUrl: string | undefined;
        let audioBase64Raw: string | undefined;
        if (file && file.size > 0) {
          // Use FileReader to properly encode binary → base64 (no corruption)
          audioDataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
        } else {
          // Aucun fichier rechargé dans la sidebar : réutilise l'audio du preset
          // du même nom déjà en store (sinon on sauverait un preset sans son).
          audioDataUrl =
            (useShowStore.getState().songPresets.find(p => p.name === name) as any)?.audioFileBase64 ||
            presetAudioOf(savedPresets.find(p => p.name === name)) ||
            undefined;
          if (!audioDataUrl) {
            // Session fraîche ou preset jamais chargé : dernier bon audio connu.
            audioDataUrl = (await lastAudioLoad())[name]?.base64 || undefined;
          }
          // Dernier filet fiable : le son est décodé en mémoire (audioBuffer),
          // même sans fichier disque. On le ré-encode en WAV pour ne JAMAIS
          // perdre l'audio quand on sauvegarde après un simple chargement de preset.
          if (!audioDataUrl && audioFile.audioBuffer) {
            try {
              audioDataUrl = audioBufferToWavDataUrl(audioFile.audioBuffer);
            } catch (e) { console.warn('audioBufferToWavDataUrl failed:', e); }
          }
        }
        // Garde-fou : ne jamais écraser silencieusement un preset audio par un sans-son.
        if (!audioDataUrl) {
          if (!audioConfirmNoAudio(name)) return;
        } else {
          await lastAudioRemember(name, audioDataUrl, resolvedAnalysis?.fileName);
        }
        if (audioDataUrl) {
          const commaIdx = audioDataUrl.indexOf(',');
          audioBase64Raw = commaIdx > 0 ? audioDataUrl.slice(commaIdx + 1) : audioDataUrl;
        }
        // Batch-compute DMX cues for VC playback (all track types: fixture, color, strobe, dimmer, efx)
        const currentCues = genCues(sections, effectiveBpm, qs.beatDivision || 4, qs, manualCues, key, resolvedAnalysis, useShowStore.getState().scenes as any, audioFile);
        
        const store = useShowStore.getState();
        const pf = store.patchedFixtures;
        const uni = store.universes;
        const fDefs = fixtureDefsRef.current;
        const tierMultipliers = { primary: qs.tierConfig?.primary || 100, secondary: qs.tierConfig?.secondary || 70, tertiary: qs.tierConfig?.tertiary || 40 };
        
        // Generate autoloop timelines from cues (new optimized path)
        let autoloopTimelines: AutoloopTimeline[] = [];
        try {
          const patchedFixtures = store.patchedFixtures;
          const fixtureDefs = fixtureDefsRef.current;
          const universes = store.universes.map(u => ({ id: u.id }));
          autoloopTimelines = await quickShowToAutoloopTimelineList(
            { sections, bpm: effectiveBpm, beatDivision: qs.beatDivision || 4, cfg: qs, manualCues, regenSeed: key, analysis: resolvedAnalysis, scenes: useShowStore.getState().scenes as any },
            patchedFixtures.filter((fixture) => !disabledFixtures.has(fixture.id)),
            fixtureDefs,
            universes,
            resolveAutoscriptTargetBars(currentCues, effectiveBpm, resolvedAnalysis?.duration),
            store.fixturePositions,
          );
        } catch (e) {
          console.warn('Autoloop timeline generation failed, falling back to DMX cues only:', e);
        }
        
        const dmxCuesArray: DmxCue[] = buildPresetDmxCues(
          currentCues, pf, uni, fDefs, tierMultipliers,
          fixtureTracksRef, colorTracksRef, strobeTracksRef, dimmerTracksRef,
          efxTracksRef, effectsRef, fixtureGroupsRef,
          chaserTracksRef, chasersRef, scenesRef, showTracksRef, showsRef, sceneTracksRef, matricesRef,
        );

        // Sync to showStore.songPresets (for VC widget) — update in place on re-save
        // so widgets referencing the existing id keep seeing the latest tracks/cues.
        const audioFileName = resolvedAnalysis?.fileName || file?.name || name;
        const existing = store.songPresets.find(p => p.name === name);
        const presetRuntime = serializeSongPresetRuntime({
          fixtureTracks, efxTracks, colorTracks, strobeTracks, dimmerTracks,
          chaserTracks, showTracks, sceneTracks, matrixTracks, blackoutTracks,
          effects: store.effects, fixtureGroups: store.fixtureGroups,
          scenes: store.scenes, chasers: store.chasers, shows: store.shows,
          matrices: useRgbMatrixStore.getState().matrices,
        });
        const songPreset: any = {
          id: existing?.id ?? `qs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name,
          audioFileBase64: audioDataUrl || '',
          audioFileName,
          dmxCues: dmxCuesArray,
          schemaVersion: SONG_PRESET_SCHEMA_VERSION,
          timelineVersion: AUTOSCRIPT_TIMELINE_VERSION,
          autoloopTimelines: autoloopTimelines.map((timeline) => ({ category: timeline.category, timeline })),
          quickShow: { ...qs, regenSeed: key },
          playbackBpm: effectiveBpm,
          seratoAnalysis: (file as any)?.path ? getSeratoAnalysis((file as any).path) : null,
          trackAnalysis: resolvedAnalysis,
          sections,
          manualCues,
          ...presetRuntime,
          patchedFixtures: [...store.patchedFixtures],
          universes: [...store.universes],
          fixturePositions: { ...store.fixturePositions },
          customFixtures: await collectCustomFixtureDefs(store.patchedFixtures),
          disabledFixtures: [...disabledFixtures],
          musicians: normalizeRoster(qsMusicians),
          stageScene: qsStageScene,
          view3D: qsView3D,
          createdAt: existing?.createdAt ?? new Date().toISOString(),
        };
        store.setSongPresets([...store.songPresets.filter(p => p.name !== name), songPreset]);

        // Save to IPC
        const data: any = {
          analysis: resolvedAnalysis,
          dmxCues: dmxCuesArray,
          schemaVersion: SONG_PRESET_SCHEMA_VERSION,
          timelineVersion: AUTOSCRIPT_TIMELINE_VERSION,
          autoloopTimelines: autoloopTimelines.map((timeline) => ({ category: timeline.category, timeline })),
          sections,
          quickShow: { ...qs, regenSeed: key },
          playbackBpm: effectiveBpm,
          seratoAnalysis: (file as any)?.path ? getSeratoAnalysis((file as any).path) : null,
          manualCues,
          ...presetRuntime,
          patchedFixtures: [...store.patchedFixtures],
          universes: [...store.universes],
          fixturePositions: { ...store.fixturePositions },
          customFixtures: await collectCustomFixtureDefs(store.patchedFixtures),
          disabledFixtures: [...disabledFixtures],
          musicians: normalizeRoster(qsMusicians),
          stageScene: qsStageScene,
          view3D: qsView3D,
        };
        if (audioBase64Raw) data.audioDataBase64 = audioBase64Raw;
        const api = (window as any).lightMaestro?.presets;
        if (!api) { console.error('IPC presets API not available - window.lightMaestro.presets is undefined'); alert(t('quickshow.presetSaveFailed')); return; }
        const list = await api.load();
        const newPreset = { name, timestamp: new Date().toISOString(), data };
        // Re-sauvegarder un nom remplace TOUTES ses anciennes versions au lieu
        // d'ajouter un doublon que l'utilisateur pourrait rouvrir par erreur.
        const updated = upsertNamedPreset(Array.isArray(list) ? list : [], newPreset);
        const saved = await api.save(updated);
        if (saved === false) throw new Error('preset IPC save failed');
        setSavedPresets(updated);
      } catch (e) { console.error('Failed to save preset:', e); }
    })();
  }, [qs, resolvedAnalysis, sections, manualCues, efxTracks, fixtureTracks, colorTracks, strobeTracks, dimmerTracks, chaserTracks, showTracks, sceneTracks, matrixTracks, blackoutTracks, disabledFixtures, audioFile, effectiveBpm, key, qsMusicians, qsStageScene, qsView3D, savedPresets]);

  const handleExportPreset = useCallback((name: string) => {
    (async () => {
      try {
        const file = audioFile.file;
        let audioDataBase64: string | undefined;
        if (file && file.size > 0) {
          audioDataBase64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
        } else {
          // Pas de fichier chargé dans la sidebar : embarque l'audio du preset
          // du même nom déjà en store pour que l'export .lmpreset soit autonome.
          audioDataBase64 =
            (useShowStore.getState().songPresets.find(p => p.name === name) as any)?.audioFileBase64 ||
            presetAudioOf(savedPresets.find(p => p.name === name)) ||
            undefined;
          if (!audioDataBase64) {
            // Session fraîche : dernier bon audio connu (persistant IPC).
            audioDataBase64 = (await lastAudioLoad())[name]?.base64 || undefined;
          }
          // Filet fiable : ré-encode le buffer décodé si aucune autre source.
          if (!audioDataBase64 && audioFile.audioBuffer) {
            try {
              audioDataBase64 = audioBufferToWavDataUrl(audioFile.audioBuffer);
            } catch (e) { console.warn('audioBufferToWavDataUrl failed:', e); }
          }
        }
        // Garde-fou : on ne peut pas écraser silencieusement le .lmpreset par
        // une version sans son. L'utilisateur recharge l'audio puis ré-exporte.
        if (!audioDataBase64) {
          if (!audioConfirmNoAudio(name)) return;
        } else {
          await lastAudioRemember(name, audioDataBase64, resolvedAnalysis?.fileName);
        }
        // Always store RAW base64 (no data: prefix) in the .lmpreset file for consistency
        // with internal saves and legacy. Loaders use normalize/pick to handle both.
        let exportAudioBase64 = audioDataBase64;
        if (exportAudioBase64 && exportAudioBase64.includes(',')) {
          const comma = exportAudioBase64.indexOf(',');
          exportAudioBase64 = exportAudioBase64.slice(comma + 1);
        }
        const currentCues = genCues(sections, effectiveBpm, qs.beatDivision || 4, qs, manualCues, key, resolvedAnalysis, useShowStore.getState().scenes as any, audioFile);
        const store = useShowStore.getState();
        const pf = store.patchedFixtures;
        const uni = store.universes;
        const fDefs = fixtureDefsRef.current;
        const tierMultipliers = { primary: qs.tierConfig?.primary || 100, secondary: qs.tierConfig?.secondary || 70, tertiary: qs.tierConfig?.tertiary || 40 };
        const dmxCuesArray: DmxCue[] = buildPresetDmxCues(
          currentCues, pf, uni, fDefs, tierMultipliers,
          fixtureTracksRef, colorTracksRef, strobeTracksRef, dimmerTracksRef,
          efxTracksRef, effectsRef, fixtureGroupsRef,
          chaserTracksRef, chasersRef, scenesRef, showTracksRef, showsRef, sceneTracksRef, matricesRef,
        );
        const exportAutoloopTimelines = cuesToAutoloopTimelineList(
          currentCues,
          pf.filter((fixture) => !disabledFixtures.has(fixture.id)),
          fDefs,
          uni,
          resolveAutoscriptTargetBars(currentCues, effectiveBpm, resolvedAnalysis?.duration),
          effectiveBpm,
          store.fixturePositions,
        ).map((timeline) => ({ category: timeline.category, timeline }));
        const exportRuntime = serializeSongPresetRuntime({
          fixtureTracks, efxTracks, colorTracks, strobeTracks, dimmerTracks,
          chaserTracks, showTracks, sceneTracks, matrixTracks, blackoutTracks,
          effects: store.effects, fixtureGroups: store.fixtureGroups,
          scenes: store.scenes, chasers: store.chasers, shows: store.shows,
          matrices: useRgbMatrixStore.getState().matrices,
        });
        const exportData = { version: 1, name, createdAt: new Date().toISOString(), quickShow: { ...qs, regenSeed: key }, playbackBpm: effectiveBpm, seratoAnalysis: (file as any)?.path ? getSeratoAnalysis((file as any).path) : null, analysis: resolvedAnalysis, sections, manualCues, efxTracks, colorTracks, strobeTracks, dimmerTracks, ...exportRuntime, patchedFixtures: [...store.patchedFixtures], universes: [...store.universes], fixturePositions: { ...store.fixturePositions }, customFixtures: await collectCustomFixtureDefs(store.patchedFixtures), dmxCues: dmxCuesArray, schemaVersion: SONG_PRESET_SCHEMA_VERSION, timelineVersion: AUTOSCRIPT_TIMELINE_VERSION, autoloopTimelines: exportAutoloopTimelines, disabledFixtures: [...disabledFixtures], musicians: normalizeRoster(qsMusicians), stageScene: qsStageScene, view3D: qsView3D, audioDataBase64: exportAudioBase64 };
        const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${name.replace(/[^a-zA-Z0-9_\- ]/g, '')}.lmpreset`;
        a.click();
        URL.revokeObjectURL(url);
      } catch (e) { console.error('Failed to export preset:', e); }
    })();
  }, [qs, resolvedAnalysis, sections, manualCues, efxTracks, colorTracks, strobeTracks, dimmerTracks, chaserTracks, showTracks, sceneTracks, fixtureTracks, matrixTracks, blackoutTracks, disabledFixtures, audioFile, effectiveBpm, key, qsMusicians, qsStageScene, qsView3D, savedPresets]);

  const handleLoadPreset = useCallback(async (preset: typeof savedPresets[number]) => {
    // Support both legacy format {data:{quickShow,analysis,...}} and flat SongPreset format
    const qsData = preset?.data?.quickShow || preset?.quickShow;
    const analysisData = preset?.data?.analysis || preset?.trackAnalysis;
    const playbackBpmData = preset?.data?.playbackBpm || (preset as any)?.playbackBpm;
    const seratoAnalysisData = preset?.data?.seratoAnalysis || (preset as any)?.seratoAnalysis;
    const sectionsData = preset?.data?.sections || preset?.sections;
    const manualCuesData = preset?.data?.manualCues || preset?.manualCues;
    const efxTracksData = preset?.data?.efxTracks || preset?.efxTracks;
    const fixtureTracksData = preset?.data?.fixtureTracks || preset?.fixtureTracks;
    const audioBase64 = preset?.data?.audioDataBase64 || preset?.audioFileBase64;
    const dmxCuesData = preset?.data?.dmxCues || preset?.dmxCues;
    const autoloopTimelinesData = preset?.data?.autoloopTimelines || (preset as any)?.autoloopTimelines;
    const presetName = preset.name;
    if (!qsData) return;
    useAppStore.getState().setPresetName(presetName);
    pushHistory();
    setQs(qsData);
    if (sectionsData) setSections(sectionsData);
    if (manualCuesData) setManualCues(manualCuesData);
    if (efxTracksData) setEfxTracks(efxTracksData);
    if (fixtureTracksData) setFixtureTracks(fixtureTracksData);
    const colorTracksPreset = preset?.data?.colorTracks || preset?.colorTracks;
    if (colorTracksPreset) setColorTracks(colorTracksPreset);
    const strobeTracksPreset = preset?.data?.strobeTracks || preset?.strobeTracks;
    if (strobeTracksPreset) setStrobeTracks(strobeTracksPreset);
    const dimmerTracksPreset = preset?.data?.dimmerTracks || preset?.dimmerTracks;
    if (dimmerTracksPreset) setDimmerTracks(dimmerTracksPreset);
    const chaserTracksPreset = preset?.data?.chaserTracks || preset?.chaserTracks;
    if (chaserTracksPreset) setChaserTracks(chaserTracksPreset);
    const showTracksPreset = preset?.data?.showTracks || (preset as any)?.showTracks;
    if (showTracksPreset) setShowTracks(showTracksPreset);
    const sceneTracksPreset = preset?.data?.sceneTracks || (preset as any)?.sceneTracks;
    if (sceneTracksPreset) setSceneTracks(sceneTracksPreset);
    const matrixTracksPreset = preset?.data?.matrixTracks || (preset as any)?.matrixTracks;
    if (matrixTracksPreset) setMatrixTracks(matrixTracksPreset);
    const blackoutTracksPreset = preset?.data?.blackoutTracks || (preset as any)?.blackoutTracks;
    if (blackoutTracksPreset) setBlackoutTracks(blackoutTracksPreset);
    const scenesPreset = preset?.data?.scenes || (preset as any)?.scenes;
    const chasersPreset = preset?.data?.chasers || (preset as any)?.chasers;
    const showsPreset = preset?.data?.shows || (preset as any)?.shows;
    const matricesPreset = preset?.data?.matrices || (preset as any)?.matrices;
    const disabledFixturesData = preset?.data?.disabledFixtures || preset?.disabledFixtures;
    setDisabledFixtures(disabledFixturesData ? new Set(disabledFixturesData) : new Set());
    const musiciansData = preset?.data?.musicians || (preset as any)?.musicians;
    const stageSceneData = preset?.data?.stageScene || (preset as any)?.stageScene;
    if (musiciansData) setQsMusicians(normalizeRoster(musiciansData));
    if (stageSceneData) setQsStageScene(stageSceneData as StageScene);
    const view3DData = preset?.data?.view3D || (preset as any)?.view3D;
    setQsView3D(view3DData && typeof view3DData === 'object' ? view3DData as View3DState : undefined);
    // Restore EFX effects and fixture groups/patches if present in preset (pour que l'EFX track retrouve son groupe/effet)
    const effectsPreset = (preset as any)?.effects || preset?.data?.effects;
    if (effectsPreset && Array.isArray(effectsPreset)) {
      const store = useShowStore.getState();
      // Merge missing effects (ne pas écraser les existants avec même id)
      const toAdd = effectsPreset.filter((e: any) => !store.effects.some((ex) => ex.id === e.id));
      if (toAdd.length > 0) store.setEffects([...store.effects, ...toAdd]);
    }
    const fixtureGroupsPreset = (preset as any)?.fixtureGroups || preset?.data?.fixtureGroups;
    if (fixtureGroupsPreset && Array.isArray(fixtureGroupsPreset)) {
      const store = useShowStore.getState();
      const toAdd = fixtureGroupsPreset.filter((g: any) => !store.fixtureGroups.some((ex) => ex.id === g.id));
      if (toAdd.length > 0) store.setFixtureGroups([...store.fixtureGroups, ...toAdd]);
    }
    const patchedFixturesPreset = (preset as any)?.patchedFixtures || preset?.data?.patchedFixtures;
    if (patchedFixturesPreset && Array.isArray(patchedFixturesPreset)) {
      const store = useShowStore.getState();
      store.setPatchedFixtures(patchedFixturesPreset);
    }
    const universesPreset = (preset as any)?.universes || preset?.data?.universes;
    if (Array.isArray(universesPreset)) useShowStore.getState().setShowUniverses(universesPreset);
    const positionsPreset = (preset as any)?.fixturePositions || preset?.data?.fixturePositions;
    if (positionsPreset && typeof positionsPreset === 'object') {
      useShowStore.getState().setFixturePositions(positionsPreset);
    }
    // Ressources des pistes additionnelles : fusion par id, sans écraser les
    // éditions du projet courant. Le widget lit prioritairement les copies
    // embarquées dans le preset, donc la lecture reste autonome même sans merge.
    const mergeResources = <T extends { id: string }>(current: T[], incoming: any): T[] => {
      if (!Array.isArray(incoming)) return current;
      const byId = new Map(current.map((item) => [item.id, item]));
      for (const item of incoming) if (item?.id) byId.set(item.id, item);
      return [...byId.values()];
    };
    const resourceStore = useShowStore.getState();
    resourceStore.setScenes(mergeResources(resourceStore.scenes, scenesPreset));
    resourceStore.setChasers(mergeResources(resourceStore.chasers, chasersPreset));
    resourceStore.setShows(mergeResources(resourceStore.shows, showsPreset));
    if (Array.isArray(matricesPreset)) {
      const matrixStore = useRgbMatrixStore.getState();
      useRgbMatrixStore.setState({ matrices: mergeResources(matrixStore.matrices, matricesPreset) });
    }
    let audioDataUrl = '';
    if (analysisData) {
      if (audioBase64 && typeof audioBase64 === 'string') {
        // If already a full data URL, use it directly; otherwise wrap with mime prefix
        if (audioBase64.startsWith('data:')) {
          audioDataUrl = audioBase64;
        } else {
          const mime = (analysisData as any)?.mimeType || 'audio/mpeg';
          audioDataUrl = `data:${mime};base64,${audioBase64}`;
        }
        try {
          await audioFile.restoreWithAudio(analysisData, audioDataUrl);
        } catch (e) {
          console.error('restoreWithAudio failed, falling back to restoreAnalysis:', e);
          audioFile.restoreAnalysis(analysisData);
        }
      } else {
        audioFile.restoreAnalysis(analysisData);
      }
      setHasEverHadAnalysis(true);
    }
    // Sync to showStore.songPresets (for VC widget) — update in place on re-import
    const store = useShowStore.getState();
    const existing = store.songPresets.find(p => p.name === presetName);
    const loadedRuntime = deserializeSongPresetRuntime({
      fixtureTracks: fixtureTracksData, efxTracks: efxTracksData,
      colorTracks: colorTracksPreset, strobeTracks: strobeTracksPreset,
      dimmerTracks: dimmerTracksPreset, chaserTracks: chaserTracksPreset,
      showTracks: showTracksPreset, sceneTracks: sceneTracksPreset,
      matrixTracks: matrixTracksPreset, blackoutTracks: blackoutTracksPreset,
      scenes: scenesPreset, chasers: chasersPreset, shows: showsPreset,
      matrices: matricesPreset,
      effects: (preset as any)?.effects || preset?.data?.effects,
      fixtureGroups: (preset as any)?.fixtureGroups || preset?.data?.fixtureGroups,
    });
    const newPreset: any = {
      id: existing?.id ?? `qs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: presetName,
      // Ne jamais écraser l'audio existant par du vide à l'import.
      audioFileBase64: audioDataUrl || (existing as any)?.audioFileBase64 || '',
      ...(!audioDataUrl && (existing as any)?.audioRef ? { audioRef: (existing as any).audioRef } : {}),
      audioFileName: analysisData?.fileName || presetName,
      dmxCues: dmxCuesData || [],
      autoloopTimelines: autoloopTimelinesData || [],
      schemaVersion: (preset as any)?.schemaVersion || preset?.data?.schemaVersion || 1,
      timelineVersion: Array.isArray(autoloopTimelinesData) && autoloopTimelinesData.length > 0
        ? ((preset as any)?.timelineVersion || preset?.data?.timelineVersion || 0)
        : AUTOSCRIPT_TIMELINE_VERSION,
      quickShow: qsData,
      playbackBpm: playbackBpmData || analysisData?.bpm || 120,
      seratoAnalysis: seratoAnalysisData,
      trackAnalysis: analysisData,
      sections: sectionsData || [],
      ...loadedRuntime,
      patchedFixtures: (preset as any)?.patchedFixtures || preset?.data?.patchedFixtures,
      universes: (preset as any)?.universes || preset?.data?.universes,
      fixturePositions: (preset as any)?.fixturePositions || preset?.data?.fixturePositions,
      customFixtures: (preset as any)?.customFixtures || preset?.data?.customFixtures,
      manualCues: manualCuesData || [],
      disabledFixtures: disabledFixturesData ? [...disabledFixturesData] : [],
      musicians: (preset?.data?.musicians || (preset as any)?.musicians) ? normalizeRoster(preset?.data?.musicians || (preset as any)?.musicians) : normalizeRoster(qsMusicians),
      stageScene: (preset?.data?.stageScene || (preset as any)?.stageScene) as StageScene || qsStageScene,
      view3D: view3DData && typeof view3DData === 'object' ? view3DData as View3DState : qsView3D,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    store.setSongPresets([...store.songPresets.filter(p => p.name !== presetName), newPreset]);
    setKey(Number(qsData?.regenSeed) || 0);
    setPresetsDropdown(false);
  }, [setQs, setSections, setManualCues, setEfxTracks, setFixtureTracks, disabledFixtures, audioFile, pushHistory, qsMusicians, qsStageScene, qsView3D]);

  const handleDeletePreset = useCallback((idx: number) => {
    (async () => {
      try {
        const api = (window as any).lightMaestro?.presets;
        if (!api) return;
        const updated = savedPresets.filter((_, i) => i !== idx);
        await api.save(updated);
        setSavedPresets(updated);
      } catch {}
    })();
  }, [savedPresets]);

  // Deprecated: keep the old color-preset handler for ColorPresetsPanel compatibility
  const handleSelectPreset = useCallback((_preset: ColorPreset) => {
    // no-op - replaced by full preset save/load
  }, []);

  const scenesForAutoscript = useShowStore((s) => s.scenes);
  /* ─── Cues generation ────────────────────────────── */
  const cues = useMemo(() => {
    if (sections.length === 0) return [];
    return genCues(sections, effectiveBpm, qs.beatDivision || 4, qs, manualCues, key, resolvedAnalysis, scenesForAutoscript as any, audioFile);
  }, [sections, effectiveBpm, qs.beatDivision, qs.musicStyle, qs.colorScheme, qs.intensity, qs.movement, qs.sectionAware, qs.customPalette, qs.audioReactive, manualCues, key, resolvedAnalysis, scenesForAutoscript, qs.useScenesInAutoscript, qs.scenesAutoscriptWeight, audioFile, seratoRefresh]);
  // Keep refs in sync for save handlers
  cuesRef.current = cues;
  fixtureDefsRef.current = fixtureDefs;

  // Génération en Worker, avec cache et fallback synchrone si nécessaire.
  const autoscriptInput = useMemo(() => ({
    cues,
    patchedFixtures: patchedFixtures.filter((fixture) => !disabledFixtures.has(fixture.id)),
    fixtureDefs,
    universes,
    targetBars: resolveAutoscriptTargetBars(cues, effectiveBpm, resolvedAnalysis?.duration),
    bpm: effectiveBpm,
    positions: fixturePositions,
  }), [
    cues, patchedFixtures, fixtureDefs, universes, effectiveBpm, resolvedAnalysis,
    fixturePositions, disabledFixtures,
  ]);
  const autoloopTimelines = useAutoscriptTimelines(
    autoscriptInput,
    !showB && cues.length > 0 && patchedFixtures.length > 0 && fixtureDefs.size > 0,
  );

  /* ─── DMX compute ────────────────────────────────── */
  const dmxComputeStabilizationKey = useMemo(
    () => `${qs.musicStyle}|${qs.colorScheme}|${qs.beatDivision}|${qs.intensity}|${qs.movement}|${qs.sectionAware ? '1' : '0'}|${patchedFixtures.map(f => f.id).join(',')}|${selectedGroupId}`,
    [qs.musicStyle, qs.colorScheme, qs.beatDivision, qs.intensity, qs.movement, qs.sectionAware, patchedFixtures, selectedGroupId],
  );

  useEffect(() => {
    if (cues.length === 0 || patchedFixtures.length === 0 || fixtureDefs.size === 0) {
      setDmxCues([]);
      dmxCuesRef.current = [];
      return;
    }

    const sign = `${dmxComputeStabilizationKey}|${cues.length}|${cues[0]?.time}`;
    if (sign === lastDmxCuesRef.current[0]?.effect) return;

    try {
      const ctc = computeColorTrackColors(colorTracksRef.current as any, cues[0].time, patchedFixtures, fixtureGroupsRef.current);
      const computed = computeDmxForCue(
        cues[0],
        patchedFixtures,
        fixtureDefs,
        universes as any,
        { primary: qs.tierConfig?.primary || 100, secondary: qs.tierConfig?.secondary || 70, tertiary: qs.tierConfig?.tertiary || 40 },
        computeFixtureTrackOverrides(fixtureTracksRef.current, cues[0].time, patchedFixtures, fixtureGroupsRef.current),
        ctc,
        undefined,
      );

      const dmxResult: DmxCue[] = computed.map(c => ({
        time: cues[0].time,
        section: cues[0].section,
        universe: c.universe,
        channelValues: c.channelValues,
        fixtureNames: [],
        fixtureCount: 0,
        effect: cues[0].effect,
        colors: cues[0].colors,
      }));

      setDmxCues(dmxResult);
      dmxCuesRef.current = dmxResult;
      lastDmxCuesRef.current = dmxResult;
    } catch (e) {
      console.error('DMX compute error:', e);
    }
  }, [dmxComputeStabilizationKey, cues, patchedFixtures, fixtureDefs, universes, qs.tierConfig, selectedGroupId]);

  /* ─── Enriched cues ──────────────────────────────── */
  const enrichedCues = useMemo(() => (dmxCues.length > 0 ? dmxCues : lastEnrichedCuesRef.current) as EnrichedCue[], [dmxCues]);
  useEffect(() => { if (dmxCues.length > 0) lastEnrichedCuesRef.current = dmxCues as EnrichedCue[]; }, [dmxCues]);

  /* ─── DMX Playback ───────────────────────────────── */
  const currentTimeRef = useRef(audioFile.currentTime);
  currentTimeRef.current = audioFile.currentTime; // keep in sync on every render
  const fixturePositionsRef = useRef(fixturePositions);
  fixturePositionsRef.current = fixturePositions;
  const stageDims = useShowStore(s => s.stageDims);
  const stageDimsRef = useRef(stageDims);
  stageDimsRef.current = stageDims;
  const stageDecks = useShowStore(s => s.stageDecks);
  const stageDecksRef = useRef(stageDecks);
  stageDecksRef.current = stageDecks;
  useDmxPlayback({
    isPlaying: audioFile.isPlaying,
    currentTimeRef: currentTimeRef,
    cues: (showB && cuesB.length > 0 ? cuesB : cues) as any,
    patchedFixtures,
    fixtureDefs,
    universes: universes.map(u => ({ id: u.id, name: u.name, type: u.type, channels: u.channels })) as any,
    dmxOutputEnabled,
    dryRunMode,
    tierMultipliers: { primary: qs.tierConfig?.primary || 100, secondary: qs.tierConfig?.secondary || 70, tertiary: qs.tierConfig?.tertiary || 40 },
    overrideCuesRef: overrideCuesRef as any,
    fixtureTracksRef,
    efxTracksRef,
    effectsRef,
    fixtureGroupsRef,
    colorTracksRef: colorTracksRef as any,
    strobeTracksRef: strobeTracksRef as any,
    dimmerTracksRef: dimmerTracksRef as any,
    chaserTracksRef: chaserTracksRef as any,
    chasersRef,
    scenesRef,
    showTracksRef: showTracksRef as any,
    showsRef,
    sceneTracksRef: sceneTracksRef as any,
    matrixTracksRef: matrixTracksRef as any,
    matricesRef: matricesRef as any,
    blackoutTracksRef: blackoutTracksRef as any,
    disabledFixturesRef: disabledFixturesRef as any,
    panTiltLimitsRef,
    fixturePositionsRef,
    stageDimsRef,
    stageDecksRef,
    colorFadeMs: qs.colorFadeMs ?? 250,
    strobeLimit: qs.strobeLimit || 10,
    frozenRef: frozenRef as React.MutableRefObject<boolean>,
    forceDropRef: forceDropRef as React.MutableRefObject<boolean>,
    autoloopTimelines,
    autoloopBpm: effectiveBpm,
    onVirtualDmx: (uni, chVals) => {
      useAppStore.getState().setUniverseData(uni, chVals);
    },
  });

  /* ─── Energy by section ──────────────────────────── */
  const energyBySection = useMemo(() => {
    const map: Record<string, number> = {};
    for (const s of sections) {
      if (!map[s.type]) map[s.type] = s.energy;
      else map[s.type] = Math.max(map[s.type], s.energy);
    }
    return map;
  }, [sections]);

  /* ─── Sections locales (filet invisible) ───────────
   * Remplit les sections depuis l'analyse locale. Utilisé quand l'outil IA
   * est absent, quand l'auto IA est coupée, ou en repli si l'IA échoue.
   * Quand l'IA est dispo + auto, on NE remplit PAS de sections provisoires :
   * l'audio charge (forme d'onde) et un message "Analyse IA en cours…" s'affiche.
   */
  function fillLocalSections(force = false) {
    if (resolvedAnalysis?.sections && (sections.length === 0 || force)) {
      setSections(mergeAdjacentSections(resolvedAnalysis.sections));
    } else if ((sections.length === 0 || force) && resolvedAnalysis?.duration && resolvedAnalysis.duration > 0) {
      // Auto-generate sections when audio has no analyzed sections
      const dur = resolvedAnalysis.duration;
      const energyCurve = resolvedAnalysis.energyCurve || [];
      const autoSecs: TrackSection[] = [];
      if (energyCurve.length > 10) {
        // Use energy curve: find peaks (drops) and valleys
        const step = Math.max(1, Math.floor(energyCurve.length / 200));
        const smoothed: number[] = [];
        for (let i = 0; i < energyCurve.length; i += step) {
          let sum = 0, count = 0;
          for (let j = Math.max(0, i - step); j < Math.min(energyCurve.length, i + step); j++) { sum += energyCurve[j]; count++; }
          smoothed.push(sum / count);
        }
        const mean = smoothed.reduce((a, b) => a + b, 0) / smoothed.length;
        const peaks: number[] = [];
        for (let i = 1; i < smoothed.length - 1; i++) {
          if (smoothed[i] > smoothed[i - 1] && smoothed[i] > smoothed[i + 1] && smoothed[i] > mean * 1.15) peaks.push(i / smoothed.length);
        }
        if (peaks.length >= 2) {
          // Build sections around peaks
          const boundaries = [0, ...peaks, 1];
          boundaries.sort((a, b) => a - b);
          for (let i = 0; i < boundaries.length - 1; i++) {
            const start = boundaries[i];
            const end = boundaries[i + 1];
            const mid = (start + end) / 2;
            const segEnergy = smoothed[Math.floor(mid * smoothed.length)] || mean;
            const type: TrackSection['type'] = i === 0 ? 'intro' : i === boundaries.length - 2 ? 'outro'
              : peaks.includes(end) ? 'drop' : peaks.includes(start) ? 'verse' : 'bridge';
            autoSecs.push({ type, startTime: start * dur, endTime: end * dur, energy: segEnergy / (mean * 1.5), color: '' });
          }
        }
      }
      if (autoSecs.length === 0) {
        // Fallback: 10-second chunks
        const SEC_LENGTH = 10;
        const chunkCount = Math.max(1, Math.ceil(dur / SEC_LENGTH));
        for (let i = 0; i < chunkCount; i++) {
          const s = (i / chunkCount) * dur;
          const e = Math.min(dur, ((i + 1) / chunkCount) * dur);
          autoSecs.push({
            type: 'verse',
            startTime: s,
            endTime: e,
            energy: 0.5,
            color: '',
          });
        }
      }
      setSections(mergeAdjacentSections(autoSecs));
    }
  }

  /* ─── Init sections : moteur interne d'abord ───
   * Les sections locales s'affichent immédiatement au chargement. L'IA, si
   * elle est active, remplace ensuite (second temps) — jamais l'inverse.
   */
  useEffect(() => {
    if (sections.length > 0 || !resolvedAnalysis) return;
    fillLocalSections();
  }, [resolvedAnalysis]);

  /* ─── EFX handlers ──────────────────────────────── */
  const [efxTrackModal, setEfxTrackModal] = useState(false);
  const [colorTrackModal, setColorTrackModal] = useState(false);
  const [fadeModal, setFadeModal] = useState(false);
  const [efxTrackName, setEfxTrackName] = useState('');
  const [efxTargetType, setEfxTargetType] = useState<'group' | 'fixture'>('group');
  const [efxTargetGroupId, setEfxTargetGroupId] = useState('');
  const [efxTargetFixtureIds, setEfxTargetFixtureIds] = useState<string[]>([]);
  const [efxPattern, setEfxPattern] = useState<'static' | 'sweep' | 'circle' | 'pulse' | 'wave' | 'bounce' | 'figure8' | 'spiral' | 'zigzag' | 'heartbeat' | 'randomWalk' | 'diamond' | 'custom'>('static');
  const [efxCustomEffectId, setEfxCustomEffectId] = useState('');

  // Valeurs par défaut des choix « track » (implémentées automatiquement à 10 s)
  const [colorTrackStartColor, setColorTrackStartColor] = useState<string>(() => {
    const pal = resolvePaletteColors(qs.colorScheme || 'auto', qs);
    return pal[0] || '#ff0064';
  });
  const [colorTrackEndColor, setColorTrackEndColor] = useState<string>(() => {
    const pal = resolvePaletteColors(qs.colorScheme || 'auto', qs);
    return pal[pal.length > 1 ? 1 : 0] || '#ff0064';
  });
  const [strobeTrackSpeed, setStrobeTrackSpeed] = useState(10);
  const [strobeTrackEndSpeed, setStrobeTrackEndSpeed] = useState(10);
  const [dimmerTrackValue, setDimmerTrackValue] = useState(100);
  const [dimmerTrackEndValue, setDimmerTrackEndValue] = useState(100);

  // Cibles « Modifier » : quand non nul, les modales éditent la section existante
  // au lieu de créer une nouvelle piste (Renommer/Modifier au clic droit).
  const [efxEditTarget, setEfxEditTarget] = useState<{ trackId: string; entryId?: string; time: number; endTime: number } | null>(null);
  const [colorEditTarget, setColorEditTarget] = useState<{ trackId: string; entryId: string } | null>(null);
  const [strobeEditTarget, setStrobeEditTarget] = useState<{ trackId: string; entryId: string } | null>(null);
  const [dimmerEditTarget, setDimmerEditTarget] = useState<{ trackId: string; entryId: string } | null>(null);

  // Color track modal state
  const [colorTrackName, setColorTrackName] = useState('');
  const [colorTargetType, setColorTargetType] = useState<'all' | 'group' | 'fixture'>('all');
  const [colorTargetGroupId, setColorTargetGroupId] = useState('');
  const [colorTargetFixtureIds, setColorTargetFixtureIds] = useState<string[]>([]);

  // Color track context menus
  const [colorContextMenu, setColorContextMenu] = useState<{ trackId: string; time: number; x: number; y: number } | null>(null);
  const [colorEntryMenu, setColorEntryMenu] = useState<{ trackId: string; entry: ColorTrackEntry; x: number; y: number } | null>(null);
  const colorContextRef = useRef<HTMLDivElement>(null);
  const colorEntryMenuRef = useRef<HTMLDivElement>(null);

  // Strobe track modal state
  const [strobeTrackModal, setStrobeTrackModal] = useState(false);
  const [strobeTrackName, setStrobeTrackName] = useState('');
  const [strobeTargetType, setStrobeTargetType] = useState<'all' | 'group' | 'fixture'>('all');
  const [strobeTargetGroupId, setStrobeTargetGroupId] = useState('');
  const [strobeTargetFixtureIds, setStrobeTargetFixtureIds] = useState<string[]>([]);

  // Strobe track context menus
  const [scmPos, setScmPos] = useState<{
    x: number; y: number; type: 'track' | 'entry'; trackId: string;
    time?: number; entry?: StrobeTrackEntry;
  } | null>(null);
  const [strobeEntryMenu, setStrobeEntryMenu] = useState<{ trackId: string; entry: StrobeTrackEntry; x: number; y: number } | null>(null);
  const scmRef = useRef<HTMLDivElement>(null);
  const strobeEntryMenuRef = useRef<HTMLDivElement>(null);

  // Dimmer track context menus
  const [dimmerInsertMenu, setDimmerInsertMenu] = useState<{ trackId: string; time: number; x: number; y: number } | null>(null);
  const [dimmerEntryMenu, setDimmerEntryMenu] = useState<{ trackId: string; entry: DimmerTrackEntry; x: number; y: number } | null>(null);
  const dimmerInsertMenuRef = useRef<HTMLDivElement>(null);
  const dimmerEntryMenuRef = useRef<HTMLDivElement>(null);
  // Dimmer track modal state
  const [dimmerTrackModal, setDimmerTrackModal] = useState(false);
  // Magnétisme timeline : snap des sections/pistes sur les beats (désactivable top barre)
  const [snapToBeats, setSnapToBeats] = useState(true);
  const [dimmerTrackName, setDimmerTrackName] = useState('');
  const [dimmerTargetType, setDimmerTargetType] = useState<'all' | 'group' | 'fixture'>('all');
  const [dimmerTargetGroupId, setDimmerTargetGroupId] = useState('');
  const [dimmerTargetFixtureIds, setDimmerTargetFixtureIds] = useState<string[]>([]);
  const [chaserInsertMenu, setChaserInsertMenu] = useState<{ trackId: string; time: number; x: number; y: number } | null>(null);
  const [chaserEntryMenu, setChaserEntryMenu] = useState<{ trackId: string; entry: ChaserTrackEntry; x: number; y: number } | null>(null);
  const [chaserPickModal, setChaserPickModal] = useState<{ trackId: string; entryId?: string } | null>(null);
  const [showInsertMenu, setShowInsertMenu] = useState<{ trackId: string; time: number; x: number; y: number } | null>(null);
  const [showEntryMenu, setShowEntryMenu] = useState<{ trackId: string; entry: ShowTrackEntry; x: number; y: number } | null>(null);
  const [showPickModal, setShowPickModal] = useState<{ trackId: string; entryId?: string } | null>(null);
  const [sceneInsertMenu, setSceneInsertMenu] = useState<{ trackId: string; time: number; x: number; y: number } | null>(null);
  const [sceneEntryMenu, setSceneEntryMenu] = useState<{ trackId: string; entry: SceneTrackEntry; x: number; y: number } | null>(null);
  const [scenePickModal, setScenePickModal] = useState<{ trackId: string; entryId?: string } | null>(null);
  const [matrixInsertMenu, setMatrixInsertMenu] = useState<{ trackId: string; time: number; x: number; y: number } | null>(null);
  const [matrixEntryMenu, setMatrixEntryMenu] = useState<{ trackId: string; entry: MatrixTrackEntry; x: number; y: number } | null>(null);
  const [matrixPickModal, setMatrixPickModal] = useState<{ trackId: string; entryId?: string; atTime?: number } | null>(null);
  const [blackoutInsertMenu, setBlackoutInsertMenu] = useState<{ trackId: string; time: number; x: number; y: number } | null>(null);
  const [blackoutEntryMenu, setBlackoutEntryMenu] = useState<{ trackId: string; entry: BlackoutTrackEntry; x: number; y: number } | null>(null);
  const [blackoutPickModal, setBlackoutPickModal] = useState<{ trackId: string; entryId?: string } | null>(null);
  const [blackoutSelectedFixtures, setBlackoutSelectedFixtures] = useState<Set<string>>(new Set());

  // Resolve target fixture names for display + DMX filtering
  const efxTargetFixtureNames = useMemo(() => {
    const fixtures = useShowStore.getState().patchedFixtures;
    const groups = useShowStore.getState().fixtureGroups;
    if (efxTargetType === 'group') {
      const g = groups.find(g => g.id === efxTargetGroupId);
      return g ? fixtures.filter(f => g.fixtureIds.includes(f.id)).map(f => f.name) : [];
    }
    return fixtures.filter(f => efxTargetFixtureIds.includes(f.id)).map(f => f.name);
  }, [efxTargetType, efxTargetGroupId, efxTargetFixtureIds]);

  // Ids des fixtures ciblées par la modale EFX (groupe ou fixture unique).
  const efxHighlightFixtureIds = useMemo(() => {
    if (efxTargetType === 'group') {
      const g = fixtureGroups.find(g => g.id === efxTargetGroupId);
      return g ? [...g.fixtureIds] : [];
    }
    return [...efxTargetFixtureIds];
  }, [efxTargetType, efxTargetGroupId, efxTargetFixtureIds, fixtureGroups]);

  /* Surbrillance de la cible EFX : allume les fixtures sélectionnées tant que
   * la modale est ouverte (dimmer à fond, ou blanc si pas de dimmer), via une
   * source dédiée de l'arbiter — rendu à la fermeture, sans toucher aux cues.
   */
  useEffect(() => {
    if (!efxTrackModal || efxHighlightFixtureIds.length === 0) {
      try { dmxBridge.release('efx-highlight'); } catch {}
      return;
    }
    try {
      const byUniverse = new Map<number, Record<number, number>>();
      for (const fid of efxHighlightFixtureIds) {
        const pf = patchedFixtures.find(p => p.id === fid);
        if (!pf) continue;
        const uniIdx = universes.findIndex(u => u.id === pf.universeId);
        if (uniIdx < 0) continue;
        const def = fixtureDefs.get(pf.fixtureDefId);
        const fa = analyzeChannels(pf, def);
        const frame = byUniverse.get(uniIdx) || {};
        if (fa.intensityOffset !== null && fa.intensityOffset !== undefined) {
          frame[pf.startAddress + fa.intensityOffset] = 255;
        } else if (fa.rgbOffsets && fa.rgbOffsets.length > 0) {
          for (const off of fa.rgbOffsets.slice(0, 3)) frame[pf.startAddress + off] = 255;
        }
        byUniverse.set(uniIdx, frame);
      }
      let written = 0;
      for (const [uniIdx, frame] of byUniverse) {
        if (Object.keys(frame).length > 0) {
          dmxBridge.writeMerge('efx-highlight', uniIdx, frame);
          written++;
        }
      }
      if (written === 0) {
        console.warn('[efx-highlight] aucun canal résolu pour', efxHighlightFixtureIds);
      }
    } catch (e) {
      console.error('[efx-highlight] failed:', e);
    }
    return () => { try { dmxBridge.release('efx-highlight'); } catch {} };
  }, [efxTrackModal, efxHighlightFixtureIds, patchedFixtures, fixtureDefs, universes]);

  // Effets custom correspondant au groupe / à la fixture choisis (aucun filtre en
  // mode édition d'une section pour un simple swap).
  const efxFilteredEffects = useMemo(() => {
    if (efxEditTarget) return effectEntities;
    const targetFixtureIds: Set<string> = new Set();
    if (efxTargetType === 'group' && efxTargetGroupId) {
      const grp = fixtureGroups.find(g => g.id === efxTargetGroupId);
      if (grp) for (const fid of grp.fixtureIds) targetFixtureIds.add(fid);
    } else if (efxTargetType === 'fixture' && efxTargetFixtureIds[0]) {
      targetFixtureIds.add(efxTargetFixtureIds[0]);
    }
    if (targetFixtureIds.size === 0) return effectEntities;
    return effectEntities.filter((efx: any) => {
      const ids = efx.fixtureIds || [];
      if (!Array.isArray(ids) || ids.length === 0) return true; // effet générique
      return ids.some((id: string) => targetFixtureIds.has(id));
    });
  }, [efxEditTarget, efxTargetType, efxTargetGroupId, efxTargetFixtureIds, effectEntities, fixtureGroups]);

  // ── Floating 3D view ──
  const [showFloating3D, setShowFloating3D] = useState(false);
  const [float3DPos, setFloat3DPos] = useState({ x: 100, y: 80 });
  const [float3DSize, setFloat3DSize] = useState({ w: 1280, h: 720 });
  const float3DDragRef = useRef(null);
  const float3DResizeRef = useRef(null);

  const handleFloat3DResizeStart = useCallback((e) => {
    e.stopPropagation();
    float3DResizeRef.current = { startX: e.clientX, startY: e.clientY, startW: float3DSize.w, startH: float3DSize.h };
    const onMove = (ev) => {
      if (!float3DResizeRef.current) return;
      setFloat3DSize({
        w: Math.max(320, float3DResizeRef.current.startW + ev.clientX - float3DResizeRef.current.startX),
        h: Math.max(200, float3DResizeRef.current.startH + ev.clientY - float3DResizeRef.current.startY),
      });
    };
    const onUp = () => { float3DResizeRef.current = null; window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp); };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, [float3DSize]);

  const float3DRef = useRef(null);

  const handleFloat3DDragStart = useCallback((e) => {
    float3DDragRef.current = { startX: e.clientX, startY: e.clientY, startLeft: float3DPos.x, startTop: float3DPos.y };
    const onMove = (ev) => {
      if (!float3DDragRef.current) return;
      setFloat3DPos({ x: Math.max(0, Math.min(float3DDragRef.current.startLeft + ev.clientX - float3DDragRef.current.startX, window.innerWidth - 120)), y: Math.max(0, Math.min(float3DDragRef.current.startTop + ev.clientY - float3DDragRef.current.startY, window.innerHeight - 40)) });
    };
    const onUp = () => { float3DDragRef.current = null; window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp); };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, [float3DPos]);

  const handleAddEfxTrack = useCallback(() => {
    if (efxEditTarget) {
      // Mode « Modifier » : on met à jour la section existante, sans créer de piste.
const efx = efxFilteredEffects.find((e: any) => e.id === efxCustomEffectId) || efxFilteredEffects[0];
      if (efx) {
        pushHistory();
        setEfxTracks(prev => prev.map(t => {
          if (t.id !== efxEditTarget.trackId) return t;
          const target: EfxTrackEntry = { id: efxEditTarget.entryId, time: efxEditTarget.time, endTime: efxEditTarget.endTime, effectId: '', effectName: '', pattern: '', fixtureNames: [] };
          return {
            ...t,
            entries: t.entries.map(e => sameEfxEntry(e, target)
              ? { ...e, effectId: efx.id, effectName: efx.name, pattern: efx.pattern || 'Custom' }
              : e),
          };
        }));
      }
      setEfxEditTarget(null);
      setEfxTrackModal(false);
      setEfxCustomEffectId('');
      return;
    }
    const name = efxTrackName.trim();
    if (!name) return;
    pushHistory();
    const trackId = `efxt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    // Auto-implémentation : l'effet choisi dans la modale (sinon le premier
    // dispos) est posé d'office sur la piste avec une durée par défaut de 10 s.
    const efx = effectEntities.find((e: any) => e.id === efxCustomEffectId) || effectEntities[0];
    const entries: EfxTrackEntry[] = efx ? [{
      id: `efxe-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time: 0,
      endTime: 10,
      effectId: efx.id,
      effectName: efx.name,
      pattern: efx.pattern || 'Custom',
      fixtureNames: [],
    }] : [];
    const newTrack: EfxTrack = {
      id: trackId,
      name,
      entries,
      targetFixtures: {
        type: efxTargetType,
        ...(efxTargetType === 'group' ? { groupId: efxTargetGroupId } : {}),
        ...(efxTargetType === 'fixture' ? { fixtureIds: efxTargetFixtureIds } : {}),
      },
    };
    setEfxTracks(prev => [...prev, newTrack]);
    setEfxTrackModal(false);
    setEfxTrackName('');
    setEfxTargetType('group');
    setEfxTargetGroupId('');
    setEfxTargetFixtureIds([]);
    setEfxCustomEffectId('');
  }, [pushHistory, efxTrackName, efxTargetType, efxTargetGroupId, efxTargetFixtureIds, efxCustomEffectId, efxFilteredEffects, efxEditTarget, resolvedAnalysis]);

  const openEfxTrackModal = useCallback(() => {
    setEfxTrackName('');
    setEfxTargetType('group');
    setEfxTargetGroupId('');
    setEfxTargetFixtureIds([]);
    setEfxCustomEffectId('');
    setEfxTrackModal(true);
  }, []);

  const handleRemoveEfxTrack = useCallback((trackId: string) => {
    pushHistory();
    setEfxTracks(prev => prev.filter(t => t.id !== trackId));
  }, [pushHistory]);

  const handleEfxTrackContextMenu = useCallback((trackId: string, time: number, clientX: number, clientY: number) => {
    setEfxContextMenu({ trackId, time, x: clientX, y: clientY });
  }, []);

  const handleInsertEfxToTrack = useCallback((trackId: string, time: number, effect: any) => {
    if (!effect) return;
    pushHistory();
    const entry: EfxTrackEntry = {
      id: `efxe-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time,
      endTime: time + 10,
      effectId: effect.id,
      effectName: effect.name,
      pattern: effect.pattern || 'Custom',
      fixtureNames: [],
    };
    setEfxTracks(prev => prev.map(t => t.id === trackId
      ? { ...t, entries: appendTimedEntry(t.entries, entry) }
      : t));
    setEfxContextMenu(null);
  }, [pushHistory]);

  const handleEfxEntryContextMenu = useCallback((trackId: string, entry: EfxTrackEntry, clientX: number, clientY: number) => {
    setEfxEntryMenu({ trackId, entry, x: clientX, y: clientY });
  }, []);

  const handleRemoveEfxEntry = useCallback((trackId: string, entry: EfxTrackEntry) => {
    setEfxTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      return { ...t, entries: t.entries.filter(e => !sameEfxEntry(e, entry)) };
    }));
    setEfxEntryMenu(null);
  }, []);

  const handleRenameEfxEntry = useCallback((trackId: string, entry: EfxTrackEntry, label: string) => {
    pushHistory();
    const trimmed = label.trim();
    setEfxTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      return { ...t, entries: t.entries.map(e => sameEfxEntry(e, entry) ? { ...e, label: trimmed || undefined } : e) };
    }));
    setEfxEntryMenu(null);
  }, [pushHistory]);

  const handleModifyEfxEntry = useCallback((trackId: string, entry: EfxTrackEntry) => {
    setEfxEditTarget({ trackId, entryId: entry.id, time: entry.time, endTime: entry.endTime });
    setEfxCustomEffectId(entry.effectId);
    setEfxEntryMenu(null);
    setEfxTrackModal(true);
  }, []);

  // ─── Color Track handlers ─────────────────────────
  const handleAddColorTrack = useCallback(() => {
    if (colorEditTarget) {
      // Mode « Modifier » : on met à jour la section existante, sans créer de piste.
      pushHistory();
      setColorTracks(prev => prev.map(t => {
        if (t.id !== colorEditTarget.trackId) return t;
        return {
          ...t,
          entries: t.entries.map(e => e.id === colorEditTarget.entryId
            ? { ...e, color: colorTrackStartColor, endColor: colorTrackEndColor !== colorTrackStartColor ? colorTrackEndColor : colorTrackStartColor }
            : e),
        };
      }));
      setColorEditTarget(null);
      setColorTrackModal(false);
      setColorTrackStartColor('#FF0000');
      setColorTrackEndColor('#FF0000');
      return;
    }
    const name = colorTrackName.trim();
    if (!name) return;
    pushHistory();
    const newTrack: ColorTrack = {
      id: `clrt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      // Auto-implémentation : la couleur début → fin choisie dans la modale
      // est posée d'office sur la piste avec une durée par défaut de 10 s.
      entries: [{
        id: `clre-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        time: 0,
        endTime: 10,
        color: colorTrackStartColor,
        endColor: colorTrackEndColor !== colorTrackStartColor ? colorTrackEndColor : colorTrackStartColor,
      }],
      targetFixtures: {
        type: colorTargetType,
        ...(colorTargetType === 'group' ? { groupId: colorTargetGroupId } : {}),
        ...(colorTargetType === 'fixture' ? { fixtureIds: colorTargetFixtureIds } : {}),
      },
    };
    setColorTracks(prev => [...prev, newTrack]);
    setColorTrackModal(false);
    setColorTrackName('');
    setColorTargetType('all');
    setColorTargetGroupId('');
    setColorTargetFixtureIds([]);
    const nextPal = resolvePaletteColors(qs.colorScheme || 'auto', qs);
    setColorTrackStartColor(nextPal[0] || '#ff0064');
    setColorTrackEndColor(nextPal[nextPal.length > 1 ? 1 : 0] || '#ff0064');
  }, [pushHistory, colorTrackName, colorTargetType, colorTargetGroupId, colorTargetFixtureIds, colorTrackStartColor, colorTrackEndColor, qs, colorEditTarget]);

  const openColorTrackModal = useCallback(() => {
    setColorTrackName('');
    setColorTargetType('all');
    setColorTargetGroupId('');
    setColorTargetFixtureIds([]);
    const pal = resolvePaletteColors(qs.colorScheme || 'auto', qs);
    setColorTrackStartColor(pal[0] || '#ff0064');
    setColorTrackEndColor(pal[pal.length > 1 ? 1 : 0] || '#ff0064');
    setColorTrackModal(true);
  }, [qs]);

  const handleRemoveColorTrack = useCallback((trackId: string) => {
    pushHistory();
    setColorTracks(prev => prev.filter(t => t.id !== trackId));
  }, [pushHistory]);

  const handleColorEntryChange = useCallback((trackId: string, entryIndex: number, newTime: number, newEndTime: number) => {
    setColorTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      const entries = [...t.entries];
      if (entryIndex >= 0 && entryIndex < entries.length) {
        entries[entryIndex] = { ...entries[entryIndex], time: newTime, endTime: newEndTime };
      }
      return { ...t, entries };
    }));
  }, []);

  const handleColorTrackContextMenu = useCallback((trackId: string, time: number, clientX: number, clientY: number) => {
    setColorContextMenu({ trackId, time, x: clientX, y: clientY });
  }, []);

  const handleInsertColorToTrack = useCallback((trackId: string, time: number, forcedColor?: string) => {
    pushHistory();
    const start = forcedColor ?? colorTrackStartColor;
    const end = forcedColor ?? (colorTrackEndColor !== colorTrackStartColor ? colorTrackEndColor : colorTrackStartColor);
    const entry: ColorTrackEntry = {
      id: `clre-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time,
      endTime: time + 10,
      color: start,
      endColor: end !== start ? end : start,
    };
    setColorTracks(prev => prev.map(t => t.id === trackId
      ? { ...t, entries: appendTimedEntry(t.entries, entry) }
      : t));
    setColorContextMenu(null);
  }, [pushHistory, colorTrackStartColor, colorTrackEndColor]);

  const handleColorEntryContextMenu = useCallback((trackId: string, entry: ColorTrackEntry, clientX: number, clientY: number) => {
    setColorEntryMenu({ trackId, entry, x: clientX, y: clientY });
  }, []);

  const handleRemoveColorEntry = useCallback((trackId: string, entryTime: number) => {
    setColorTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      return { ...t, entries: t.entries.filter(e => e.time !== entryTime) };
    }));
    setColorEntryMenu(null);
  }, []);

  const handleRenameColorEntry = useCallback((trackId: string, entry: ColorTrackEntry, label: string) => {
    pushHistory();
    const trimmed = label.trim();
    setColorTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      return { ...t, entries: t.entries.map(e => e.id === entry.id ? { ...e, label: trimmed || undefined } : e) };
    }));
    setColorEntryMenu(null);
  }, [pushHistory]);

  const handleModifyColorEntry = useCallback((trackId: string, entry: ColorTrackEntry) => {
    setColorEditTarget({ trackId, entryId: entry.id });
    setColorTrackStartColor(entry.color);
    setColorTrackEndColor(entry.endColor || entry.color);
    setColorEntryMenu(null);
    setColorTrackModal(true);
  }, []);

  // ─── Strobe Track handlers ─────────────────────────
  const handleAddStrobeTrack = useCallback(() => {
    if (strobeEditTarget) {
      // Mode « Modifier » : on met à jour la section existante, sans créer de piste.
      pushHistory();
      setStrobeTracks(prev => prev.map(t => {
        if (t.id !== strobeEditTarget.trackId) return t;
        return {
          ...t,
          entries: t.entries.map(e => e.id === strobeEditTarget.entryId
            ? { ...e, speed: strobeTrackSpeed, endSpeed: strobeTrackEndSpeed !== strobeTrackSpeed ? strobeTrackEndSpeed : strobeTrackSpeed }
            : e),
        };
      }));
      setStrobeEditTarget(null);
      setStrobeTrackModal(false);
      setStrobeTrackSpeed(10);
      setStrobeTrackEndSpeed(10);
      return;
    }
    const name = strobeTrackName.trim();
    if (!name) return;
    pushHistory();
    const newTrack: StrobeTrack = {
      id: `strobe-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      // Auto-implémentation : la vitesse début → fin choisie dans la modale
      // est posée d'office sur la piste avec une durée par défaut de 10 s.
      entries: [{
        id: `strobe-e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        time: 0,
        endTime: 10,
        speed: strobeTrackSpeed,
        endSpeed: strobeTrackEndSpeed !== strobeTrackSpeed ? strobeTrackEndSpeed : strobeTrackSpeed,
      }],
      targetFixtures: {
        type: strobeTargetType,
        ...(strobeTargetType === 'group' ? { groupId: strobeTargetGroupId } : {}),
        ...(strobeTargetType === 'fixture' ? { fixtureIds: strobeTargetFixtureIds } : {}),
      },
    };
    setStrobeTracks(prev => [...prev, newTrack]);
    setStrobeTrackModal(false);
    setStrobeTrackName('');
    setStrobeTargetType('all');
    setStrobeTargetGroupId('');
    setStrobeTargetFixtureIds([]);
    setStrobeTrackSpeed(10);
    setStrobeTrackEndSpeed(10);
  }, [pushHistory, strobeTrackName, strobeTargetType, strobeTargetGroupId, strobeTargetFixtureIds, strobeTrackSpeed, strobeTrackEndSpeed, strobeEditTarget]);

  const openStrobeTrackModal = useCallback(() => {
    setStrobeTrackName('');
    setStrobeTargetType('all');
    setStrobeTargetGroupId('');
    setStrobeTargetFixtureIds([]);
    setStrobeTrackSpeed(10);
    setStrobeTrackEndSpeed(10);
    setStrobeTrackModal(true);
  }, []);

  const handleDeleteStrobeTrack = useCallback((trackId: string) => {
    pushHistory();
    setStrobeTracks(prev => prev.filter(t => t.id !== trackId));
  }, [pushHistory]);

  const handleRemoveStrobeEntry = useCallback((trackId: string, entryId: string) => {
    pushHistory();
    setStrobeTracks(prev => prev.map(t => t.id === trackId ? { ...t, entries: t.entries.filter(e => e.id !== entryId) } : t));
    setStrobeEntryMenu(null);
  }, [pushHistory]);

  const handleRenameStrobeEntry = useCallback((trackId: string, entry: StrobeTrackEntry, label: string) => {
    pushHistory();
    const trimmed = label.trim();
    setStrobeTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      return { ...t, entries: t.entries.map(e => e.id === entry.id ? { ...e, label: trimmed || undefined } : e) };
    }));
    setStrobeEntryMenu(null);
  }, [pushHistory]);

  const handleModifyStrobeEntry = useCallback((trackId: string, entry: StrobeTrackEntry) => {
    setStrobeEditTarget({ trackId, entryId: entry.id });
    setStrobeTrackSpeed(entry.speed);
    setStrobeTrackEndSpeed(entry.endSpeed ?? entry.speed);
    setStrobeEntryMenu(null);
    setStrobeTrackModal(true);
  }, []);

  const handleStrobeEntryChange = useCallback((trackId: string, entryIndex: number, newTime: number, newEndTime: number) => {
    setStrobeTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      const entries = [...t.entries];
      if (entryIndex >= 0 && entryIndex < entries.length) {
        entries[entryIndex] = { ...entries[entryIndex], time: newTime, endTime: newEndTime };
      }
      return { ...t, entries };
    }));
  }, []);

  const handleStrobeTrackContextMenu = useCallback((trackId: string, time: number, clientX: number, clientY: number) => {
    setScmPos({ x: clientX, y: clientY, type: 'track', trackId, time });
  }, []);

  const handleInsertStrobeToTrack = useCallback((trackId: string, time: number) => {
    pushHistory();
    const entry: StrobeTrackEntry = {
      id: `strobe-e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time,
      endTime: time + 10,
      speed: strobeTrackSpeed,
      endSpeed: strobeTrackEndSpeed !== strobeTrackSpeed ? strobeTrackEndSpeed : strobeTrackSpeed,
    };
    setStrobeTracks(prev => prev.map(t => t.id === trackId
      ? { ...t, entries: appendTimedEntry(t.entries, entry) }
      : t));
    setScmPos(null);
  }, [pushHistory, strobeTrackSpeed, strobeTrackEndSpeed]);

  const handleStrobeEntryContextMenu = useCallback((trackId: string, entry: StrobeTrackEntry, clientX: number, clientY: number) => {
    setStrobeEntryMenu({ trackId, entry, x: clientX, y: clientY });
  }, []);

  // ─── Dimmer Track handlers ─────────────────────────
  const handleDeleteDimmerTrack = useCallback((trackId: string) => {
    pushHistory();
    setDimmerTracks(prev => prev.filter(t => t.id !== trackId));
  }, [pushHistory]);

  const handleRemoveDimmerEntry = useCallback((trackId: string, entryId: string) => {
    pushHistory();
    setDimmerTracks(prev => prev.map(t => t.id === trackId ? { ...t, entries: t.entries.filter(e => e.id !== entryId) } : t));
    setDimmerEntryMenu(null);
  }, [pushHistory]);

  const handleRenameDimmerEntry = useCallback((trackId: string, entry: DimmerTrackEntry, label: string) => {
    pushHistory();
    const trimmed = label.trim();
    setDimmerTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      return { ...t, entries: t.entries.map(e => e.id === entry.id ? { ...e, label: trimmed || undefined } : e) };
    }));
    setDimmerEntryMenu(null);
  }, [pushHistory]);

  const handleModifyDimmerEntry = useCallback((trackId: string, entry: DimmerTrackEntry) => {
    setDimmerEditTarget({ trackId, entryId: entry.id });
    setDimmerTrackValue(entry.value);
    setDimmerTrackEndValue(entry.endValue ?? entry.value);
    setDimmerEntryMenu(null);
    setDimmerTrackModal(true);
  }, []);

  const handleDimmerEntryChange = useCallback((trackId: string, entryIndex: number, newTime: number, newEndTime: number) => {
    setDimmerTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      const entries = [...t.entries];
      if (entryIndex >= 0 && entryIndex < entries.length) {
        entries[entryIndex] = { ...entries[entryIndex], time: newTime, endTime: newEndTime };
      }
      return { ...t, entries };
    }));
  }, []);

  const handleDimmerTrackContextMenu = useCallback((trackId: string, time: number, clientX: number, clientY: number) => {
    setDimmerInsertMenu({ trackId, time, x: clientX, y: clientY });
  }, []);

  const handleInsertDimmerToTrack = useCallback((trackId: string, time: number, forcedValue?: number) => {
    pushHistory();
    const value = forcedValue ?? dimmerTrackValue;
    const endValue = forcedValue ?? (dimmerTrackEndValue !== dimmerTrackValue ? dimmerTrackEndValue : dimmerTrackValue);
    const entry: DimmerTrackEntry = {
      id: `dimmer-e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time,
      endTime: time + 10,
      value,
      endValue: endValue !== value ? endValue : value,
    };
    setDimmerTracks(prev => prev.map(t => t.id === trackId
      ? { ...t, entries: appendTimedEntry(t.entries, entry) }
      : t));
    setDimmerInsertMenu(null);
  }, [pushHistory, dimmerTrackValue, dimmerTrackEndValue]);

  const handleDimmerEntryClick = useCallback((trackId: string, entry: DimmerTrackEntry) => {
    // Same as strobe - seek to entry time
  }, []);

  const handleDimmerEntryContextMenu = useCallback((trackId: string, entry: DimmerTrackEntry, clientX: number, clientY: number) => {
    setDimmerEntryMenu({ trackId, entry, x: clientX, y: clientY });
  }, []);

  const handleAddDimmerTrackFromModal = useCallback(() => {
    if (dimmerEditTarget) {
      // Mode « Modifier » : on met à jour la section existante, sans créer de piste.
      pushHistory();
      setDimmerTracks(prev => prev.map(t => {
        if (t.id !== dimmerEditTarget.trackId) return t;
        return {
          ...t,
          entries: t.entries.map(e => e.id === dimmerEditTarget.entryId
            ? { ...e, value: dimmerTrackValue, endValue: dimmerTrackEndValue !== dimmerTrackValue ? dimmerTrackEndValue : dimmerTrackValue }
            : e),
        };
      }));
      setDimmerEditTarget(null);
      setDimmerTrackModal(false);
      setDimmerTrackValue(100);
      setDimmerTrackEndValue(100);
      return;
    }
    const name = dimmerTrackName.trim();
    if (!name) return;
    pushHistory();
    const newTrack: DimmerTrack = {
      id: `dimmer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      // Auto-implémentation : la valeur début → fin choisie dans la modale
      // est posée d'office sur la piste avec une durée par défaut de 10 s.
      entries: [{
        id: `dimmer-e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        time: 0,
        endTime: 10,
        value: dimmerTrackValue,
        endValue: dimmerTrackEndValue !== dimmerTrackValue ? dimmerTrackEndValue : dimmerTrackValue,
      }],
      targetFixtures: {
        type: dimmerTargetType,
        ...(dimmerTargetType === 'group' && dimmerTargetGroupId ? { groupId: dimmerTargetGroupId } : {}),
        ...(dimmerTargetType === 'fixture' && dimmerTargetFixtureIds ? { fixtureIds: dimmerTargetFixtureIds } : {}),
      },
    };
    setDimmerTracks(prev => [...prev, newTrack]);
    setDimmerTrackModal(false);
    setDimmerTrackName('');
    setDimmerTargetType('all');
    setDimmerTargetGroupId('');
    setDimmerTargetFixtureIds([]);
    setDimmerTrackValue(100);
    setDimmerTrackEndValue(100);
  }, [pushHistory, dimmerTrackName, dimmerTargetType, dimmerTargetGroupId, dimmerTargetFixtureIds, dimmerTrackValue, dimmerTrackEndValue, dimmerEditTarget]);

  const openDimmerTrackModal = useCallback(() => {
    setDimmerTrackName('');
    setDimmerTargetType('all');
    setDimmerTargetGroupId('');
    setDimmerTargetFixtureIds([]);
    setDimmerTrackValue(100);
    setDimmerTrackEndValue(100);
    setDimmerTrackModal(true);
  }, []);

  /* ─── Chaser Track handlers ──────────────────────── */
  // A chaser track is NOT assigned to fixtures: the chaser itself plays its own
  // fixtures. The button creates the track then opens a picker to choose the chaser.
  const handleAddChaserTrack = useCallback(() => {
    pushHistory();
    const trackId = `chaser-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setChaserTracks(prev => [...prev, {
      id: trackId,
      name: `Chaser Track ${prev.length + 1}`,
      entries: [],
      targetFixtures: { type: 'all' }, // unused: the chaser plays its own fixtures
    }]);
    setChaserPickModal({ trackId });
  }, [pushHistory]);

  const handleDeleteChaserTrack = useCallback((trackId: string) => {
    pushHistory();
    setChaserTracks(prev => prev.filter(t => t.id !== trackId));
  }, [pushHistory]);

  const handleInsertChaserToTrack = useCallback((trackId: string, time: number, chaserId: string, chaserName?: string, modifyEntryId?: string) => {
    pushHistory();
    // Default block length = the chaser's total cycle (plays once), clamped to a sane range
    const chaser = useShowStore.getState().chasers.find((c: any) => c.id === chaserId);
    let defDur = 10;
    if (chaser && Array.isArray(chaser.steps) && chaser.steps.length > 0) {
      const total = chaser.steps.reduce((acc: number, s: any) => acc + Math.max(1, (s.fadeIn || 0) + (s.hold || 0) + (s.fadeOut || 0)), 0);
      defDur = Math.min(120, Math.max(2, total / 1000));
    }
    setChaserTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      if (modifyEntryId) {
        // Modifier : on remplace seulement le chaser (plage inchangée)
        const entries = t.entries.map(e => e.id === modifyEntryId
          ? { ...e, chaserId, chaserName: chaserName || chaser?.name }
          : e);
        return { ...t, entries };
      }
      const entry: ChaserTrackEntry = {
        id: `chaser-e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        time,
        endTime: time + defDur,
        chaserId,
        chaserName: chaserName || chaser?.name,
      };
      return { ...t, entries: appendTimedEntry(t.entries, entry) };
    }));
    setChaserInsertMenu(null);
  }, [pushHistory]);

  const handleRemoveChaserEntry = useCallback((trackId: string, entryId: string) => {
    pushHistory();
    setChaserTracks(prev => prev.map(t => t.id === trackId ? { ...t, entries: t.entries.filter(e => e.id !== entryId) } : t));
    setChaserEntryMenu(null);
  }, [pushHistory]);

  const handleChaserEntryChange = useCallback((trackId: string, entryIndex: number, newTime: number, newEndTime: number) => {
    setChaserTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      const entries = [...t.entries];
      if (entryIndex >= 0 && entryIndex < entries.length) {
        entries[entryIndex] = { ...entries[entryIndex], time: newTime, endTime: newEndTime };
      }
      return { ...t, entries };
    }));
  }, []);

  const handleChaserTrackContextMenu = useCallback((trackId: string, time: number, clientX: number, clientY: number) => {
    setChaserInsertMenu({ trackId, time, x: clientX, y: clientY });
  }, []);

  const handleChaserEntryClick = useCallback((trackId: string, entry: ChaserTrackEntry) => {
    // Seek handled by TrackTimeline; nothing else to do here
  }, []);

  const handleChaserEntryContextMenu = useCallback((trackId: string, entry: ChaserTrackEntry, clientX: number, clientY: number) => {
    setChaserEntryMenu({ trackId, entry, x: clientX, y: clientY });
  }, []);

  const handlePickChaserForTrack = useCallback((trackId: string, chaserId: string, chaserName?: string, entryId?: string) => {
    handleInsertChaserToTrack(trackId, 0, chaserId, chaserName, entryId);
    setChaserPickModal(null);
  }, [handleInsertChaserToTrack]);

  const handleRenameChaserEntry = useCallback((trackId: string, entry: ChaserTrackEntry, label: string) => {
    pushHistory();
    setChaserTracks(prev => prev.map(t => t.id === trackId ? { ...t, entries: t.entries.map(e => e.id === entry.id ? { ...e, label: (label || '').trim() || undefined } : e) } : t));
    setChaserEntryMenu(null);
  }, [pushHistory]);

  const handleModifyChaserEntry = useCallback((trackId: string, entry: ChaserTrackEntry) => {
    setChaserEntryMenu(null);
    setChaserPickModal({ trackId, entryId: entry.id });
  }, []);

  const handleAddShowTrack = useCallback(() => {
    pushHistory();
    const trackId = `show-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setShowTracks(prev => [...prev, { id: trackId, name: `Show Track ${prev.length + 1}`, entries: [] }]);
    setShowPickModal({ trackId });
  }, [pushHistory]);
  const handleDeleteShowTrack = useCallback((trackId: string) => {
    pushHistory();
    setShowTracks(prev => prev.filter(t => t.id !== trackId));
  }, [pushHistory]);
  const handleInsertShowToTrack = useCallback((trackId: string, time: number, showId: string, showName?: string, modifyEntryId?: string) => {
    pushHistory();
    const show = useShowStore.getState().shows.find((s: any) => s.id === showId);
    let defDur = 30;
    if (show && show.duration > 0) defDur = Math.min(120, Math.max(2, show.duration / 1000));
    setShowTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      if (modifyEntryId) {
        const entries = t.entries.map(e => e.id === modifyEntryId ? { ...e, showId, showName: showName || show?.name } : e);
        return { ...t, entries };
      }
      const entry: ShowTrackEntry = { id: `show-e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, time, endTime: time + defDur, showId, showName: showName || show?.name };
      return { ...t, entries: appendTimedEntry(t.entries, entry) };
    }));
    setShowInsertMenu(null);
  }, [pushHistory]);
  const handleRemoveShowEntry = useCallback((trackId: string, entryId: string) => {
    pushHistory();
    setShowTracks(prev => prev.map(t => t.id === trackId ? { ...t, entries: t.entries.filter(e => e.id !== entryId) } : t));
    setShowEntryMenu(null);
  }, [pushHistory]);
  const handleShowEntryChange = useCallback((trackId: string, entryIndex: number, newTime: number, newEndTime: number) => {
    setShowTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      const entries = [...t.entries];
      if (entryIndex >=0 && entryIndex < entries.length) entries[entryIndex] = { ...entries[entryIndex], time: newTime, endTime: newEndTime };
      return { ...t, entries };
    }));
  }, []);
  const handleShowTrackContextMenu = useCallback((trackId: string, time: number, clientX: number, clientY: number) => {
    setShowInsertMenu({ trackId, time, x: clientX, y: clientY });
  }, []);
  const handleShowEntryClick = useCallback((trackId: string, entry: ShowTrackEntry) => {}, []);
  const handleShowEntryContextMenu = useCallback((trackId: string, entry: ShowTrackEntry, clientX: number, clientY: number) => {
    setShowEntryMenu({ trackId, entry, x: clientX, y: clientY });
  }, []);
  const handlePickShowForTrack = useCallback((trackId: string, showId: string, showName?: string, entryId?: string) => {
    handleInsertShowToTrack(trackId, 0, showId, showName, entryId);
    setShowPickModal(null);
  }, [handleInsertShowToTrack]);

  const handleRenameShowEntry = useCallback((trackId: string, entry: ShowTrackEntry, label: string) => {
    pushHistory();
    setShowTracks(prev => prev.map(t => t.id === trackId ? { ...t, entries: t.entries.map(e => e.id === entry.id ? { ...e, label: (label || '').trim() || undefined } : e) } : t));
    setShowEntryMenu(null);
  }, [pushHistory]);

  const handleModifyShowEntry = useCallback((trackId: string, entry: ShowTrackEntry) => {
    setShowEntryMenu(null);
    setShowPickModal({ trackId, entryId: entry.id });
  }, []);

  /* ─── Scene Track handlers (scène directe : prend le dessus sur l'autoscript) ─── */
  const handleAddSceneTrack = useCallback(() => {
    pushHistory();
    const trackId = `scene-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setSceneTracks(prev => [...prev, { id: trackId, name: `Scene Track ${prev.length + 1}`, entries: [] }]);
    setScenePickModal({ trackId });
  }, [pushHistory]);
  const handleDeleteSceneTrack = useCallback((trackId: string) => {
    pushHistory();
    setSceneTracks(prev => prev.filter(t => t.id !== trackId));
  }, [pushHistory]);
  const handleInsertSceneToTrack = useCallback((trackId: string, time: number, sceneId: string, sceneName?: string, modifyEntryId?: string) => {
    pushHistory();
    const scene = useShowStore.getState().scenes.find((s: any) => s.id === sceneId);
    // La durée de la ressource est en ms ; la timeline travaille en secondes.
    // Une scène de 5 s doit naître comme un bloc de 5 s, pas de 10 s.
    const defDur = sceneEntryDurationSeconds(scene?.duration);
    setSceneTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      if (modifyEntryId) {
        const entries = t.entries.map(e => e.id === modifyEntryId ? { ...e, sceneId, sceneName: sceneName || scene?.name } : e);
        return { ...t, entries };
      }
      const entry: SceneTrackEntry = { id: `scene-e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, time, endTime: time + defDur, sceneId, sceneName: sceneName || scene?.name };
      return { ...t, entries: appendTimedEntry(t.entries, entry) };
    }));
    setSceneInsertMenu(null);
  }, [pushHistory]);
  const handleRemoveSceneEntry = useCallback((trackId: string, entryId: string) => {
    pushHistory();
    setSceneTracks(prev => prev.map(t => t.id === trackId ? { ...t, entries: t.entries.filter(e => e.id !== entryId) } : t));
    setSceneEntryMenu(null);
  }, [pushHistory]);
  const handleSceneEntryChange = useCallback((trackId: string, entryIndex: number, newTime: number, newEndTime: number) => {
    setSceneTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      const entries = [...t.entries];
      if (entryIndex >= 0 && entryIndex < entries.length) entries[entryIndex] = { ...entries[entryIndex], time: newTime, endTime: newEndTime };
      return { ...t, entries };
    }));
  }, []);
  const handleSceneTrackContextMenu = useCallback((trackId: string, time: number, clientX: number, clientY: number) => {
    setSceneInsertMenu({ trackId, time, x: clientX, y: clientY });
  }, []);
  const handleSceneEntryClick = useCallback((trackId: string, entry: SceneTrackEntry) => {}, []);
  const handleSceneEntryContextMenu = useCallback((trackId: string, entry: SceneTrackEntry, clientX: number, clientY: number) => {
    setSceneEntryMenu({ trackId, entry, x: clientX, y: clientY });
  }, []);
  const handlePickSceneForTrack = useCallback((trackId: string, sceneId: string, sceneName?: string, entryId?: string) => {
    handleInsertSceneToTrack(trackId, 0, sceneId, sceneName, entryId);
    setScenePickModal(null);
  }, [handleInsertSceneToTrack]);
  const handleRenameSceneEntry = useCallback((trackId: string, entry: SceneTrackEntry, label: string) => {
    pushHistory();
    setSceneTracks(prev => prev.map(t => t.id === trackId ? { ...t, entries: t.entries.map(e => e.id === entry.id ? { ...e, label: (label || '').trim() || undefined } : e) } : t));
    setSceneEntryMenu(null);
  }, [pushHistory]);
  const handleModifySceneEntry = useCallback((trackId: string, entry: SceneTrackEntry) => {
    setSceneEntryMenu(null);
    setScenePickModal({ trackId, entryId: entry.id });
  }, []);

  /* ─── Matrix Track handlers (matrice RGB : prend la main via le moteur rgb-matrix) ─── */
  const handleAddMatrixTrack = useCallback(() => {
    pushHistory();
    const trackId = `matrix-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setMatrixTracks(prev => [...prev, { id: trackId, name: `Matrix Track ${prev.length + 1}`, entries: [] }]);
    setMatrixPickModal({ trackId });
  }, [pushHistory]);
  const handleDeleteMatrixTrack = useCallback((trackId: string) => {
    pushHistory();
    setMatrixTracks(prev => prev.filter(t => t.id !== trackId));
  }, [pushHistory]);
  const handleInsertMatrixToTrack = useCallback((trackId: string, time: number, matrixId: string, matrixName?: string, modifyEntryId?: string) => {
    pushHistory();
    const matrix = useRgbMatrixStore.getState().matrices.find((m: any) => m.id === matrixId);
    const defDur = 10;
    setMatrixTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      if (modifyEntryId) {
        const entries = t.entries.map(e => e.id === modifyEntryId ? { ...e, matrixId, matrixName: matrixName || matrix?.name } : e);
        return { ...t, entries };
      }
      const entry: MatrixTrackEntry = { id: `matrix-e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, time, endTime: time + defDur, matrixId, matrixName: matrixName || matrix?.name };
      return { ...t, entries: [...t.entries, entry] };
    }));
    setMatrixInsertMenu(null);
  }, [pushHistory]);
  const handleRemoveMatrixEntry = useCallback((trackId: string, entryId: string) => {
    pushHistory();
    setMatrixTracks(prev => prev.map(t => t.id === trackId ? { ...t, entries: t.entries.filter(e => e.id !== entryId) } : t));
    setMatrixEntryMenu(null);
  }, [pushHistory]);
  const handleMatrixEntryChange = useCallback((trackId: string, entryIndex: number, newTime: number, newEndTime: number) => {
    setMatrixTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      const entries = [...t.entries];
      if (entryIndex >= 0 && entryIndex < entries.length) entries[entryIndex] = { ...entries[entryIndex], time: newTime, endTime: newEndTime };
      return { ...t, entries };
    }));
  }, []);
  const handleMatrixTrackContextMenu = useCallback((trackId: string, time: number, clientX: number, clientY: number) => {
    setMatrixInsertMenu({ trackId, time, x: clientX, y: clientY });
  }, []);
  const handleMatrixEntryClick = useCallback((trackId: string, entry: MatrixTrackEntry) => {}, []);
  const handleMatrixEntryContextMenu = useCallback((trackId: string, entry: MatrixTrackEntry, clientX: number, clientY: number) => {
    setMatrixEntryMenu({ trackId, entry, x: clientX, y: clientY });
  }, []);
  const handlePickMatrixForTrack = useCallback((trackId: string, matrixId: string, matrixName?: string, entryId?: string) => {
    handleInsertMatrixToTrack(trackId, matrixPickModal?.atTime ?? 0, matrixId, matrixName, entryId);
    setMatrixPickModal(null);
  }, [handleInsertMatrixToTrack, matrixPickModal]);
  const handleRenameMatrixEntry = useCallback((trackId: string, entry: MatrixTrackEntry, label: string) => {
    pushHistory();
    setMatrixTracks(prev => prev.map(t => t.id === trackId ? { ...t, entries: t.entries.map(e => e.id === entry.id ? { ...e, label: (label || '').trim() || undefined } : e) } : t));
    setMatrixEntryMenu(null);
  }, [pushHistory]);
  const handleModifyMatrixEntry = useCallback((trackId: string, entry: MatrixTrackEntry) => {
    setMatrixEntryMenu(null);
    setMatrixPickModal({ trackId, entryId: entry.id });
  }, []);

  /* ─── Blackout Track handlers (rend des fixtures inactives sur un intervalle) ─── */
  const [pendingBlackoutTrackId, setPendingBlackoutTrackId] = useState<string | null>(null);
  /** Time to use when confirming the pick modal (for adding entry to existing track) */
  const [pendingBlackoutTime, setPendingBlackoutTime] = useState<number>(0);
  const handleAddBlackoutTrack = useCallback(() => {
    pushHistory();
    // Ne pas créer la piste tout de suite — ouvrir juste la modale de sélection
    const tid = `blk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setPendingBlackoutTrackId(tid);
    setPendingBlackoutTime(typeof audioFile?.currentTime === 'number' ? audioFile.currentTime : 0);
    setBlackoutSelectedFixtures(new Set(useShowStore.getState().patchedFixtures.map(f => f.id))); // tout coché par défaut
    setBlackoutPickModal({ trackId: tid });
  }, [pushHistory, audioFile]);
  const handleDeleteBlackoutTrack = useCallback((trackId: string) => {
    pushHistory();
    setBlackoutTracks(prev => prev.filter(t => t.id !== trackId));
  }, [pushHistory]);
  const handleRemoveBlackoutEntry = useCallback((trackId: string, entryId: string) => {
    pushHistory();
    setBlackoutTracks(prev => prev.map(t => t.id === trackId ? { ...t, entries: t.entries.filter(e => e.id !== entryId) } : t));
    setBlackoutEntryMenu(null);
  }, [pushHistory]);
  const handleBlackoutEntryChange = useCallback((trackId: string, entryIndex: number, newTime: number, newEndTime: number) => {
    setBlackoutTracks(prev => prev.map(t => {
      if (t.id !== trackId) return t;
      const entries = [...t.entries];
      if (entryIndex >= 0 && entryIndex < entries.length) entries[entryIndex] = { ...entries[entryIndex], time: newTime, endTime: newEndTime };
      return { ...t, entries };
    }));
  }, []);
  const handleBlackoutTrackContextMenu = useCallback((trackId: string, time: number, clientX: number, clientY: number) => {
    // Clic droit sur la piste → MENU (ajouter un bloc / supprimer la piste),
    // comme les pistes scène/show/matrice. Auparavant le clic droit ouvrait
    // DIRECTEMENT la modale de fixtures : « Supprimer la piste » était
    // inaccessible (le menu blackoutInsertMenu n'était jamais ouvert).
    setBlackoutInsertMenu({ trackId, time, x: clientX, y: clientY });
  }, []);
  const handleBlackoutEntryClick = useCallback((trackId: string, entry: BlackoutTrackEntry) => {}, []);
  const handleBlackoutEntryContextMenu = useCallback((trackId: string, entry: BlackoutTrackEntry, clientX: number, clientY: number) => {
    setBlackoutEntryMenu({ trackId, entry, x: clientX, y: clientY });
  }, []);
  const handleToggleBlackoutFixture = useCallback((fixtureId: string) => {
    setBlackoutSelectedFixtures(prev => {
      const next = new Set(prev);
      if (next.has(fixtureId)) next.delete(fixtureId);
      else next.add(fixtureId);
      return next;
    });
  }, []);
  const handleConfirmBlackoutPick = useCallback(() => {
    if (!blackoutPickModal) return;
    pushHistory();
    const fixtures = useShowStore.getState().patchedFixtures;
    const names = [...blackoutSelectedFixtures].map(id => fixtures.find(f => f.id === id)?.name || id);
    const trackId = blackoutPickModal.trackId;
    // Determine insertion time: pending time takes precedence (right-click on existing track), else current playback position
    const insertTime = pendingBlackoutTime > 0 ? pendingBlackoutTime : (typeof audioFile?.currentTime === 'number' ? audioFile.currentTime : 0);
    const defDur = Math.max(5, insertTime + 5 - insertTime);
    const entry: BlackoutTrackEntry = { id: `blk-e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, time: insertTime, endTime: insertTime + defDur, fixtureNames: names, fixtureIds: [...blackoutSelectedFixtures] };
    const hasExistingTrack = blackoutTracks.some(t => t.id === trackId);
    if (!hasExistingTrack) {
      // Creating a brand-new track
      setBlackoutTracks(prev => [...prev, { id: trackId, name: names.length > 0 ? names.slice(0, 3).join(', ') : `Blackout ${prev.length + 1}`, entries: [entry], targetFixtureIds: [...blackoutSelectedFixtures] }]);
    } else {
      // Adding an entry to an existing track — also merge targetFixtureIds so the engine fallback works
      setBlackoutTracks(prev => prev.map(t => t.id === trackId ? {
        ...t,
        entries: [...t.entries, entry],
        targetFixtureIds: Array.from(new Set([...(t.targetFixtureIds ?? []), ...blackoutSelectedFixtures]))
      } : t));
    }
    setBlackoutPickModal(null);
    setPendingBlackoutTrackId(null);
    setPendingBlackoutTime(0);
    setBlackoutSelectedFixtures(new Set());
  }, [blackoutPickModal, pendingBlackoutTrackId, pendingBlackoutTime, blackoutSelectedFixtures, pushHistory, blackoutTracks, audioFile]);
  const handleSelectAllBlackoutFixtures = useCallback(() => {
    const fixtures = useShowStore.getState().patchedFixtures;
    setBlackoutSelectedFixtures(new Set(fixtures.map(f => f.id)));
  }, []);

  /* ─── Insert entity handler ──────────────────────── */
  const handleInsertEntity = useCallback((startTime: number, endTime: number, entityType: string, entityId: string) => {
    pushHistory();
    const newCues = expandEntityToCues(
      entityType, entityId, startTime, endTime,
      sections, effectiveBpm, qs.beatDivision || 4,
      qs, sceneEntities, chaserEntities, cueListEntities, effectEntities,
    );
    const newManualCues = newCues.map((c: any) => ({
      time: c.time,
      section: c.section,
      universe: 0,
      channelValues: {},
      fixtureNames: [],
      fixtureCount: 0,
      effect: c.effect,
      colors: c.colors,
      manual: true,
    } as DmxCue));
    setManualCues(prev => [...prev, ...newManualCues]);
  }, [pushHistory, sections, effectiveBpm, qs, sceneEntities, chaserEntities, cueListEntities, effectEntities]);

  /* ─── Bibliothèque Show Auto : insertion dans les pistes existantes ─── */
  const ensureLibraryTrack = useCallback((kind: QuickLibraryKind): string | undefined => {
    const existing = (() => {
      if (kind === 'scene') return sceneTracks[0]?.id;
      if (kind === 'efx') return efxTracks[0]?.id;
      if (kind === 'color') return colorTracks[0]?.id;
      if (kind === 'strobe') return strobeTracks[0]?.id;
      if (kind === 'dimmer') return dimmerTracks[0]?.id;
      if (kind === 'chaser') return chaserTracks[0]?.id;
      if (kind === 'show') return showTracks[0]?.id;
      if (kind === 'matrix') return matrixTracks[0]?.id;
      return undefined;
    })();
    if (existing) return existing;

    pushHistory();
    const id = `library-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const defaultTargetFixtures = { type: 'all' as const };
    if (kind === 'scene') setSceneTracks(prev => [...prev, { id, name: `Scene Track ${prev.length + 1}`, entries: [], targetFixtures: defaultTargetFixtures }]);
    else if (kind === 'efx') setEfxTracks(prev => [...prev, { id, name: `EFX Track ${prev.length + 1}`, entries: [], targetFixtures: defaultTargetFixtures }]);
    else if (kind === 'color') setColorTracks(prev => [...prev, { id, name: `Color Track ${prev.length + 1}`, entries: [], targetFixtures: defaultTargetFixtures }]);
    else if (kind === 'strobe') setStrobeTracks(prev => [...prev, { id, name: `Strobe Track ${prev.length + 1}`, entries: [], targetFixtures: defaultTargetFixtures }]);
    else if (kind === 'dimmer') setDimmerTracks(prev => [...prev, { id, name: `Dimmer Track ${prev.length + 1}`, entries: [], targetFixtures: defaultTargetFixtures }]);
    else if (kind === 'chaser') setChaserTracks(prev => [...prev, { id, name: `Chaser Track ${prev.length + 1}`, entries: [], targetFixtures: { type: 'all' as const } }]);
    else if (kind === 'show') setShowTracks(prev => [...prev, { id, name: `Show Track ${prev.length + 1}`, entries: [], targetFixtures: defaultTargetFixtures }]);
    else if (kind === 'matrix') setMatrixTracks(prev => [...prev, { id, name: `Matrix Track ${prev.length + 1}`, entries: [], targetFixtures: defaultTargetFixtures }]);
    return id;
  }, [sceneTracks, efxTracks, colorTracks, strobeTracks, dimmerTracks, chaserTracks, showTracks, matrixTracks, pushHistory]);

  /* ─── Assistant IA « text → blocs » (CONCEPTION — jamais en live) ───
   * Le LLM traduit la demande en JSON ; validatePlan (dans AiShowPanel)
   * l'assainit de façon déterministe ; applyAiPlan écrit dans les pistes
   * existantes (pushHistory → annulable). Le live rejoue le résultat via
   * les widgets : zéro IA, zéro réseau pendant le concert. */
  const [aiPanelOpen, setAiPanelOpen] = useState(false);

  const aiContext: AiContext = useMemo(() => {
    const dur = resolvedAnalysis?.duration
      || (sections.length > 0 ? sections[sections.length - 1].endTime : 0)
      || 60;
    return {
      duration: dur,
      bpm: effectiveBpm || resolvedAnalysis?.bpm || 120,
      sections: (sections || []).map(s => ({ type: s.type, start: s.startTime, end: s.endTime })),
      fixtures: (patchedFixtures || []).map(f => ({ id: f.id, name: f.name, tier: f.tier, type: f.fixtureType })),
      // TOUS les effets (pas de filtre fixtureIds) : dans QuickShow, computeEfxOverrides
      // anime les cibles de la PISTE (targetFixtures du bloc AI) — l'effet ne fournit
      // que son motif/vitesse. (Dans le ShowManager, c'est l'inverse : computeShowFrame
      // exige effect.fixtureIds — le filtre y est appliqué.)
      effects: (effectEntities || []).map(e => ({ id: e.id, name: e.name, pattern: e.pattern || '' })),
      // Bibliothèque de scènes UTILISATEUR — le type « scene » du plan les
      // référence par nom (looks complets programmés dans Configuration).
      // Scènes AVEC canaux uniquement : une scène vide ne produit aucun DMX.
      scenes: (scenesForAutoscript || [])
        .filter((sc: any) => sc.channels && Object.keys(sc.channels).length > 0)
        .map((sc: any) => ({ id: sc.id, name: sc.name })),
      // Bibliothèque de CHASERS utilisateur — le type « chaser » les référence
      // par nom (séquences programmées). Seuls les chasers AVEC steps sont
      // proposés : computeChaserTrackOverrides ignore silencieusement les
      // chasers vides — les proposer serait un piège (bloc posé, rien ne joue).
      chasers: (chaserEntities || []).filter((c: any) => (c.steps?.length ?? 0) > 0)
        .map((c: any) => ({ id: c.id, name: c.name })),
      // Transitoires audio détectés (attaques/coups) — le LLM aligne les blocs
      // sur les VRAIS événements sonores (tirs, impacts…) au lieu des heures
      // déclarées à la main.
      onsets: extractOnsetTimes(resolvedAnalysis?.onsetCurve),
    };
  }, [resolvedAnalysis, sections, patchedFixtures, effectEntities, effectiveBpm, scenesForAutoscript, chaserEntities]);

  const applyAiPlan = useCallback((plan: AiPlanResult) => {
    if (!plan.entries.length) return;
    pushHistory();
    const genId = (p: string) => `${p}-ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const sigOf = (ids?: string[]) => (!ids || ids.length === 0 ? '__all__' : [...ids].sort().join(','));
    const sigOfTarget = (tf: any) => tf?.type === 'all' ? '__all__'
      : tf?.type === 'fixture' ? sigOf(tf.fixtureIds)
      : `group:${tf?.groupId ?? ''}`;
    const groupBy = (list: AiPlanEntry[]) => {
      const m = new Map<string, AiPlanEntry[]>();
      for (const e of list) {
        const k = sigOf(e.fixtureIds);
        const arr = m.get(k);
        if (arr) arr.push(e); else m.set(k, [e]);
      }
      return m;
    };
    const appendAll = <T extends { time: number }>(entries: readonly T[], add: T[]): T[] =>
      add.reduce((acc, e) => appendTimedEntry(acc, e), [...entries]);

    // ── EFX ──
    const efxGroups = groupBy(plan.entries.filter(e => e.kind === 'efx'));
    if (efxGroups.size > 0) {
      setEfxTracks(prev => {
        let next = prev;
        for (const [k, entries] of efxGroups) {
          const newEntries = entries.map(e => ({
            id: genId('efxe'), time: e.time, endTime: e.endTime,
            effectId: e.effectId ?? '', effectName: e.effectName ?? '', pattern: e.pattern ?? '',
            fixtureNames: e.fixtureNames ?? [], label: e.label,
          }));
          const existing = next.find(t => sigOfTarget(t.targetFixtures) === k);
          if (existing) {
            next = next.map(t => t.id === existing.id ? { ...t, entries: appendAll(t.entries, newEntries) } : t);
          } else {
            next = [...next, {
              id: genId('efx'), name: `AI EFX ${next.length + 1}`, entries: newEntries,
              targetFixtures: k === '__all__' ? { type: 'all' as const } : { type: 'fixture' as const, fixtureIds: k.split(',') },
            }];
          }
        }
        return next;
      });
    }

    // ── Couleur ──
    const colorGroups = groupBy(plan.entries.filter(e => e.kind === 'color'));
    if (colorGroups.size > 0) {
      setColorTracks(prev => {
        let next = prev;
        for (const [k, entries] of colorGroups) {
          const newEntries = entries.map(e => ({
            id: genId('clre'), time: e.time, endTime: e.endTime,
            color: e.color ?? '#ffffff', endColor: e.endColor, label: e.label,
          }));
          const existing = next.find(t => sigOfTarget(t.targetFixtures) === k);
          if (existing) {
            next = next.map(t => t.id === existing.id ? { ...t, entries: appendAll(t.entries, newEntries) } : t);
          } else {
            next = [...next, {
              id: genId('clr'), name: `AI Couleur ${next.length + 1}`, entries: newEntries,
              targetFixtures: k === '__all__' ? { type: 'all' as const } : { type: 'fixture' as const, fixtureIds: k.split(',') },
            }];
          }
        }
        return next;
      });
    }

    // ── Strobe ──
    const strobeGroups = groupBy(plan.entries.filter(e => e.kind === 'strobe'));
    if (strobeGroups.size > 0) {
      setStrobeTracks(prev => {
        let next = prev;
        for (const [k, entries] of strobeGroups) {
          const newEntries = entries.map(e => ({
            id: genId('stre'), time: e.time, endTime: e.endTime,
            speed: e.speed ?? 5, endSpeed: e.endSpeed, label: e.label,
          }));
          const existing = next.find(t => sigOfTarget(t.targetFixtures) === k);
          if (existing) {
            next = next.map(t => t.id === existing.id ? { ...t, entries: appendAll(t.entries, newEntries) } : t);
          } else {
            next = [...next, {
              id: genId('str'), name: `AI Strobe ${next.length + 1}`, entries: newEntries,
              targetFixtures: k === '__all__' ? { type: 'all' as const } : { type: 'fixture' as const, fixtureIds: k.split(',') },
            }];
          }
        }
        return next;
      });
    }

    // ── Dimmer ──
    const dimmerGroups = groupBy(plan.entries.filter(e => e.kind === 'dimmer'));
    if (dimmerGroups.size > 0) {
      setDimmerTracks(prev => {
        let next = prev;
        for (const [k, entries] of dimmerGroups) {
          const newEntries = entries.map(e => ({
            id: genId('dime'), time: e.time, endTime: e.endTime,
            value: e.value ?? 100, endValue: e.endValue, label: e.label,
          }));
          const existing = next.find(t => sigOfTarget(t.targetFixtures) === k);
          if (existing) {
            next = next.map(t => t.id === existing.id ? { ...t, entries: appendAll(t.entries, newEntries) } : t);
          } else {
            next = [...next, {
              id: genId('dim'), name: `AI Dimmer ${next.length + 1}`, entries: newEntries,
              targetFixtures: k === '__all__' ? { type: 'all' as const } : { type: 'fixture' as const, fixtureIds: k.split(',') },
            }];
          }
        }
        return next;
      });
    }

    // ── Blackout (cibles obligatoires — validatePlan rejette sans elles) ──
    const blkEntries = plan.entries.filter(e => e.kind === 'blackout');
    if (blkEntries.length > 0) {
      setBlackoutTracks(prev => {
        let next = prev;
        for (const [k, entries] of groupBy(blkEntries)) {
          if (k === '__all__') continue;
          const newEntries = entries.map(e => ({
            id: genId('blke'), time: e.time, endTime: e.endTime,
            fixtureNames: e.fixtureNames ?? [], fixtureIds: e.fixtureIds,
          }));
          const existing = next.find(t => sigOf(t.targetFixtureIds) === k);
          if (existing) {
            next = next.map(t => t.id === existing.id ? { ...t, entries: appendAll(t.entries, newEntries) } : t);
          } else {
            const names = [...new Set(entries.flatMap(e => e.fixtureNames ?? []))];
            next = [...next, {
              id: genId('blk'),
              name: names.length > 0 ? names.slice(0, 3).join(', ') : `AI Blackout ${next.length + 1}`,
              entries: newEntries, targetFixtureIds: k.split(','),
            }];
          }
        }
        return next;
      });
    }

    // ── Mouvement (fixture tracks — movementBlocks) ──
    // Les fixtures tracks sont la couche « blocs utilisateur » à priorité
    // AUTOSCRIPT dans le playback (trackMovement) : le mouvement IA est donc
    // honoré tel quel pendant la lecture. resolveTrackTargets ne connaît pas
    // « all » → '__all__' crée UNE piste par fixture patchée.
    const moveEntries = plan.entries.filter(e => e.kind === 'movement');
    if (moveEntries.length > 0) {
      const fixtures = useShowStore.getState().patchedFixtures || [];
      setFixtureTracks(prev => {
        let next = prev;
        for (const [k, entries] of groupBy(moveEntries)) {
          const targetIds = k === '__all__' ? fixtures.map((f: any) => f.id) : k.split(',');
          for (const fid of targetIds) {
            const fx = fixtures.find((f: any) => f.id === fid);
            const newBlocks: MovementBlock[] = entries.map(e => ({
              id: genId('mvb'), time: e.time, endTime: e.endTime,
              pattern: (e.movementPattern || 'sweep') as MovementBlock['pattern'],
              amplitude: Math.round(Math.max(0, Math.min(100, e.movementAmplitude ?? 70)) * 2.55), // 0-100 % → 0-255
              ...(e.movementSpeed !== undefined ? { speed: e.movementSpeed } : {}),
            }));
            const target = `fixture:${fid}`;
            const existing = next.find(t => t.target === target);
            if (existing) {
              next = next.map(t => t.target === target ? { ...t, movementBlocks: appendAll(t.movementBlocks, newBlocks) } : t);
            } else {
              next = [...next, { ...createFixtureTrack(target, `AI ${fx?.name ?? fid}`), movementBlocks: newBlocks }];
            }
          }
        }
        return next;
      });
    }

    // ── Scènes utilisateur (piste SceneTrack — pas de cible : une scène porte
    // ses propres canaux DMX). Toutes les scènes d'un plan dans UNE piste « AI Scènes ». ──
    const sceneEntries = plan.entries.filter(e => e.kind === 'scene');
    if (sceneEntries.length > 0) {
      setSceneTracks(prev => {
        const newEntries = sceneEntries.map(e => ({
          id: genId('scne'), time: e.time, endTime: e.endTime,
          sceneId: e.sceneId ?? '', sceneName: e.sceneName, label: e.label,
        }));
        const existing = prev.find(t => t.name === 'AI Scènes');
        if (existing) {
          return prev.map(t => t.id === existing.id ? { ...t, entries: appendAll(t.entries, newEntries) } : t);
        }
        return [...prev, { id: genId('scntrk'), name: 'AI Scènes', entries: newEntries }];
      });
    }

    // ── Chasers utilisateur (piste ChaserTrack — comme EFX : une piste par
    // signature de cible, séquences programmées posées sur la timeline) ──
    const chaserGroups = groupBy(plan.entries.filter(e => e.kind === 'chaser'));
    if (chaserGroups.size > 0) {
      setChaserTracks(prev => {
        let next = prev;
        for (const [k, entries] of chaserGroups) {
          const newEntries = entries.map(e => ({
            id: genId('chse'), time: e.time, endTime: e.endTime,
            chaserId: e.chaserId ?? '', chaserName: e.chaserName, label: e.label,
          }));
          const existing = next.find(t => sigOfTarget(t.targetFixtures) === k);
          if (existing) {
            next = next.map(t => t.id === existing.id ? { ...t, entries: appendAll(t.entries, newEntries) } : t);
          } else {
            next = [...next, {
              id: genId('chstrk'), name: `AI Chaser ${next.length + 1}`, entries: newEntries,
              targetFixtures: k === '__all__' ? { type: 'all' as const } : { type: 'fixture' as const, fixtureIds: k.split(',') },
            }];
          }
        }
        return next;
      });
    }
  }, [pushHistory, setEfxTracks, setColorTracks, setStrobeTracks, setDimmerTracks, setBlackoutTracks, setFixtureTracks, setSceneTracks, setChaserTracks]);

  const handleLibraryPick = useCallback(async (kind: QuickLibraryKind, resource?: any) => {
    if (kind === 'blackout') {
      setLibraryOpen(false);
      handleAddBlackoutTrack();
      return;
    }
    if (kind === 'bank-loop') {
      setLibraryOpen(false);
      // resource = { packId, bankId, slot }
      const { packId, bankId, slot } = resource;
      if (!packId || !bankId || !slot) {
        console.error('[bank-loop] missing resource fields', resource);
        return;
      }
      // Get the pack
      const pack = THEME_PACKS.find(p => p.id === packId) ?? THEME_PACKS[0];
      if (!pack) {
        console.error('[bank-loop] pack not found', packId);
        return;
      }
      // Get patched fixtures
      const showStore = useShowStore.getState();
      if (!showStore) {
        console.error('[bank-loop] showStore is undefined');
        return;
      }
      const patchedFixtures = showStore.patchedFixtures ?? [];
      if (patchedFixtures.length === 0) {
        console.warn('[bank-loop] no patched fixtures');
        return;
      }
      // Load fixture definitions
      const defIds = [...new Set(patchedFixtures.map(f => f.fixtureDefId))];
      const defs = await loadFixtureDefinitions(defIds);
      if (!defs) {
        console.error('[bank-loop] loadFixtureDefinitions returned undefined');
        return;
      }
      const fixtureDefMap = new Map(defs.entries());
      if (fixtureDefMap.size === 0) {
        console.warn('[bank-loop] no fixture definitions loaded');
        return;
      }
      // Build store facade for materializeAutoLoops
      const storeFacade = {
        scenes: showStore.scenes,
        chasers: showStore.chasers,
        createScene: (name: string) => showStore.createScene(name),
        updateScene: (id: string, updates: any) => showStore.updateScene(id, updates),
        deleteScene: (id: string) => showStore.deleteScene(id),
        createChaser: (name: string) => showStore.createChaser(name),
        updateChaser: (id: string, updates: any) => showStore.updateChaser(id, updates),
        deleteChaser: (id: string) => showStore.deleteChaser(id),
      };
      // Import auto-loops functions
      let autoLoopsModule;
      try {
        autoLoopsModule = await import('../engine/auto-loops');
      } catch (e) {
        console.error('[bank-loop] failed to import auto-loops module', e);
        return;
      }
      const { generateLoopLibrary, buildColorBank, buildEffectBank, buildMatrixBank, buildMixBank, dominantCategory, toAutoloopFixtures, materializeThemeLoops } = autoLoopsModule;
      if (!buildColorBank || !buildEffectBank || !buildMatrixBank || !buildMixBank || !dominantCategory || !toAutoloopFixtures || !materializeThemeLoops) {
        console.error('[bank-loop] missing exports from auto-loops module');
        return;
      }
      // Convert patched fixtures to autoloop fixtures
      const universes = showStore.universes ?? [];
      const fixturePositions = showStore.fixturePositions ?? {};
      let autoloopFixtures;
      try {
        autoloopFixtures = toAutoloopFixtures(patchedFixtures, fixtureDefMap, universes, fixturePositions);
      } catch (e) {
        console.error('[bank-loop] toAutoloopFixtures failed', e);
        return;
      }
      if (!autoloopFixtures || autoloopFixtures.length === 0) {
        console.warn('[bank-loop] no autoloop fixtures generated');
        return;
      }
      // Build the bank for the selected theme/bank
      const category = dominantCategory(autoloopFixtures);
      if (!category) {
        console.warn('[bank-loop] dominantCategory returned undefined');
        return;
      }
      let bankLoops: any[] = [];
      const bankTheme = bankId; // 'couleurs' | 'effets' | 'matrice' | 'mix'
      try {
        if (bankTheme === 'couleurs') bankLoops = buildColorBank(autoloopFixtures, category, pack);
        else if (bankTheme === 'effets') bankLoops = buildEffectBank(autoloopFixtures, category, pack);
        else if (bankTheme === 'matrice') bankLoops = buildMatrixBank(autoloopFixtures, category, pack);
        else if (bankTheme === 'mix') bankLoops = buildMixBank(autoloopFixtures, category, pack);
      } catch (e) {
        console.error('[bank-loop] build bank failed', e);
        return;
      }
      if (!bankLoops || bankLoops.length === 0) {
        console.warn('[bank-loop] bank returned empty', bankTheme);
        return;
      }
      // Get the specific slot (0-indexed)
      const loop = bankLoops[slot - 1];
      if (!loop) {
        console.warn('[bank-loop] slot not found', slot, 'max:', bankLoops.length);
        return;
      }
      // Materialize this single theme loop (AutoloopTimeline -> scenes + chaser)
      const chaserIds = materializeThemeLoops([loop], storeFacade, autoloopFixtures, fixtureDefMap);
      if (chaserIds.length === 0) return;
      const chaserId = chaserIds[0];
      // Insert into chaser track
      const trackId = ensureLibraryTrack('chaser');
      handleInsertChaserToTrack(trackId, 0, chaserId, loop.label);
      return;
    }
    const trackId = ensureLibraryTrack(kind);
    if (kind === 'scene') handleInsertSceneToTrack(trackId, 0, resource.id, resource.name);
    else if (kind === 'efx') handleInsertEfxToTrack(trackId, 0, resource);
    else if (kind === 'color') handleInsertColorToTrack(trackId, 0, resource);
    else if (kind === 'strobe') handleInsertStrobeToTrack(trackId, 0);
    else if (kind === 'dimmer') handleInsertDimmerToTrack(trackId, 0, resource);
    else if (kind === 'chaser') handleInsertChaserToTrack(trackId, 0, resource.id, resource.name);
    else if (kind === 'show') handleInsertShowToTrack(trackId, 0, resource.id, resource.name);
    else if (kind === 'matrix') handleInsertMatrixToTrack(trackId, 0, resource.id, resource.name);
  }, [ensureLibraryTrack, handleInsertSceneToTrack, handleInsertEfxToTrack, handleInsertColorToTrack, handleInsertStrobeToTrack, handleInsertDimmerToTrack, handleInsertChaserToTrack, handleInsertShowToTrack, handleInsertMatrixToTrack, handleAddBlackoutTrack]);

  /* ─── New audio file ─────────────────────────────── */
  const handleNewAudioFile = useCallback(() => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'audio/*';
    inp.onchange = async () => {
      const file = inp.files?.[0];
      if (!file) return;
      pushHistory();
      setSections([]);
      setManualCues([]);
      setEfxTracks([]);
      await audioFile.loadFile(file);
    };
    inp.click();
  }, [pushHistory, audioFile]);

  /* ─── Tap BPM ────────────────────────────────────── */
  const handleTap = useCallback(() => {
    const now = performance.now();
    tapRef.current.push(now);
    if (tapRef.current.length > 8) tapRef.current.shift();
    if (tapRef.current.length >= 2) {
      const intervals = tapRef.current.slice(1).map((t, i) => t - tapRef.current[i]);
      const avgMs = intervals.reduce((a, b) => a + b, 0) / intervals.length;
      const bpm = Math.round(60000 / avgMs);
      setTapBpm(bpm);
      setSyncMode('tap');
    }
  }, []);

  /* ─── Clamp tier overrides ───────────────────────── */
  const handleTierChange = useCallback((tier: 'primary' | 'secondary' | 'tertiary', value: number) => {
    const tc = { ...(qs.tierConfig || { primary: 100, secondary: 70, tertiary: 40 }), [tier]: Math.max(0, Math.min(100, value)) };
    setQs({ tierConfig: tc });
  }, [qs.tierConfig, setQs]);

  /* ─── No analysis fallback ───────────────────────── */
  if (!hasEverHadAnalysis) {
    return (
      <div className="h-full flex items-center justify-center">
        <div className="text-center">
          <Upload className="w-16 h-16 text-gray-600 mx-auto mb-4" />
          <p className="text-gray-400 text-sm mb-2">{t('dropAudio') || 'Drop an audio file to start'}</p>
          <AudioFileUpload externalState={audioFile} />
          <div className="mt-4">
            <button
              onClick={() => loadPresetFile()}
              className="px-3 py-1.5 rounded bg-yellow-600/20 border border-yellow-500/30 text-yellow-300 text-xs hover:bg-yellow-600/30"
            >
              <Layers className="w-3.5 h-3.5 inline mr-1" />
              {t('quickshow.loadPreset')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (audioFile.isAnalyzing) {
    return (
      <div className="h-full flex items-center justify-center">
        <div className="flex flex-col items-center gap-2">
          <RefreshCw className="w-8 h-8 text-purple-500 animate-spin" />
          <p className="text-gray-400 text-sm">{t('analyzing') || 'Analyzing audio...'}</p>
        </div>
      </div>
    );
  }

  if (!resolvedAnalysis) {
    return (
      <div className="h-full flex items-center justify-center">
        <div className="text-center">
          <Upload className="w-16 h-16 text-gray-600 mx-auto mb-4" />
          <p className="text-gray-400 text-sm">{t('dropAudio') || 'Upload audio to analyze'}</p>
          <AudioFileUpload externalState={audioFile} />
          <div className="mt-4">
            <button
              onClick={() => loadPresetFile()}
              className="px-3 py-1.5 rounded bg-yellow-600/20 border border-yellow-500/30 text-yellow-300 text-xs hover:bg-yellow-600/30"
            >
              <Layers className="w-3.5 h-3.5 inline mr-1" />
              {t('quickshow.loadPreset')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex-1 flex flex-col h-full overflow-hidden">
      {/* Toolbar */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-800/50 bg-[#0d0d14] flex-wrap">
        {/* DMX Toggle */}
        <RichTooltip content={{ title: t('quickshow.ttDmxTitle'), text: t('quickshow.ttDmxText'), tone: 'warn' }} placement="bottom">
          <button
            title={t('dmxOutput') || 'DMX Output'}
            onClick={() => setDmxOutputEnabled(v => !v)}
            className={`p-1.5 rounded ${dmxOutputEnabled ? 'text-green-400 bg-green-400/10' : 'text-gray-600 bg-gray-800/50'}`}
          >
            {dmxOutputEnabled ? <Zap className="w-4 h-4" /> : <ZapOff className="w-4 h-4" />}
          </button>
        </RichTooltip>

        {/* Dry-run toggle */}
        <RichTooltip content={{ title: t('quickshow.ttDryTitle'), text: t('quickshow.ttDryText'), example: t('quickshow.ttDryEx'), tone: 'info' }} placement="bottom">
          <button
            title={t('quickshow.dryRunTitle')}
            onClick={() => setDryRunMode(!dryRunMode)}
            className={`p-1.5 rounded text-[10px] font-mono font-bold ${dryRunMode ? 'text-amber-400 bg-amber-400/10' : 'text-gray-600 bg-gray-800/50'}`}
          >
            DRY
          </button>
        </RichTooltip>

        {/* Freeze hold */}
        <RichTooltip content={{ title: frozen ? t('quickshow.ttFreezeTitleOn') : t('quickshow.ttFreezeTitleOff'), text: t('quickshow.ttFreezeText'), example: t('quickshow.ttFreezeEx'), tone: 'info' }} placement="bottom">
          <button
            title={frozen ? t('quickshow.unfreezeTitle') : t('quickshow.freezeTitle')}
            onClick={() => { setFrozen(v => { frozenRef.current = !v; return !v; }); }}
            className={`p-1.5 rounded text-[10px] font-mono font-bold ${frozen ? 'text-cyan-400 bg-cyan-400/10' : 'text-gray-600 bg-gray-800/50'}`}
          >
            <Snowflake className="w-3 h-3" />
          </button>
        </RichTooltip>

        {/* Drop Now */}
        <RichTooltip content={{ title: t('quickshow.ttDropTitle'), text: t('quickshow.ttDropText'), example: t('quickshow.ttDropEx'), tone: 'danger' }} placement="bottom">
          <button
            title={t('quickshow.forceDropTitle')}
            onClick={() => { forceDropRef.current = true; }}
            className="p-1.5 rounded text-gray-600 bg-gray-800/50 hover:text-red-400 hover:bg-red-400/5"
          >
            <Zap className="w-3.5 h-3.5" />
          </button>
        </RichTooltip>

        {/* Divider */}
        <span className="w-px h-5 bg-gray-700/50" />

        {/* A/B Compare */}
        {cuesB.length > 0 ? (
          <RichTooltip content={{ title: t('quickshow.ttABTitle'), text: t('quickshow.ttABText'), example: t('quickshow.ttABEx'), tone: 'info' }} placement="bottom">
            <button
              title={showB ? t('quickshow.switchStyleA') : t('quickshow.switchStyleB', { style: compareStyle })}
              onClick={() => setShowB(v => !v)}
              className={`p-1.5 rounded text-[10px] font-mono font-bold ${showB ? 'text-amber-400 bg-amber-400/10' : 'text-gray-500 bg-gray-800/50'}`}
            >
              {showB ? 'B' : 'A'}
            </button>
          </RichTooltip>
        ) : (
          <RichTooltip content={{ title: t('quickshow.ttGenBTitle'), text: t('quickshow.ttGenBText'), example: t('quickshow.ttGenBEx'), tone: 'info' }} placement="bottom">
            <button
              title={t('quickshow.generateStyleB')}
              onClick={() => {
                const styleB = qs.musicStyle === 'techno' ? 'house' : 'techno';
                const qsB = { ...qs, musicStyle: styleB };
                const b = genCues(sections, effectiveBpm, qs.beatDivision || 4, qsB, manualCues, key + '_b', resolvedAnalysis, undefined, audioFile);
                setCuesB(b);
                setCompareStyle(styleB);
              }}
              className="p-1.5 rounded text-gray-600 bg-gray-800/50 hover:text-amber-400 hover:bg-amber-400/5"
            >
              <Layers className="w-3.5 h-3.5" />
            </button>
          </RichTooltip>
        )}

        {/* Divider */}
        <span className="w-px h-5 bg-gray-700/50" />

        {/* Group selector */}
        <select
          value={selectedGroupId}
          onChange={e => setSelectedGroupId(e.target.value)}
          className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-300"
        >
          <option value="">{t('allFixtures') || 'All Fixtures'}</option>
          {fixtureGroups.map(g => (
            <option key={g.id} value={g.id}>{g.name}</option>
          ))}
        </select>

        {/* Sync mode */}
        <Chip
          active={syncMode === 'internal'}
          onClick={() => setSyncMode('internal')}
          label={t('internal') || 'Internal'}
          color="purple"
        />
        <Chip
          active={syncMode === 'manual'}
          onClick={() => setSyncMode('manual')}
          label={t('manual') || 'Manual'}
          color="blue"
        />
        <Chip
          active={syncMode === 'tap'}
          onClick={handleTap}
          label={`Tap ${tapBpm || ''}`}
          color="green"
        />

        {syncMode === 'manual' && (
          <input
            type="number"
            min={40}
            max={300}
            value={manualBpm}
            onChange={e => setManualBpm(Number(e.target.value))}
            className="w-14 bg-gray-800 border border-gray-700 rounded px-1 py-0.5 text-xs text-gray-300"
          />
        )}

        <div className="h-5 border-l border-gray-700 mx-1" />

        {/* Undo / Redo */}
        <RichTooltip content={{ title: t('quickshow.ttUndoTitle'), text: t('quickshow.ttUndoText'), tone: 'info' }} placement="bottom">
          <button title={t('quickshow.undoTitle')} onClick={undo} disabled={!canUndo} className={`p-1 rounded ${canUndo ? 'text-gray-400 hover:text-white' : 'text-gray-700'}`}>
            <Undo2 className="w-3.5 h-3.5" />
          </button>
        </RichTooltip>
        <RichTooltip content={{ title: t('quickshow.ttRedoTitle'), text: t('quickshow.ttRedoText'), tone: 'info' }} placement="bottom">
          <button title={t('quickshow.redoTitle')} onClick={redo} disabled={!canRedo} className={`p-1 rounded ${canRedo ? 'text-gray-400 hover:text-white' : 'text-gray-700'}`}>
            <Redo2 className="w-3.5 h-3.5" />
          </button>
        </RichTooltip>

        {/* Save / Load */}
        <RichTooltip content={{ title: t('quickshow.ttSaveTitle'), text: t('quickshow.ttSaveText'), example: t('quickshow.ttSaveEx'), tone: 'success' }} placement="bottom">
          <button title={t('save') || 'Save'} onClick={() => saveProject(resolvedAnalysis, sections, qs, audioFile, manualCues, efxTracks, fixtureTracks, colorTracks, strobeTracks, dimmerTracks, chaserTracks, showTracks, sceneTracks, matrixTracks, blackoutTracks, disabledFixtures)} className="p-1 rounded text-gray-400 hover:text-white">
            <Save className="w-3.5 h-3.5" />
          </button>
        </RichTooltip>
        <RichTooltip content={{ title: t('quickshow.ttOpenTitle'), text: t('quickshow.ttOpenText'), tone: 'info' }} placement="bottom">
          <button title={t('open') || 'Open'} onClick={() => loadProject(setQs, audioFile, setSections, setManualCues, setEfxTracks, setFixtureTracks, setColorTracks, setStrobeTracks, setDimmerTracks, setChaserTracks, setShowTracks, setSceneTracks, setMatrixTracks, setBlackoutTracks, setDisabledFixtures, setFixtureDefs)} className="p-1 rounded text-gray-400 hover:text-white">
            <FolderOpen className="w-3.5 h-3.5" />
          </button>
        </RichTooltip>
        <RichTooltip content={{ title: t('quickshow.ttClearTitle'), text: t('quickshow.ttClearText'), tone: 'danger' }} placement="bottom">
          <button title={t('clear') || 'Clear'} onClick={clearAudio} className="p-1 rounded text-gray-400 hover:text-red-400">
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </RichTooltip>

        {/* Magnétisme timeline : snap sections/pistes sur les beats */}
        <RichTooltip content={{ title: t('quickshow.ttSnapTitle'), text: t('quickshow.ttSnapText'), tone: 'info' }} placement="bottom">
          <button
            onClick={() => setSnapToBeats((v) => !v)}
            title={snapToBeats ? t('quickshow.snapOnTitle') : t('quickshow.snapOffTitle')}
            className={`flex items-center gap-1.5 px-2 py-1 rounded-md text-[10px] font-bold border transition-all ${
              snapToBeats
                ? 'bg-violet-600/30 text-violet-200 border-violet-500/60 shadow-[0_0_6px_rgba(139,92,246,0.4)]'
                : 'bg-gray-800/50 text-gray-500 border-gray-700 hover:text-gray-300'
            }`}
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"><path d="M5 4h4l3 8 3-8h4v7a5 5 0 0 1-10 0V4z" /><path d="M12 16v5" /></svg>
            <span>{snapToBeats ? t('quickshow.snapOn') : t('quickshow.snapOff')}</span>
          </button>
        </RichTooltip>

        <div className="h-5 border-l border-gray-700 mx-1" />

        {/* New audio file */}
        <RichTooltip content={{ title: t('quickshow.ttNewAudioTitle'), text: t('quickshow.ttNewAudioText'), example: t('quickshow.ttNewAudioEx'), tone: 'info' }} placement="bottom">
          <button title={t('quickshow.newAudioFile')} onClick={handleNewAudioFile} className="p-1 rounded text-gray-400 hover:text-green-400">
            <Music className="w-3.5 h-3.5" />
          </button>
        </RichTooltip>

        {/* Bibliothèque : scènes, effets, dimmers et banques dans Show Auto */}
        <RichTooltip content={{ title: 'Bibliothèque Show Auto', text: 'Insère les scènes, effets, dimmers et programmes existants dans les pistes réelles, ou ouvre les banques 4×32.', tone: 'info' }} placement="bottom">
          <button
            onClick={() => setLibraryOpen((value) => !value)}
            className={`p-1 rounded ${libraryOpen ? 'text-violet-300 bg-violet-500/20' : 'text-gray-400 hover:text-violet-300'}`}
            title="Bibliothèque Show Auto"
          >
            <LibraryIcon className="w-3.5 h-3.5" />
          </button>
        </RichTooltip>

        {/* Presets dropdown */}
        <div className="relative">
          <RichTooltip content={{ title: t('quickshow.ttPresetsTitle'), text: t('quickshow.ttPresetsText'), tone: 'info' }} placement="bottom">
            <button
              ref={presetsBtnRef}
              onClick={() => setPresetsDropdown(v => !v)}
              className="p-1 rounded text-gray-400 hover:text-yellow-400"
              title={t('quickshow.presetsTitle')}
            >
              <Layers className="w-3.5 h-3.5" />
            </button>
          </RichTooltip>
          {presetsDropdown && (
            <div className="absolute top-full right-0 mt-1 z-50 bg-[#1a1a2e] border border-gray-700 rounded-lg shadow-xl py-1 min-w-[220px]">
              <button onClick={() => { setPresetsDropdown(false); setPromptAction('save'); }} className="w-full text-left px-3 py-1.5 text-xs text-gray-300 hover:bg-gray-800 flex items-center gap-2">
                <Save className="w-3 h-3" /> {t('quickshow.savePreset')}
              </button>
              <button onClick={() => { setPresetsDropdown(false); loadPresetFile(); }} className="w-full text-left px-3 py-1.5 text-xs text-gray-300 hover:bg-gray-800 flex items-center gap-2">
                <FolderOpen className="w-3 h-3" /> {t('quickshow.loadFromFile')}
              </button>
              <button onClick={() => { setPresetsDropdown(false); setPromptAction('export'); }} className="w-full text-left px-3 py-1.5 text-xs text-gray-300 hover:bg-gray-800 flex items-center gap-2">
                <Download className="w-3 h-3" /> {t('quickshow.exportToFile')}
              </button>
              <button
                onClick={async () => {
                  setPresetsDropdown(false);
                  const api = (window as any).lightMaestro?.presets;
                  if (!api?.repairAudio) { console.error('Repair API indisponible (navigateur ?)'); return; }
                  const report = await api.repairAudio();
                  if (!report) return; // dialogue annulé
                  const lines = [
                    t('quickshow.repairFolder', { folder: report.folder }),
                    t('quickshow.repairSummary', { total: report.total, ok: report.alreadyOk.length, repaired: report.repaired.length, missing: report.missing.length, errors: report.errors.length }),
                  ];
                  for (const r of report.repaired) lines.push(t('quickshow.repairOk', { file: r.file, size: (r.audioLen / 1048576).toFixed(1) }));
                  for (const m of report.missing) lines.push(t('quickshow.repairMissing', { file: m.file, expected: m.expectedAudio }));
                  for (const e of report.errors) lines.push(t('quickshow.repairError', { file: e.file, error: e.error }));
                  console.error('[repairAudio]\n' + lines.join('\n'));
                  alert(lines.join('\n'));
                }}
                className="w-full text-left px-3 py-1.5 text-xs text-gray-300 hover:bg-gray-800 flex items-center gap-2"
                title={t('quickshow.scanPresetsHint')}
              >
                <Wrench className="w-3 h-3" /> {t('quickshow.repairPresetsAudio')}
              </button>
              {savedPresets.length > 0 && <div className="border-t border-gray-800 my-0.5" />}
              {savedPresets.map((p, i) => (
                <div key={i} className="flex items-center hover:bg-gray-800">
                  <button onClick={() => handleLoadPreset(p)} className="flex-1 text-left px-3 py-1.5 text-xs text-gray-300 truncate">
                    {p.name}
                  </button>
                  <button onClick={(e) => { e.stopPropagation(); handleDeletePreset(i); }} className="px-1.5 py-1 text-gray-600 hover:text-red-400">
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              ))}
              {savedPresets.length === 0 && (
                <div className="px-3 py-1.5 text-[10px] text-gray-600 italic">{t('quickshow.noSavedPresets')}</div>
              )}
            </div>
          )}
        </div>

        <div className="h-5 border-l border-gray-700 mx-1" />

        {/* Regenerate */}
        <button
          title={t('regenerate') || 'Regenerate AutoScript'}
          onClick={() => setKey(k => k + 1)}
          className="p-1 rounded text-gray-400 hover:text-purple-400 transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>

        {/* Assistant IA — text → blocs (conception uniquement) */}
        <button
          title="Assistant IA : décrivez les blocs en langage naturel (conception — jamais en live)"
          onClick={() => setAiPanelOpen(true)}
          className="ml-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-purple-600/20 text-purple-300 border border-purple-600/30 hover:bg-purple-600/35 transition-colors"
        >
          ✨ AI
        </button>

        <div className="h-5 border-l border-gray-700 mx-1" />

        {/* Color scheme — Palette : les couleurs émises (gamme visuelle) */}
        <div className="flex items-center gap-1">
          <span className="text-[9px] text-gray-500 font-semibold uppercase tracking-wider select-none">{t('quickshow.paletteLabel')}</span>
          <select
            value={qs.colorScheme || 'auto'}
            onChange={e => setQs({ colorScheme: e.target.value })}
            className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-300"
            title={t('quickshow.paletteHint')}
          >
            {['auto', 'warm', 'cool', 'party', 'monochrome', 'neon', 'pastel', 'dance', 'disco', 'techno', 'rock', 'rnb', 'reggaeton', 'latino', 'electro', 'house', 'dubstep', 'hiphop', 'funk'].map(s => (
              <option key={s} value={s}>{s.charAt(0).toUpperCase() + s.slice(1)}</option>
            ))}
          </select>
        </div>

        {/* Genre — Style/Rythme : la grammaire du show (mouvements, strobe, énergie) */}
        <div className="flex items-center gap-1">
          <span className="text-[9px] text-gray-500 font-semibold uppercase tracking-wider select-none">{t('quickshow.styleLabel')}</span>
          <select
            value={qs.musicStyleManual ? (qs.musicStyle || 'dance') : 'auto'}
            onChange={e => {
              const v = e.target.value;
              if (v === 'auto') {
                // Retour à la détection automatique : resync immédiat depuis
                // l'analyse en cours (le sync useEffect ne tourne que sur
                // changement d'analyse).
                let detected = '';
                try { detected = JSON.parse(resolvedAnalysis?.genre || '{}').genre || ''; } catch { /* ignore */ }
                setQs({ musicStyleManual: false, ...(detected ? { musicStyle: detected } : {}) });
              } else {
                setQs({ musicStyle: v, musicStyleManual: true });
              }
            }}
            className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-300"
            title={t('quickshow.musicStyleHint')}
          >
            <option value="auto">Auto (détection)</option>
            {['dance','techno','house','hiphop','dubstep','drum_and_bass','trance','disco','electro','pop','rock','metal','rnb','reggaeton','latino','funk','ballad','reggae','trap','jazz','blues','lo_fi','ambient'].map(s => (
              <option key={s} value={s}>{(s.charAt(0).toUpperCase() + s.slice(1)).replace(/_/g, ' ')}</option>
            ))}
          </select>
        </div>

        {/* Beat division */}
        <select
          value={qs.beatDivision || 4}
          onChange={e => setQs({ beatDivision: Number(e.target.value) as any })}
          className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-300"
        >
          {[1, 2, 4, 8].map(d => (
            <option key={d} value={d}>1/{d}</option>
          ))}
        </select>

        {/* Intensity */}
        <select
          value={qs.intensity || 'dynamic'}
          onChange={e => setQs({ intensity: e.target.value as any })}
          className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-300"
        >
          {['very-low','low','medium','high','very-high','dynamic'].map(i => (
            <option key={i} value={i}>{i}</option>
          ))}
        </select>

        {/* Movement type */}
        <select
          value={qs.movement || 'dynamic'}
          onChange={e => setQs({ movement: e.target.value as any })}
          className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-300"
        >
          {['smooth','sharp','dynamic'].map(m => <option key={m} value={m}>{m}</option>)}
        </select>

        {/* Section aware */}
        <Chip
          active={qs.sectionAware !== false}
          onClick={() => setQs({ sectionAware: !(qs.sectionAware !== false) })}
          label={t('quickshow.chipSection')}
          icon={<Layers className="w-3 h-3" />}
        />

        {/* Scènes dans l'autoscript */}
        <Chip
          active={!!qs.useScenesInAutoscript}
          onClick={() => setQs({ useScenesInAutoscript: !qs.useScenesInAutoscript })}
          label={t('quickshow.chipScenes')}
          icon={<Sparkles className="w-3 h-3" />}
        />
        {qs.useScenesInAutoscript && (
          <input type="range" min={0} max={100} step={5} value={qs.scenesAutoscriptWeight ?? 30}
            onChange={(e) => setQs({ scenesAutoscriptWeight: Number(e.target.value) })}
            className="w-16 accent-purple-500" title={`${qs.scenesAutoscriptWeight ?? 30}%`} />
        )}

        {/* Audio Reactive */}
        <Chip
          active={qs.audioReactive !== false}
          onClick={() => setQs({ audioReactive: !(qs.audioReactive !== false) })}
          label={t('quickshow.chipAudio')}
          icon={<Zap className="w-3 h-3" />}
        />

        {/* Strobe limit */}
        <div className="flex items-center gap-1">
          <span className="text-[9px] text-gray-600">⚡</span>
          <input
            type="range"
            min={1}
            max={25}
            value={qs.strobeLimit || 10}
            onChange={e => setQs({ strobeLimit: Number(e.target.value) })}
            className="w-16"
          />
          <span className="text-[9px] text-gray-500 w-5">{qs.strobeLimit || 10}</span>
        </div>

        {/* Pan max / Tilt max — limite le balayage des têtes mobiles */}
        <div className="flex items-center gap-1">
          <span className="text-[9px] text-gray-600">Pan</span>
          <input
            type="range"
            min={0}
            max={270}
            value={qs.panMaxDeg ?? 270}
            onChange={e => setQs({ panMaxDeg: Number(e.target.value) })}
            className="w-16"
          />
          <span className="text-[9px] text-gray-500 w-8">{qs.panMaxDeg ?? 270}°</span>
        </div>
        <div className="flex items-center gap-1">
          <span className="text-[9px] text-gray-600">Tilt</span>
          <input
            type="range"
            min={0}
            max={90}
            value={qs.tiltMaxDeg ?? 90}
            onChange={e => setQs({ tiltMaxDeg: Number(e.target.value) })}
            className="w-16"
          />
          <span className="text-[9px] text-gray-500 w-8">{qs.tiltMaxDeg ?? 90}°</span>
        </div>
      </div>

      {/* Row 2: Controls */}
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-gray-800/30 bg-[#0a0a0f] flex-wrap">
        {/* Tier mix */}
        <details className="text-xs text-gray-500 cursor-pointer">
          <summary className="text-[10px]">{t('tierMix') || 'Tier Mix'}</summary>
          <div className="flex items-center gap-3 mt-1 bg-[#0d0d14] rounded p-2">
            <label className="flex items-center gap-1 text-[9px]">
              <span className="text-purple-400">1°</span>
              <input type="range" min={0} max={100} value={qs.tierConfig?.primary || 100} onChange={e => handleTierChange('primary', Number(e.target.value))} className="w-16" />
              <span>{qs.tierConfig?.primary || 100}%</span>
            </label>
            <label className="flex items-center gap-1 text-[9px]">
              <span className="text-blue-400">2°</span>
              <input type="range" min={0} max={100} value={qs.tierConfig?.secondary || 70} onChange={e => handleTierChange('secondary', Number(e.target.value))} className="w-16" />
              <span>{qs.tierConfig?.secondary || 70}%</span>
            </label>
            <label className="flex items-center gap-1 text-[9px]">
              <span className="text-gray-400">3°</span>
              <input type="range" min={0} max={100} value={qs.tierConfig?.tertiary || 40} onChange={e => handleTierChange('tertiary', Number(e.target.value))} className="w-16" />
              <span>{qs.tierConfig?.tertiary || 40}%</span>
            </label>
          </div>
        </details>

        {movingHeads.length > 0 && (
          <div className="relative">
            <details className="text-xs text-gray-500">
              <summary className="cursor-pointer text-[10px] select-none">{t('quickshow.headLimits', { count: movingHeads.length })}</summary>
              <div className="absolute z-30 left-0 top-full mt-1 bg-[#0d0d14] border border-gray-800 rounded p-2 shadow-2xl max-h-72 overflow-y-auto min-w-[250px]">
                {movingHeads.map(pf => {
                  const panDeg = qs.forcedPanMaxDeg?.[pf.id] ?? qs.panMaxDeg ?? 270;
                  const tiltDeg = qs.forcedTiltMaxDeg?.[pf.id] ?? qs.tiltMaxDeg ?? 90;
                  const hasOverride = qs.forcedPanMaxDeg?.[pf.id] !== undefined || qs.forcedTiltMaxDeg?.[pf.id] !== undefined;
                  return (
                    <div key={pf.id} className="flex items-center gap-2 py-1 border-b border-gray-800/40 last:border-0">
                      <span className="text-[10px] text-gray-300 w-24 truncate" title={pf.name}>{pf.name || pf.id.slice(0, 6)}</span>
                      <label className="flex items-center gap-1 text-[9px]">
                        <span className="text-purple-400">P</span>
                        <input type="range" min={0} max={270} value={panDeg} onChange={e => setForcedPanMax(pf.id, Number(e.target.value))} className="w-12" />
                        <span className={qs.forcedPanMaxDeg?.[pf.id] !== undefined ? 'text-purple-300 w-7' : 'text-gray-600 w-7'}>{panDeg}°</span>
                      </label>
                      <label className="flex items-center gap-1 text-[9px]">
                        <span className="text-blue-400">T</span>
                        <input type="range" min={0} max={90} value={tiltDeg} onChange={e => setForcedTiltMax(pf.id, Number(e.target.value))} className="w-12" />
                        <span className={qs.forcedTiltMaxDeg?.[pf.id] !== undefined ? 'text-blue-300 w-7' : 'text-gray-600 w-7'}>{tiltDeg}°</span>
                      </label>
                      {hasOverride && (
                        <button className="text-[9px] text-gray-500 hover:text-red-400 px-1" title={t('common.reset')} onClick={() => { setForcedPanMax(pf.id, null); setForcedTiltMax(pf.id, null); }}>✕</button>
                      )}
                    </div>
                  );
                })}
              </div>
            </details>
          </div>
        )}

        <div className="flex-1" />

        {/* Section info */}
        <span className="text-[9px] text-gray-600">
          BPM: {effectiveBpm} · {t('sections') || 'Sections'}: {sections.length}
          {resolvedAnalysis?.key && ` · Key: ${resolvedAnalysis.key}`}
          {resolvedAnalysis?.atmosphere && ` · ${resolvedAnalysis.atmosphere}`}
        </span>
      </div>

      {/* Audio waveform + upload — séparatrices déplacées ici (piste audio uniquement) */}
      <div className="px-3 pt-2">
        <AudioFileUpload
          externalState={audioFile}
          onSelectionChange={onSelChange}
          onSectionClick={onSectionClick}
          onSectionsChange={(next) => { pushHistory(); setSections(next); }}
          sections={sections}
          showTransport={false}
          snapToBeats={snapToBeats}
          onInsertEntity={handleInsertEntity}
          scenes={entitySceneList}
          chasers={entityChaserList}
          cueLists={entityCueListList}
          effects={entityEffectList}
        />
      </div>

      {/* TrackTimeline */}
      <div className="flex-1 px-3 py-2 overflow-y-auto overflow-x-hidden">
        <TrackTimeline
          cues={cues as any}
          dmxCues={dmxCues}
          duration={resolvedAnalysis?.duration || 120}
          currentTime={audioFile.currentTime}
          onSeek={(t: number) => { audioFile.seek(t); }}
          sections={sections}
          patchedFixtures={patchedFixtures}
          bpm={effectiveBpm}
          snapToBeats={snapToBeats}
          efxTracks={efxTracks}
          onEfxTrackContextMenu={handleEfxTrackContextMenu}
          onEfxEntryContextMenu={handleEfxEntryContextMenu}
          colorTracks={colorTracks}
          onColorTrackContextMenu={handleColorTrackContextMenu}
          onColorEntryChange={handleColorEntryChange}
          onColorEntryContextMenu={handleColorEntryContextMenu}
          onColorDragStart={pushHistory}
          strobeTracks={strobeTracks}
          onStrobeTrackContextMenu={handleStrobeTrackContextMenu}
          onStrobeEntryClick={(trackId, entry) => {
            audioFile.seek(entry.time);
          }}
          onStrobeEntryContextMenu={handleStrobeEntryContextMenu}
          onStrobeEntryChange={handleStrobeEntryChange}
          onStrobeDragStart={pushHistory}
          dimmerTracks={dimmerTracks}
          onDimmerTrackContextMenu={handleDimmerTrackContextMenu}
          onDimmerEntryClick={handleDimmerEntryClick}
          onDimmerEntryContextMenu={handleDimmerEntryContextMenu}
          onDimmerEntryChange={handleDimmerEntryChange}
          onDimmerDragStart={pushHistory}
          chaserTracks={chaserTracks}
          onChaserTrackContextMenu={handleChaserTrackContextMenu}
          onChaserEntryClick={handleChaserEntryClick}
          onChaserEntryContextMenu={handleChaserEntryContextMenu}
          onChaserEntryChange={handleChaserEntryChange}
          onChaserDragStart={pushHistory}
          showTracks={showTracks}
          onShowTrackContextMenu={handleShowTrackContextMenu}
          onShowEntryClick={handleShowEntryClick}
          onShowEntryContextMenu={handleShowEntryContextMenu}
          onShowEntryChange={handleShowEntryChange}
          onShowDragStart={pushHistory}
          sceneTracks={sceneTracks}
          onSceneTrackContextMenu={handleSceneTrackContextMenu}
          onSceneEntryClick={handleSceneEntryClick}
          onSceneEntryContextMenu={handleSceneEntryContextMenu}
          onSceneEntryChange={handleSceneEntryChange}
          onSceneDragStart={pushHistory}
          matrixTracks={matrixTracks}
          onMatrixTrackContextMenu={handleMatrixTrackContextMenu}
          onMatrixEntryClick={handleMatrixEntryClick}
          onMatrixEntryContextMenu={handleMatrixEntryContextMenu}
          onMatrixEntryChange={handleMatrixEntryChange}
          onMatrixDragStart={pushHistory}
          blackoutTracks={blackoutTracks}
          onBlackoutTrackContextMenu={handleBlackoutTrackContextMenu}
          onBlackoutEntryClick={handleBlackoutEntryClick}
          onBlackoutEntryContextMenu={handleBlackoutEntryContextMenu}
          onBlackoutEntryChange={handleBlackoutEntryChange}
          onBlackoutDragStart={pushHistory}
          onSectionsChange={(newSecs: TrackSection[]) => { pushHistory(); setSections(newSecs); }}
          onAutoScriptContextMenu={(time, _x, _y) => {
            pushHistory();
            setSections(prev => {
              if (prev.length === 0) {
                const dur = resolvedAnalysis?.duration || 120;
                const halfSec = 5;
                const start = Math.max(0, time - halfSec);
                const end = Math.min(dur, time + halfSec);
                if (end - start < 0.5) return prev;
                const newSection: TrackSection = {
                  type: 'verse',
                  startTime: start,
                  endTime: end,
                  energy: 0.5,
                  color: '',
                };
                return [newSection];
              }
              const sorted = [...prev].sort((a, b) => a.startTime - b.startTime);
              for (let i = 0; i < sorted.length; i++) {
                const s = sorted[i];
                if (time > s.startTime && time < s.endTime) {
                  if (time - s.startTime < 0.15 || s.endTime - time < 0.15) return prev;
                  const before: TrackSection = { ...s, endTime: time };
                  const after: TrackSection = { ...s, startTime: time };
                  return [...sorted.slice(0, i), before, after, ...sorted.slice(i + 1)];
                }
              }
              return prev;
            });
          }}
          fixtureTracks={fixtureTracks}
          onFixtureTracksChange={setFixtureTracks}
          showStrobeTrack={qs.showStrobeTrack}
          showDimmerTrack={qs.showDimmerTrack}
          showColorTrack={qs.showColorTrack}
          forcedColors={qs.forcedColors}
          forcedDimmer={qs.forcedDimmer}
          forcedStrobe={qs.forcedStrobe}
          colorEntries={qs.colorEntries}
          dimmerEntries={qs.dimmerEntries}
          strobeEntries={qs.strobeEntries}
          onEfxEntryClick={(trackId, entry) => {
            audioFile.seek(entry.time);
          }}
          onEfxEntryChange={(trackId, entryIdx, updates) => {
            pushHistory();
            setEfxTracks(prev => prev.map(t => {
              if (t.id !== trackId) return t;
              const entries = [...t.entries];
              entries[entryIdx] = { ...entries[entryIdx], ...updates };
              entries.sort((a, b) => a.time - b.time);
              return { ...t, entries };
            }));
          }}
          disabledFixtures={disabledFixtures}
          onToggleFixture={handleToggleFixture}
          energyCurve={resolvedAnalysis?.energyCurve}
          cueMarkers={dmxCues}
        />
      </div>

      {/* Section editor bar */}
      <div className="px-3 py-2 border-t border-gray-800/50 bg-[#0d0d14] flex items-center gap-1.5 flex-wrap">
        {/* Matrix Tracks list editor bar */}
      {matrixTracks.length > 0 && (
        <div className="flex gap-1.5 text-[10px] text-gray-400">
          {matrixTracks.map((t, i) => (
            <span key={t.id} className="underline cursor-pointer hover:text-pink-300">
              {t.name}
            </span>
          ))}
        </div>
      )}
      {matrixTrackWarnings.length > 0 && (
        <div className="rounded border-2 border-red-500/60 bg-red-950/50 px-2 py-1.5 w-full animate-pulse">
          <p className="text-[10px] font-bold text-red-300">
            ⚠️ Matrice RGB : {matrixTrackWarnings.length} fixture{matrixTrackWarnings.length > 1 ? 's' : ''} incompatible{matrixTrackWarnings.length > 1 ? 's' : ''}
          </p>
          <p className="text-[9px] text-red-200/80">
            {matrixTrackWarnings.join(' · ')} — resteront NOIRES (ni RGB ni roue couleur)
          </p>
        </div>
      )}
      {sections.length > 0 && (
          <>
            <span className="text-[10px] text-gray-500 mr-1">{t('sections') || 'Sections'}:</span>
            {sections.map((s, i) => {
              const isActive = audioFile?.isPlaying && audioFile.currentTime >= s.startTime && audioFile.currentTime < s.endTime;
              return (
                <button
                  key={i}
                  onClick={() => onSectionClick(i)}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded text-[10px] border cursor-pointer transition-all ${
                    isActive ? 'shadow-lg ring-1 ring-white/30 scale-[1.03]' : 'opacity-90'
                  }`}
                  style={{
                    borderColor: s.color,
                    color: s.color,
                    backgroundColor: isActive ? s.color : s.color + '15',
                    boxShadow: isActive ? `0 0 12px ${s.color}` : undefined,
                  }}
                >
                  <span>{s.type}</span>
                  {isActive && <span className="text-white text-[8px] leading-none">▶</span>}
                  <span className={isActive ? 'text-white text-[8px]' : 'text-gray-600 text-[8px]'}>{s.startTime.toFixed(1)}s</span>
                </button>
              );
            })}
          </>
        )}
        <button
          onClick={() => { void runAiStructure(); }}
          disabled={aiStatus.phase === 'running' || aiStatus.phase === 'checking'}
          title={t('quickshow.aiStructureHint')}
          className="ml-2 px-2 py-0.5 rounded text-[10px] text-emerald-400 border border-emerald-700/50 hover:bg-emerald-400/10 cursor-pointer flex items-center gap-1 disabled:opacity-40"
        >
          <Sparkles className="w-3 h-3" />
          {aiStatus.phase === 'running' ? t('quickshow.aiRunningShort') : aiStatus.phase === 'checking' ? t('quickshow.aiCheckingShort') : t('quickshow.aiStructure')}
        </button>
        {(aiStatus.phase === 'running' || aiStatus.phase === 'checking') && (
          <button
            onClick={cancelAiStructure}
            className="px-2 py-0.5 rounded text-[10px] text-red-400 border border-red-700/50 hover:bg-red-400/10 cursor-pointer"
          >
            {t('common.cancel')}
          </button>
        )}
        {aiSections && (
          <div
            title={t('quickshow.aiChooseSourceHint')}
            className="flex items-center rounded border border-gray-700 overflow-hidden text-[10px]"
          >
            {(['ai', 'local'] as const).map((src) => (
              <button
                key={src}
                onClick={() => switchSectionSource(src)}
                className={`px-2 py-0.5 uppercase tracking-wide transition-colors ${
                  sectionSource === src
                    ? 'bg-emerald-600/30 text-emerald-200'
                    : 'text-gray-500 hover:text-gray-300'
                }`}
              >
                {src === 'ai' ? 'IA' : 'Local'}
              </button>
            ))}
          </div>
        )}
        {aiAvailable === true && (
          <>
            <label
              title={t('quickshow.aiAutoHint')}
              className="flex items-center gap-1 px-1 text-[10px] text-gray-500 cursor-pointer select-none"
            >
              <input
                type="checkbox"
                checked={aiAuto}
                onChange={(e) => {
                  setAiAuto(e.target.checked);
                  try { localStorage.setItem('lm-ai-auto', e.target.checked ? '1' : '0'); } catch {}
                }}
                className="accent-emerald-500"
              />
              {t('quickshow.aiAutoLabel')}
            </label>
            <select
              value={aiModel}
              onChange={(e) => {
                setAiModel(e.target.value);
                try { localStorage.setItem('lm-ai-model', e.target.value); } catch {}
              }}
              title={t('quickshow.aiModelHint')}
              className="px-1 py-0.5 rounded text-[10px] text-gray-400 bg-gray-800/50 border border-gray-700"
            >
              <option value="harmonix-all">IA précise</option>
              <option value="harmonix-fold0">IA rapide</option>
            </select>
          </>
        )}
        {aiStatus.msg && (
          <span className={`text-[10px] ${aiStatus.phase === 'error' ? 'text-amber-400' : 'text-gray-500'}`}>
            {aiStatus.msg}
          </span>
        )}
        {aiAvailable !== true && (
          <button
            onClick={importAllInOneFile}
            title={t('quickshow.importAioHint')}
            className="px-2 py-0.5 rounded text-[10px] text-emerald-400/70 border border-emerald-700/30 hover:bg-emerald-400/10 cursor-pointer flex items-center gap-1"
          >
            <Upload className="w-3 h-3" />
            JSON
          </button>
        )}
        <button
          onClick={openEfxTrackModal}
          className="ml-2 px-2 py-0.5 rounded text-[10px] text-cyan-400 border border-cyan-700/50 hover:bg-cyan-400/10 cursor-pointer flex items-center gap-1"
        >
          <Plus className="w-3 h-3" />
          {t('quickshow.trackEfx')}
        </button>
        <button
          onClick={openColorTrackModal}
          className="ml-1 px-2 py-0.5 rounded text-[10px] text-pink-400 border border-pink-700/50 hover:bg-pink-400/10 cursor-pointer flex items-center gap-1"
        >
          <Plus className="w-3 h-3" />
          {t('quickshow.trackColor')}
        </button>
        <button
          onClick={openStrobeTrackModal}
          className="ml-1 px-2 py-0.5 rounded text-[10px] text-purple-400 border border-purple-700/50 hover:bg-purple-400/10 cursor-pointer flex items-center gap-1"
        >
          <Plus className="w-3 h-3" />
          {t('quickshow.trackStrobe')}
        </button>
        <button
          onClick={openDimmerTrackModal}
          className="ml-1 px-2 py-0.5 rounded text-[10px] text-orange-400 border border-orange-700/50 hover:bg-orange-400/10 cursor-pointer flex items-center gap-1"
        >
          <Plus className="w-3 h-3" />
          {t('quickshow.trackDimmer')}
        </button>
        <button
          onClick={handleAddChaserTrack}
          className="ml-1 px-2 py-0.5 rounded text-[10px] text-emerald-400 border border-emerald-700/50 hover:bg-emerald-400/10 cursor-pointer flex items-center gap-1"
          title={t('quickshow.chaserTrackHint')}
        >
          <Plus className="w-3 h-3" />
          {t('quickshow.trackChaser')}
        </button>
        <button
          onClick={handleAddShowTrack}
          className="ml-1 px-2 py-0.5 rounded text-[10px] text-amber-400 border border-amber-700/50 hover:bg-amber-400/10 cursor-pointer flex items-center gap-1"
          title={t('quickshow.showTrackHint')}
        >
          <Plus className="w-3 h-3" />
          {t('quickshow.trackShow')}
        </button>
        <button
          onClick={handleAddSceneTrack}
          className="ml-1 px-2 py-0.5 rounded text-[10px] text-cyan-300 border border-cyan-700/50 hover:bg-cyan-300/10 cursor-pointer flex items-center gap-1"
          title={t('quickshow.sceneTrackHint')}
        >
          <Plus className="w-3 h-3" />
          {t('quickshow.trackScenes')}
        </button>
        <button
          onClick={handleAddMatrixTrack}
          className="ml-1 px-2 py-0.5 rounded text-[10px] text-pink-400 border border-pink-700/50 hover:bg-pink-400/10 cursor-pointer flex items-center gap-1"
          title={t('quickshow.matrixTrackHint')}
        >
          <Plus className="w-3 h-3" />
          {t('quickshow.trackMatrix')}
        </button>
        <button
          onClick={handleAddBlackoutTrack}
          className="ml-1 px-2 py-0.5 rounded text-[10px] text-slate-400 border border-slate-600/50 hover:bg-slate-700/20 cursor-pointer flex items-center gap-1"
          title={t('quickshow.blackoutTrackHint')}
        >
          <ZapOff className="w-3 h-3" />
          {t('quickshow.trackBlackout')}
        </button>
        <button
          onClick={() => setFadeModal(!fadeModal)}
          className="ml-1 px-2 py-0.5 rounded text-[10px] text-purple-400 border border-purple-700/50 hover:bg-purple-400/10 cursor-pointer flex items-center gap-1"
          title={t('quickshow.fadeTitle')}
        >
          <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10" opacity="0.3"/><circle cx="12" cy="12" r="10" strokeDasharray="32 31"/></svg>
          {t('quickshow.trackFade')}
        </button>
        {fadeModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center" onClick={() => setFadeModal(false)}>
            <div className="absolute inset-0 bg-black/50" />
            <div className="relative bg-[#1a1a2e] border border-purple-700/40 rounded-xl shadow-2xl p-6 min-w-[300px] max-w-[360px]" onClick={e => e.stopPropagation()}>
              <div className="flex items-center gap-2 mb-3">
                <svg className="w-5 h-5 text-purple-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10" opacity="0.3"/><circle cx="12" cy="12" r="10" strokeDasharray={`${((qs.colorFadeMs || 250) / 2000) * 63} 63`}/></svg>
                <span className="text-sm font-medium text-gray-200">{t('quickshow.crossfadeTitle')}</span>
                <span className="ml-auto text-lg font-bold text-purple-400">{qs.colorFadeMs || 250}<span className="text-xs text-gray-500 ml-0.5">ms</span></span>
              </div>
              <p className="text-xs text-gray-500 leading-relaxed mb-4">{t('quickshow.crossfadeHint')}</p>
              <input type="range" min={0} max={2000} step={50} value={qs.colorFadeMs || 250} onChange={e => setQs({ colorFadeMs: Number(e.target.value) })} className="w-full accent-purple-500" />
              <div className="flex justify-between text-[10px] text-gray-600 mt-1">
                <span>{t('quickshow.instantSnap')}</span>
                <span>{t('quickshow.twoSeconds')}</span>
              </div>
              <div className="flex gap-2 mt-4">
                {[0, 250, 500, 1000].map(v => (
                  <button key={v} onClick={() => setQs({ colorFadeMs: v })} className={`flex-1 py-1 rounded text-[10px] border transition-colors ${(qs.colorFadeMs || 250) === v ? 'border-purple-500 bg-purple-500/20 text-purple-300' : 'border-gray-700 text-gray-500 hover:border-gray-600'}`}>{v === 0 ? '0ms' : v + 'ms'}</button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Transport — tout en bas, sous les boutons +Track : jamais masqué par les modales */}
      <div className="px-3 py-2 border-t border-gray-800/50 bg-[#0d0d14] flex items-center gap-2 shrink-0">
        <button onClick={() => audioFile.seek(0)} className="p-1.5 rounded text-gray-500 hover:text-gray-300 hover:bg-gray-800 transition-colors" title={t('quickshow.transportStart')}>
          <SkipBack size={14} />
        </button>
        <button onClick={async () => {
          if (audioFile.isPlaying) {
            audioFile.pause();
          } else {
            // Charger l'audio du show (depuis le song preset) si pas déjà chargé
            if (!audioFile.audioBuffer && resolvedAnalysis) {
              try {
                const songPresets = useShowStore.getState().songPresets;
                const preset = songPresets.find(p => p.name === resolvedAnalysis.fileName?.replace(/\.[^/.]+$/, ''));
                if (preset) {
                  const audioUrl = await resolveAudioUrlWithFallback(preset, {
                    siblings: songPresets,
                    name: preset.name,
                  });
                  if (audioUrl) {
                    await audioFile.restoreWithAudio(resolvedAnalysis, audioUrl);
                  } else {
                    console.warn('[QuickShow] No audioUrl resolved');
                  }
                }
              } catch (e) {
                console.error('Failed to load show audio:', e);
              }
              // Play AFTER audio is loaded (or if load failed)
              audioFile.play();
            } else {
              // Already has buffer or no analysis - just play
              audioFile.play();
            }
          }
        }} className="p-2 rounded-full bg-purple-600/20 text-purple-300 hover:bg-purple-600/30 transition-colors" title={audioFile.isPlaying ? t('quickshow.transportPause') : t('quickshow.transportPlay')}>
          {audioFile.isPlaying ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <button onClick={() => audioFile.stop()} className="p-1.5 rounded text-gray-500 hover:text-gray-300 hover:bg-gray-800 transition-colors" title={t('common.stop')}>
          <Square size={14} />
        </button>
        <button onClick={() => audioFile.seek(resolvedAnalysis?.duration || 0)} className="p-1.5 rounded text-gray-500 hover:text-gray-300 hover:bg-gray-800 transition-colors" title={t('quickshow.transportEnd')}>
          <SkipForward size={14} />
        </button>
        <span className="text-[11px] text-gray-400 font-mono w-20 text-right">
          {`${Math.floor(audioFile.currentTime / 60)}:${Math.floor(audioFile.currentTime % 60).toString().padStart(2, '0')}`}
        </span>
        <div
          className="flex-1 h-1.5 bg-gray-800 rounded-full cursor-pointer"
          onClick={e => {
            const dur = resolvedAnalysis?.duration || 0;
            if (dur <= 0) return;
            const r = e.currentTarget.getBoundingClientRect();
            audioFile.seek(((e.clientX - r.left) / r.width) * dur);
          }}
        >
          <div
            className="h-full bg-purple-500 rounded-full"
            style={{ width: `${(resolvedAnalysis?.duration ? Math.min(1, audioFile.currentTime / resolvedAnalysis.duration) : 0) * 100}%` }}
          />
        </div>
        <span className="text-[11px] text-gray-500 font-mono w-20">
          {resolvedAnalysis ? `${Math.floor(resolvedAnalysis.duration / 60)}:${Math.floor(resolvedAnalysis.duration % 60).toString().padStart(2, '0')}` : '--:--'}
        </span>
        <span className="text-[10px] text-pink-400 ml-1">{effectiveBpm} BPM</span>
      </div>

      {/* Section picker — remplacé par modale précise (garde compatibilité si ouvert via timeline) */}
      {picker !== null && !sectionModal && (() => { setSectionModal({ idx: picker.idx }); setPicker(null); return null; })()}
      {/* Section modal précise */}
      {sectionModal !== null && (() => {
        const s = sections[sectionModal.idx];
        if (!s) return null;
        const dur = resolvedAnalysis?.duration || 120;
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setSectionModal(null)}>
            <div className="bg-[#12121a] border border-gray-700 rounded-xl p-5 w-[380px] max-w-[95vw] shadow-2xl" onClick={(e) => e.stopPropagation()}>
              <h4 className="text-sm font-bold text-white mb-3">{t('quickshow.sectionPrecision')}</h4>
              <div className="space-y-3">
                <div>
                  <label className="text-[11px] text-gray-500">{t('quickshow.sectionTypeLabel')}</label>
                  <div className="flex flex-wrap gap-1 mt-1">
                    {(['intro', 'verse', 'chorus', 'bridge', 'drop', 'outro', 'build', 'unknown'] as TrackSection['type'][]).map(type => (
                      <button key={type} onClick={() => changeType(sectionModal.idx, type)}
                        className={`px-2 py-1 rounded text-xs capitalize border flex items-center gap-1 ${s.type === type ? 'bg-purple-600 text-white border-purple-500' : 'bg-gray-800 text-gray-400 border-gray-700 hover:bg-gray-700'}`}
                      >
                        <span className="w-2 h-2 rounded-full" style={{ backgroundColor: SECTION_COLORS[type] || '#4b5563' }} />{type}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-[11px] text-gray-500">{t('quickshow.sectionStart')}</label>
                    <input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées (83.4)" defaultValue={formatTimeInput(s.startTime)} id="__sec_start"
                      className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 outline-none focus:border-purple-500 font-mono" />
                  </div>
                  <div>
                    <label className="text-[11px] text-gray-500">{t('quickshow.sectionEnd')}</label>
                    <input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées (83.4)" defaultValue={formatTimeInput(s.endTime)} id="__sec_end"
                      className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 outline-none focus:border-purple-500 font-mono" />
                  </div>
                </div>
                <p className="text-[10px] text-gray-600">{t('quickshow.sectionExample', { dur: dur.toFixed(2) })}</p>
              </div>
              <div className="flex justify-between gap-2 mt-5">
                <button onClick={() => { pushHistory(); setSections(prev => prev.filter((_, i) => i !== sectionModal.idx)); setSectionModal(null); }} className="px-3 py-1.5 bg-red-600/20 text-red-300 rounded text-xs hover:bg-red-600/30">{t('quickshow.deleteSection')}</button>
                <div className="flex gap-2">
                  <button onClick={() => setSectionModal(null)} className="px-3 py-1.5 bg-gray-800 text-gray-300 rounded text-xs">{t('common.cancel')}</button>
                  <button onClick={() => {
                    const st = readTimeInput('__sec_start', s.startTime);
                    const en = readTimeInput('__sec_end', s.endTime);
                    if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || st < 0 || en > dur) return;
                    pushHistory();
                    setSections(prev => {
                      const idx = sectionModal.idx;
                      const edited = { ...prev[idx], startTime: st, endTime: en };
                      const minLen = 0.05;
                      let out: typeof prev = [];
                      for (let i = 0; i < prev.length; i++) {
                        if (i === idx) continue;
                        const s = prev[i];
                        const noOverlap = s.endTime <= st + 1e-9 || s.startTime >= en - 1e-9;
                        if (noOverlap) { out.push(s); continue; }
                        const straddles = s.startTime < st - 1e-9 && s.endTime > en + 1e-9;
                        if (straddles) {
                          if (s.startTime < st - minLen) out.push({ ...s, endTime: st });
                          if (en + minLen < s.endTime) out.push({ ...s, startTime: en });
                          continue;
                        }
                        if (s.startTime < st && s.endTime > st) {
                          if (s.startTime < st - minLen) out.push({ ...s, endTime: st });
                          continue;
                        }
                        if (s.startTime < en && s.endTime > en) {
                          if (en + minLen < s.endTime) out.push({ ...s, startTime: en });
                          continue;
                        }
                        // fully inside -> effacé
                      }
                      out.push(edited);
                      out.sort((a,b)=>a.startTime-b.startTime);
                      return out.filter(s=>s.endTime - s.startTime > minLen);
                    });
                    setSectionModal(null);
                  }} className="px-3 py-1.5 bg-purple-600 text-white rounded text-xs hover:bg-purple-500">{t('quickshow.apply')}</button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
      {false && (
        <div className="fixed z-50 bg-[#1a1a2e] border border-gray-700 rounded-lg shadow-xl py-1 min-w-[120px]"
          style={{ ...clampRect(picker?.x || 0, picker?.y || 0, 220, 320, window.innerWidth, window.innerHeight) }}

        >
          {(['intro', 'verse', 'chorus', 'bridge', 'drop', 'outro', 'build', 'unknown'] as TrackSection['type'][]).map(type => (
            <button key={type}
              onClick={() => { changeType(picker!.idx, type); setPicker(null); }}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-300 hover:bg-gray-800 capitalize flex items-center gap-2"
            >
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: SECTION_COLORS[type] || '#4b5563' }} />
              {type}
            </button>
          ))}
          <div className="border-t border-gray-800 my-0.5" />
          <div className="px-3 py-1 text-[9px] text-gray-600 uppercase">Palette</div>
          {(customPal[sections[picker.idx]?.type as keyof CustomPalette] || []).map((color, ci) => (
            <button key={ci}
              onClick={() => handleColorPick(sections[picker.idx]?.type || 'unknown', ci)}
              className="w-full text-left px-3 py-1 text-xs text-gray-300 hover:bg-gray-800 flex items-center gap-2"
              onContextMenu={(e) => { e.preventDefault(); removeCustomColor(sections[picker.idx]?.type || 'unknown', ci); }}
            >
              <span className="w-3 h-3 rounded border border-gray-600" style={{ backgroundColor: color }} />
              {color}
            </button>
          ))}
          <button
            onClick={() => triggerAddColor((sections[picker.idx]?.type || 'unknown') as keyof CustomPalette)}
            className="w-full text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-800 flex items-center gap-2"
          >
            <Plus className="w-3 h-3" /> Add color
          </button>
          <button
            onClick={() => { resetSectionColors(sections[picker.idx]?.type || 'unknown'); }}
            className="w-full text-left px-3 py-1.5 text-[10px] text-red-400 hover:bg-gray-800"
          >
            Reset section
          </button>
          <button
            onClick={() => { resetAllCustomColors(); }}
            className="w-full text-left px-3 py-1.5 text-[10px] text-red-400 hover:bg-gray-800"
          >
            Reset all
          </button>
          <button
            onClick={() => setPicker(null)}
            className="w-full text-left px-3 py-1.5 text-[10px] text-gray-500 hover:bg-gray-800"
          >
            Close
          </button>
        </div>
      )}


      {/* ── Color Gradient Picker Modal ── */}
      {gradientPicker !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="absolute inset-0 bg-black/70" />
          <div className="relative z-10 bg-[#1a1a2e] border border-gray-700 rounded-xl shadow-2xl p-6 w-[420px] max-w-[95vw]" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2"><Palette className="w-4 h-4 text-purple-400" /><span className="text-sm font-semibold text-gray-200">{t('quickshow.colorChoice')}</span></div>
              <button className="text-gray-500 hover:text-white text-lg px-1" onClick={() => setGradientPicker(null)}>✕</button>
            </div>
            <div className="bg-purple-500/10 border border-purple-500/20 rounded-xl p-3 mb-4">
              <div className="flex items-start gap-2 mb-2"><span className="w-5 h-5 rounded-full bg-purple-500/30 text-purple-300 text-[10px] flex items-center justify-center font-bold shrink-0 mt-0.5">1</span><p className="text-[11px] text-gray-400 leading-relaxed">{t('quickshow.gradStep1a')} <b className="text-purple-300">{t('quickshow.gradStep1b')}</b>{t('quickshow.gradStep1c')}</p></div>
              <div className="flex items-start gap-2"><span className="w-5 h-5 rounded-full bg-cyan-500/30 text-cyan-300 text-[10px] flex items-center justify-center font-bold shrink-0 mt-0.5">2</span><p className="text-[11px] text-gray-400 leading-relaxed">{t('quickshow.gradStep2a')} <b className="text-cyan-300">{t('quickshow.gradStep2b')}</b>{t('quickshow.gradStep2c')}</p></div>
            </div>
            <div className="grid grid-cols-2 gap-4 mb-4">
              <div><label className="block text-[10px] text-gray-500 uppercase tracking-wider mb-1.5">{t('quickshow.fromLabel')}</label><div className="flex items-center gap-2"><input type="color" value={gradientPicker.startColor} onChange={e => setGradientPicker(prev => prev ? { ...prev, startColor: e.target.value, endColor: prev.constantColor ? e.target.value : prev.endColor } : null)} className="w-10 h-10 rounded-lg border-2 border-gray-700 cursor-pointer" /><span className="text-xs text-gray-300 font-mono">{gradientPicker.startColor}</span></div></div>
              <div><label className="block text-[10px] text-gray-500 uppercase tracking-wider mb-1.5">{t('quickshow.toLabel')}</label><div className="flex items-center gap-2"><input type="color" value={gradientPicker.endColor} onChange={e => setGradientPicker(prev => prev ? { ...prev, endColor: e.target.value } : null)} disabled={gradientPicker.constantColor} className={'w-10 h-10 rounded-lg border-2 border-purple-700 cursor-pointer ' + (gradientPicker.constantColor ? 'opacity-30 cursor-not-allowed' : '')} /><span className="text-xs text-gray-300 font-mono">{gradientPicker.endColor}</span></div></div>
            </div>
            <div className="h-3 rounded-full mb-4" style={{ background: 'linear-gradient(90deg, ' + gradientPicker.startColor + ', ' + gradientPicker.endColor + ')' }} />
            <div className="flex flex-wrap gap-1.5 mb-4">
              {['#ff0000','#00ff00','#0000ff','#ffff00','#00ffff','#ff00ff','#ffffff','#ff8800'].map(hex => (
                <button key={hex} onClick={() => setGradientPicker(prev => prev ? { ...prev, endColor: hex } : null)} className="w-6 h-6 rounded-full border border-gray-700 hover:scale-125 transition-transform" style={{ background: hex }} title={hex} />
              ))}
            </div>
            <label className="flex items-center gap-2 text-[10px] text-gray-500 mb-4 cursor-pointer">
              <input type="checkbox" checked={gradientPicker.endColor === gradientPicker.startColor} onChange={e => { if (e.target.checked) setGradientPicker(prev => prev ? { ...prev, endColor: prev.startColor, constantColor: true } : null); else setGradientPicker(prev => prev ? { ...prev, constantColor: false } : null); }} className="accent-purple-500" />
              {t('quickshow.constantColor')}
            </label>
            <div className="flex justify-end gap-2">
              <button onClick={() => setGradientPicker(null)} className="px-4 py-2 rounded-lg text-xs text-gray-400 border border-gray-700 hover:bg-gray-800">{t('common.cancel')}</button>
              <button onClick={() => { if (!gradientPicker) return; const { sectionType, colorIdx, endColor, startColor } = gradientPicker; const arr = [...(customPal[sectionType] || [])]; arr[colorIdx] = endColor; const newPal = { ...customPal, [sectionType]: arr }; setCustomPal(newPal); setQs({ customPalette: newPal, customGradients: { ...(qs.customGradients || {}), [sectionType]: { start: startColor, end: endColor } } }); setGradientPicker(null); }} className="px-4 py-2 rounded-lg text-xs font-medium bg-purple-600 text-white hover:bg-purple-500">{t('quickshow.apply')}</button>
            </div>
          </div>
        </div>
      )}

            {/* EFX context menu */}
      {efxContextMenu && (
        <div
          ref={efxContextRef}
          className="fixed z-50 bg-[#1a1a2e] border border-cyan-700/50 rounded-lg shadow-xl py-1 min-w-[240px] max-w-[320px] max-h-[70vh] overflow-y-auto"
          style={{ ...clampRect(efxContextMenu.x, efxContextMenu.y, 260, 420, window.innerWidth, window.innerHeight) }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="px-3 py-1.5 text-[10px] text-cyan-400 uppercase tracking-wider border-b border-gray-800">
            {t('quickshow.trackEfx')}
          </div>
          <div className="px-3 pt-2 pb-1 text-[10px] text-cyan-300">
            {t('quickshow.addEfxAt', { time: efxContextMenu.time.toFixed(2) })}
          </div>
          {effectEntities.length === 0 ? (
            <p className="px-3 py-3 text-[10px] text-gray-500">{t('quickshow.noCustomEffectNoTarget')}</p>
          ) : (
            <div className="max-h-56 overflow-y-auto border-y border-gray-800/70">
              {effectEntities.map((efx) => (
                <button
                  key={efx.id}
                  title={`${efx.name} (${efx.pattern})`}
                  onClick={() => handleInsertEfxToTrack(efxContextMenu.trackId, efxContextMenu.time, efx)}
                  className="w-full text-left px-3 py-1.5 text-xs text-cyan-200 hover:bg-cyan-600/20 truncate"
                >
                  ✨ {efx.name} <span className="text-gray-500">({efx.pattern})</span>
                </button>
              ))}
            </div>
          )}
          <button
            onClick={() => handleRemoveEfxTrack(efxContextMenu.trackId)}
            className="w-full text-left px-3 py-1.5 text-xs text-red-400 hover:bg-gray-800"
          >
            {t('quickshow.deleteTrack')}
          </button>
          <button
            onClick={() => setEfxContextMenu(null)}
            className="w-full text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-800"
          >
            {t('common.cancel')}
          </button>
        </div>
      )}

      {/* EFX entry context menu — avec édition précise début/fin */}
      {efxEntryMenu && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setEfxEntryMenu(null)}>
          <div
            ref={efxEntryMenuRef}
            className="bg-[#1a1a2e] border border-cyan-700/50 rounded-xl shadow-2xl py-3 w-[340px] max-w-[95vw]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-1.5 text-[11px] text-cyan-400 uppercase tracking-wider border-b border-gray-800">
              {efxEntryMenu.entry.label || `${efxEntryMenu.entry.effectName} (${efxEntryMenu.entry.pattern})`}
            </div>
            <div className="px-4 pt-3">
              <label className="text-[10px] text-gray-500 block mb-1">{t('quickshow.sectionName')}</label>
              <input type="text"
                defaultValue={efxEntryMenu.entry.label || ''}
                placeholder={efxEntryMenu.entry.effectName}
                id="__efx_label"
                className="w-full px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200" />
            </div>
            <div className="grid grid-cols-2 gap-3 px-4 py-3">
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionStart')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(efxEntryMenu.entry.time)} id="__efx_start" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionEnd')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(efxEntryMenu.entry.endTime)} id="__efx_end" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
            </div>
            <div className="flex gap-2 px-4 pb-2">
              <button onClick={() => {
                const label = (document.getElementById('__efx_label') as HTMLInputElement).value;
                handleRenameEfxEntry(efxEntryMenu.trackId, efxEntryMenu.entry, label);
              }} className="flex-1 py-1.5 rounded bg-cyan-600/20 text-cyan-300 text-xs hover:bg-cyan-600/30">{t('common.rename')}</button>
              <button onClick={() => handleModifyEfxEntry(efxEntryMenu.trackId, efxEntryMenu.entry)} className="flex-1 py-1.5 rounded bg-gray-800 text-gray-300 text-xs hover:bg-gray-700">{t('common.edit')}</button>
            </div>
            <div className="flex gap-2 px-4 pb-2">
              <button onClick={() => {
                const st = readTimeInput('__efx_start', efxEntryMenu.entry.time);
                const en = readTimeInput('__efx_end', efxEntryMenu.entry.endTime);
                const dur = resolvedAnalysis?.duration || 9999;
                if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || st < 0 || en > dur) return;
                const tr = efxTracks.find(t => t.id === efxEntryMenu.trackId);
                const idx = tr ? tr.entries.findIndex(e => e.time === efxEntryMenu.entry.time && e.endTime === efxEntryMenu.entry.endTime) : -1;
                if (idx >= 0) { pushHistory(); setEfxTracks(prev => prev.map(t => t.id === efxEntryMenu.trackId ? { ...t, entries: t.entries.map((e,i) => i===idx ? { ...e, time: st, endTime: en } : e) } : t)); }
                setEfxEntryMenu(null);
              }} className="flex-1 py-1.5 rounded bg-cyan-600 text-white text-xs hover:bg-cyan-500">{t('quickshow.apply')}</button>
              <button onClick={() => handleRemoveEfxEntry(efxEntryMenu.trackId, efxEntryMenu.entry)} className="px-4 py-1.5 rounded bg-red-600/20 text-red-300 text-xs hover:bg-red-600/30">{t('quickshow.deleteSection')}</button>
            </div>
            <button onClick={() => setEfxEntryMenu(null)} className="w-full text-center py-1.5 text-[11px] text-gray-500 hover:text-gray-300">{t('common.close')}</button>
          </div>
        </div>
      )}

      {/* Color Track context menu - via +* Color Track (en mode simple) */}
      {colorContextMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setColorContextMenu(null)} />
          <div
            ref={colorContextRef}
            className="fixed z-50 bg-[#1a1a2e] border border-pink-700/50 rounded-lg shadow-xl py-1 min-w-[160px]"
            style={{ ...clampRect(colorContextMenu.x, colorContextMenu.y, 200, 120, window.innerWidth, window.innerHeight) }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3 py-1.5 text-[10px] text-pink-400 uppercase tracking-wider border-b border-gray-800">
              {t('quickshow.trackColor')}
            </div>
            <button
              onClick={() => handleInsertColorToTrack(colorContextMenu.trackId, colorContextMenu.time)}
              className="w-full text-left px-3 py-1.5 text-xs text-pink-300 hover:bg-pink-600/20 border-b border-gray-800"
            >
              {t('quickshow.addColorAt', { time: colorContextMenu.time.toFixed(2) })}
            </button>
            <button
              onClick={() => handleRemoveColorTrack(colorContextMenu.trackId)}
              className="w-full text-left px-3 py-1.5 text-xs text-red-400 hover:bg-gray-800"
            >
              {t('quickshow.deleteTrack')}
            </button>
            <button
              onClick={() => setColorContextMenu(null)}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-800"
            >
              {t('common.cancel')}
            </button>
          </div>
        </>
      )}

      {/* Color entry context menu — centré */}
      {colorEntryMenu && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setColorEntryMenu(null)}>
          <div
            ref={colorEntryMenuRef}
            className="bg-[#1a1a2e] border border-pink-700/50 rounded-xl shadow-2xl py-3 w-[360px] max-w-[95vw]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-1.5 text-[11px] text-pink-400 uppercase tracking-wider border-b border-gray-800">
              {colorEntryMenu.entry.label || (
                <><span className="w-3 h-3 rounded inline-block mr-1 align-middle" style={{ backgroundColor: colorEntryMenu.entry.color }} />
                {colorEntryMenu.entry.endColor && colorEntryMenu.entry.endColor !== colorEntryMenu.entry.color
                  ? `${colorEntryMenu.entry.color} → ${colorEntryMenu.entry.endColor}`
                  : colorEntryMenu.entry.color}</>
              )}
            </div>
            <div className="px-4 pt-3">
              <label className="text-[10px] text-gray-500 block mb-1">{t('quickshow.sectionName')}</label>
              <input type="text"
                defaultValue={colorEntryMenu.entry.label || ''}
                placeholder={`${colorEntryMenu.entry.color}${colorEntryMenu.entry.endColor && colorEntryMenu.entry.endColor !== colorEntryMenu.entry.color ? ` → ${colorEntryMenu.entry.endColor}` : ''}`}
                id="__color_label"
                className="w-full px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200" />
            </div>
            <div className="grid grid-cols-2 gap-3 px-4 py-3">
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionStart')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(colorEntryMenu.entry.time)} id="__color_start" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionEnd')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(colorEntryMenu.entry.endTime)} id="__color_end" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
            </div>
            <div className="flex gap-2 px-4 pb-2">
              <button onClick={() => {
                const label = (document.getElementById('__color_label') as HTMLInputElement).value;
                handleRenameColorEntry(colorEntryMenu.trackId, colorEntryMenu.entry, label);
              }} className="flex-1 py-1.5 rounded bg-pink-600/20 text-pink-300 text-xs hover:bg-pink-600/30">{t('common.rename')}</button>
              <button onClick={() => handleModifyColorEntry(colorEntryMenu.trackId, colorEntryMenu.entry)} className="flex-1 py-1.5 rounded bg-gray-800 text-gray-300 text-xs hover:bg-gray-700">{t('common.edit')}</button>
            </div>
            <div className="flex gap-2 px-4 pb-2">
              <button onClick={() => {
                const st = readTimeInput('__color_start', colorEntryMenu.entry.time);
                const en = readTimeInput('__color_end', colorEntryMenu.entry.endTime);
                const dur = resolvedAnalysis?.duration || 9999;
                if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || st < 0 || en > dur) return;
                const tr = colorTracks.find(t => t.id === colorEntryMenu.trackId);
                const idx = tr ? tr.entries.findIndex(e => e.time === colorEntryMenu.entry.time && e.endTime === colorEntryMenu.entry.endTime) : -1;
                if (idx >= 0) handleColorEntryChange(colorEntryMenu.trackId, idx, st, en);
                setColorEntryMenu(null);
              }} className="flex-1 py-1.5 rounded bg-pink-600 text-white text-xs hover:bg-pink-500">{t('quickshow.apply')}</button>
              <button onClick={() => handleRemoveColorEntry(colorEntryMenu.trackId, colorEntryMenu.entry.time)} className="px-4 py-1.5 rounded bg-red-600/20 text-red-300 text-xs">{t('quickshow.deleteSection')}</button>
            </div>
            <button onClick={() => setColorEntryMenu(null)} className="w-full text-center py-1.5 text-[11px] text-gray-500 hover:text-gray-300">{t('common.close')}</button>
          </div>
        </div>
      )}

      {/* Click-away listeners */}
      {picker !== null && (
        <div className="fixed inset-0 z-40" onClick={() => setPicker(null)} />
      )}
      {efxContextMenu && (
        <div className="fixed inset-0 z-40" onClick={() => setEfxContextMenu(null)} />
      )}
      {efxEntryMenu && (
        <div className="fixed inset-0 z-40" onClick={() => setEfxEntryMenu(null)} />
      )}
      {showForceColor && (
        <div className="fixed inset-0 z-40" onClick={() => setShowForceColor(false)} />
      )}

      {/* ── Floating 3D View (detachable) ── */}
      {showFloating3D && (
        <div
          className="fixed z-40 bg-black/90 rounded-xl border border-purple-700/40 shadow-2xl flex flex-col"
          style={{ left: float3DPos.x, top: float3DPos.y, width: float3DSize.w, height: float3DSize.h, minWidth: 320, minHeight: 200, maxWidth: '95vw', maxHeight: '85vh', overflow: 'hidden' }}
        >
          <div className="flex items-center justify-between px-3 py-1.5 bg-[#0d0d18] border-b border-gray-800 cursor-move shrink-0" onMouseDown={handleFloat3DDragStart}>
            <span className="text-[11px] text-purple-400 font-medium">🎥 Live 3D View</span>
            <div className="flex items-center gap-1">
              <button onClick={() => { setFloat3DSize({ w: 640, h: 360 }); setFloat3DPos({ x: 100, y: 80 }); }} className="text-[10px] text-gray-500 hover:text-gray-300 px-1.5 py-0.5 rounded">◲</button>
              <button onClick={() => setShowFloating3D(false)} className="text-[10px] text-gray-500 hover:text-red-400 px-1.5 py-0.5 rounded">✕</button>
            </div>
          </div>
          <div className="flex-1 min-h-0 relative">
            <Stage3D disabledFixtures={disabledFixtures} musicians={qsMusicians} stageScene={qsStageScene} onMusiciansChange={setQsMusicians} onStageSceneChange={setQsStageScene} view3D={qsView3D} onView3DChange={setQsView3D} />
            {/* Resize handle */}
            <div
              className="absolute bottom-0 right-0 w-4 h-4 cursor-nwse-resize"
              onMouseDown={handleFloat3DResizeStart}
              style={{
                background: 'linear-gradient(135deg, transparent 50%, rgba(168,85,247,0.4) 50%)',
                borderBottomRightRadius: '0.75rem',
              }}
            />
          </div>
        </div>
      )}

      {!showFloating3D && (
        <button onClick={() => setShowFloating3D(true)} className="fixed bottom-4 right-4 z-40 bg-purple-600/80 hover:bg-purple-500 text-white rounded-full px-4 py-2 text-xs font-medium shadow-lg transition-all">
          {t('quickshow.open3dView')}
        </button>
      )}

      {/* ── EFX Track Target Modal ── */}
      {efxTrackModal && (
        <>
          <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ pointerEvents: 'none' }}>
            <div className="bg-[#1a1a2e] border border-gray-700 rounded-xl shadow-2xl p-5 w-[420px] max-w-[95vw] max-h-[80vh] overflow-auto" style={{ pointerEvents: 'auto' }}>
              <div className="flex items-center justify-between mb-4">
                <span className="text-sm font-semibold text-gray-200">{efxEditTarget ? t('quickshow.editEfxSection') : t('quickshow.newEfxTrack')}</span>
                <button onClick={() => { setEfxTrackModal(false); setEfxEditTarget(null); }} className="text-gray-500 hover:text-white">✕</button>
              </div>

              {/* Track name */}
              {!efxEditTarget && (<>
              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.trackName')}</label>
              <input
                autoFocus
                value={efxTrackName}
                onChange={e => setEfxTrackName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && efxTrackName.trim()) handleAddEfxTrack();
                  if (e.key === 'Escape') setEfxTrackModal(false);
                }}
                placeholder={t('quickshow.trackNameEfxPh')}
                className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none mb-4"
              />

              {/* Target type */}
<label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.applyEfxTo')}</label>
<div className="grid grid-cols-2 gap-2 mb-3">
  {([
    { type: 'group' as const, label: t('quickshow.targetGroup'), icon: '📁' },
    { type: 'fixture' as const, label: t('quickshow.targetSingle'), icon: '💡' },
  ]).map(opt => (
    <button key={opt.type}
      onClick={() => {
        setEfxTargetType(opt.type);
        if (opt.type !== 'group') setEfxTargetGroupId('');
        if (opt.type !== 'fixture') setEfxTargetFixtureIds([]);
      }}
      className={`px-3 py-2.5 rounded-lg text-xs font-medium border transition-all ${
        efxTargetType === opt.type
          ? 'bg-cyan-600/20 border-cyan-500/50 text-cyan-300'
          : 'bg-gray-800/40 border-gray-700/40 text-gray-400 hover:border-gray-600'
      }`}
    >
      <div className="text-lg mb-0.5">{opt.icon}</div>
      {opt.label}
    </button>
  ))}
</div>

              {/* Group selector */}
              {efxTargetType === 'group' && (
                <div className="mb-3">
                  <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.selectGroup')}</label>
<select
    value={efxTargetGroupId}
    onChange={e => { setEfxTargetGroupId(e.target.value); setEfxCustomEffectId(''); }}
    className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none"
  >
                    <option value="">{t('quickshow.chooseGroup')}</option>
                    {fixtureGroups.map(g => (
                      <option key={g.id} value={g.id}>{t('quickshow.groupOption', { name: g.name, count: g.fixtureIds.length })}</option>
                    ))}
                  </select>
                </div>
              )}

              {/* Fixture picker (single) */}
              {efxTargetType === 'fixture' && (
                <div className="mb-3">
                  <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.selectFixture')}</label>
<select
    value={efxTargetFixtureIds[0] || ''}
    onChange={e => { setEfxTargetFixtureIds(e.target.value ? [e.target.value] : []); setEfxCustomEffectId(''); }}
    className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none"
  >
                    <option value="">{t('quickshow.chooseFixture')}</option>
                    {patchedFixtures.filter(f => f.enabled !== false).map(f => (
                      <option key={f.id} value={f.id}>{f.name} ({f.universeId} ch.{f.startAddress})</option>
                    ))}
                  </select>
                </div>
              )}

              {/* Fixture count display */}
              {efxTargetFixtureNames.length > 0 && (
                <div className="text-[10px] text-cyan-400/70 mb-4 bg-cyan-400/5 border border-cyan-400/10 rounded-lg px-3 py-2">
                  {t('quickshow.targetLabel')} <span className="text-gray-300">{efxTargetFixtureNames.length} {efxTargetFixtureNames.length > 1 ? t('quickshow.fixtureMany') : t('quickshow.fixtureOne')}</span>
                  <span className="text-yellow-300/80 ml-2">{t('quickshow.highlightedHint')}</span>
                  <span className="text-gray-600 ml-2 max-w-[250px] truncate inline-block align-bottom">
                    ({efxTargetFixtureNames.slice(0, 5).join(', ')}{efxTargetFixtureNames.length > 5 ? `... +${efxTargetFixtureNames.length - 5}` : ''})
                  </span>
                </div>
              )}
              </>)}

              {/* Custom effects */}
              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.customEffect')}</label>
              {(() => {
                const customEffects = efxFilteredEffects;
                const noTarget = !efxEditTarget
                  && (efxTargetType === 'group' ? !efxTargetGroupId : !efxTargetFixtureIds[0]);
                if (customEffects.length === 0) {
                  return (
                    <div className="text-[11px] text-yellow-400/80 bg-yellow-400/5 border border-yellow-400/15 rounded-lg px-3 py-2.5 mb-4">
                      {noTarget
                        ? t('quickshow.noCustomEffectNoTarget')
                        : t('quickshow.noCustomEffectNoMatch')}
                    </div>
                  );
                }
                return (
                  <select
                    value={efxCustomEffectId}
                    onChange={e => setEfxCustomEffectId(e.target.value)}
                    className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none mb-4"
                  >
                    {customEffects.map(efx => (
                      <option key={efx.id} value={efx.id}>{efx.name} ({efx.pattern})</option>
                    ))}
                  </select>
                );
              })()}
              {/* Actions */}
              <div className="flex justify-end gap-2">
                <button onClick={() => { setEfxTrackModal(false); setEfxEditTarget(null); }}
                  className="px-4 py-1.5 rounded-lg text-xs text-gray-400 border border-gray-700 hover:bg-gray-800">
                  {t('common.cancel')}
                </button>
                <button
                  onClick={handleAddEfxTrack}
                  disabled={!efxEditTarget && !efxTrackName.trim()}
                  className="px-4 py-1.5 rounded-lg text-xs font-medium bg-cyan-600 text-white hover:bg-cyan-500 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {efxEditTarget ? t('quickshow.apply') : t('quickshow.addTrack')}
                </button>
              </div>
            </div>
          </div>
          <div className="fixed inset-0 z-40 bg-black/50" onClick={() => { setEfxTrackModal(false); setEfxEditTarget(null); }} />
        </>
      )}

      {/* Strobe track context menu (right-click on track) */}
      {scmPos && scmPos.type === 'track' && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setScmPos(null)} />
          <div
            ref={scmRef}
            className="fixed z-50 bg-[#1a1a2e] border border-purple-700/50 rounded-lg shadow-xl py-1 min-w-[160px]"
            style={{ ...clampRect(scmPos.x, scmPos.y, 200, 120, window.innerWidth, window.innerHeight) }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3 py-1.5 text-[10px] text-purple-400 uppercase tracking-wider border-b border-gray-800">
              {t('quickshow.trackStrobe')}
            </div>
            <button
              onClick={() => handleInsertStrobeToTrack(scmPos.trackId, scmPos.time ?? 0)}
              className="w-full text-left px-3 py-1.5 text-xs text-purple-300 hover:bg-purple-600/20 border-b border-gray-800"
            >
              {t('quickshow.addStrobeAt', { time: (scmPos.time ?? 0).toFixed(2) })}
            </button>
            <button
              onClick={() => { handleDeleteStrobeTrack(scmPos.trackId); setScmPos(null); }}
              className="w-full text-left px-3 py-1.5 text-xs text-red-400 hover:bg-gray-800"
            >
              {t('quickshow.deleteTrack')}
            </button>
            <button
              onClick={() => setScmPos(null)}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-800"
            >
              {t('common.cancel')}
            </button>
          </div>
        </>
      )}

      {/* Strobe entry context menu — centré */}
      {strobeEntryMenu && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setStrobeEntryMenu(null)}>
          <div
            ref={strobeEntryMenuRef}
            className="bg-[#1a1a2e] border border-purple-700/50 rounded-xl shadow-2xl py-3 w-[360px] max-w-[95vw]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-1.5 text-[11px] text-purple-400 uppercase tracking-wider border-b border-gray-800">
              {strobeEntryMenu.entry.label || (
                <><span className="text-purple-300 font-mono">{strobeEntryMenu.entry.speed} Hz</span>
                {strobeEntryMenu.entry.endSpeed !== undefined && strobeEntryMenu.entry.endSpeed !== strobeEntryMenu.entry.speed && (
                  <span className="text-purple-400"> → {strobeEntryMenu.entry.endSpeed} Hz</span>
                )}</>
              )}
            </div>
            <div className="px-4 pt-3">
              <label className="text-[10px] text-gray-500 block mb-1">{t('quickshow.sectionName')}</label>
              <input type="text"
                defaultValue={strobeEntryMenu.entry.label || ''}
                placeholder={`${strobeEntryMenu.entry.speed} Hz${strobeEntryMenu.entry.endSpeed !== undefined && strobeEntryMenu.entry.endSpeed !== strobeEntryMenu.entry.speed ? ` → ${strobeEntryMenu.entry.endSpeed} Hz` : ''}`}
                id="__strobe_label"
                className="w-full px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200" />
            </div>
            <div className="grid grid-cols-2 gap-3 px-4 py-3">
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionStart')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(strobeEntryMenu.entry.time)} id="__strobe_start" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionEnd')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(strobeEntryMenu.entry.endTime)} id="__strobe_end" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
            </div>
            <div className="flex gap-2 px-4 pb-2">
              <button onClick={() => {
                const label = (document.getElementById('__strobe_label') as HTMLInputElement).value;
                handleRenameStrobeEntry(strobeEntryMenu.trackId, strobeEntryMenu.entry, label);
              }} className="flex-1 py-1.5 rounded bg-purple-600/20 text-purple-300 text-xs hover:bg-purple-600/30">{t('common.rename')}</button>
              <button onClick={() => handleModifyStrobeEntry(strobeEntryMenu.trackId, strobeEntryMenu.entry)} className="flex-1 py-1.5 rounded bg-gray-800 text-gray-300 text-xs hover:bg-gray-700">{t('common.edit')}</button>
            </div>
            <div className="flex gap-2 px-4 pb-2">
              <button onClick={() => {
                const st = readTimeInput('__strobe_start', strobeEntryMenu.entry.time);
                const en = readTimeInput('__strobe_end', strobeEntryMenu.entry.endTime);
                const dur = resolvedAnalysis?.duration || 9999;
                if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || st < 0 || en > dur) return;
                const idx = strobeTracks.find(t => t.id === strobeEntryMenu.trackId)?.entries.findIndex(e => e.id === strobeEntryMenu.entry.id) ?? -1;
                if (idx >= 0) { pushHistory(); setStrobeTracks(prev => prev.map(t => t.id === strobeEntryMenu.trackId ? { ...t, entries: t.entries.map((e,i) => i===idx ? { ...e, time: st, endTime: en } : e) } : t)); }
                setStrobeEntryMenu(null);
              }} className="flex-1 py-1.5 rounded bg-purple-600 text-white text-xs hover:bg-purple-500">{t('quickshow.apply')}</button>
              <button onClick={() => handleRemoveStrobeEntry(strobeEntryMenu.trackId, strobeEntryMenu.entry.id)} className="px-4 py-1.5 rounded bg-red-600/20 text-red-300 text-xs">{t('quickshow.deleteSection')}</button>
            </div>
            <button onClick={() => setStrobeEntryMenu(null)} className="w-full text-center py-1.5 text-[11px] text-gray-500 hover:text-gray-300">{t('common.close')}</button>
          </div>
        </div>
      )}

      {/* Dimmer track context menu — via +* Dimmer Track */}
      {dimmerInsertMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setDimmerInsertMenu(null)} />
          <div
            ref={dimmerInsertMenuRef}
            className="fixed z-50 bg-[#1a1a2e] border border-orange-700/50 rounded-lg shadow-xl py-1 min-w-[160px]"
            style={{ ...clampRect(dimmerInsertMenu.x, dimmerInsertMenu.y, 200, 120, window.innerWidth, window.innerHeight) }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3 py-1.5 text-[10px] text-orange-400 uppercase tracking-wider border-b border-gray-800">
              {t('quickshow.trackDimmer')}
            </div>
            <button
              onClick={() => handleInsertDimmerToTrack(dimmerInsertMenu.trackId, dimmerInsertMenu.time)}
              className="w-full text-left px-3 py-1.5 text-xs text-orange-300 hover:bg-orange-600/20 border-b border-gray-800"
            >
              {t('quickshow.addDimmerAt', { time: dimmerInsertMenu.time.toFixed(2) })}
            </button>
            <button
              onClick={() => { handleDeleteDimmerTrack(dimmerInsertMenu.trackId); setDimmerInsertMenu(null); }}
              className="w-full text-left px-3 py-1.5 text-xs text-red-400 hover:bg-gray-800"
            >
              {t('quickshow.deleteTrack')}
            </button>
            <button
              onClick={() => setDimmerInsertMenu(null)}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-800"
            >
              {t('common.cancel')}
            </button>
          </div>
        </>
      )}

      {/* Dimmer entry context menu — avec édition précise */}
      {dimmerEntryMenu && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setDimmerEntryMenu(null)}>
          <div
            ref={dimmerEntryMenuRef}
            className="bg-[#1a1a2e] border border-orange-700/50 rounded-xl shadow-2xl py-3 w-[360px] max-w-[95vw]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-1.5 text-[11px] text-orange-400 uppercase tracking-wider border-b border-gray-800">
              {dimmerEntryMenu.entry.label || (
                <><span className="text-orange-300 font-mono">{dimmerEntryMenu.entry.value}%</span>
                {dimmerEntryMenu.entry.endValue !== undefined && dimmerEntryMenu.entry.endValue !== dimmerEntryMenu.entry.value && (
                  <span className="text-orange-400"> → {dimmerEntryMenu.entry.endValue}%</span>
                )}</>
              )}
            </div>
            <div className="px-4 pt-3">
              <label className="text-[10px] text-gray-500 block mb-1">{t('quickshow.sectionName')}</label>
              <input type="text"
                defaultValue={dimmerEntryMenu.entry.label || ''}
                placeholder={`${dimmerEntryMenu.entry.value}%${dimmerEntryMenu.entry.endValue !== undefined && dimmerEntryMenu.entry.endValue !== dimmerEntryMenu.entry.value ? ` → ${dimmerEntryMenu.entry.endValue}%` : ''}`}
                id="__dimmer_label"
                className="w-full px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200" />
            </div>
            <div className="grid grid-cols-2 gap-3 px-4 py-3">
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionStart')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(dimmerEntryMenu.entry.time)} id="__dimmer_start" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionEnd')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(dimmerEntryMenu.entry.endTime)} id="__dimmer_end" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
            </div>
            <div className="flex gap-2 px-4 pb-2">
              <button onClick={() => {
                const label = (document.getElementById('__dimmer_label') as HTMLInputElement).value;
                handleRenameDimmerEntry(dimmerEntryMenu.trackId, dimmerEntryMenu.entry, label);
              }} className="flex-1 py-1.5 rounded bg-orange-600/20 text-orange-300 text-xs hover:bg-orange-600/30">{t('common.rename')}</button>
              <button onClick={() => handleModifyDimmerEntry(dimmerEntryMenu.trackId, dimmerEntryMenu.entry)} className="flex-1 py-1.5 rounded bg-gray-800 text-gray-300 text-xs hover:bg-gray-700">{t('common.edit')}</button>
            </div>
            <div className="flex gap-2 px-4 pb-2">
              <button onClick={() => {
                const st = readTimeInput('__dimmer_start', dimmerEntryMenu.entry.time);
                const en = readTimeInput('__dimmer_end', dimmerEntryMenu.entry.endTime);
                const dur = resolvedAnalysis?.duration || 9999;
                if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || st < 0 || en > dur) return;
                const idx = dimmerTracks.find(t => t.id === dimmerEntryMenu.trackId)?.entries.findIndex(e => e.id === dimmerEntryMenu.entry.id) ?? -1;
                if (idx >= 0) { pushHistory(); setDimmerTracks(prev => prev.map(t => t.id === dimmerEntryMenu.trackId ? { ...t, entries: t.entries.map((e,i) => i===idx ? { ...e, time: st, endTime: en } : e) } : t)); }
                setDimmerEntryMenu(null);
              }} className="flex-1 py-1.5 rounded bg-orange-600 text-white text-xs hover:bg-orange-500">{t('quickshow.apply')}</button>
              <button onClick={() => handleRemoveDimmerEntry(dimmerEntryMenu.trackId, dimmerEntryMenu.entry.id)} className="px-4 py-1.5 rounded bg-red-600/20 text-red-300 text-xs">{t('quickshow.deleteSection')}</button>
            </div>
            <button onClick={() => setDimmerEntryMenu(null)} className="w-full text-center py-1.5 text-[11px] text-gray-500 hover:text-gray-300">{t('common.close')}</button>
          </div>
        </div>
      )}

      {/* ── Chaser Track insert menu ── */}
      {chaserInsertMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setChaserInsertMenu(null)} />
          <div
            className="fixed z-50 bg-[#1a1a2e] border border-emerald-700/50 rounded-lg shadow-xl py-1 min-w-[240px] max-w-[320px] max-h-[70vh] overflow-y-auto"
            style={{ ...clampRect(chaserInsertMenu.x, chaserInsertMenu.y, 260, 420, window.innerWidth, window.innerHeight) }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3 py-1.5 text-[10px] text-emerald-400 uppercase tracking-wider border-b border-gray-800">
              {t('quickshow.trackChaser')}
            </div>
            <div className="px-3 pt-2 pb-1 text-[10px] text-emerald-300">
              {t('quickshow.addChaserAt', { time: chaserInsertMenu.time.toFixed(2) })}
            </div>
            {useShowStore.getState().chasers.length === 0 ? (
              <p className="px-3 py-3 text-[10px] text-gray-500">{t('quickshow.noChaserSaved')}</p>
            ) : (
              <div className="max-h-56 overflow-y-auto border-y border-gray-800/70">
                {useShowStore.getState().chasers.map((c) => (
                  <button
                    key={c.id}
                    title={c.name}
                    onClick={() => handleInsertChaserToTrack(chaserInsertMenu.trackId, chaserInsertMenu.time, c.id, c.name)}
                    className="w-full text-left px-3 py-1.5 text-xs text-emerald-200 hover:bg-emerald-600/20 truncate"
                  >
                    🔀 {c.name}
                  </button>
                ))}
              </div>
            )}
            <button
              onClick={() => { handleDeleteChaserTrack(chaserInsertMenu.trackId); setChaserInsertMenu(null); }}
              className="w-full text-left px-3 py-1.5 text-xs text-red-400 hover:bg-gray-800"
            >
              {t('quickshow.deleteTrack')}
            </button>
            <button
              onClick={() => setChaserInsertMenu(null)}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-800"
            >
              {t('common.cancel')}
            </button>
          </div>
        </>
      )}

      {/* Chaser entry context menu — centré */}
      {chaserEntryMenu && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setChaserEntryMenu(null)}>
          <div
            className="bg-[#1a1a2e] border border-emerald-700/50 rounded-xl shadow-2xl py-3 w-[360px] max-w-[95vw]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-1.5 text-[11px] text-emerald-400 uppercase tracking-wider border-b border-gray-800">
              {chaserEntryMenu.entry.label || chaserEntryMenu.entry.chaserName || t('quickshow.defaultChaser')} — {chaserEntryMenu.entry.time.toFixed(2)}s → {chaserEntryMenu.entry.endTime.toFixed(2)}s
            </div>
            <div className="px-4 pt-3">
              <label className="text-[10px] text-gray-500">{t('quickshow.sectionName')}</label>
              <input defaultValue={chaserEntryMenu.entry.label || chaserEntryMenu.entry.chaserName || ''} id="__chaser_label" placeholder={chaserEntryMenu.entry.chaserName || t('quickshow.defaultChaser')} className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200" />
            </div>
            <div className="flex gap-2 px-4 py-3">
              <button onClick={() => {
                const label = (document.getElementById('__chaser_label') as HTMLInputElement).value;
                handleRenameChaserEntry(chaserEntryMenu.trackId, chaserEntryMenu.entry, label);
              }} className="flex-1 py-1.5 rounded bg-emerald-600/20 text-emerald-300 text-xs hover:bg-emerald-600/30">{t('common.rename')}</button>
              <button onClick={() => handleModifyChaserEntry(chaserEntryMenu.trackId, chaserEntryMenu.entry)} className="flex-1 py-1.5 rounded bg-gray-800 text-gray-300 text-xs hover:bg-gray-700">{t('common.edit')}</button>
            </div>
            <div className="grid grid-cols-2 gap-3 px-4 py-0">
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionStart')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(chaserEntryMenu.entry.time)} id="__chaser_start" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionEnd')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(chaserEntryMenu.entry.endTime)} id="__chaser_end" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
            </div>
            <div className="flex gap-2 px-4 pb-2 pt-3">
              <button onClick={() => {
                const st = readTimeInput('__chaser_start', chaserEntryMenu.entry.time);
                const en = readTimeInput('__chaser_end', chaserEntryMenu.entry.endTime);
                const dur = resolvedAnalysis?.duration || 9999;
                if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || st < 0 || en > dur) return;
                const idx = chaserTracks.find(t => t.id === chaserEntryMenu.trackId)?.entries.findIndex(e => e.id === chaserEntryMenu.entry.id) ?? -1;
                if (idx >= 0) handleChaserEntryChange(chaserEntryMenu.trackId, idx, st, en);
                setChaserEntryMenu(null);
              }} className="flex-1 py-1.5 rounded bg-emerald-600 text-white text-xs hover:bg-emerald-500">{t('quickshow.apply')}</button>
              <button onClick={() => handleRemoveChaserEntry(chaserEntryMenu.trackId, chaserEntryMenu.entry.id)} className="px-4 py-1.5 rounded bg-red-600/20 text-red-300 text-xs">{t('quickshow.deleteSection')}</button>
            </div>
            <button onClick={() => setChaserEntryMenu(null)} className="w-full text-center py-1.5 text-[11px] text-gray-500 hover:text-gray-300">{t('common.close')}</button>
          </div>
        </div>
      )}

      {/* ── Color Track Target Modal ── */}
      {colorTrackModal && (
        <>
          <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ pointerEvents: 'none' }}>
            <div className="bg-[#1a1a2e] border border-gray-700 rounded-xl shadow-2xl p-5 w-[420px] max-w-[95vw] max-h-[80vh] overflow-auto" style={{ pointerEvents: 'auto' }}>
              <div className="flex items-center justify-between mb-4">
                <span className="text-sm font-semibold text-gray-200">{colorEditTarget ? t('quickshow.editColorSection') : t('quickshow.newColorTrack')}</span>
                <button onClick={() => { setColorTrackModal(false); setColorEditTarget(null); }} className="text-gray-500 hover:text-white">✕</button>
              </div>

              {!colorEditTarget && (<>
              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.trackName')}</label>
              <input
                autoFocus
                value={colorTrackName}
                onChange={e => setColorTrackName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && colorTrackName.trim()) handleAddColorTrack();
                  if (e.key === 'Escape') setColorTrackModal(false);
                }}
                placeholder={t('quickshow.trackNameColorPh')}
                className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none mb-4"
              />

              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.applyColorTo')}</label>
              <div className="grid grid-cols-3 gap-2 mb-3">
                {([
                  { type: 'all' as const, label: t('quickshow.targetAll'), icon: '🌐' },
                  { type: 'group' as const, label: t('quickshow.targetGroup'), icon: '📁' },
                  { type: 'fixture' as const, label: t('quickshow.targetSingle'), icon: '💡' },
                ]).map(opt => (
                  <button key={opt.type}
                    onClick={() => {
                      setColorTargetType(opt.type);
                      if (opt.type !== 'group') setColorTargetGroupId('');
                      if (opt.type !== 'fixture') setColorTargetFixtureIds([]);
                    }}
                    className={`px-3 py-2.5 rounded-lg text-xs font-medium border transition-all ${
                      colorTargetType === opt.type
                        ? 'bg-pink-600/20 border-pink-500/50 text-pink-300'
                        : 'bg-gray-800/40 border-gray-700/40 text-gray-400 hover:border-gray-600'
                    }`}
                  >
                    <div className="text-lg mb-0.5">{opt.icon}</div>
                    {opt.label}
                  </button>
                ))}
              </div>

              {colorTargetType === 'group' && (
                <div className="mb-3">
                  <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.selectGroup')}</label>
                  <select
                    value={colorTargetGroupId}
                    onChange={e => setColorTargetGroupId(e.target.value)}
                    className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none"
                  >
                    <option value="">{t('quickshow.chooseGroup')}</option>
                    {fixtureGroups.map(g => (
                      <option key={g.id} value={g.id}>{t('quickshow.groupOption', { name: g.name, count: g.fixtureIds.length })}</option>
                    ))}
                  </select>
                </div>
              )}

              {colorTargetType === 'fixture' && (
                <div className="mb-3">
                  <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.selectFixture')}</label>
                  <select
                    value={colorTargetFixtureIds[0] || ''}
                    onChange={e => setColorTargetFixtureIds(e.target.value ? [e.target.value] : [])}
                    className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none"
                  >
                    <option value="">{t('quickshow.chooseFixture')}</option>
                    {patchedFixtures.filter(f => f.enabled !== false).map(f => (
                      <option key={f.id} value={f.id}>{f.name} ({f.universeId} ch.{f.startAddress})</option>
                    ))}
                  </select>
                </div>
              )}
              </>)}

              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.colorStartLabel')}</label>
              <div className="flex gap-1 flex-wrap mb-2">
                {COLOR_PALETTE.map(c => (
                  <button key={'s'+c} onClick={() => setColorTrackStartColor(c)}
                    className={`w-6 h-6 rounded border transition-all ${colorTrackStartColor === c ? 'border-white scale-110' : 'border-gray-600 hover:border-gray-400'}`}
                    style={{ backgroundColor: c }} title={c} />
                ))}
              </div>
              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.colorEndLabel')}</label>
              <div className="flex gap-1 flex-wrap mb-2">
                {COLOR_PALETTE.map(c => (
                  <button key={'e'+c} onClick={() => setColorTrackEndColor(c)}
                    className={`w-6 h-6 rounded border transition-all ${colorTrackEndColor === c ? 'border-white scale-110' : 'border-gray-600 hover:border-gray-400'}`}
                    style={{ backgroundColor: c }} title={c} />
                ))}
              </div>
              <div className="flex items-center gap-2 mb-4">
                <div className="flex-1 h-4 rounded"
                  style={{ background: `linear-gradient(to right, ${colorTrackStartColor}, ${colorTrackEndColor})` }} />
                <span className="text-[9px] text-gray-500">{t('quickshow.gradientPreview', { start: colorTrackStartColor, end: colorTrackEndColor })}</span>
              </div>

              <div className="flex justify-end gap-2">
                <button onClick={() => { setColorTrackModal(false); setColorEditTarget(null); }}
                  className="px-4 py-1.5 rounded-lg text-xs text-gray-400 border border-gray-700 hover:bg-gray-800">
                  {t('common.cancel')}
                </button>
                <button
                  onClick={handleAddColorTrack}
                  disabled={!colorEditTarget && !colorTrackName.trim()}
                  className="px-4 py-1.5 rounded-lg text-xs font-medium bg-pink-600 text-white hover:bg-pink-500 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {colorEditTarget ? t('quickshow.apply') : t('quickshow.addTrack')}
                </button>
              </div>
            </div>
          </div>
          <div className="fixed inset-0 z-40 bg-black/50" onClick={() => { setColorTrackModal(false); setColorEditTarget(null); }} />
        </>
      )}

      {/* ── Strobe Track Target Modal ── */}
      {strobeTrackModal && (
        <>
          <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ pointerEvents: 'none' }}>
            <div className="bg-[#1a1a2e] border border-gray-700 rounded-xl shadow-2xl p-5 w-[420px] max-w-[95vw] max-h-[80vh] overflow-auto" style={{ pointerEvents: 'auto' }}>
              <div className="flex items-center justify-between mb-4">
                <span className="text-sm font-semibold text-gray-200">{strobeEditTarget ? t('quickshow.editStrobeSection') : t('quickshow.newStrobeTrack')}</span>
                <button onClick={() => { setStrobeTrackModal(false); setStrobeEditTarget(null); }} className="text-gray-500 hover:text-white">✕</button>
              </div>

              {!strobeEditTarget && (<>
              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.trackName')}</label>
              <input
                autoFocus
                value={strobeTrackName}
                onChange={e => setStrobeTrackName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && strobeTrackName.trim()) handleAddStrobeTrack();
                  if (e.key === 'Escape') setStrobeTrackModal(false);
                }}
                placeholder={t('quickshow.trackNameStrobePh')}
                className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none mb-4"
              />

              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.applyStrobeTo')}</label>
              <div className="grid grid-cols-3 gap-2 mb-3">
                {([
                  { type: 'all' as const, label: t('quickshow.targetAll'), icon: '🌐' },
                  { type: 'group' as const, label: t('quickshow.targetGroup'), icon: '📁' },
                  { type: 'fixture' as const, label: t('quickshow.targetSingle'), icon: '💡' },
                ]).map(opt => (
                  <button key={opt.type}
                    onClick={() => {
                      setStrobeTargetType(opt.type);
                      if (opt.type !== 'group') setStrobeTargetGroupId('');
                      if (opt.type !== 'fixture') setStrobeTargetFixtureIds([]);
                    }}
                    className={`px-3 py-2.5 rounded-lg text-xs font-medium border transition-all ${
                      strobeTargetType === opt.type
                        ? 'bg-purple-600/20 border-purple-500/50 text-purple-300'
                        : 'bg-gray-800/40 border-gray-700/40 text-gray-400 hover:border-gray-600'
                    }`}
                  >
                    <div className="text-lg mb-0.5">{opt.icon}</div>
                    {opt.label}
                  </button>
                ))}
              </div>

              {strobeTargetType === 'group' && (
                <div className="mb-3">
                  <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.selectGroup')}</label>
                  <select
                    value={strobeTargetGroupId}
                    onChange={e => setStrobeTargetGroupId(e.target.value)}
                    className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none"
                  >
                    <option value="">{t('quickshow.chooseGroup')}</option>
                    {fixtureGroups.map(g => (
                      <option key={g.id} value={g.id}>{t('quickshow.groupOption', { name: g.name, count: g.fixtureIds.length })}</option>
                    ))}
                  </select>
                </div>
              )}

              {strobeTargetType === 'fixture' && (
                <div className="mb-3">
                  <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.selectFixture')}</label>
                  <select
                    value={strobeTargetFixtureIds[0] || ''}
                    onChange={e => setStrobeTargetFixtureIds(e.target.value ? [e.target.value] : [])}
                    className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none"
                  >
                    <option value="">{t('quickshow.chooseFixture')}</option>
                    {patchedFixtures.filter(f => f.enabled !== false).map(f => (
                      <option key={f.id} value={f.id}>{f.name} ({f.universeId} ch.{f.startAddress})</option>
                    ))}
                  </select>
                </div>
              )}
              </>)}

              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.strobeFreqStart')}</label>
              <input type="number" min={1} max={25} value={strobeTrackSpeed}
                onChange={e => setStrobeTrackSpeed(Math.max(1, Math.min(25, Number(e.target.value) || 10)))}
                className="w-24 mb-2 bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none" />
              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.strobeFreqEnd')}</label>
              <input type="number" min={1} max={25} value={strobeTrackEndSpeed}
                onChange={e => setStrobeTrackEndSpeed(Math.max(1, Math.min(25, Number(e.target.value) || 10)))}
                className="w-24 mb-2 bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none" />
              <div className="flex items-center gap-2 mb-4 text-[10px] text-gray-500">
                <span>{t('quickshow.strobeStartVal', { value: strobeTrackSpeed })}</span>
                <span>→</span>
                <span>{t('quickshow.strobeEndVal', { value: strobeTrackEndSpeed })}</span>
                <span className="text-gray-400">{t('quickshow.accumulated10s')}</span>
              </div>

              <div className="flex justify-end gap-2">
                <button onClick={() => { setStrobeTrackModal(false); setStrobeEditTarget(null); }}
                  className="px-4 py-1.5 rounded-lg text-xs text-gray-400 border border-gray-700 hover:bg-gray-800">
                  {t('common.cancel')}
                </button>
                <button
                  onClick={handleAddStrobeTrack}
                  disabled={!strobeEditTarget && !strobeTrackName.trim()}
                  className="px-4 py-1.5 rounded-lg text-xs font-medium bg-purple-600 text-white hover:bg-purple-500 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {strobeEditTarget ? t('quickshow.apply') : t('quickshow.addTrack')}
                </button>
              </div>
            </div>
          </div>
          <div className="fixed inset-0 z-40 bg-black/50" onClick={() => { setStrobeTrackModal(false); setStrobeEditTarget(null); }} />
        </>
      )}

      {/* Dimmer Track Modal */}
      {dimmerTrackModal && (
        <>
          <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ pointerEvents: 'none' }}>
            <div className="bg-[#1a1a2e] border border-gray-700 rounded-xl shadow-2xl p-5 w-[420px] max-w-[95vw] max-h-[80vh] overflow-auto" style={{ pointerEvents: 'auto' }}>
              <div className="flex items-center justify-between mb-4">
                <span className="text-sm font-semibold text-gray-200">{dimmerEditTarget ? t('quickshow.editDimmerSection') : t('quickshow.newDimmerTrack')}</span>
                <button onClick={() => { setDimmerTrackModal(false); setDimmerEditTarget(null); }} className="text-gray-500 hover:text-white">✕</button>
              </div>

              {!dimmerEditTarget && (<>
              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.trackName')}</label>
              <input
                autoFocus
                value={dimmerTrackName}
                onChange={e => setDimmerTrackName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && dimmerTrackName.trim()) handleAddDimmerTrackFromModal();
                  if (e.key === 'Escape') setDimmerTrackModal(false);
                }}
                placeholder={t('quickshow.trackNameDimmerPh')}
                className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none mb-4"
              />

              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.applyDimmerTo')}</label>
              <div className="grid grid-cols-3 gap-2 mb-3">
                {([
                  { type: 'all' as const, label: t('quickshow.targetAll'), icon: '🌐' },
                  { type: 'group' as const, label: t('quickshow.targetGroup'), icon: '📁' },
                  { type: 'fixture' as const, label: t('quickshow.targetSingle'), icon: '💡' },
                ]).map(opt => (
                  <button key={opt.type}
                    onClick={() => {
                      setDimmerTargetType(opt.type);
                      if (opt.type !== 'group') setDimmerTargetGroupId('');
                      if (opt.type !== 'fixture') setDimmerTargetFixtureIds([]);
                    }}
                    className={`px-3 py-2.5 rounded-lg text-xs font-medium border transition-all ${
                      dimmerTargetType === opt.type
                        ? 'bg-orange-600/20 border-orange-500/50 text-orange-300'
                        : 'bg-gray-800/40 border-gray-700/40 text-gray-400 hover:border-gray-600'
                    }`}
                  >
                    <div className="text-lg mb-0.5">{opt.icon}</div>
                    {opt.label}
                  </button>
                ))}
              </div>

              {dimmerTargetType === 'group' && (
                <div className="mb-3">
                  <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.selectGroup')}</label>
                  <select
                    value={dimmerTargetGroupId}
                    onChange={e => setDimmerTargetGroupId(e.target.value)}
                    className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none"
                  >
                    <option value="">{t('quickshow.chooseGroup')}</option>
                    {fixtureGroups.map(g => (
                      <option key={g.id} value={g.id}>{t('quickshow.groupOption', { name: g.name, count: g.fixtureIds.length })}</option>
                    ))}
                  </select>
                </div>
              )}

              {dimmerTargetType === 'fixture' && (
                <div className="mb-3">
                  <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.selectFixture')}</label>
                  <select
                    value={dimmerTargetFixtureIds[0] || ''}
                    onChange={e => setDimmerTargetFixtureIds(e.target.value ? [e.target.value] : [])}
                    className="w-full bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none"
                  >
                    <option value="">{t('quickshow.chooseFixture')}</option>
                    {patchedFixtures.filter(f => f.enabled !== false).map(f => (
                      <option key={f.id} value={f.id}>{f.name} ({f.universeId} ch.{f.startAddress})</option>
                    ))}
                  </select>
                </div>
              )}
              </>)}

              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.dimmerValueStart')}</label>
              <input type="number" min={0} max={100} value={dimmerTrackValue}
                onChange={e => {
                  // Champ vide → 0 (pas 100 : l'ancien `Number(...) || 100`
                  // rendait le 0 impossible à saisir).
                  if (e.target.value.trim() === '') { setDimmerTrackValue(0); return; }
                  const v = Number(e.target.value);
                  if (!Number.isNaN(v)) setDimmerTrackValue(Math.max(0, Math.min(100, v)));
                }}
                className="w-24 mb-2 bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none" />
              <label className="block text-[10px] text-gray-400 mb-1">{t('quickshow.dimmerValueEnd')}</label>
              <input type="number" min={0} max={100} value={dimmerTrackEndValue}
                onChange={e => {
                  if (e.target.value.trim() === '') { setDimmerTrackEndValue(0); return; }
                  const v = Number(e.target.value);
                  if (!Number.isNaN(v)) setDimmerTrackEndValue(Math.max(0, Math.min(100, v)));
                }}
                className="w-24 mb-2 bg-gray-800/80 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 outline-none" />
              <div className="flex items-center gap-2 mb-4 text-[10px] text-gray-500">
                <span>{t('quickshow.dimmerStartVal', { value: dimmerTrackValue })}</span>
                <span>→</span>
                <span>{t('quickshow.dimmerEndVal', { value: dimmerTrackEndValue })}</span>
                <span className="text-gray-400">{t('quickshow.fade10s')}</span>
              </div>

              <div className="flex justify-end gap-2">
                <button onClick={() => { setDimmerTrackModal(false); setDimmerEditTarget(null); }}
                  className="px-4 py-1.5 rounded-lg text-xs text-gray-400 border border-gray-700 hover:bg-gray-800">
                  {t('common.cancel')}
                </button>
                <button
                  onClick={handleAddDimmerTrackFromModal}
                  disabled={!dimmerEditTarget && !dimmerTrackName.trim()}
                  className="px-4 py-1.5 rounded-lg text-xs font-medium bg-orange-600 text-white hover:bg-orange-500 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {dimmerEditTarget ? t('quickshow.apply') : t('quickshow.addTrack')}
                </button>
              </div>
            </div>
          </div>
          <div className="fixed inset-0 z-40 bg-black/50" onClick={() => { setDimmerTrackModal(false); setDimmerEditTarget(null); }} />
        </>
      )}

      {chaserPickModal && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setChaserPickModal(null)} />
          <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ pointerEvents: 'none' }}>
            <div className="bg-[#1a1a2e] border border-emerald-700/50 rounded-xl shadow-2xl p-5 w-[420px] max-w-[95vw] max-h-[80vh] overflow-auto" style={{ pointerEvents: 'auto' }}>
              <div className="flex items-center justify-between mb-3">
                <span className="text-sm font-semibold text-gray-200">{chaserPickModal.entryId ? t('quickshow.editChaserSection') : t('quickshow.selectChaser')}</span>
                <button onClick={() => setChaserPickModal(null)} className="text-gray-500 hover:text-white">✕</button>
              </div>

              <p className="text-[10px] text-gray-500 leading-relaxed mb-4">
                {t('quickshow.chaserHint')}
              </p>

              {entityChaserList.length === 0 ? (
                <div className="text-[11px] text-gray-600 py-6 text-center border border-dashed border-gray-800 rounded-lg">
                  {t('quickshow.noChaserSaved')}<br />
                  <span className="text-gray-500">{t('quickshow.createChaserHint')}</span>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {entityChaserList.map((c) => (
                    <button
                      key={c.id}
                      onClick={() => handlePickChaserForTrack(chaserPickModal.trackId, c.id, c.name, chaserPickModal.entryId)}
                      className="w-full text-left px-3 py-2 rounded-lg bg-gray-800/40 border border-gray-700/40 hover:border-emerald-500/50 hover:bg-emerald-500/10 text-xs text-gray-300 flex items-center gap-2 transition-all"
                    >
                      <span className="text-emerald-400">🎬</span>
                      {c.name}
                    </button>
                  ))}
                </div>
              )}

              <div className="flex justify-end mt-4">
                <button onClick={() => setChaserPickModal(null)}
                  className="px-4 py-1.5 rounded-lg text-xs text-gray-400 border border-gray-700 hover:bg-gray-800">
                  {t('common.close')}
                </button>
              </div>
            </div>
          </div>
        </>
      )}
      {showPickModal && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setShowPickModal(null)} />
          <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ pointerEvents: 'none' }}>
            <div className="bg-[#1a1a2e] border border-amber-700/50 rounded-xl shadow-2xl p-5 w-[420px] max-w-[95vw] max-h-[80vh] overflow-auto" style={{ pointerEvents: 'auto' }}>
              <div className="flex items-center justify-between mb-3">
                <span className="text-sm font-semibold text-gray-200">{showPickModal.entryId ? t('quickshow.editShowSection') : t('quickshow.selectShow')}</span>
                <button onClick={() => setShowPickModal(null)} className="text-gray-500 hover:text-white">✕</button>
              </div>
              <p className="text-[10px] text-gray-500 leading-relaxed mb-4">
                {t('quickshow.showHint')}
              </p>
              {useShowStore.getState().shows.length === 0 ? (
                <div className="text-[11px] text-gray-600 py-6 text-center border border-dashed border-gray-800 rounded-lg">
                  {t('quickshow.noShowSaved')}<br />
                  <span className="text-gray-500">{t('quickshow.createShowHint')}</span>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {useShowStore.getState().shows.map((s) => (
                    <button
                      key={s.id}
                      onClick={() => handlePickShowForTrack(showPickModal.trackId, s.id, s.name, showPickModal.entryId)}
                      className="w-full text-left px-3 py-2 rounded-lg bg-gray-800/40 border border-gray-700/40 hover:border-amber-500/50 hover:bg-amber-500/10 text-xs text-gray-300 flex items-center gap-2 transition-all"
                    >
                      <span className="text-amber-400">🎬</span>
                      {s.name}
                    </button>
                  ))}
                </div>
              )}
              <div className="flex justify-end mt-4">
                <button onClick={() => setShowPickModal(null)} className="px-4 py-1.5 rounded-lg text-xs text-gray-400 border border-gray-700 hover:bg-gray-800">{t('common.close')}</button>
              </div>
            </div>
          </div>
        </>
      )}
      {showInsertMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setShowInsertMenu(null)} />
          <div className="fixed z-50 bg-[#1a1a2e] border border-amber-700/50 rounded-lg shadow-xl py-1 min-w-[240px] max-w-[320px] max-h-[70vh] overflow-y-auto"
            style={{ ...clampRect(showInsertMenu.x, showInsertMenu.y, 260, 420, window.innerWidth, window.innerHeight) }}
            onClick={(e) => e.stopPropagation()}>
            <div className="px-3 py-1.5 text-[10px] text-amber-400 uppercase tracking-wider border-b border-gray-800">{t('quickshow.trackShow')}</div>
            <div className="px-3 pt-2 pb-1 text-[10px] text-amber-300">{t('quickshow.addShowAt', { time: showInsertMenu.time.toFixed(2) })}</div>
            {useShowStore.getState().shows.length === 0 ? (
              <p className="px-3 py-3 text-[10px] text-gray-500">{t('quickshow.noShowSaved')}</p>
            ) : (
              <div className="max-h-56 overflow-y-auto border-y border-gray-800/70">
                {useShowStore.getState().shows.map((s) => (
                  <button key={s.id} title={s.name} onClick={() => handleInsertShowToTrack(showInsertMenu.trackId, showInsertMenu.time, s.id, s.name)}
                    className="w-full text-left px-3 py-1.5 text-xs text-amber-200 hover:bg-amber-600/20 truncate">
                    🎬 {s.name}
                  </button>
                ))}
              </div>
            )}
            <button onClick={() => { handleDeleteShowTrack(showInsertMenu.trackId); setShowInsertMenu(null); }} className="w-full text-left px-3 py-1.5 text-xs text-red-400 hover:bg-gray-800">{t('quickshow.deleteTrack')}</button>
            <button onClick={() => setShowInsertMenu(null)} className="w-full text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-800">{t('common.cancel')}</button>
          </div>
        </>
      )}
      {showEntryMenu && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setShowEntryMenu(null)}>
          <div className="bg-[#1a1a2e] border border-amber-700/50 rounded-xl shadow-2xl py-3 w-[360px] max-w-[95vw]" onClick={(e) => e.stopPropagation()}>
            <div className="px-4 py-1.5 text-[11px] text-amber-400 uppercase tracking-wider border-b border-gray-800">{showEntryMenu.entry.label || showEntryMenu.entry.showName || t('quickshow.defaultShow')} — {showEntryMenu.entry.time.toFixed(2)}s → {showEntryMenu.entry.endTime.toFixed(2)}s</div>
            <div className="px-4 pt-3">
              <label className="text-[10px] text-gray-500">{t('quickshow.sectionName')}</label>
              <input defaultValue={showEntryMenu.entry.label || showEntryMenu.entry.showName || ''} id="__show_label" placeholder={showEntryMenu.entry.showName || t('quickshow.defaultShow')} className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200" />
            </div>
            <div className="flex gap-2 px-4 py-3">
              <button onClick={() => {
                const label = (document.getElementById('__show_label') as HTMLInputElement).value;
                handleRenameShowEntry(showEntryMenu.trackId, showEntryMenu.entry, label);
              }} className="flex-1 py-1.5 rounded bg-amber-600/20 text-amber-300 text-xs hover:bg-amber-600/30">{t('common.rename')}</button>
              <button onClick={() => handleModifyShowEntry(showEntryMenu.trackId, showEntryMenu.entry)} className="flex-1 py-1.5 rounded bg-gray-800 text-gray-300 text-xs hover:bg-gray-700">{t('common.edit')}</button>
            </div>
            <div className="grid grid-cols-2 gap-3 px-4 py-0">
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionStart')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(showEntryMenu.entry.time)} id="__show_start" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionEnd')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(showEntryMenu.entry.endTime)} id="__show_end" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
            </div>
            <div className="flex gap-2 px-4 pb-2">
              <button onClick={() => {
                const st = readTimeInput('__show_start', showEntryMenu.entry.time);
                const en = readTimeInput('__show_end', showEntryMenu.entry.endTime);
                const dur = resolvedAnalysis?.duration || 9999;
                if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || st < 0 || en > dur) return;
                const idx = showTracks.find(t => t.id === showEntryMenu.trackId)?.entries.findIndex(e => e.id === showEntryMenu.entry.id) ?? -1;
                if (idx >= 0) handleShowEntryChange(showEntryMenu.trackId, idx, st, en);
                setShowEntryMenu(null);
              }} className="flex-1 py-1.5 rounded bg-amber-600 text-white text-xs hover:bg-amber-500">{t('quickshow.apply')}</button>
              <button onClick={() => handleRemoveShowEntry(showEntryMenu.trackId, showEntryMenu.entry.id)} className="px-4 py-1.5 rounded bg-red-600/20 text-red-300 text-xs">{t('quickshow.deleteSection')}</button>
            </div>
            <button onClick={() => setShowEntryMenu(null)} className="w-full text-center py-1.5 text-[11px] text-gray-500 hover:text-gray-300">{t('common.close')}</button>
          </div>
        </div>
      )}
      {scenePickModal && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setScenePickModal(null)} />
          <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ pointerEvents: 'none' }}>
            <div className="bg-[#1a1a2e] border border-cyan-700/50 rounded-xl shadow-2xl p-5 w-[420px] max-w-[95vw] max-h-[80vh] overflow-auto" style={{ pointerEvents: 'auto' }}>
              <div className="flex items-center justify-between mb-3">
                <span className="text-sm font-semibold text-gray-200">{scenePickModal.entryId ? t('quickshow.editSceneSection') : t('quickshow.selectScene')}</span>
                <button onClick={() => setScenePickModal(null)} className="text-gray-500 hover:text-white">✕</button>
              </div>

              <p className="text-[10px] text-gray-500 leading-relaxed mb-4">
                {t('quickshow.sceneHint')}
              </p>

              {entitySceneList.length === 0 ? (
                <div className="text-[11px] text-gray-600 py-6 text-center border border-dashed border-gray-800 rounded-lg">
                  {t('quickshow.noSceneSaved')}<br />
                  <span className="text-gray-500">{t('quickshow.createSceneHint')}</span>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {entitySceneList.map((sc) => (
                    <button
                      key={sc.id}
                      onClick={() => handlePickSceneForTrack(scenePickModal.trackId, sc.id, sc.name, scenePickModal.entryId)}
                      className="w-full text-left px-3 py-2 rounded-lg bg-gray-800/40 border border-gray-700/40 hover:border-cyan-500/50 hover:bg-cyan-500/10 text-xs text-gray-300 flex items-center gap-2 transition-all"
                    >
                      <span className="text-cyan-400">🎭</span>
                      {sc.name}
                    </button>
                  ))}
                </div>
              )}

              <div className="flex justify-end mt-4">
                <button onClick={() => setScenePickModal(null)}
                  className="px-4 py-1.5 rounded-lg text-xs text-gray-400 border border-gray-700 hover:bg-gray-800">
                  {t('common.close')}
                </button>
              </div>
            </div>
          </div>
        </>
      )}
      {sceneInsertMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setSceneInsertMenu(null)} />
          <div
            className="fixed z-50 bg-[#1a1a2e] border border-cyan-700/50 rounded-lg shadow-xl py-1 min-w-[240px] max-w-[320px] max-h-[70vh] overflow-y-auto"
            style={{ ...clampRect(sceneInsertMenu.x, sceneInsertMenu.y, 260, 420, window.innerWidth, window.innerHeight) }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3 py-1.5 text-[10px] text-cyan-400 uppercase tracking-wider border-b border-gray-800">
              {t('quickshow.trackScenes')}
            </div>
            <div className="px-3 pt-2 pb-1 text-[10px] text-cyan-300">
              {t('quickshow.addSceneAt', { time: sceneInsertMenu.time.toFixed(2) })}
            </div>
            {entitySceneList.length === 0 ? (
              <p className="px-3 py-3 text-[10px] text-gray-500">{t('quickshow.noSceneSaved')}</p>
            ) : (
              <div className="max-h-56 overflow-y-auto border-y border-gray-800/70">
                {entitySceneList.map((sc) => (
                  <button
                    key={sc.id}
                    title={sc.name}
                    onClick={() => handleInsertSceneToTrack(sceneInsertMenu.trackId, sceneInsertMenu.time, sc.id, sc.name)}
                    className="w-full text-left px-3 py-1.5 text-xs text-cyan-200 hover:bg-cyan-600/20 truncate"
                  >
                    🎭 {sc.name}
                  </button>
                ))}
              </div>
            )}
            <button
              onClick={() => { handleDeleteSceneTrack(sceneInsertMenu.trackId); setSceneInsertMenu(null); }}
              className="w-full text-left px-3 py-1.5 text-xs text-red-400 hover:bg-gray-800"
            >
              {t('quickshow.deleteTrack')}
            </button>
            <button
              onClick={() => setSceneInsertMenu(null)}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-800"
            >
              {t('common.cancel')}
            </button>
          </div>
        </>
      )}
      {sceneEntryMenu && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setSceneEntryMenu(null)}>
          <div
            className="bg-[#1a1a2e] border border-cyan-700/50 rounded-xl shadow-2xl py-3 w-[360px] max-w-[95vw]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-1.5 text-[11px] text-cyan-400 uppercase tracking-wider border-b border-gray-800">
              {sceneEntryMenu.entry.label || sceneEntryMenu.entry.sceneName || t('quickshow.defaultScene')} — {sceneEntryMenu.entry.time.toFixed(2)}s → {sceneEntryMenu.entry.endTime.toFixed(2)}s
            </div>
            <div className="px-4 pt-3">
              <label className="text-[10px] text-gray-500">{t('quickshow.sectionName')}</label>
              <input defaultValue={sceneEntryMenu.entry.label || sceneEntryMenu.entry.sceneName || ''} id="__scene_label" placeholder={sceneEntryMenu.entry.sceneName || t('quickshow.defaultScene')} className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200" />
            </div>
            <div className="flex gap-2 px-4 py-3">
              <button onClick={() => {
                const label = (document.getElementById('__scene_label') as HTMLInputElement).value;
                handleRenameSceneEntry(sceneEntryMenu.trackId, sceneEntryMenu.entry, label);
              }} className="flex-1 py-1.5 rounded bg-cyan-600/20 text-cyan-300 text-xs hover:bg-cyan-600/30">{t('common.rename')}</button>
              <button onClick={() => handleModifySceneEntry(sceneEntryMenu.trackId, sceneEntryMenu.entry)} className="flex-1 py-1.5 rounded bg-gray-800 text-gray-300 text-xs hover:bg-gray-700">{t('common.edit')}</button>
            </div>
            <div className="grid grid-cols-2 gap-3 px-4 py-0">
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionStart')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(sceneEntryMenu.entry.time)} id="__scene_start" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionEnd')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(sceneEntryMenu.entry.endTime)} id="__scene_end" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
            </div>
            <div className="flex gap-2 px-4 pb-2 pt-3">
              <button onClick={() => {
                const st = readTimeInput('__scene_start', sceneEntryMenu.entry.time);
                const en = readTimeInput('__scene_end', sceneEntryMenu.entry.endTime);
                const dur = resolvedAnalysis?.duration || 9999;
                if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || st < 0 || en > dur) return;
                const idx = sceneTracks.find(t => t.id === sceneEntryMenu.trackId)?.entries.findIndex(e => e.id === sceneEntryMenu.entry.id) ?? -1;
                if (idx >= 0) handleSceneEntryChange(sceneEntryMenu.trackId, idx, st, en);
                setSceneEntryMenu(null);
              }} className="flex-1 py-1.5 rounded bg-cyan-600 text-white text-xs hover:bg-cyan-500">{t('quickshow.apply')}</button>
              <button onClick={() => handleRemoveSceneEntry(sceneEntryMenu.trackId, sceneEntryMenu.entry.id)} className="px-4 py-1.5 rounded bg-red-600/20 text-red-300 text-xs">{t('quickshow.deleteSection')}</button>
            </div>
            <button onClick={() => setSceneEntryMenu(null)} className="w-full text-center py-1.5 text-[11px] text-gray-500 hover:text-gray-300">{t('common.close')}</button>
          </div>
        </div>
      )}
      {matrixPickModal && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setMatrixPickModal(null)} />
          <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ pointerEvents: 'none' }}>
            <div className="bg-[#1a1a2e] border border-pink-700/50 rounded-xl shadow-2xl p-5 w-[420px] max-w-[95vw] max-h-[80vh] overflow-auto" style={{ pointerEvents: 'auto' }}>
              <div className="flex items-center justify-between mb-3">
                <span className="text-sm font-semibold text-gray-200">{matrixPickModal.entryId ? t('quickshow.editMatrixSection') : t('quickshow.selectMatrix')}</span>
                <button onClick={() => setMatrixPickModal(null)} className="text-gray-500 hover:text-white">✕</button>
              </div>

              <p className="text-[10px] text-gray-500 leading-relaxed mb-4">
                {t('quickshow.matrixHint')}
              </p>

              {entityMatrixList.length === 0 ? (
                <div className="text-[11px] text-gray-600 py-6 text-center border border-dashed border-gray-800 rounded-lg">
                  {t('quickshow.noMatrixSaved')}<br />
                  <span className="text-gray-500">{t('quickshow.createMatrixHint')}</span>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {entityMatrixList.map((mx) => {
                    const grp = fixtureGroups.find(g => g.id === mx.groupId);
                    const n = grp ? grp.fixtureIds.length : 0;
                    return (
                      <button
                        key={mx.id}
                        onClick={() => handlePickMatrixForTrack(matrixPickModal.trackId, mx.id, mx.name, matrixPickModal.entryId)}
                        className="w-full text-left px-3 py-2 rounded-lg bg-gray-800/40 border border-gray-700/40 hover:border-pink-500/50 hover:bg-pink-500/10 text-xs text-gray-300 flex items-center gap-2 transition-all"
                      >
                        <span className="text-pink-400">🔳</span>
                        <span className="flex-1">{mx.name}</span>
                        <span className="text-[9px] text-gray-500">{grp ? grp.name : t('quickshow.unknownGroup')} · {t('quickshow.matrixGroupCount', { count: n })}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex justify-end mt-4">
                <button onClick={() => setMatrixPickModal(null)}
                  className="px-4 py-1.5 rounded-lg text-xs text-gray-400 border border-gray-700 hover:bg-gray-800">
                  {t('common.close')}
                </button>
              </div>
            </div>
          </div>
        </>
      )}
      {matrixInsertMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setMatrixInsertMenu(null)} />
          <div
            className="fixed z-50 bg-[#1a1a2e] border border-pink-700/50 rounded-lg shadow-xl py-1 min-w-[180px]"
            style={{ ...clampRect(matrixInsertMenu.x, matrixInsertMenu.y, 220, 140, window.innerWidth, window.innerHeight) }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3 py-1.5 text-[10px] text-pink-400 uppercase tracking-wider border-b border-gray-800">
              {t('quickshow.matrixTrackAt', { time: matrixInsertMenu.time.toFixed(2) })}
            </div>
            <button
              onClick={() => { const tid = matrixInsertMenu.trackId, at = matrixInsertMenu.time; setMatrixInsertMenu(null); setMatrixPickModal({ trackId: tid, atTime: at }); }}
              className="w-full text-left px-3 py-1.5 text-xs text-pink-300 hover:bg-gray-800"
            >
              {t('quickshow.importMatrixHere')}
            </button>
            <button
              onClick={() => { handleDeleteMatrixTrack(matrixInsertMenu.trackId); setMatrixInsertMenu(null); }}
              className="w-full text-left px-3 py-1.5 text-xs text-red-400 hover:bg-gray-800"
            >
              {t('quickshow.deleteTrack')}
            </button>
            <button
              onClick={() => setMatrixInsertMenu(null)}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-800"
            >
              {t('common.cancel')}
            </button>
          </div>
        </>
      )}
      {matrixEntryMenu && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setMatrixEntryMenu(null)}>
          <div
            className="bg-[#1a1a2e] border border-pink-700/50 rounded-xl shadow-2xl py-3 w-[360px] max-w-[95vw]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-1.5 text-[11px] text-pink-400 uppercase tracking-wider border-b border-gray-800">
              {matrixEntryMenu.entry.label || matrixEntryMenu.entry.matrixName || t('quickshow.defaultMatrix')} — {matrixEntryMenu.entry.time.toFixed(2)}s → {matrixEntryMenu.entry.endTime.toFixed(2)}s
            </div>
            <div className="px-4 pt-3">
              <label className="text-[10px] text-gray-500">{t('quickshow.sectionName')}</label>
              <input defaultValue={matrixEntryMenu.entry.label || matrixEntryMenu.entry.matrixName || ''} id="__matrix_label" placeholder={matrixEntryMenu.entry.matrixName || t('quickshow.defaultMatrix')} className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200" />
            </div>
            <div className="flex gap-2 px-4 py-3">
              <button onClick={() => {
                const label = (document.getElementById('__matrix_label') as HTMLInputElement).value;
                handleRenameMatrixEntry(matrixEntryMenu.trackId, matrixEntryMenu.entry, label);
              }} className="flex-1 py-1.5 rounded bg-pink-600/20 text-pink-300 text-xs hover:bg-pink-600/30">{t('common.rename')}</button>
              <button onClick={() => handleModifyMatrixEntry(matrixEntryMenu.trackId, matrixEntryMenu.entry)} className="flex-1 py-1.5 rounded bg-gray-800 text-gray-300 text-xs hover:bg-gray-700">{t('quickshow.changeMatrix')}</button>
            </div>
            <div className="grid grid-cols-2 gap-3 px-4 py-0">
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionStart')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(matrixEntryMenu.entry.time)} id="__matrix_start" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionEnd')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(matrixEntryMenu.entry.endTime)} id="__matrix_end" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
            </div>
            <div className="flex gap-2 px-4 pb-2 pt-3">
              <button onClick={() => {
                const st = readTimeInput('__matrix_start', matrixEntryMenu.entry.time);
                const en = readTimeInput('__matrix_end', matrixEntryMenu.entry.endTime);
                const dur = resolvedAnalysis?.duration || 9999;
                if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || st < 0 || en > dur) return;
                const idx = matrixTracks.find(t => t.id === matrixEntryMenu.trackId)?.entries.findIndex(e => e.id === matrixEntryMenu.entry.id) ?? -1;
                if (idx >= 0) handleMatrixEntryChange(matrixEntryMenu.trackId, idx, st, en);
                setMatrixEntryMenu(null);
              }} className="flex-1 py-1.5 rounded bg-pink-600 text-white text-xs hover:bg-pink-500">{t('quickshow.apply')}</button>
              <button onClick={() => handleRemoveMatrixEntry(matrixEntryMenu.trackId, matrixEntryMenu.entry.id)} className="px-4 py-1.5 rounded bg-red-600/20 text-red-300 text-xs">{t('quickshow.deleteSection')}</button>
            </div>
            <button onClick={() => setMatrixEntryMenu(null)} className="w-full text-center py-1.5 text-[11px] text-gray-500 hover:text-gray-300">{t('common.close')}</button>
          </div>
        </div>
      )}
      {blackoutPickModal && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => { setBlackoutPickModal(null); setBlackoutSelectedFixtures(new Set()); }} />
          <div className="fixed inset-0 z-50 flex items-center justify-center">
            <div className="bg-[#1a1a2e] border border-slate-700/50 rounded-xl shadow-2xl p-5 w-[420px] max-w-[95vw] max-h-[80vh] overflow-auto">
              <div className="flex items-center justify-between mb-3">
                <span className="text-sm font-semibold text-gray-200">{t('quickshow.selectBlackoutFixtures')}</span>
                <button onClick={() => { setBlackoutPickModal(null); setBlackoutSelectedFixtures(new Set()); }} className="text-gray-500 hover:text-white">✕</button>
              </div>
              <p className="text-[10px] text-gray-500 leading-relaxed mb-3">
                {t('quickshow.blackoutTrackHint')}
              </p>
              <div className="flex gap-2 mb-3">
                <button onClick={handleSelectAllBlackoutFixtures} className="px-2 py-1 rounded text-[10px] bg-slate-700/50 text-slate-300 hover:bg-slate-600/50">
                  {t('quickshow.selectAll')}
                </button>
                <button onClick={() => setBlackoutSelectedFixtures(new Set())} className="px-2 py-1 rounded text-[10px] bg-slate-700/50 text-slate-300 hover:bg-slate-600/50">
                  {t('quickshow.clearAll')}
                </button>
              </div>
              <div className="space-y-1">
                {patchedFixtures.map((f) => (
                  <label key={f.id} className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-gray-800/50 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={blackoutSelectedFixtures.has(f.id)}
                      onChange={() => handleToggleBlackoutFixture(f.id)}
                      className="rounded border-gray-600 bg-gray-800 text-slate-500 focus:ring-slate-500"
                    />
                    <span className="text-xs text-gray-300">{f.name}</span>
                  </label>
                ))}
              </div>
              <div className="flex justify-end gap-2 mt-4">
                <button onClick={() => { setBlackoutPickModal(null); setBlackoutSelectedFixtures(new Set()); }} className="px-3 py-1.5 rounded-lg text-xs text-gray-400 border border-gray-700 hover:bg-gray-800">
                  {t('common.cancel')}
                </button>
                <button onClick={handleConfirmBlackoutPick} className="px-3 py-1.5 rounded-lg text-xs bg-slate-600 text-white hover:bg-slate-500">
                  {t('common.confirm')}
                </button>
              </div>
            </div>
          </div>
        </>
      )}
      {blackoutInsertMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setBlackoutInsertMenu(null)} />
          <div
            className="fixed z-50 bg-[#1a1a2e] border border-slate-700/50 rounded-lg shadow-xl py-1 min-w-[220px]"
            style={{ ...clampRect(blackoutInsertMenu.x, blackoutInsertMenu.y, 240, 140, window.innerWidth, window.innerHeight) }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3 py-1.5 text-[10px] text-slate-400 uppercase tracking-wider border-b border-gray-800">
              {t('quickshow.trackBlackout')}
            </div>
            <button
              onClick={() => {
                // Ajouter un bloc à l'heure cliquée → modale de sélection
                // des fixtures (flux existant).
                setPendingBlackoutTrackId(blackoutInsertMenu.trackId);
                setPendingBlackoutTime(blackoutInsertMenu.time);
                setBlackoutSelectedFixtures(new Set(useShowStore.getState().patchedFixtures.map(f => f.id)));
                setBlackoutPickModal({ trackId: blackoutInsertMenu.trackId });
                setBlackoutInsertMenu(null);
              }}
              className="w-full text-left px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-600/20"
            >
              ⚫ {t('quickshow.addBlackoutEntry')}
            </button>
            <button
              onClick={() => { handleDeleteBlackoutTrack(blackoutInsertMenu.trackId); setBlackoutInsertMenu(null); }}
              className="w-full text-left px-3 py-1.5 text-xs text-red-400 hover:bg-gray-800"
            >
              {t('quickshow.deleteTrack')}
            </button>
            <button
              onClick={() => setBlackoutInsertMenu(null)}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-800"
            >
              {t('common.cancel')}
            </button>
          </div>
        </>
      )}

      {/* Assistant IA — text → blocs (conception uniquement ; le live rejoue
          le résultat via les widgets, zéro IA/zéro réseau au concert) */}
      <AiShowPanel
        open={aiPanelOpen}
        onClose={() => setAiPanelOpen(false)}
        context={aiContext}
        onApply={applyAiPlan}
      />
      {blackoutEntryMenu && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setBlackoutEntryMenu(null)}>
          <div
            className="bg-[#1a1a2e] border border-slate-700/50 rounded-xl shadow-2xl py-3 w-[360px] max-w-[95vw]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-1.5 text-[11px] text-slate-400 uppercase tracking-wider border-b border-gray-800">
              Blackout Entry — {blackoutEntryMenu.entry.time.toFixed(2)}s → {blackoutEntryMenu.entry.endTime.toFixed(2)}s
            </div>
            <div className="px-4 pt-3">
              <label className="text-[10px] text-gray-500">{t('quickshow.sectionName')}</label>
              <input
                defaultValue={blackoutEntryMenu.entry.fixtureNames.join(', ')}
                id="__blackout_label"
                className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200"
              />
            </div>
            <div className="grid grid-cols-2 gap-3 px-4 py-3">
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionStart')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(blackoutEntryMenu.entry.time)} id="__blackout_start" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
              <div><label className="text-[10px] text-gray-500">{t('quickshow.sectionEnd')}</label><input type="text" inputMode="decimal" placeholder="M:SS.D" title="Format identique à la timeline : M:SS.D (ex. 1:23.4) — secondes brutes acceptées" defaultValue={formatTimeInput(blackoutEntryMenu.entry.endTime)} id="__blackout_end" className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 font-mono" /></div>
            </div>
            <div className="flex gap-2 px-4 pb-2">
              <button onClick={() => {
                const label = (document.getElementById('__blackout_label') as HTMLInputElement).value;
                const st = readTimeInput('__blackout_start', blackoutEntryMenu.entry.time);
                const en = readTimeInput('__blackout_end', blackoutEntryMenu.entry.endTime);
                const dur = resolvedAnalysis?.duration || 9999;
                if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || st < 0 || en > dur) return;
                const idx = blackoutTracks.find(t => t.id === blackoutEntryMenu.trackId)?.entries.findIndex(e => e.id === blackoutEntryMenu.entry.id) ?? -1;
                if (idx >= 0) handleBlackoutEntryChange(blackoutEntryMenu.trackId, idx, st, en);
                setBlackoutEntryMenu(null);
              }} className="flex-1 py-1.5 rounded bg-slate-600 text-white text-xs hover:bg-slate-500">{t('quickshow.apply')}</button>
              <button onClick={() => handleRemoveBlackoutEntry(blackoutEntryMenu.trackId, blackoutEntryMenu.entry.id)} className="px-4 py-1.5 rounded bg-red-600/20 text-red-300 text-xs">{t('quickshow.deleteSection')}</button>
            </div>
            <button onClick={() => setBlackoutEntryMenu(null)} className="w-full text-center py-1.5 text-[11px] text-gray-500 hover:text-gray-300">{t('common.close')}</button>
          </div>
        </div>
      )}
      {promptAction && (
        <PromptModal
          title={promptAction === 'save' ? (t('presetName') || 'Preset name:') : (t('presetName') || 'Preset name for export:')}
          onCancel={() => setPromptAction(null)}
          onOk={(name) => {
            const action = promptAction;
            setPromptAction(null);
            if (action === 'save') handleSaveAsPreset(name);
            else handleExportPreset(name);
          }}
        />
      )}
      <QuickResourceLibrary
        scenes={entitySceneList}
        effects={effectEntities}
        chasers={entityChaserList}
        shows={showEntities.map(s => ({ id: s.id, name: s.name }))}
        matrices={entityMatrixList}
        sceneFolders={sceneFolders}
        themePacks={THEME_PACKS}
        generateBankLoops={async (packId, bankId) => {
          const pack = THEME_PACKS.find(p => p.id === packId) ?? THEME_PACKS[0];
          const showStore = useShowStore.getState();
          const patchedFixtures = showStore.patchedFixtures ?? [];
          if (patchedFixtures.length === 0) return [];
          const defIds = [...new Set(patchedFixtures.map(f => f.fixtureDefId))];
          const defs = await loadFixtureDefinitions(defIds);
          if (!defs) return [];
          const fixtureDefMap = new Map(defs.entries());
          if (fixtureDefMap.size === 0) return [];
          const { buildColorBank, buildEffectBank, buildMatrixBank, buildMixBank, dominantCategory, toAutoloopFixtures } = await import('../engine/auto-loops');
          const universes = showStore.universes ?? [];
          const fixturePositions = showStore.fixturePositions ?? {};
          const autoloopFixtures = toAutoloopFixtures(patchedFixtures, fixtureDefMap, universes, fixturePositions);
          if (!autoloopFixtures || autoloopFixtures.length === 0) return [];
          const category = dominantCategory(autoloopFixtures);
          let bankLoops: any[] = [];
          if (bankId === 'couleurs') bankLoops = buildColorBank(autoloopFixtures, category, pack);
          else if (bankId === 'effets') bankLoops = buildEffectBank(autoloopFixtures, category, pack);
          else if (bankId === 'matrice') bankLoops = buildMatrixBank(autoloopFixtures, category, pack);
          else if (bankId === 'mix') bankLoops = buildMixBank(autoloopFixtures, category, pack);
          return bankLoops.slice(0, 32).map((loop, i) => ({
            slot: i + 1,
            label: loop.label ?? `Slot ${i + 1}`,
            swatch: loop.swatch,
          }));
        }}
        onPick={handleLibraryPick}
        onClose={() => setLibraryOpen(false)}
        isOpen={libraryOpen}
      />
    </div>
  );
};

