// ─── VirtualDJ Bridge — façade renderer sans React ──────────────────────────
//
// L'UDP et le parsing OSC restent dans le main process. Ce singleton conserve
// le dernier snapshot IPC et offre une souscription classique aux moteurs qui
// ne sont pas des composants React.

import type {
  DjBridgeConfigInput,
  DjBridgeState,
} from '@electron/dj/manager';

export type DjStateListener = (state: DjBridgeState) => void;

interface DjRendererApi {
  getState: () => Promise<DjBridgeState>;
  configure: (config: DjBridgeConfigInput) => Promise<DjBridgeState>;
  selectMasterDeck: (deck: number) => Promise<DjBridgeState>;
  onState: (callback: DjStateListener) => () => void;
}

function api(): DjRendererApi | null {
  if (typeof window === 'undefined') return null;
  return (window.lightMaestro?.dj as DjRendererApi | undefined) ?? null;
}

export class DjBridge {
  private state: DjBridgeState | null = null;
  private readonly listeners = new Set<DjStateListener>();
  private removeIpcListener: (() => void) | null = null;
  private refreshPromise: Promise<DjBridgeState | null> | null = null;

  /** Snapshot synchrone du dernier état reçu (null avant le premier IPC). */
  getState(): DjBridgeState | null {
    return this.state ? this.clone(this.state) : null;
  }

  /**
   * Abonne un moteur ou une vue. Le premier abonné installe le listener IPC et
   * récupère le snapshot courant ; le dernier désabonnement le nettoie.
   */
  subscribe(listener: DjStateListener): () => void {
    this.listeners.add(listener);
    this.ensureIpcListener();
    if (this.state) listener(this.clone(this.state));
    void this.refresh();

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.removeIpcListener) {
        this.removeIpcListener();
        this.removeIpcListener = null;
      }
    };
  }

  /** Force une resynchronisation avec le main (utile au démarrage du moteur). */
  refresh(): Promise<DjBridgeState | null> {
    if (this.refreshPromise) return this.refreshPromise;
    const bridge = api();
    if (!bridge) return Promise.resolve(null);

    this.refreshPromise = bridge.getState()
      .then((state) => {
        this.applyState(state);
        return this.getState();
      })
      .catch(() => null)
      .finally(() => {
        this.refreshPromise = null;
      });
    return this.refreshPromise;
  }

  async configure(config: DjBridgeConfigInput): Promise<DjBridgeState> {
    const bridge = api();
    if (!bridge) throw new Error('Bridge VirtualDJ disponible uniquement dans Electron');
    const state = await bridge.configure(config);
    this.applyState(state);
    return this.clone(state);
  }

  async selectMasterDeck(deck: number): Promise<DjBridgeState> {
    const bridge = api();
    if (!bridge) throw new Error('Bridge VirtualDJ disponible uniquement dans Electron');
    const state = await bridge.selectMasterDeck(deck);
    this.applyState(state);
    return this.clone(state);
  }

  private ensureIpcListener(): void {
    if (this.removeIpcListener) return;
    const bridge = api();
    if (!bridge) return;
    this.removeIpcListener = bridge.onState((state) => this.applyState(state));
  }

  private applyState(state: DjBridgeState): void {
    const snapshot = this.clone(state);
    this.state = snapshot;
    for (const listener of this.listeners) listener(this.clone(snapshot));
  }

  private clone(state: DjBridgeState): DjBridgeState {
    const decks: DjBridgeState['decks'] = {};
    for (const [deck, value] of Object.entries(state.decks)) {
      decks[Number(deck)] = { ...value };
    }
    return {
      ...state,
      decks,
      master: { ...state.master },
      config: { ...state.config, mapping: { ...state.config.mapping } },
    };
  }
}

export const djBridge = new DjBridge();
