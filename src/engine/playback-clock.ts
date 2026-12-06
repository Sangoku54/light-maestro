export function resolvePlaybackTime(
  hasAudio: boolean,
  audioPaused: boolean,
  audioCurrentTime: number,
  startWallMs: number,
  nowMs: number,
): number {
  if (hasAudio && !audioPaused) return audioCurrentTime;
  return (nowMs - startWallMs) / 1000;
}

export interface SongAudioClockState {
  currentTime: number;
  audioStartTime: number;
  startWallMs: number;
  audioWasRunning: boolean;
}

/** Horloge utilisée par SongPresetPlayer : suspend/reprend sans retour arrière. */
export function advanceSongAudioClock(
  state: SongAudioClockState,
  input: {
    hasAudio: boolean;
    audioState: AudioContextState | 'running' | 'suspended' | 'closed';
    audioCurrentTime: number;
    nowMs: number;
  },
): SongAudioClockState {
  const running = input.hasAudio && input.audioState === 'running';
  let audioStartTime = state.audioStartTime;
  let startWallMs = state.startWallMs;
  let currentTime = state.currentTime;

  if (running) {
    if (!state.audioWasRunning) audioStartTime = input.audioCurrentTime - currentTime;
    const audioTime = Math.max(0, input.audioCurrentTime - audioStartTime);
    startWallMs = input.nowMs - audioTime * 1000;
    currentTime = resolvePlaybackTime(true, false, audioTime, startWallMs, input.nowMs);
  } else {
    currentTime = resolvePlaybackTime(input.hasAudio, true, 0, startWallMs, input.nowMs);
  }

  return {
    currentTime,
    audioStartTime,
    startWallMs,
    audioWasRunning: running,
  };
}
