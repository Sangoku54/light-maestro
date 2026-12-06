/**
 * Bridge VirtualDJ → Light Maestro (OSC sur UDP).
 *
 * VirtualDJ publie l'état de ses decks vers `listen`; Light Maestro ne pilote
 * pas le transport DJ automatiquement. `host`/`port` décrivent l'endpoint OSC
 * de VirtualDJ et sont utilisés uniquement par `sendPacket`, pour les futures
 * requêtes explicites. Le parseur binaire existant reste la source unique de
 * vérité OSC (messages, bundles, padding et gardes de bornes).
 *
 * Configuration d'environnement :
 *   VDJ_OSC_HOST=127.0.0.1  VDJ_OSC_PORT=9000  VDJ_OSC_LISTEN=9001
 *
 * Ce module n'importe pas Electron : la machine d'état et le mapping sont
 * testables sans application, et aucun socket n'est ouvert par le constructeur.
 */

import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import {
  OscParseError,
  parseOscPacket,
  type OscMessage,
  type OscPacket,
} from '../osc/osc-parser';

export const DEFAULT_DJ_HOST = '127.0.0.1';
export const DEFAULT_DJ_PORT = 9000;
export const DEFAULT_DJ_LISTEN = 9001;
export const MAX_DJ_DECKS = 64;

export interface DjOscMapping {
  play: string;
  bpm: string;
  phase: string;
  beatPosition: string;
  elapsed: string;
  title: string;
  duration: string;
  trackId: string;
}

export const DEFAULT_DJ_OSC_MAPPING: Readonly<DjOscMapping> = Object.freeze({
  play: '/deck/{deck}/play',
  bpm: '/deck/{deck}/bpm',
  phase: '/deck/{deck}/phase',
  beatPosition: '/deck/{deck}/beat',
  elapsed: '/deck/{deck}/time',
  title: '/deck/{deck}/title',
  duration: '/deck/{deck}/duration',
  trackId: '/deck/{deck}/track',
});

const DJ_OSC_FIELDS = Object.keys(DEFAULT_DJ_OSC_MAPPING) as Array<keyof DjOscMapping>;

export interface DjBridgeConfig {
  /** Écoute UDP active. Le socket est démarré par DjManager.start(). */
  enabled: boolean;
  /** Hôte OSC de VirtualDJ (destination des paquets sortants explicites). */
  host: string;
  /** Port OSC de VirtualDJ. */
  port: number;
  /** Port local sur lequel VirtualDJ publie l'état des decks. */
  listen: number;
  mapping: DjOscMapping;
}

export interface DjBridgeConfigInput {
  enabled?: boolean;
  host?: string;
  port?: number;
  listen?: number;
  mapping?: Partial<DjOscMapping>;
}

export interface DjDeckState {
  deck: number;
  playing: boolean;
  bpm: number;
  /** Phase dans la noire, bornée à 0..1. */
  phase: number;
  /** Position absolue en beats, fraction comprise. */
  beatPosition: number;
  /** Identifiant fourni par /track, ou null si VirtualDJ ne le publie pas. */
  trackId: string | null;
  title: string;
  /** Temps écoulé et durée, en secondes. */
  elapsed: number;
  duration: number;
  updatedAt: number | null;
}

export interface DjBridgeState {
  running: boolean;
  starting: boolean;
  /** Devient vrai à la première mise à jour de deck valide reçue. */
  connected: boolean;
  masterDeck: number;
  /** Copie du deck sélectionné : lecture directe du tempo/transport master. */
  master: DjDeckState;
  decks: Record<number, DjDeckState>;
  config: DjBridgeConfig;
  lastMessageAt: number | null;
  lastError: string | null;
  messagesReceived: number;
  malformedPackets: number;
}

/** Alias court pour les consommateurs qui n'ont pas besoin du nom complet. */
export type DjState = DjBridgeState;

export interface DjDeckUpdate {
  deck: number;
  field: keyof DjOscMapping;
  value: boolean | number | string | null;
}

interface CompiledMapping {
  field: keyof DjOscMapping;
  pattern: RegExp;
}

function cloneConfig(config: DjBridgeConfig): DjBridgeConfig {
  return { ...config, mapping: { ...config.mapping } };
}

export function createDjDeckState(deck: number): DjDeckState {
  return {
    deck,
    playing: false,
    bpm: 0,
    phase: 0,
    beatPosition: 0,
    trackId: null,
    title: '',
    elapsed: 0,
    duration: 0,
    updatedAt: null,
  };
}

function assertDeck(deck: number): number {
  if (!Number.isInteger(deck) || deck < 1 || deck > MAX_DJ_DECKS) {
    throw new Error(`Deck DJ invalide : ${deck} (1..${MAX_DJ_DECKS} attendu)`);
  }
  return deck;
}

