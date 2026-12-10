import AutoscriptWorker from '../workers/autoscript-worker?worker&inline';
import type { AutoloopTimeline } from './autoloop-types';
import type { CueInput, DmxFixtureDefinition } from '../hooks/dmx-cues';
import type { PatchedFixture } from '../stores/showStore';

export interface AutoscriptWorkInput {
  cues: CueInput[];
  patchedFixtures: PatchedFixture[];
  fixtureDefs: Map<string, DmxFixtureDefinition>;
  universes: { id: string }[];
  targetBars: number;
  bpm: number;
  positions?: Record<string, { centerPan?: number; centerTilt?: number }>;
}

function stableValue(value: any): any {
  if (value instanceof Map) {
    return [...value.entries()]
      .map(([key, entry]) => [String(key), stableValue(entry)])
      .sort(([a], [b]) => String(a).localeCompare(String(b)));
  }
  if (value instanceof Set) return [...value].map(stableValue).sort();
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

export function autoscriptCacheKey(input: AutoscriptWorkInput): string {
  return JSON.stringify(stableValue(input));
}

const CACHE_LIMIT = 48;
const cache = new Map<string, AutoloopTimeline[]>();
const pending = new Map<string, Promise<AutoloopTimeline[]>>();
let worker: Worker | null = null;
let workerDisabled = false;
let requestId = 0;

function getWorker(): Worker | null {
  if (workerDisabled || typeof Worker === 'undefined') return null;
  // Le build Electron charge index.html en file://. Le Worker inline de Vite
  // tente alors un worker blob: puis data:, tous deux refusés par la CSP du
  // document. Ne jamais le construire dans ce contexte : le repli synchrone
  // est volontaire et évite l'App Crash à l'ouverture d'un widget/preset.
  if (typeof window !== 'undefined' && window.location?.protocol === 'file:') {
    workerDisabled = true;
    return null;
  }
  if (!worker) {
    try {
      worker = new AutoscriptWorker();
    } catch (error) {
      // CSP restrictive ou environnement sans Worker : une exception de
      // constructeur est synchrone et ne serait PAS rattrapée par un .catch()
      // placé après `runInWorker(input)`.
      workerDisabled = true;
      console.warn('[autoscript] Worker indisponible — génération synchrone', error);
      return null;
    }
  }
  return worker;
}

function remember(key: string, timelines: AutoloopTimeline[]): AutoloopTimeline[] {
  cache.delete(key);
  cache.set(key, timelines);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  return timelines;
}

function runInWorker(input: AutoscriptWorkInput): Promise<AutoloopTimeline[]> {
  const engine = getWorker();
  if (!engine) return Promise.reject(new Error('Worker indisponible'));
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      engine.removeEventListener('message', onMessage);
      engine.removeEventListener('error', onError);
    };
    const disableWorker = () => {
      workerDisabled = true;
      if (worker === engine) worker = null;
      try { engine.terminate(); } catch { /* best effort */ }
    };
    const onMessage = (event: MessageEvent) => {
      if (event.data?.id !== id) return;
      cleanup();
      if (event.data.error) reject(new Error(event.data.error));
      else resolve(event.data.timelines);
    };
    const onError = (event: ErrorEvent) => {
      cleanup();
      disableWorker();
      reject(event.error ?? new Error(event.message));
    };
    engine.addEventListener('message', onMessage);
    engine.addEventListener('error', onError);
    timer = setTimeout(() => {
      cleanup();
      disableWorker();
      reject(new Error('Worker autoscript timeout'));
    }, 15000);
    engine.postMessage({ id, input: { ...input, fixtureDefs: [...input.fixtureDefs.entries()] } });
  });
}

/** Cache + déduplication, avec repli synchrone si le Worker ne peut pas démarrer. */
export function generateAutoscriptWithCache(
  input: AutoscriptWorkInput,
  fallback: () => AutoloopTimeline[],
): Promise<AutoloopTimeline[]> {
  const key = autoscriptCacheKey(input);
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return Promise.resolve(cached);
  }
  const current = pending.get(key);
  if (current) return current;
  // Promise.resolve().then(...) capture AUSSI une exception synchrone du
  // constructeur Worker (CSP) et bascule sur le calcul local au lieu de
  // laisser l'erreur remonter jusqu'à l'ErrorBoundary de l'application.
  const job = Promise.resolve()
    .then(() => runInWorker(input))
    .catch(() => fallback())
    .then((timelines) => remember(key, timelines))
    .finally(() => { pending.delete(key); });
  pending.set(key, job);
  return job;
}

export function clearAutoscriptCache(): void {
  cache.clear();
  pending.clear();
}

/**
 * Génère les timelines en Worker, avec déduplication par contenu complet.
 *
 * L'ancien chemin « incrémental » fusionnait des sections générées isolément.
 * Il n'était PAS équivalent à une génération complète : les bornes de sections
 * sont en secondes alors que les clés sont en beats, les rampes dépendent de la
 * section précédente et une nouvelle catégorie de fixtures pouvait disparaître.
 * Deux presets au même découpage pouvaient donc rejouer des clés mélangées.
 *
 * On conserve ce nom d'API pour les appelants, mais toute entrée différente est
 * régénérée intégralement. Le cache exact évite toujours les calculs redondants
 * et le Worker garde cette régénération hors du thread UI (~150 ms sur Yolo).
 */
export function generateAutoscriptIncrementalWithCache(
  input: AutoscriptWorkInput,
  fallback: (input: AutoscriptWorkInput) => AutoloopTimeline[],
): Promise<AutoloopTimeline[]> {
  return generateAutoscriptWithCache(input, () => fallback(input));
}
