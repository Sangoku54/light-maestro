import { describe, expect, it } from 'vitest';
import {
  deserializeSongPresetRuntime,
  resolveSongPresetRuntime,
  serializeSongPresetRuntime,
} from '../engine/song-preset-playback';
import { hasAuthoredTrackOverrides } from '../engine/autoscript-bridge';
import {
  computeChaserTrackOverrides,
  computeColorTrackColors,
  computeDimmerTrackOverrides,
  computeSceneTrackOverrides,
  computeShowTrackOverrides,
  computeStrobeTrackOverrides,
} from '../hooks/dmx-playback';
import { computeEfxOverrides, computeFixtureTrackOverrides } from '../hooks/fixture-tracks';
import { computeMatrixTrackColors } from '../hooks/rgb-matrix-playback';
import { computeBlackoutTrackOverrides } from '../utils/blackoutTrack';

const fixtures = [
  { id: 'fx-1', name: 'Wash 1', startAddress: 1, channelCount: 12, universeId: 'u1', tier: 'primary' },
  { id: 'fx-2', name: 'Wash 2', startAddress: 21, channelCount: 12, universeId: 'u1', tier: 'primary' },
];
const fixtureGroups = [{ id: 'g1', fixtureIds: ['fx-1', 'fx-2'] }];
const targetAll = { type: 'all' };
const entry = { id: 'entry', time: 0, endTime: 10 };

const presetInput = {
  fixtureTracks: [{
    id: 'ft', target: 'group:g1', enabled: true,
    colorBlocks: [{ ...entry, color: '#112233' }],
    dimmerBlocks: [{ ...entry, value: 201 }],
    strobeBlocks: [], movementBlocks: [{ ...entry, pattern: 'circle', amplitude: 80 }],
  }],
  efxTracks: [{ id: 'eft', entries: [{ ...entry, effectId: 'efx-1' }], targetFixtures: targetAll }],
  colorTracks: [{ id: 'ct', entries: [{ ...entry, color: '#ff0000' }], targetFixtures: targetAll }],
  strobeTracks: [{ id: 'st', entries: [{ ...entry, speed: 7 }], targetFixtures: targetAll }],
  dimmerTracks: [{ id: 'dt', entries: [{ ...entry, value: 42 }], targetFixtures: targetAll }],
  chaserTracks: [{ id: 'cht', entries: [{ ...entry, chaserId: 'ch-1' }], targetFixtures: targetAll }],
  showTracks: [{ id: 'sht', entries: [{ ...entry, showId: 'show-1' }], targetFixtures: targetAll }],
  sceneTracks: [{ id: 'sct', entries: [{ ...entry, sceneId: 'scene-track' }], targetFixtures: targetAll }],
  matrixTracks: [{ id: 'mt', entries: [{ ...entry, matrixId: 'matrix-1' }] }],
  blackoutTracks: [{ id: 'bt', entries: [{ ...entry, fixtureIds: ['fx-1', 'fx-2'] }] }],
  effects: [{
    id: 'efx-1', name: 'Circle', pattern: 'Circle', speed: 1,
    width: 1, height: 1, rotation: 0, xOffset: 0, yOffset: 0,
  }],
  fixtureGroups,
  scenes: [
    { id: 'scene-show', channels: { 5: 180 } },
    { id: 'scene-chaser', channels: { 5: 250, 6: 250 } },
    { id: 'scene-track', channels: { 5: 90, 7: 77 } },
  ],
  chasers: [{ id: 'ch-1', steps: [{ sceneId: 'scene-chaser', fadeIn: 0, hold: 10000, fadeOut: 0 }] }],
  shows: [{
    id: 'show-1', name: 'Embedded show', duration: 10,
    tracks: [{
      id: 'show-scene', type: 'scene',
      items: [{ id: 'item', startTime: 0, duration: 10000, resourceId: 'scene-show', fadeIn: 0, fadeOut: 0 }],
    }],
  }],
  matrices: [{
    id: 'matrix-1', groupId: 'g1', pattern: 'solid', cols: 2, rows: 1,
    speed: 1, startColor: '#00ff00', endColor: '#ff0000', width: 100,
  }],
};