function normalizeHost(value: string): string {
  const host = value.trim();
  if (!host || host.length > 255 || /[\s/\0]/.test(host)) {
    throw new Error('Hôte OSC VirtualDJ invalide');
  }
  return host;
}

function normalizePort(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${label} invalide : ${value} (1..65535 attendu)`);
  }
  return value;
}

function envPort(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : fallback;
}

function normalizeMapping(mapping: DjOscMapping): DjOscMapping {
  const result = {} as DjOscMapping;
  for (const field of DJ_OSC_FIELDS) {
    const address = mapping[field];
    if (
      typeof address !== 'string' ||
      address.length < 2 ||
      address.length > 512 ||
      !address.startsWith('/') ||
      /[\s\0]/.test(address) ||
      !/(?:\{deck\}|<n>)/.test(address)
    ) {
      throw new Error(`Mapping OSC '${field}' invalide : une adresse avec {deck} est attendue`);
    }
    result[field] = address;
  }
  return result;
}

/**
 * Résout une configuration partielle. Les valeurs IPC invalides sont rejetées ;
 * une variable d'environnement invalide retombe sur le défaut sans empêcher le
 * démarrage de l'application.
 */
export function resolveDjConfig(
  input: DjBridgeConfigInput = {},
  env: NodeJS.ProcessEnv = process.env,
): DjBridgeConfig {
  let host = DEFAULT_DJ_HOST;
  try {
    host = normalizeHost(env.VDJ_OSC_HOST ?? DEFAULT_DJ_HOST);
  } catch {
    // Configuration externe non bloquante.
  }
  if (input.host !== undefined) host = normalizeHost(input.host);

  const port = input.port !== undefined
    ? normalizePort(input.port, 'Port OSC VirtualDJ')
    : envPort(env.VDJ_OSC_PORT, DEFAULT_DJ_PORT);
  const listen = input.listen !== undefined
    ? normalizePort(input.listen, 'Port d\'écoute VirtualDJ')
    : envPort(env.VDJ_OSC_LISTEN, DEFAULT_DJ_LISTEN);

  return {
    enabled: input.enabled ?? true,
    host,
    port,
    listen,
    mapping: normalizeMapping({
      ...DEFAULT_DJ_OSC_MAPPING,
      ...input.mapping,
    }),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileDjMapping(mapping: DjOscMapping): CompiledMapping[] {
  return DJ_OSC_FIELDS.map((field) => {
    const template = mapping[field];
    const source = template
      .split(/(?:\{deck\}|<n>)/)
      .map(escapeRegExp)
      .join('([1-9]\\d{0,2})');
    return { field, pattern: new RegExp(`^${source}$`) };
  });
}

function firstNumber(msg: OscMessage): number | null {
  const arg = msg.args[0];
  if (!arg) return null;
  if (arg.type === 'i' || arg.type === 'f') {
    return Number.isFinite(arg.value) ? arg.value : null;
  }
  if (arg.type === 's' && arg.value.trim() !== '') {
    const value = Number(arg.value);
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

function firstBoolean(msg: OscMessage): boolean | null {
  const arg = msg.args[0];
  if (!arg) return true;
  if (arg.type === 'T' || arg.type === 'F') return arg.value;
  if (arg.type === 'i' || arg.type === 'f') {
    return Number.isFinite(arg.value) ? arg.value !== 0 : null;
  }
  if (arg.type === 's') {
    const value = arg.value.trim().toLowerCase();
    if (['1', 'true', 'on', 'play', 'playing'].includes(value)) return true;
    if (['0', 'false', 'off', 'pause', 'paused', 'stop', 'stopped'].includes(value)) return false;
  }
  return null;
}

function firstText(msg: OscMessage): string | null {
  const arg = msg.args[0];
  if (!arg) return null;
  if (arg.type === 's') return arg.value;
  if ((arg.type === 'i' || arg.type === 'f') && Number.isFinite(arg.value)) {
    return String(arg.value);
  }
  return null;
}

function validFieldValue(field: keyof DjOscMapping, msg: OscMessage): boolean | number | string | null | undefined {
  if (field === 'play') return firstBoolean(msg);
  if (field === 'title') return firstText(msg);
  if (field === 'trackId') {
    if (!msg.args[0]) return undefined;
    const value = firstText(msg);
    return value === null ? undefined : value || null;
  }

  const value = firstNumber(msg);
  if (value === null) return undefined;
  switch (field) {
    case 'bpm':
      return value > 0 ? value : undefined;
    case 'phase':
      return value >= 0 && value <= 1 ? value : undefined;
    case 'beatPosition':
    case 'elapsed':
    case 'duration':
      return value >= 0 ? value : undefined;
    default:
      return undefined;
  }
}

/**
 * Mappe un message OSC vers une mise à jour atomique d'un deck.
 * Les adresses inconnues, decks hors plage et valeurs incohérentes sont ignorés.
 */
export function mapDjOscMessage(
  msg: OscMessage,
  mapping: DjOscMapping = { ...DEFAULT_DJ_OSC_MAPPING },
): DjDeckUpdate | null {
  const compiled = compileDjMapping(mapping);
  for (const route of compiled) {
    const match = route.pattern.exec(msg.address);
    if (!match) continue;
    const deck = Number(match[1]);
    if (!Number.isInteger(deck) || deck < 1 || deck > MAX_DJ_DECKS) return null;
    const value = validFieldValue(route.field, msg);
    // `null` est une valeur métier uniquement pour un trackId vide.
    if (value === undefined || (value === null && route.field !== 'trackId')) return null;
    return { deck, field: route.field, value: value ?? null };
  }
  return null;
}

function walkOscPacket(packet: OscPacket, visit: (message: OscMessage) => void): void {
  if (packet.kind === 'message') {
    visit(packet.message);
    return;
  }
  for (const element of packet.elements) walkOscPacket(element, visit);
}

/** Décode un datagramme complet, bundles imbriqués compris. */
export function decodeDjOscPacket(
  buffer: Buffer,
  mapping: DjOscMapping = { ...DEFAULT_DJ_OSC_MAPPING },
): DjDeckUpdate[] {
  const updates: DjDeckUpdate[] = [];
  walkOscPacket(parseOscPacket(buffer), (message) => {
    const update = mapDjOscMessage(message, mapping);
    if (update) updates.push(update);
  });
  return updates;
}

export function createDjBridgeState(
  config: DjBridgeConfig,
  masterDeck = 1,
): DjBridgeState {
  assertDeck(masterDeck);
  const deck = createDjDeckState(masterDeck);
  return {
    running: false,
    starting: false,
    connected: false,
    masterDeck,
    master: { ...deck },
    decks: { [masterDeck]: deck },
    config: cloneConfig(config),
    lastMessageAt: null,
    lastError: null,
    messagesReceived: 0,
    malformedPackets: 0,
  };
}

/** Transition pure : un update n'affecte que son deck, puis resynchronise master. */
export function reduceDjState(
  state: DjBridgeState,
  update: DjDeckUpdate,
  receivedAt = Date.now(),
): DjBridgeState {
  const deckNumber = assertDeck(update.deck);
  const previous = state.decks[deckNumber] ?? createDjDeckState(deckNumber);
  const deck: DjDeckState = { ...previous, updatedAt: receivedAt };

  switch (update.field) {
    case 'play':
      if (typeof update.value !== 'boolean') return state;
      deck.playing = update.value;
      break;
    case 'bpm':
      if (typeof update.value !== 'number') return state;
      deck.bpm = update.value;
      break;
    case 'phase':
      if (typeof update.value !== 'number') return state;
      deck.phase = update.value;
      break;
    case 'beatPosition':
      if (typeof update.value !== 'number') return state;
      deck.beatPosition = update.value;
      break;
    case 'elapsed':
      if (typeof update.value !== 'number') return state;
      deck.elapsed = update.value;
      break;
    case 'duration':
      if (typeof update.value !== 'number') return state;
      deck.duration = update.value;
      break;
    case 'title':
      if (typeof update.value !== 'string') return state;
      deck.title = update.value;
      break;
    case 'trackId':
      if (update.value !== null && typeof update.value !== 'string') return state;
      deck.trackId = update.value;
      break;
  }

  const decks = { ...state.decks, [deckNumber]: deck };
  return {
    ...state,
    decks,
    master: { ...decks[state.masterDeck] },
  };
}

/** Transition pure de sélection du master : conservation de tous les decks. */
export function selectDjMasterDeck(state: DjBridgeState, deckNumber: number): DjBridgeState {
  assertDeck(deckNumber);
  const deck = state.decks[deckNumber] ?? createDjDeckState(deckNumber);
  return {
    ...state,
    masterDeck: deckNumber,
    decks: { ...state.decks, [deckNumber]: deck },
    master: { ...deck },
  };
}

export function cloneDjState(state: DjBridgeState): DjBridgeState {
  const decks: Record<number, DjDeckState> = {};
  for (const [deck, value] of Object.entries(state.decks)) {
    decks[Number(deck)] = { ...value };
  }
  return {
    ...state,
    decks,
    master: { ...state.master },
    config: cloneConfig(state.config),
  };
}

export class DjManager extends EventEmitter {
  private socket: dgram.Socket | null = null;
  private state: DjBridgeState;

  constructor(config: DjBridgeConfigInput = {}) {
    super();
    this.state = createDjBridgeState(resolveDjConfig(config));
  }

  getState(): DjBridgeState {
    return cloneDjState(this.state);
  }

  getConfig(): DjBridgeConfig {
    return cloneConfig(this.state.config);
  }

  /** Ouvre l'écoute UDP. Aucun appel réseau n'a lieu avant cette méthode. */
  start(): DjBridgeState {
    if (!this.state.config.enabled || this.socket) return this.getState();

    const socket = dgram.createSocket('udp4');
    this.socket = socket;
    this.commit({
      ...this.state,
      starting: true,
      running: false,
      connected: false,
      lastError: null,
    });

    socket.on('listening', () => {
      if (this.socket !== socket) return;
      this.commit({
        ...this.state,
        starting: false,
        running: true,
        lastError: null,
      });
      console.log(`[dj] écoute OSC VirtualDJ sur UDP ${this.state.config.listen}`);
    });

    socket.on('error', (error: Error) => {
      if (this.socket !== socket) return;
      this.socket = null;
      try { socket.close(); } catch { /* socket déjà fermé */ }
      this.commit({
        ...this.state,
        starting: false,
        running: false,
        connected: false,
        lastError: error.message,
      });
      console.error('[dj] erreur UDP VirtualDJ:', error.message);
    });

    socket.on('message', (buffer: Buffer) => {
      if (this.socket === socket) this.handleDatagram(buffer);
    });

    try {
      socket.bind(this.state.config.listen, '0.0.0.0');
    } catch (error) {
      this.socket = null;
      const message = error instanceof Error ? error.message : String(error);
      this.commit({
        ...this.state,
        starting: false,
        running: false,
        lastError: message,
      });
      try { socket.close(); } catch { /* best effort */ }
    }
    return this.getState();
  }

  stop(): DjBridgeState {
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try { socket.close(); } catch { /* socket jamais bindé ou déjà fermé */ }
    }
    this.commit({
      ...this.state,
      starting: false,
      running: false,
      connected: false,
      lastError: null,
    });
    return this.getState();
  }

  dispose(): void {
    this.stop();
    this.removeAllListeners();
  }

  selectMasterDeck(deck: number): DjBridgeState {
    this.commit(selectDjMasterDeck(this.state, deck));
    return this.getState();
  }

  configure(input: DjBridgeConfigInput): DjBridgeState {
    if (!input || typeof input !== 'object') throw new Error('Configuration DJ invalide');
    const previous = this.state.config;
    const config = resolveDjConfig({
      ...input,
      host: input.host ?? previous.host,
      port: input.port ?? previous.port,
      listen: input.listen ?? previous.listen,
      enabled: input.enabled ?? previous.enabled,
      mapping: { ...previous.mapping, ...input.mapping },
    }, {});
    const listenChanged = config.listen !== previous.listen;
    this.commit({ ...this.state, config });

    if (!config.enabled) return this.stop();
    if (listenChanged && this.socket) this.stop();
    if (!this.socket) return this.start();
    return this.getState();
  }

  /**
   * Envoie un paquet OSC déjà encodé à VirtualDJ. Aucun appel automatique : le
   * bridge reste passif tant qu'un consommateur ne demande pas explicitement
   * cette primitive. Le paquet est validé avant émission.
   */
  sendPacket(packet: Buffer): Promise<boolean> {
    if (!this.socket || !this.state.running) return Promise.resolve(false);
    try {
      parseOscPacket(packet);
    } catch {
      return Promise.reject(new Error('Paquet OSC sortant invalide'));
    }
    const socket = this.socket;
    const { host, port } = this.state.config;
    return new Promise((resolve, reject) => {
      socket.send(packet, port, host, (error) => {
        if (error) reject(error);
        else resolve(true);
      });
    });
  }

  private commit(state: DjBridgeState): void {
    this.state = state;
    this.emit('state', this.getState());
  }

  private handleDatagram(buffer: Buffer): void {
    let updates: DjDeckUpdate[];
    try {
      updates = decodeDjOscPacket(buffer, this.state.config.mapping);
    } catch (error) {
      if (!(error instanceof OscParseError)) console.debug('[dj] paquet OSC ignoré:', error);
      this.commit({ ...this.state, malformedPackets: this.state.malformedPackets + 1 });
      return;
    }
    if (updates.length === 0) return;

    const receivedAt = Date.now();
    let next = this.state;
    for (const update of updates) next = reduceDjState(next, update, receivedAt);
    this.commit({
      ...next,
      connected: true,
      lastMessageAt: receivedAt,
      messagesReceived: next.messagesReceived + updates.length,
    });
  }
}

export { DjManager as VirtualDjManager };
