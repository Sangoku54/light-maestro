/**
 * Client Ableton Link pour Light Maestro — processus MAIN.
 *
 * POURQUOI UN PROCESSUS SÉPARÉ ?
 *   Le SDK Ableton Link officiel est GPL-2.0-or-later. L'intégrer dans
 *   Light Maestro rendrait Light Maestro copyleft. On utilise donc un helper
 *   autonome (`helper/link-helper`, GPL-3.0-or-later, code source publié) qui
 *   rejoint la session Link et publie son état sur une socket TCP locale.
 *   Light Maestro reste propriétaire : les deux programmes sont distincts et ne
 *   communiquent que par ce protocole local documenté (lignes JSON).
 *
 * RÔLE DE CE MODULE
 *   - localise le binaire du helper ;
 *   - le lance s'il n'est pas déjà à l'écoute (un autre helper peut tourner :
 *     on s'y connecte alors sans en lancer un second) ;
 *   - lit les lignes JSON et les réémet comme événements 'state' ;
 *   - expose l'état courant au renderer (getState).
 *
 * Le protocole du helper (une ligne JSON par échantillon, ~50 Hz) :
 *   {"bpm":128.0,"phase":0.25,"beat":42.75,"barPhase":0.5,
 *    "playing":true,"peers":1,"timestamp":1763900000000}
 */

import { EventEmitter } from 'events';
import { spawn, type ChildProcess } from 'child_process';
import net from 'net';
import fs from 'fs';

export interface LinkState {
  /** Tempo de la session Link (BPM). */
  bpm: number;
  /** Phase dans la NOIRE (0..1) — c'est elle qui verrouille le rig. */
  phase: number;
  /** Position absolue en temps (double ; partie fractionnaire = phase). */
  beat: number;
  /** Phase dans la mesure à 4 temps (0..1). */
  barPhase: number;
  /** Transport de la session (start/stop sync). */
  playing: boolean;
  /** Nombre d'autres participants Link sur le réseau (0 = personne). */
  peers: number;
  /** Date.now() de l'échantillon (ms epoch) → extrapolation côté renderer. */
  timestamp: number;
}

export interface LinkManagerOptions {
  /** Résout le chemin du binaire du helper (null = absent). */
  resolveHelper: () => string | null;
  /** Port TCP local du helper. */
  port?: number;
}

/** Délai maximal d'attente de la connexion TCP (ms). */
const CONNECT_TIMEOUT_MS = 6000;
/** Intervalle entre deux tentatives de connexion (ms). */
const RETRY_DELAY_MS = 250;

export class LinkManager extends EventEmitter {
  private readonly opts: LinkManagerOptions;
  private readonly port: number;
  private child: ChildProcess | null = null;
  private socket: net.Socket | null = null;
  private buffer = '';
  private state: LinkState | null = null;
  private enabled = false;
  private lastError: string | null = null;

  constructor(opts: LinkManagerOptions) {
    super();
    this.opts = opts;
    this.port = opts.port ?? Number(process.env.LM_LINK_PORT || 20801);
  }

  /** Le helper est-il installé (binaire présent) ? */
  isAvailable(): boolean {
    try {
      const p = this.opts.resolveHelper();
      return !!p && fs.existsSync(p);
    } catch {
      return false;
    }
  }

