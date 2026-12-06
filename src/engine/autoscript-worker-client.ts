import AutoscriptWorker from '../workers/autoscript-worker?worker&inline';
import { closeAutoloopLoop } from './autoscript-generator';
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
let requestId = 0;

function getWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (!worker) {
    worker = new AutoscriptWorker();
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
    const onMessage = (event: MessageEvent) => {
      if (event.data?.id !== id) return;
      engine.removeEventListener('message', onMessage);
      engine.removeEventListener('error', onError);
      if (event.data.error) reject(new Error(event.data.error));
      else resolve(event.data.timelines);
    };
    const onError = (event: ErrorEvent) => {
      engine.removeEventListener('message', onMessage);
      engine.removeEventListener('error', onError);
      reject(event.error ?? new Error(event.message));
    };
    engine.addEventListener('message', onMessage);
    engine.addEventListener('error', onError);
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
  const job = runInWorker(input)
    .catch(() => fallback())
    .then((timelines) => remember(key, timelines))
    .finally(() => { pending.delete(key); });
  pending.set(key, job);
  return job;
}

export function clearAutoscriptCache(): void {
  cache.clear();
  pending.clear();
  incrementalCache.clear();
}

interface IncrementalEntry {
  input: AutoscriptWorkInput;
  timelines: AutoloopTimeline[];
}

const incrementalCache = new Map<string, IncrementalEntry>();

function sectionRanges(input: AutoscriptWorkInput): Array<{ start: number; end: number }> | null {
  if (input.cues.length === 0) return null;
  const ranges = input.cues.map((cue) => {
    if (!Number.isFinite(cue.sectionStart) || !Number.isFinite(cue.sectionEnd)) return null;
    return { start: cue.sectionStart!, end: cue.sectionEnd! };
  }).filter((range): range is { start: number; end: number } => range !== null);
  if (ranges.length === 0) return null;
  return [...new Map(ranges.map((range) => [`${range.start}:${range.end}`, range])).values()]
    .sort((a, b) => a.start - b.start);
}

function timelineTarget(timeline: AutoloopTimeline): string {
  return `${timeline.category}|${timeline.universeId ?? timeline.universe ?? 0}`;
}

function dedupeTimelineKeys(keys: AutoloopTimeline['keys']): AutoloopTimeline['keys'] {
  const byAddress = new Map<string, AutoloopTimeline['keys'][number]>();
  for (const key of keys) byAddress.set(`${key.channel}@${key.beat.toFixed(8)}`, key);
  return [...byAddress.values()].sort((a, b) => a.beat - b.beat);
}

/** Génération incrémentale : sections changées + leur frontière suivante. */
function incrementalBaseKey(input: AutoscriptWorkInput): string {
  return JSON.stringify(stableValue({
    ...input,
    cues: input.cues.map((cue) => ({ sectionStart: cue.sectionStart, sectionEnd: cue.sectionEnd })),
  }));
}

export async function generateAutoscriptIncrementalWithCache(
  input: AutoscriptWorkInput,
  fallback: (input: AutoscriptWorkInput) => AutoloopTimeline[],
): Promise<AutoloopTimeline[]> {
  const key = incrementalBaseKey(input);
  const ranges = sectionRanges(input);
  const previous = incrementalCache.get(key);
  if (!previous || !ranges) {
    const timelines = await generateAutoscriptWithCache(input, () => fallback(input));
    if (ranges) incrementalCache.set(key, { input, timelines });
    return timelines;
  }

  const oldRanges = sectionRanges(previous.input);
  if (!oldRanges || oldRanges.length !== ranges.length) {
    const timelines = await generateAutoscriptWithCache(input, () => fallback(input));
    incrementalCache.set(key, { input, timelines });
    return timelines;
  }

  const patchChanged = JSON.stringify(stableValue({ ...input, cues: [] })) !==
    JSON.stringify(stableValue({ ...previous.input, cues: [] }));
  if (patchChanged) {
    const timelines = await generateAutoscriptWithCache(input, () => fallback(input));
    incrementalCache.set(key, { input, timelines });
    return timelines;
  }

  const oldCuesBySection = new Map<number, CueInput[]>();
  for (const cue of previous.input.cues) oldCuesBySection.set(cue.sectionStart!, [
    ...(oldCuesBySection.get(cue.sectionStart!) ?? []), cue,
  ]);
  const currentCuesBySection = new Map<number, CueInput[]>();
  for (const cue of input.cues) currentCuesBySection.set(cue.sectionStart!, [
    ...(currentCuesBySection.get(cue.sectionStart!) ?? []), cue,
  ]);
  const changed = new Set<number>();
  for (let index = 0; index < ranges.length; index++) {
    const oldCues = oldCuesBySection.get(ranges[index].start) ?? [];
    const currentCues = currentCuesBySection.get(ranges[index].start) ?? [];
    if (JSON.stringify(stableValue(oldCues)) !== JSON.stringify(stableValue(currentCues))) changed.add(index);
  }
  if (changed.size === 0) return previous.timelines;

  // Inclut la section suivante : sa rampe de départ dépend de la précédente.
  const boundaries = new Set<number>();
  for (const index of changed) {
    boundaries.add(index);
    if (index + 1 < ranges.length) boundaries.add(index + 1);
  }

  const replacements = new Map<string, AutoloopTimeline>();
  for (const index of boundaries) {
    const sectionInput: AutoscriptWorkInput = {
      ...input,
      cues: currentCuesBySection.get(ranges[index].start) ?? [],
    };
    const sectionTimelines = await generateAutoscriptWithCache(sectionInput, () => fallback(sectionInput));
    for (const timeline of sectionTimelines) {
      const target = timelineTarget(timeline);
      const previousReplacement = replacements.get(target);
      if (previousReplacement) {
        previousReplacement.keys.push(...timeline.keys);
      } else {
        replacements.set(target, { ...timeline, keys: [...timeline.keys] });
      }
    }
  }

  const changedRanges = [...boundaries].map((index) => ranges[index]);
  return previous.timelines.map((oldTimeline) => {
    const replacement = replacements.get(timelineTarget(oldTimeline));
    const retained = oldTimeline.keys.filter((key) =>
      !changedRanges.some((range) => key.beat >= range.start && key.beat < range.end),
    );
    const keys = dedupeTimelineKeys([...retained, ...(replacement?.keys ?? [])]);
    closeAutoloopLoop(keys, oldTimeline.bars * 4);
    const deduped = dedupeTimelineKeys(keys);
    keys.splice(0, keys.length, ...deduped);
    return replacement ? { ...replacement, keys } : { ...oldTimeline, keys };
  });
}