describe('SongPreset → widget : flux complet des pistes additionnelles', () => {
  it('survit au JSON et résout chaque piste/resource SANS le projet courant', () => {
    // Même fonction que la sauvegarde/export QuickShow, puis simulation IPC/fichier.
    const saved = JSON.parse(JSON.stringify(serializeSongPresetRuntime(presetInput)));
    // Store courant volontairement incompatible : il ne doit pas être consulté.
    const runtime = resolveSongPresetRuntime(saved, {
      scenes: [{ id: 'scene-show', channels: { 5: 1 } }],
      chasers: [], shows: [], matrices: [], effects: [], fixtureGroups: [],
    });

    for (const field of [
      'fixtureTracks', 'efxTracks', 'colorTracks', 'strobeTracks', 'dimmerTracks',
      'chaserTracks', 'showTracks', 'sceneTracks', 'matrixTracks', 'blackoutTracks',
    ] as const) {
      expect(runtime[field], field).toEqual(saved[field]);
      expect(runtime[field].length, field).toBeGreaterThan(0);
    }
    expect(runtime.scenes).toEqual(saved.scenes);
    expect(runtime.shows).toEqual(saved.shows);
    expect(runtime.chasers).toEqual(saved.chasers);
    expect(runtime.matrices).toEqual(saved.matrices);
    expect(runtime.effects).toEqual(saved.effects);
    expect(runtime.fixtureGroups).toEqual(saved.fixtureGroups);
    expect(hasAuthoredTrackOverrides(runtime)).toBe(true);

    const show = computeShowTrackOverrides(
      runtime.showTracks as any, runtime.shows as any, runtime.scenes as any,
      runtime.chasers as any, 5, fixtures as any, runtime.fixtureGroups as any,
    );
    expect(show.get('fx-1')?.[5]).toBe(180);

    const chaser = computeChaserTrackOverrides(
      runtime.chaserTracks as any, runtime.chasers as any, runtime.scenes as any,
      5, fixtures as any, runtime.fixtureGroups as any,
    );
    expect(chaser.get('fx-1')?.[5]).toBe(250);

    const scene = computeSceneTrackOverrides(
      runtime.sceneTracks as any, runtime.scenes as any,
      5, fixtures as any, runtime.fixtureGroups as any,
    );
    expect(scene.get('fx-1')?.[5]).toBe(90);
    expect(scene.get('fx-1')?.[7]).toBe(77);

    const matrix = computeMatrixTrackColors(
      runtime.matrixTracks as any, 5, runtime.fixtureGroups as any, runtime.matrices as any,
    );
    expect(matrix.colors.get('fx-1')).toBe('#00ff00');

    const blackout = computeBlackoutTrackOverrides(runtime.blackoutTracks as any, 5, fixtures as any);
    expect(blackout.get('fx-1')).toEqual({ active: true });

    const efx = computeEfxOverrides(
      runtime.efxTracks as any, 5, runtime.effects as any,
      fixtures as any, runtime.fixtureGroups as any,
    );
    expect(efx.has('fx-1')).toBe(true);

    const fixture = computeFixtureTrackOverrides(
      runtime.fixtureTracks as any, 5, fixtures as any, runtime.fixtureGroups as any,
    );
    expect(fixture.forcedColors.get('fx-1')).toBe('#112233');
    expect(fixture.forcedDimmers.get('fx-1')).toBe(201);
    expect(fixture.forcedMovements.has('fx-1')).toBe(true);

    expect(computeColorTrackColors(runtime.colorTracks as any, 5, fixtures as any, runtime.fixtureGroups as any).get('fx-1')).toBe('#ff0000');
    expect(computeDimmerTrackOverrides(runtime.dimmerTracks as any, 5, fixtures as any, runtime.fixtureGroups as any).get('fx-1')?.value).toBe(42);
    expect(computeStrobeTrackOverrides(runtime.strobeTracks as any, 5, fixtures as any, runtime.fixtureGroups as any).get('fx-1')?.speed).toBe(7);
  });

  it('ancien preset : utilise le store courant en compatibilité', () => {
    const current = {
      scenes: presetInput.scenes,
      chasers: presetInput.chasers,
      shows: presetInput.shows,
      matrices: presetInput.matrices,
      effects: presetInput.effects,
      fixtureGroups,
    };
    const reimported = deserializeSongPresetRuntime({ showTracks: presetInput.showTracks });
    const runtime = resolveSongPresetRuntime(reimported, current);
    const show = computeShowTrackOverrides(
      runtime.showTracks as any, runtime.shows as any, runtime.scenes as any,
      runtime.chasers as any, 5, fixtures as any, runtime.fixtureGroups as any,
    );
    expect(show.get('fx-1')?.[5]).toBe(180);
  });

  it('ressource embarquée vide : ne pioche jamais une ressource étrangère du store', () => {
    const runtime = resolveSongPresetRuntime(
      { showTracks: presetInput.showTracks, shows: [], scenes: [] },
      { shows: presetInput.shows, scenes: presetInput.scenes },
    );
    expect(runtime.shows).toEqual([]);
    expect(runtime.scenes).toEqual([]);
    expect(computeShowTrackOverrides(
      runtime.showTracks as any, runtime.shows as any, runtime.scenes as any,
      runtime.chasers as any, 5, fixtures as any, runtime.fixtureGroups as any,
    ).size).toBe(0);
  });
});
