/**
 * Perform Store — Virtual Console & Simple Desk state
 *
 * Holds widget layout, pages, grid settings for the Virtual Console
 * and per-universe channel data for the Simple Desk.
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { MtcState } from '@electron/midi/mtc';
import { dmxBridge } from '../utils/dmx-bridge';
import { useGroupMastersStore } from './groupMastersStore';
import type { LoopRecipe } from '../engine/auto-loops';
import { useAppStore } from './appStore';
import { useShowStore } from './showStore';
import { buildAkaiSurfaceWidgets, type AkaiSurfacePreset } from './vc-presets';

/**
 * Effets DMX d'un fader de la Console Virtuelle (appelé à la fois par le
 * widget glissé à la souris et par un contrôleur MIDI en miroir).
 * `sourceId` permet à chaque source (vc / midi) de garder sa propre
 * contribution dans l'arbitrage `dmxBridge`.
 *
 * `widgetType` est le type du WIDGET (`slider`, `group-master`…). Il est
 * indispensable : le marqueur « master de groupe » vit sur le widget
 * (`widget.type`), pas dans sa config. Sans lui, la branche group-master
 * était INATTEIGNABLE et le fader de groupe ne pilotait rien.
 */
export function applyWidgetSliderEffect(
  config: ConsoleWidgetConfig,
  value: number,
  sourceId = 'vc',
  widgetType?: WidgetType,
): void {
  try {
    // Master de groupe : plafonne le dimmer du groupe (submaster) via
    // groupMastersStore — la source LTP 'group-masters' matérialise le plafond
    // (matériel + 3D). value = 0..255, 255 = neutre.
    if ((widgetType === 'group-master' || (config as any).type === 'group-master') && config.groupId) {
      useGroupMastersStore.getState().setMaster(config.groupId, value);
      return;
    }
    if (config.sliderFunction === 'grandMaster') {
      if (typeof window !== 'undefined') {
        (window as any)?.lightMaestro?.dmx?.applyGrandMaster(value / 255);
      }
      return;
    }
    if (config.sliderFunction === 'channel') {
      // Adresse DMX manquante : on ignore (éviter d'écrire { NaN: value }).
      if (!config.channelAddress) return;
      // Merge per source+universe so two sliders on the same universe don't
      // drop each other (write-replace would keep only the last one).
      // NB : univers = index moteur (0 = première univers du projet).
      dmxBridge.writeMerge(sourceId, config.sliderUniverse ?? 0, {
        [config.channelAddress]: value,
      });
    }
  } catch { /* pas de matériel DMX (tests / aperçu) */ }
}

/**
 * Resolve the DMX engine universe index (0-based) for a Simple Desk universe id.
 * Prefers the canonical showStore universe list; falls back to legacy numeric ids.
 */
function resolveUniverseIndex(sdUniverseId: string): number {
  try {
    const universes = useShowStore.getState().universes || [];
    const idx = universes.findIndex((u: any) => String(u.id) === String(sdUniverseId));
    if (idx >= 0) return idx;
  } catch { /* showStore unavailable */ }
  const n = parseInt(String(sdUniverseId).replace(/\D/g, ''), 10);
  return Number.isFinite(n) ? Math.max(0, n - 1) : 0;
}

// ─── Types ─────────────────────────────────────────────────

export type WidgetType = 'button' | 'slider' | 'frame' | 'group-master';

export type ButtonActionType =
  | 'scene'
  | 'chaser'
  | 'blackout'
  | 'grandMaster'
  | 'dmxChannel'
  | 'loadShow'
  | 'playSong'
  | 'audioAutoScript'
  | 'autoLoop'
  | 'bankLoop';
// NOTE : 'showSequence' | 'flashScene' | 'go' | 'audioPlayPause' ont été
// retirés (jamais proposés au modal, jamais gérés — tuiles mortes). Les vieux
// projets qui en contiendraient sont migrés dans `vcSetWidgets` ci-dessous.

export type SliderFunctionType =
  | 'channel'
  | 'grandMaster'
  | 'chaseSpeed'
  | 'sceneFadeTime'
  | 'audioVolume';

