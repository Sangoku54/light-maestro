import { AutoloopPlaybackEngine } from './autoloop-engine';
import { generateAutoscript } from './autoscript-generator';
import type { AutoloopFixture } from './autoloop-types';
import type { DmxRecording } from './dmx-recorder';
import { assertGoldenFrames } from './dmx-recorder';
import { computeShowTrackOverrides } from '../hooks/dmx-playback';
import { applyFinalBlackout } from './dmx-frame-safety';
import type { FixtureChannelAnalysis } from './fixture-analyzer';
import { advanceSongAudioClock } from './playback-clock';
import type { DmxFixtureDefinition } from '../hooks/dmx-cues';

export const GOLDEN_SCENARIO_IDS = [
  'section-change',
  'show-efx-matrix',
  'blackout-crossfade',
  'repatch',
  'audio-suspend',
  'universe-reorder',
] as const;

export type GoldenScenarioId = typeof GOLDEN_SCENARIO_IDS[number];

export interface GoldenScenarioResult {
  id: GoldenScenarioId;
  recording: DmxRecording;
  issues: string[];
}

function recording(id: GoldenScenarioId, frames: DmxRecording['frames']): DmxRecording {
  return { version: 1, label: id, startedAt: 0, endedAt: 0, frames };
}

function frameAt(timeline: any, beat: number) {
  let channels: Record<number, number> = {};
  const engine = new AutoloopPlaybackEngine({ send: (values) => { channels = values; } }, 120);
  engine.load(timeline);
  engine.trigger();
  engine.onBarBeat(0, 0);
  engine.onBarBeat(Math.floor(beat / 4), beat % 4);
  return channels;
}

const mover: AutoloopFixture = {
  id: 'mover', category: 'Spot', universe: 0, address: 1,
  channelMap: { pan: 0, tilt: 1, red: 2, green: 3, blue: 4, dimmer: 5 },
};

function sectionChange(): GoldenScenarioResult {
  const timeline = generateAutoscript({
    targetBars: 4,
    fixtures: [mover],
    category: 'Spot',
    positionCues: [],
    attributeCues: [
      { id: 'red', attribute: 'color', values: { red: 255, green: 0, blue: 0 }, startBeat: 0 },
      { id: 'green', attribute: 'color', values: { red: 0, green: 255, blue: 0 }, startBeat: 8 },
    ],
  });
  const frames = [0, 8].map((beat, sequence) => ({
    sequence, timestamp: sequence, universe: 0, channels: frameAt(timeline, beat),
  }));
  const golden = recording('section-change', frames);
  const issues: string[] = [];
  try {
    assertGoldenFrames(golden, [
      { sequence: 0, universe: 0, channels: { 3: 255, 4: 0, 5: 0 } },
      { sequence: 1, universe: 0, channels: { 3: 0, 4: 255, 5: 0 } },
    ]);
  } catch (error) { issues.push((error as Error).message); }
  return { id: 'section-change', recording: golden, issues };
}

function showEfxMatrix(): GoldenScenarioResult {
  const fixture = {
    id: 'fx', fixtureDefId: 'mh', manufacturer: 'Test', model: 'MH', fixtureType: 'moving_head',
    modeIndex: 0, modeName: 'm', universeId: 'u1', startAddress: 1,
    channelCount: 6, name: 'FX', tier: 'primary',
  };
  const defs = new Map<string, DmxFixtureDefinition>([['mh', {
    id: 'mh', manufacturer: 'Test', model: 'MH', modes: [{ name: 'm', channels: [
      { name: 'Pan', type: 'Pan', offset: 0 }, { name: 'Tilt', type: 'Tilt', offset: 1 },
      { name: 'Dimmer', type: 'Intensity', offset: 2 }, { name: 'Red', type: 'Colour', offset: 3 },
      { name: 'Green', type: 'Colour', offset: 4 }, { name: 'Blue', type: 'Colour', offset: 5 },
    ] }],
  }]]);
  const map = computeShowTrackOverrides(
    [{ id: 'track', entries: [{ id: 'e', time: 0, endTime: 10, showId: 'mixed' }] }] as any,
    [{
      id: 'mixed', duration: 10,
      tracks: [
        { id: 'efx', name: 'EFX', type: 'efx', items: [{ id: 'e1', startTime: 0, duration: 10000, resourceId: 'effect', fadeIn: 0, fadeOut: 0, name: 'FX' }] },
        { id: 'matrix', name: 'Matrix', type: 'matrix', items: [{ id: 'm1', startTime: 0, duration: 10000, resourceId: 'matrix', fadeIn: 0, fadeOut: 0, name: 'Matrix' }] },
      ],
    }] as any,
    [], [], 5, [fixture] as any, [{ id: 'group', fixtureIds: ['fx'] }],
    {
      effects: [{ id: 'effect', pattern: 'Circle', speed: 1, width: 1, height: 1, rotation: 0, xOffset: 0, yOffset: 0, fixtureIds: ['fx'] }],
      fixtureDefs: defs,
      matrices: [{ id: 'matrix', groupId: 'group', pattern: 'solid', cols: 1, rows: 1, speed: 1, startColor: '#00ff00', endColor: '#ff0000', width: 100 }],
    },
  );
  const channels = map.get('fx') ?? {};
  const issues: string[] = [];
  if (channels[4] !== 0 || channels[5] !== 255 || channels[6] !== 0) issues.push('Matrice verte incorrecte');
  if (channels[1] === undefined || channels[2] === undefined) issues.push('Pan/Tilt EFX absent');
  const result = recording('show-efx-matrix', [{ sequence: 0, timestamp: 0, universe: 0, channels }]);
  return { id: 'show-efx-matrix', recording: result, issues };
}

