// ⚠ LEGACY TESTS UNIQUEMENT — ne pas importer dans le renderer de production.
// Le backend officiel est `electron/link/manager.ts` + `window.lightMaestro.link`.
// Ce fichier reste pour les anciens tests unitaires du gestionnaire historique.

// ─── Ableton Link — synchronisation tempo/phase/beat ──────────────────────────
//
// Intégration du protocole Ableton Link pour synchroniser l'autoscript avec
// d'autres logiciels compatibles (Serato, Traktor, Ableton Live, etc.).
//
// Fonctionnalités :
// - Écoute les changements de tempo, phase, beat d'un hôte Ableton Link
// - Fournit une horloge synchronisée pour l'autoscript
// - Permet d'activer/désactiver la synchronisation
// - Fallback : horloge locale si pas d'hôte Ableton Link
//
// Le module est optionnel : si Ableton Link n'est pas disponible, l'application
// fonctionne normalement avec son horloge locale.

import type { AutoloopTimeline } from './autoloop-types';

/** État de la synchronisation Ableton Link. */
export interface AbletonLinkState {
  /** Ableton Link est activé et connecté. */
  enabled: boolean;
  /** Tempo courant (BPM) — dernière valeur connue. */
  tempo: number;
  /** Phase courante (0..1 dans le cycle de 4 beats). */
  phase: number;
  /** Beat courant (0..3 dans le cycle de 4 beats). */
  beat: number;
  /** Nombre de pairs connectés (autres logiciels Ableton Link). */
  numPeers: number;
  /** Dernière mise à jour (timestamp ms). */
  lastUpdate: number;
}

/** Options de configuration Ableton Link. */
export interface AbletonLinkOptions {
  /** Tempo initial (BPM, défaut 120). */
  initialTempo?: number;
  /** Active la synchronisation dès le démarrage (défaut false). */
  autoEnable?: boolean;
  /** Callback appelé à chaque mise à jour du tempo/phase/beat. */
  onUpdate?: (state: AbletonLinkState) => void;
}

/**
 * Gestionnaire Ableton Link pour l'autoscript.
 *
 * Initialise et gère la connexion Ableton Link. Si le protocole n'est pas
 * disponible (bibliothèque non installée, erreur d'init), le gestionnaire
 * retombe en mode dégradé (horloge locale).
 */
export class AbletonLinkManager {
  private link: any = null;
  private enabled = false;
  private tempo = 120;
  private phase = 0;
  private beat = 0;
  private numPeers = 0;
  private lastUpdate = 0;
  private options: Required<AbletonLinkOptions>;
  private initialized = false;

  constructor(options: AbletonLinkOptions = {}) {
    this.options = {
      initialTempo: options.initialTempo ?? 120,
      autoEnable: options.autoEnable ?? false,
      onUpdate: options.onUpdate ?? (() => {}),
    };
    this.tempo = this.options.initialTempo;
  }

  /**
   * Initialise Ableton Link (lazy loading).
   * Retourne true si l'initialisation a réussi, false sinon.
   */
  async init(): Promise<boolean> {
    if (this.initialized) return true;

    try {
      // Import dynamique pour éviter les erreurs si le package n'est pas installé
      const abletonlink = await import('abletonlink');
      const AbletonLink = abletonlink.default;
      this.link = new AbletonLink(this.tempo);
      this.initialized = true;

      // Écoute les changements de tempo/phase/beat
      this.link.on('tempo', (tempo: number) => {
        this.tempo = tempo;
        this.lastUpdate = Date.now();
        this.notifyUpdate();
      });

      this.link.on('phase', (phase: number) => {
        this.phase = phase;
        this.lastUpdate = Date.now();
        this.notifyUpdate();
      });

      this.link.on('beat', (beat: number) => {
        this.beat = beat;
        this.lastUpdate = Date.now();
        this.notifyUpdate();
      });

      this.link.on('numPeers', (numPeers: number) => {
        this.numPeers = numPeers;
        this.lastUpdate = Date.now();
        this.notifyUpdate();
      });

      if (this.options.autoEnable) {
        this.enable();
      }

      return true;
    } catch (error) {
      console.warn('Ableton Link initialization failed:', error);
      this.link = null;
      return false;
    }
  }

  /**
   * Active la synchronisation Ableton Link.
   */
  enable(): void {
    if (!this.link) {
      console.warn('Ableton Link not initialized, cannot enable');
      return;
    }
    try {
      this.link.start();
      this.enabled = true;
      this.notifyUpdate();
    } catch (error) {
      console.warn('Failed to enable Ableton Link:', error);
    }
  }

  /**
   * Désactive la synchronisation Ableton Link.
   */
  disable(): void {
    if (!this.link) return;
    try {
      this.link.stop();
      this.enabled = false;
      this.notifyUpdate();
    } catch (error) {
      console.warn('Failed to disable Ableton Link:', error);
    }
  }