export interface ConsoleWidgetConfig {
  // Button
  actionType?: ButtonActionType;
  sceneId?: string;
  chaserId?: string;
  showId?: string;
  showName?: string;
  showData?: any;
  cueListId?: string;
  songId?: string;
  songName?: string;
  dmxUniverse?: number;
  dmxAddress?: number;
  dmxValue?: number;
  grandMasterValue?: number;
  // Audio + AutoScript
  audioDataUrl?: string;
  audioFileName?: string;
  audioAnalysis?: any;
  audioCues?: any[];
  audioDuration?: number;
  autoScriptConfig?: any;
  // Auto loop (boucle du catalogue)
  autoLoopRecipe?: LoopRecipe;
  // Banque pré-programmée (4 banques × 32 slots de la page AutoLoops)
  bankIndex?: number;   // 0..3 (Couleurs, Effets, Matrice, Mix)
  bankSlot?: number;    // 0..31
  bankLabel?: string;   // libellé du slot (affiché sur la tuile)
  // Style
  color?: string;
  label?: string;
  flashMode?: 'flash' | 'toggle';
  // Slider
  channelAddress?: number;
  sliderUniverse?: number;
  sliderFunction?: SliderFunctionType;
  min?: number;
  max?: number;
  step?: number;
  // Master de groupe (group-master) : groupe dont le dimmer est plafonné
  groupId?: string;
  // Frame
  title?: string;
  collapsed?: boolean;
  soloMode?: boolean;
  radioGroup?: boolean;
}

export interface ConsoleWidget {
  id: string;
  type: WidgetType;
  x: number;
  y: number;
  width: number;
  height: number;
  config: ConsoleWidgetConfig;
  frameId?: string;
  pageIndex: number;
}

export interface VirtualConsolePage {
  name: string;
}

// ─── Helpers ───────────────────────────────────────────────