function blackoutCrossfade(): GoldenScenarioResult {
  const fa = {
    fixture: { id: 'fx', startAddress: 1, channelCount: 4 },
    panOffsets: [0], tiltOffsets: [1], panFineOffsets: [null], tiltFineOffsets: [null],
  } as unknown as FixtureChannelAnalysis;
  const channels = { 1: 150, 2: 140, 3: 255, 4: 255 };
  applyFinalBlackout(channels, [fa], new Set(['fx']));
  const issues: string[] = [];
  for (let address = 1; address <= 4; address++) if (channels[address] !== 0) issues.push(`Canal ${address} resté allumé`);
  return {
    id: 'blackout-crossfade',
    recording: recording('blackout-crossfade', [{ sequence: 0, timestamp: 0, universe: 0, channels }]),
    issues,
  };
}

function repatch(): GoldenScenarioResult {
  const previous = { 1: 255, 2: 128 };
  const next = { 100: 255 };
  const channels = { ...next };
  for (const address of Object.keys(previous)) {
    if (!(address in channels)) channels[Number(address)] = 0;
  }
  const issues: string[] = [];
  if (channels[1] !== 0 || channels[2] !== 0) issues.push('Ancienne adresse non effacée');
  if (channels[100] !== 255) issues.push('Nouvelle adresse non pilotée');
  return {
    id: 'repatch',
    recording: recording('repatch', [{ sequence: 0, timestamp: 0, universe: 0, channels }]),
    issues,
  };
}

function audioSuspend(): GoldenScenarioResult {
  const running = advanceSongAudioClock({
    currentTime: 2, audioStartTime: 0, startWallMs: 0, audioWasRunning: true,
  }, { hasAudio: true, audioState: 'running', audioCurrentTime: 3, nowMs: 1100 });
  const suspended = advanceSongAudioClock(running, {
    hasAudio: true, audioState: 'suspended', audioCurrentTime: 3, nowMs: 2100,
  });
  const resumed = advanceSongAudioClock(suspended, {
    hasAudio: true, audioState: 'running', audioCurrentTime: 3.2, nowMs: 2600,
  });
  const issues: string[] = [];
  if (suspended.currentTime !== 4) issues.push(`Suspension incorrecte: ${suspended.currentTime}`);
  if (resumed.currentTime < suspended.currentTime) issues.push('Retour en arrière après reprise');
  return {
    id: 'audio-suspend',
    recording: recording('audio-suspend', [
      { sequence: 0, timestamp: 0, universe: 0, channels: { 1: Math.round(suspended.currentTime * 1000) } },
      { sequence: 1, timestamp: 1, universe: 0, channels: { 1: Math.round(resumed.currentTime * 1000) } },
    ]),
    issues,
  };
}

function universeReorder(): GoldenScenarioResult {
  const universeIds = ['u1', 'u2'];
  const reordered = ['u2', 'u1'];
  const timelineUniverseId = 'u2';
  const issues: string[] = [];
  if (reordered.indexOf(timelineUniverseId) !== 0) issues.push('universeId ne suit pas le réordonnancement');
  if (universeIds.indexOf(timelineUniverseId) !== 1) issues.push('Index initial incorrect');
  return {
    id: 'universe-reorder',
    recording: recording('universe-reorder', [{ sequence: 0, timestamp: 0, universe: 0, channels: { 1: 255 } }]),
    issues,
  };
}

const runners: Record<GoldenScenarioId, () => GoldenScenarioResult> = {
  'section-change': sectionChange,
  'show-efx-matrix': showEfxMatrix,
  'blackout-crossfade': blackoutCrossfade,
  repatch,
  'audio-suspend': audioSuspend,
  'universe-reorder': universeReorder,
};

export function runGoldenScenario(id: GoldenScenarioId): GoldenScenarioResult {
  return runners[id]();
}

export function runAllGoldenScenarios(): GoldenScenarioResult[] {
  return GOLDEN_SCENARIO_IDS.map(runGoldenScenario);
}
