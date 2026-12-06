import { useEffect, useMemo, useState } from 'react';
import { cuesToAutoloopTimelineList } from '../engine/autoscript-bridge';
import { autoscriptCacheKey, generateAutoscriptWithCache, type AutoscriptWorkInput } from '../engine/autoscript-worker-client';
import type { AutoloopTimeline } from '../engine/autoloop-types';

/** Génère les timelines en Worker, avec cache et fallback synchrone. */
export function useAutoscriptTimelines(input: AutoscriptWorkInput, enabled = true): AutoloopTimeline[] {
  const [timelines, setTimelines] = useState<AutoloopTimeline[]>([]);
  const key = useMemo(() => autoscriptCacheKey(input), [input]);

  useEffect(() => {
    if (!enabled || input.cues.length === 0 || input.patchedFixtures.length === 0 || input.fixtureDefs.size === 0) {
      setTimelines([]);
      return;
    }
    let cancelled = false;
    void generateAutoscriptWithCache(input, () => cuesToAutoloopTimelineList(
      input.cues,
      input.patchedFixtures,
      input.fixtureDefs,
      input.universes,
      input.targetBars,
      input.bpm,
      input.positions,
    )).then((result) => {
      if (!cancelled) setTimelines(result);
    }).catch((error) => {
      console.warn('[autoscript] generation failed; using legacy playback', error);
      if (!cancelled) setTimelines([]);
    });
    return () => { cancelled = true; };
  }, [key, enabled]);

  return timelines;
}