function generateWidgetId(): string {
  return `vcw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Répare les widgets écrits par l'ancien vcUpdateWidget (tout était placé
 * dans config, y compris config.config et les dimensions/positions). */
export function migrateVcWidgetConfig(widget: ConsoleWidget): ConsoleWidget {
  const raw = widget.config as any;
  if (!raw || typeof raw !== 'object') return widget;
  const topLevelKeys = ['x', 'y', 'width', 'height', 'frameId', 'pageIndex'] as const;
  const hasLegacyShape = Object.prototype.hasOwnProperty.call(raw, 'config') ||
    topLevelKeys.some((key) => raw[key] !== undefined);
  if (!hasLegacyShape) return widget;

  const { config: nested, ...outerConfig } = raw;
  const migrated: any = {
    ...widget,
    config: {
      ...outerConfig,
      ...(nested && typeof nested === 'object' ? nested : {}),
    },
  };
  for (const key of topLevelKeys) {
    if (outerConfig[key] === undefined) continue;
    migrated[key] = outerConfig[key];
    delete migrated.config[key];
  }
  return migrated as ConsoleWidget;
}

const DEFAULT_COLORS: Record<string, string> = {
  scene: '#a855f7',
  chaser: '#22c55e',
  blackout: '#ef4444',
  frame: '#3b82f6',
  slider: '#f59e0b',
};

// ─── Store ─────────────────────────────────────────────────

interface PerformState {
  // Virtual Console
  vcPages: VirtualConsolePage[];
  vcActivePage: number;
  vcWidgets: ConsoleWidget[];
  vcGridSnap: boolean;
  addingWidget: WidgetType | null;

  // Simple Desk
  sdUniverseId: string;
  sdChannelValues: Record<string, Record<number, number>>; // universeId -> channel -> value
  sdSelectedChannel: number | null;
  sdHighlightActive: boolean;
  sdClipboard: Record<number, number> | null;

  // MTC (lot #15) — état courant reçu du main (miroir UI, non persisté)
  mtcState: MtcState;
  setMtcState: (state: MtcState) => void;

  // VC Actions
  vcAddPage: (name?: string) => void;
  vcDeletePage: (index: number) => void;
  vcRenamePage: (index: number, name: string) => void;
  vcSetActivePage: (index: number) => void;
  vcAddWidget: (widget: Omit<ConsoleWidget, 'id'>) => string;
  vcUpdateWidget: (id: string, updates: Partial<ConsoleWidget>) => void;
  vcDeleteWidget: (id: string) => void;
  vcDuplicateWidget: (id: string) => void;
  vcSetGridSnap: (snap: boolean) => void;
  vcSetWidgets: (widgets: ConsoleWidget[]) => void;
  vcSetPages: (pages: VirtualConsolePage[]) => void;
  vcSetAddingWidget: (type: WidgetType | null) => void;
  /** Valeur courante d'un fader (runtime, non persistée) — miroir MIDI inclus. */
  vcWidgetValues: Record<string, number>;
  vcSetWidgetValue: (id: string, value: number) => void;
  /** Page pré-programmée type Akai MIDIMIX (frame + pads + faders). */
  vcAddAkaiSurfacePage: (preset: AkaiSurfacePreset) => number;

  // Simple Desk Actions
  sdSetChannelValue: (channel: number, value: number) => void;
  sdSetBulkChannelValues: (values: Record<number, number>) => void;
  sdSetSelectedChannel: (channel: number | null) => void;
  sdSetHighlightActive: (active: boolean) => void;
  sdResetAll: () => void;
  sdCopyUniverse: () => void;
  sdPasteUniverse: () => void;
  sdSetUniverseId: (id: string) => void;
}

export const usePerformStore = create<PerformState>()(
  persist(
    (set, get) => ({
  vcPages: [{ name: 'Main' }, { name: 'Spots' }, { name: 'Wash' }],
  vcActivePage: 0,
  vcWidgets: [],
  vcGridSnap: true,
  addingWidget: null,
  vcWidgetValues: {},

  sdUniverseId: 'u1',
  sdChannelValues: {},
  sdSelectedChannel: null,
  sdHighlightActive: false,
  sdClipboard: null,

  mtcState: {
    locked: false,
    hours: 0,
    minutes: 0,
    seconds: 0,
    frames: 0,
    rate: '30',
    fps: 30,
    lastSource: 'qf',
  },
  setMtcState: (state) => set({ mtcState: state }),

  // ── Virtual Console ──

  vcAddPage: (name) => {
    const pageName = name || `Page ${get().vcPages.length + 1}`;
    set((s) => ({ vcPages: [...s.vcPages, { name: pageName }] }));
    useAppStore.getState().markDirty();
  },

  vcDeletePage: (index) => {
    const { vcPages, vcWidgets, vcActivePage } = get();
    if (vcPages.length <= 1) return;
    const newPages = vcPages.filter((_, i) => i !== index);
    const newWidgets = vcWidgets.filter((w) => w.pageIndex !== index)
      .map((w) => ({
        ...w,
        pageIndex: w.pageIndex > index ? w.pageIndex - 1 : w.pageIndex,
      }));
    const newActive = Math.min(vcActivePage, newPages.length - 1);
    set({ vcPages: newPages, vcWidgets: newWidgets, vcActivePage: newActive });
    useAppStore.getState().markDirty();
  },

  vcSetActivePage: (index) => set({ vcActivePage: index }),

  vcRenamePage: (index, name) => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    set((s) => ({
      vcPages: s.vcPages.map((p, i) => (i === index ? { ...p, name: trimmed } : p)),
    }));
    useAppStore.getState().markDirty();
  },

  vcAddWidget: (widget) => {
    const id = generateWidgetId();
    const newWidget: ConsoleWidget = { ...widget, id };
    set((s) => ({ vcWidgets: [...s.vcWidgets, newWidget] }));
    useAppStore.getState().markDirty();
    return id;
  },

  vcUpdateWidget: (id, updates) => {
    set((s) => ({
      vcWidgets: s.vcWidgets.map((w) => {
        if (w.id !== id) return w;
        // updates suit Partial<ConsoleWidget> : x/y/taille/frameId restent au
        // niveau du widget, SEUL updates.config est fusionné dans w.config.
        // L'ancien code insérait tout dans config → config.config.showData,
        // config.width… et le show sélectionné était invisible au playback.
        const { config, ...widgetUpdates } = updates;
        return {
          ...w,
          ...widgetUpdates,
          config: config ? { ...w.config, ...config } : w.config,
        };
      }),
    }));
    useAppStore.getState().markDirty();
  },

  vcDeleteWidget: (id) => {
    set((s) => ({
      vcWidgets: s.vcWidgets.filter((w) => w.id !== id),
    }));
    useAppStore.getState().markDirty();
  },

  vcDuplicateWidget: (id) => {
    const { vcWidgets } = get();
    const original = vcWidgets.find((w) => w.id === id);
    if (!original) return;
    const newId = generateWidgetId();
    const copy: ConsoleWidget = {
      ...original,
      id: newId,
      x: original.x + 20,
      y: original.y + 20,
    };
    set((s) => ({ vcWidgets: [...s.vcWidgets, copy] }));
    useAppStore.getState().markDirty();
  },

  vcSetGridSnap: (snap) => set({ vcGridSnap: snap }),

  vcSetWidgets: (widgets) => {
    // Migration des actions bouton retirées (jamais pilotées) : `flashScene`
    // garde sa cible et devient une scène en mode flash ; les autres
    // retombent sur une tuile scène vide (même comportement qu'avant : rien).
    const migrated = (widgets ?? []).map((source: any) => {
      // any conservé ici : les anciens actionType retirés sont précisément ceux
      // que ButtonActionType ne connaît plus (migration de fichiers legacy).
      const w: any = migrateVcWidgetConfig(source);
      const at = w?.config?.actionType;
      if (w?.type !== 'button') return w;
      if (at === 'flashScene') {
        console.warn(`[vc] action bouton "${at}" retirée → scène flash (tuile ${w.id})`);
        return { ...w, config: { ...w.config, actionType: 'scene', flashMode: 'flash' } };
      }
      if (at === 'showSequence' || at === 'go' || at === 'audioPlayPause') {
        console.warn(`[vc] action bouton "${at}" retirée → tuile scène vide (tuile ${w.id})`);
        return { ...w, config: { ...w.config, actionType: 'scene' } };
      }
      return w;
    });
    set({ vcWidgets: migrated });
    useAppStore.getState().markDirty();
  },

  vcSetPages: (pages) => {
    set({ vcPages: pages });
    useAppStore.getState().markDirty();
  },

  vcSetAddingWidget: (type) => set({ addingWidget: type }),

  vcSetWidgetValue: (id, value) =>
    set((s) => ({ vcWidgetValues: { ...s.vcWidgetValues, [id]: value } })),

  vcAddAkaiSurfacePage: (preset) => {
    const pageIndex = get().vcPages.length;
    const widgets = buildAkaiSurfaceWidgets(preset, pageIndex, generateWidgetId);
    set((s) => ({
      vcPages: [...s.vcPages, { name: 'Pads + Faders' }],
      vcWidgets: [...s.vcWidgets, ...widgets],
      vcActivePage: pageIndex,
    }));
    useAppStore.getState().markDirty();
    return pageIndex;
  },

  // ── Simple Desk ──

  sdSetChannelValue: (channel, value) => {
    const { sdUniverseId, sdChannelValues } = get();
    const clamped = Math.max(0, Math.min(255, Math.round(value)));
    const uniValues = { ...(sdChannelValues[sdUniverseId] || {}), [channel]: clamped };
    set({
      sdChannelValues: { ...sdChannelValues, [sdUniverseId]: uniValues },
    });
    // Send to DMX output through the output arbiter (Simple Desk is the
    // highest-priority LTP control source). Send the FULL current channel
    // map (not just this channel) so moving fader A then fader B keeps both
    // — the arbiter's write() replaces the source's whole contribution.
    try {
      const universeNum = resolveUniverseIndex(sdUniverseId);
      dmxBridge.write('simple-desk', universeNum, uniValues);
    } catch { /* DMX output not available in browser dev */ }
  },

  sdSetBulkChannelValues: (values) => {
    const { sdUniverseId, sdChannelValues } = get();
    const uniValues = { ...(sdChannelValues[sdUniverseId] || {}) };
    for (const [ch, val] of Object.entries(values)) {
      uniValues[Number(ch)] = Math.max(0, Math.min(255, Math.round(val)));
    }
    set({
      sdChannelValues: { ...sdChannelValues, [sdUniverseId]: uniValues },
    });
    // Send to DMX output through the output arbiter
    try {
      const universeNum = resolveUniverseIndex(sdUniverseId);
      dmxBridge.write('simple-desk', universeNum, uniValues);
    } catch { /* */ }
  },

  sdSetSelectedChannel: (channel) => set({ sdSelectedChannel: channel }),

  sdSetHighlightActive: (active) => set({ sdHighlightActive: active }),

  sdResetAll: () => {
    const { sdUniverseId, sdChannelValues } = get();
    const blank: Record<number, number> = {};
    set({
      sdChannelValues: { ...sdChannelValues, [sdUniverseId]: blank },
    });
    // Send all-zero to DMX through the output arbiter, TRANSIENT: release
    // after 2 s so the playback engine regains control (a persistent LTP
    // zero block would keep the show dark forever after a simple reset).
    try {
      const universeNum = resolveUniverseIndex(sdUniverseId);
      const allZero: Record<number, number> = {};
      for (let i = 1; i <= 512; i++) allZero[i] = 0;
      dmxBridge.writeTransient('simple-desk', universeNum, allZero);
    } catch { /* */ }
  },

  sdCopyUniverse: () => {
    const { sdUniverseId, sdChannelValues } = get();
    set({ sdClipboard: { ...(sdChannelValues[sdUniverseId] || {}) } });
  },

  sdPasteUniverse: () => {
    const { sdClipboard, sdUniverseId, sdChannelValues } = get();
    if (!sdClipboard) return;
    set({
      sdChannelValues: { ...sdChannelValues, [sdUniverseId]: { ...sdClipboard } },
    });
    // Send to DMX through the output arbiter
    try {
      const universeNum = resolveUniverseIndex(sdUniverseId);
      dmxBridge.write('simple-desk', universeNum, sdClipboard);
    } catch { /* */ }
  },

  sdSetUniverseId: (id) => set({ sdUniverseId: id, sdSelectedChannel: null }),
}),
{
  name: 'light-maestro-perform',
  partialize: (state) => ({
    vcPages: state.vcPages,
    vcActivePage: state.vcActivePage,
    vcGridSnap: state.vcGridSnap,
    // vcWidgets are persisted inside the project file, not localStorage
  }),
  onRehydrateStorage: () => (state, error) => {
    if (!error && state && Array.isArray((state as any).vcWidgets)) {
      (state as any).vcWidgets = [];
    }
  },
}
)
);
