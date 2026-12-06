import { cuesToAutoloopTimelineList } from '../engine/autoscript-bridge';

self.onmessage = (event: MessageEvent) => {
  const { id, input } = event.data;
  try {
    const timelines = cuesToAutoloopTimelineList(
      input.cues,
      input.patchedFixtures,
      new Map(input.fixtureDefs),
      input.universes,
      input.targetBars,
      input.bpm,
      input.positions,
    );
    (self as any).postMessage({ id, timelines });
  } catch (error) {
    (self as any).postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
