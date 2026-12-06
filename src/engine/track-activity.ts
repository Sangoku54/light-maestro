export interface TrackActivityInput {
  currentTime: number;
  timelineCount?: number;
  overrideCues?: Array<{ time: number }>;
  fixtureTracks?: any[];
  entryTracks?: any[][];
}

function activeEntries(tracks: any[] | undefined, time: number): boolean {
  return (tracks ?? []).some((track) =>
    (track?.entries ?? []).some((entry: any) => time >= entry.time && time < entry.endTime),
  );
}

function activeFixtureTracks(tracks: any[] | undefined, time: number): boolean {
  return (tracks ?? []).some((track) =>
    ['movementBlocks', 'colorBlocks', 'dimmerBlocks', 'strobeBlocks'].some((field) =>
      (track?.[field] ?? []).some((entry: any) => time >= entry.time && time < entry.endTime),
    ) || Object.keys(track?.channelOverrides ?? {}).length > 0,
  );
}

/** Vrai si une piste/timeline doit continuer même sans cue autoscript active. */
export function hasTrackActivityAt(input: TrackActivityInput): boolean {
  if ((input.timelineCount ?? 0) > 0) return true;
  if ((input.overrideCues ?? []).some((cue) => cue.time <= input.currentTime)) return true;
  if ((input.entryTracks ?? []).some((tracks) => activeEntries(tracks, input.currentTime))) return true;
  return activeFixtureTracks(input.fixtureTracks, input.currentTime);
}
