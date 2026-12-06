import { describe, expect, it } from 'vitest';
import { advanceSongAudioClock } from '../engine/playback-clock';
import { hasTrackActivityAt } from '../engine/track-activity';
import {
  applyEmissionFallbackMask,
  fixtureChannelFamilies,
  optimizedChannelAllowed,
} from '../engine/autoscript-channel-mask';
import type { FixtureChannelAnalysis } from '../engine/fixture-analyzer';

describe('audit ciblé — horloge audio réelle', () => {
  it('running → suspended → running ne recule jamais', () => {
    const running = advanceSongAudioClock({
      currentTime: 2, audioStartTime: 0, startWallMs: 0, audioWasRunning: true,
    }, { hasAudio: true, audioState: 'running', audioCurrentTime: 3, nowMs: 1100 });
    expect(running.currentTime).toBe(3);

    const suspended = advanceSongAudioClock(running, {
      hasAudio: true, audioState: 'suspended', audioCurrentTime: 3, nowMs: 2100,
    });
    expect(suspended.currentTime).toBe(4); // l'horloge murale continue

    const resumed = advanceSongAudioClock(suspended, {
      hasAudio: true, audioState: 'running', audioCurrentTime: 3.2, nowMs: 2600,
    });
    expect(resumed.currentTime).toBe(4); // pas de retour à 3.2

    const later = advanceSongAudioClock(resumed, {
      hasAudio: true, audioState: 'running', audioCurrentTime: 3.7, nowMs: 3100,
    });
    expect(later.currentTime).toBe(4.5);
    expect(later.currentTime).toBeGreaterThanOrEqual(resumed.currentTime);
  });
});

describe('audit ciblé — activité hors cues', () => {
  it('une piste est active avant/après les cues, jamais hors de sa plage', () => {
    const entryTracks = [[{ entries: [{ time: 12, endTime: 16 }] }]];
    expect(hasTrackActivityAt({ currentTime: 11, entryTracks })).toBe(false);
    expect(hasTrackActivityAt({ currentTime: 12, entryTracks })).toBe(true);
    expect(hasTrackActivityAt({ currentTime: 15.9, entryTracks })).toBe(true);
    expect(hasTrackActivityAt({ currentTime: 16, entryTracks })).toBe(false);
  });

  it('timeline seule et channelOverrides seuls restent actifs', () => {
    expect(hasTrackActivityAt({ currentTime: 100, timelineCount: 1 })).toBe(true);
    expect(hasTrackActivityAt({
      currentTime: 100,
      fixtureTracks: [{ channelOverrides: { 5: 0 } }],
    })).toBe(true);
  });
});

describe('audit ciblé — fallback RGB-only', () => {
  const fa = {
    fixture: { id: 'rgb', startAddress: 1, channelCount: 4 },
    panOffsets: [0], tiltOffsets: [], panFineOffsets: [null], tiltFineOffsets: [],
    rgbOffsets: [1, 2, 3], rgbSegments: [], wheelOffset: null,
    intensityOffset: null, intensityFineOffset: null, ledIntensityOffsets: [],
    strobeOffset: null, shutterOffset: null,
    cmyOffsets: { c: null, m: null, y: null }, whitePixels: [],
    extraColourChannels: [], auxColourChannels: [], laserGateOffsets: [],
  } as unknown as FixtureChannelAnalysis;
  const families = fixtureChannelFamilies(fa, 1);

  it('dimmer à zéro conserve le masque RGB, pas le mouvement', () => {
    const explicit = new Set<number>();
    applyEmissionFallbackMask(families, { dimmer: true }, explicit);
    const priority = { dimmer: true, channels: explicit };
    expect(optimizedChannelAllowed(2, families, priority)).toBe(false);
    expect(optimizedChannelAllowed(3, families, priority)).toBe(false);
    expect(optimizedChannelAllowed(4, families, priority)).toBe(false);
    expect(optimizedChannelAllowed(1, families, priority)).toBe(true);
  });

  it('strobe simulé conserve aussi le masque RGB', () => {
    const explicit = new Set<number>();
    applyEmissionFallbackMask(families, { strobe: true }, explicit);
    expect(optimizedChannelAllowed(2, families, { strobe: true, channels: explicit })).toBe(false);
    expect(optimizedChannelAllowed(1, families, { strobe: true, channels: explicit })).toBe(true);
  });
});