  getLastError(): string | null {
    return this.lastError;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** État courant, ou null si le helper n'a rien publié. */
  getState(): LinkState | null {
    return this.state;
  }

  /**
   * Active la session Link : connecte au helper (en le lançant si besoin).
   * Lève une erreur explicite si le helper est absent ou injoignable.
   */
  async enable(): Promise<void> {
    if (this.enabled) return;
    const helperPath = this.opts.resolveHelper();
    if (!helperPath || !fs.existsSync(helperPath)) {
      this.lastError = 'composant link-helper absent de l\'installation';
      throw new Error(this.lastError);
    }

    let connected = await this.connectWithRetry(1200);
    if (!connected) {
      // Pas de helper à l'écoute : on le lance et on retente.
      this.spawnHelper(helperPath);
      connected = await this.connectWithRetry(4000);
    }
    if (!connected) {
      this.lastError = `helper Link injoignable sur 127.0.0.1:${this.port}`;
      this.killChild();
      throw new Error(this.lastError);
    }
    this.enabled = true;
    this.lastError = null;
    console.log(`[link] session Link active (helper 127.0.0.1:${this.port})`);
  }

  /**
   * Quitte la session Link : on déconnecte ET on arrête le helper (tant qu'il
   * tourne, il reste un participant Link et pourrait influencer le tempo des
   * autres applications de la session).
   */
  disable(): void {
    this.enabled = false;
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        /* best effort */
      }
      this.socket = null;
    }
    this.buffer = '';
    this.state = null;
    this.killChild();
    console.log('[link] session Link désactivée');
  }

  /** Arrête le helper au quit de l'application. */
  dispose(): void {
    this.disable();
  }

  // ─── Interne ─────────────────────────────────────────────────────────────

  private spawnHelper(helperPath: string): void {
    this.killChild();
    const child = spawn(helperPath, ['--port', String(this.port)], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout?.on('data', (d: Buffer) => {
      const line = d.toString('utf8').trim();
      if (line) console.debug(`[link-helper] ${line}`);
    });
    child.stderr?.on('data', (d: Buffer) => {
      const line = d.toString('utf8').trim();
      if (line) console.warn(`[link-helper] ${line}`);
    });
    child.on('exit', (code) => {
      if (this.child === child) this.child = null;
      if (this.enabled) {
        // Le helper est mort alors qu'on croyait la session active : on le
        // signale au renderer (l'UI repassera en « Link indisponible »).
        this.enabled = false;
        this.state = null;
        this.emit('disconnected', { code });
      }
    });
    child.on('error', (e) => {
      this.lastError = e.message;
      console.warn('[link] impossible de lancer le helper :', e.message);
    });
  }

  private killChild(): void {
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    try {
      child.kill();
    } catch {
      /* best effort */
    }
  }

  /** Tente de se connecter au helper (avec quelques tentatives). */
  private async connectWithRetry(totalMs: number): Promise<boolean> {
    const deadline = Date.now() + totalMs;
    while (Date.now() < deadline) {
      const ok = await this.tryConnect();
      if (ok) return true;
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
    return false;
  }

  private tryConnect(): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: this.port });
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        if (!ok) {
          socket.destroy();
          resolve(false);
        }
      };
      socket.setTimeout(CONNECT_TIMEOUT_MS);
      socket.once('connect', () => {
        socket.setTimeout(0);
        this.socket = socket;
        this.buffer = '';
        socket.on('data', (d: Buffer) => this.onData(d));
        socket.on('error', () => {
          if (this.socket === socket) {
            this.socket = null;
            this.enabled = false;
            this.state = null;
            this.emit('disconnected', { code: null });
          }
        });
        socket.on('close', () => {
          if (this.socket === socket) {
            this.socket = null;
            this.enabled = false;
            this.state = null;
            this.emit('disconnected', { code: null });
          }
        });
        resolve(true);
      });
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
    });
  }

  /** Découpe le flux TCP en lignes JSON. */
  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      const st = parseLinkState(line);
      if (!st) continue;
      this.state = st;
      this.emit('state', st);
    }
  }
}

/**
 * Parse une ligne JSON du helper. Exporté pour les tests.
 * Retourne null si la ligne est illisible ou incomplète.
 */
export function parseLinkState(line: string): LinkState | null {
  let raw: any;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const bpm = Number(raw.bpm);
  const phase = Number(raw.phase);
  if (!Number.isFinite(bpm) || bpm <= 0 || !Number.isFinite(phase)) return null;
  const beat = Number(raw.beat);
  const barPhase = Number(raw.barPhase);
  const peers = Number(raw.peers);
  const timestamp = Number(raw.timestamp);
  return {
    bpm,
    phase,
    beat: Number.isFinite(beat) ? beat : 0,
    barPhase: Number.isFinite(barPhase) ? barPhase : 0,
    playing: raw.playing === true,
    peers: Number.isFinite(peers) ? peers : 0,
    timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
  };
}
