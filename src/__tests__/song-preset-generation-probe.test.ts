/**
 * Rejoue la chaîne de génération des Song Presets sur le projet Yolo réel.
 *
 * Les presets du projet ne sérialisent ni patch, ni univers, ni timelines :
 * SongPresetPlayer régénère donc leurs timelines à chaque lecture. Ce test
 * compare le nouveau chemin (cache + Worker, avec repli synchrone) à l'appel
 * direct utilisé avant la 1.0.47. Les ids de timelines sont volontairement
 * exclus : ils proviennent d'un compteur global et ne font pas partie du DMX.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { unpackProject } from '../../electron/project-envelope';
import { FixtureLibrary } from '@electron/fixtures/library';
// @ts-ignore — genCues est une fonction pure exportée par la vue TSX
import { genCues } from '../views/QuickShowView';
import { cuesToAutoloopTimelineList, resolveAutoscriptTargetBars } from '../engine/autoscript-bridge';
import {
  clearAutoscriptCache,
  generateAutoscriptIncrementalWithCache,
  type AutoscriptWorkInput,
} from '../engine/autoscript-worker-client';

const PROJECT = path.join(process.cwd(), 'LM', 'Yolo.lmproj');
const UKING_QXF = path.join(process.cwd(), 'resources', 'fixtures', 'UKing-Wall-Washer-24x3W.qxf');

function withoutIds(timelines: any[]) {
  return timelines.map(({ id: _id, ...timeline }) => timeline);
}

describe.skipIf(!fs.existsSync(PROJECT))('Song Presets Yolo — équivalence de génération 1.0.47', () => {
  let project: any;
  let fixtureDefs: Map<string, any>;

  beforeAll(async () => {
    const packed = await unpackProject(PROJECT);
    project = JSON.parse(packed.content);
    fixtureDefs = new Map((project.customFixtures || []).map((def: any) => [def.id, def]));
    const library = new FixtureLibrary();
    const def = await library.parseQLC(fs.readFileSync(UKING_QXF, 'utf8'), UKING_QXF);
    if (def) fixtureDefs.set(def.id, def);
  }, 30000);

  function inputFor(preset: any): AutoscriptWorkInput {
    const quickShow = { ...(preset.quickShow || {}), seratoAnalysis: preset.seratoAnalysis };
    const analysis = preset.trackAnalysis || undefined;
    const bpm = preset.playbackBpm || analysis?.bpm || 120;
    const cues = genCues(
      preset.sections || [], bpm, quickShow.beatDivision || 4, quickShow,
      preset.manualCues || [], quickShow.regenSeed ?? 0, analysis,
    );
    const disabled = new Set(preset.disabledFixtures || []);
    return {
      cues,
      patchedFixtures: (project.showStore.patchedFixtures || []).filter((fixture: any) => !disabled.has(fixture.id)),
      fixtureDefs,
      universes: project.showStore.universes || [],
      targetBars: resolveAutoscriptTargetBars(cues, bpm, analysis?.duration),
      bpm,
      positions: project.showStore.fixturePositions,
    };
  }

  it.each(['Yolo', '13-everybody', 'Intro yolo v2'])(
    '%s : le nouveau chemin produit exactement les mêmes clés DMX que l’ancien',
    async (name) => {
      const preset = project.showStore.songPresets.find((candidate: any) => candidate.name === name);
      expect(preset, `preset ${name}`).toBeTruthy();
      const input = inputFor(preset);
      expect(input.cues.length).toBeGreaterThan(0);
      const reference = cuesToAutoloopTimelineList(
        input.cues, input.patchedFixtures, input.fixtureDefs, input.universes,
        input.targetBars, input.bpm, input.positions,
      );
      clearAutoscriptCache();
      let fallbackCalls = 0;
      const actual = await generateAutoscriptIncrementalWithCache(input, (work) => {
        fallbackCalls++;
        return cuesToAutoloopTimelineList(
          work.cues, work.patchedFixtures, work.fixtureDefs, work.universes,
          work.targetBars, work.bpm, work.positions,
        );
      });
      expect(fallbackCalls).toBe(1);
      expect(withoutIds(actual)).toEqual(withoutIds(reference));
      expect(actual.length).toBeGreaterThan(0);

      if (process.env.LM_PRESET_PROBE_DUMP) {
        fs.writeFileSync(process.env.LM_PRESET_PROBE_DUMP, JSON.stringify({
          input: { ...input, fixtureDefs: [...input.fixtureDefs.entries()] },
          expected: withoutIds(reference),
        }));
      }
    }, 30000,
  );

  it('jouer deux presets différents à la suite ne mélange pas leurs timelines', async () => {
    clearAutoscriptCache();
    const generate = (input: AutoscriptWorkInput) => generateAutoscriptIncrementalWithCache(
      input,
      (work) => cuesToAutoloopTimelineList(
        work.cues, work.patchedFixtures, work.fixtureDefs, work.universes,
        work.targetBars, work.bpm, work.positions,
      ),
    );
    for (const name of ['Yolo', '13-everybody']) {
      const preset = project.showStore.songPresets.find((candidate: any) => candidate.name === name);
      const input = inputFor(preset);
      const actual = await generate(input);
      const reference = cuesToAutoloopTimelineList(
        input.cues, input.patchedFixtures, input.fixtureDefs, input.universes,
        input.targetBars, input.bpm, input.positions,
      );
      expect(withoutIds(actual)).toEqual(withoutIds(reference));
    }
  }, 30000);
});