  /**
   * Définit le tempo (BPM) à partager avec les autres logiciels.
   */
  setTempo(bpm: number): void {
    if (!this.link) {
      this.tempo = bpm;
      return;
    }
    try {
      this.link.setTempo(bpm);
      this.tempo = bpm;
      this.lastUpdate = Date.now();
      this.notifyUpdate();
    } catch (error) {
      console.warn('Failed to set Ableton Link tempo:', error);
      this.tempo = bpm; // fallback local
    }
  }

  /**
   * Définit la phase (0..1 dans le cycle de 4 beats).
   */
  setPhase(phase: number): void {
    if (!this.link) {
      this.phase = phase;
      return;
    }
    try {
      this.link.setPhase(phase);
      this.phase = phase;
      this.lastUpdate = Date.now();
      this.notifyUpdate();
    } catch (error) {
      console.warn('Failed to set Ableton Link phase:', error);
      this.phase = phase;
    }
  }

  /**
   * Définit le beat (0..3 dans le cycle de 4 beats).
   */
  setBeat(beat: number): void {
    if (!this.link) {
      this.beat = beat;
      return;
    }
    try {
      this.link.setBeat(beat);
      this.beat = beat;
      this.lastUpdate = Date.now();
      this.notifyUpdate();
    } catch (error) {
      console.warn('Failed to set Ableton Link beat:', error);
      this.beat = beat;
    }
  }

  /**
   * Retourne l'état courant de la synchronisation.
   */
  getState(): AbletonLinkState {
    return {
      enabled: this.enabled && this.link !== null,
      tempo: this.tempo,
      phase: this.phase,
      beat: this.beat,
      numPeers: this.numPeers,
      lastUpdate: this.lastUpdate,
    };
  }

  /**
   * Retourne le tempo courant (BPM).
   */
  getTempo(): number {
    return this.tempo;
  }

  /**
   * Retourne la phase courante (0..1).
   */
  getPhase(): number {
    return this.phase;
  }

  /**
   * Retourne le beat courant (0..3).
   */
  getBeat(): number {
    return this.beat;
  }

  /**
   * Vérifie si Ableton Link est disponible et activé.
   */
  isEnabled(): boolean {
    return this.enabled && this.link !== null;
  }

  /**
   * Vérifie si des pairs sont connectés.
   */
  hasPeers(): boolean {
    return this.numPeers > 0;
  }

  /**
   * Retourne le nombre de pairs connectés.
   */
  getNumPeers(): number {
    return this.numPeers;
  }

  /**
   * Convertit une timeline pour qu'elle suive le tempo Ableton Link.
   * Si Ableton Link n'est pas activé, retourne la timeline inchangée.
   */
  syncTimeline(timeline: AutoloopTimeline): AutoloopTimeline {
    if (!this.isEnabled()) return timeline;

    // Le tempo Ableton Link remplace le BPM de la timeline
    const synced = { ...timeline };
    // Note: AutoloopTimeline n'a pas de champ bpm, mais on peut l'ajouter
    // si nécessaire pour la synchronisation. Pour l'instant, on retourne
    // simplement la timeline inchangée (le tempo est géré par le moteur).
    return synced;
  }

  /**
   * Notifie le callback de mise à jour.
   */
  private notifyUpdate(): void {
    this.options.onUpdate(this.getState());
  }

  /**
   * Libère les ressources.
   */
  dispose(): void {
    if (this.link) {
      try {
        this.link.stop();
      } catch { /* best effort */ }
    }
    this.link = null;
    this.enabled = false;
    this.initialized = false;
  }
}

/**
 * Instance singleton du gestionnaire Ableton Link.
 * Utilisée par l'autoscript pour partager la synchronisation globale.
 */
export const abletonLinkManager = new AbletonLinkManager();

/**
 * Initialise Ableton Link si le package est disponible.
 * Retourne true si l'initialisation a réussi, false sinon.
 */
export async function initAbletonLink(options?: AbletonLinkOptions): Promise<boolean> {
  if (options) {
    Object.assign(abletonLinkManager['options'], options);
  }
  return abletonLinkManager.init();
}

/**
 * Active/désactive la synchronisation Ableton Link.
 */
export function setAbletonLinkEnabled(enabled: boolean): void {
  if (enabled) {
    abletonLinkManager.enable();
  } else {
    abletonLinkManager.disable();
  }
}

/**
 * Retourne l'état courant de la synchronisation Ableton Link.
 */
export function getAbletonLinkState(): AbletonLinkState {
  return abletonLinkManager.getState();
}

/**
 * Définit le tempo Ableton Link.
 */
export function setAbletonLinkTempo(bpm: number): void {
  abletonLinkManager.setTempo(bpm);
}

/**
 * Retourne le tempo Ableton Link.
 */
export function getAbletonLinkTempo(): number {
  return abletonLinkManager.getTempo();
}

/**
 * Vérifie si Ableton Link est disponible.
 */
export function isAbletonLinkAvailable(): boolean {
  return abletonLinkManager['link'] !== null;
}

/**
 * Vérifie si Ableton Link est activé.
 */
export function isAbletonLinkEnabled(): boolean {
  return abletonLinkManager.isEnabled();
}