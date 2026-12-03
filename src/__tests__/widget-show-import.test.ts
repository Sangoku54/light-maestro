import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { parseWidgetShowDocument } from '../utils/widget-show-import';

describe('import d’un show dans un widget VC', () => {
  it('lit un vrai .lmshow avec ses pistes et ressources', () => {
    const file = path.join(process.cwd(), 'LM', 'strobe.lmshow');
    const show = parseWidgetShowDocument(fs.readFileSync(file, 'utf8'));

    expect(show.name).toBe('New Show');
    expect(show.tracks).toHaveLength(6);
    expect(show.scenes).toHaveLength(6);
    expect(show.patchedFixtures.length).toBeGreaterThan(0);
  });

  it('extrait l’unique show du manifeste d’un projet avec toutes ses ressources', () => {
    const source = {
      customFixtures: [{ id: 'custom-head' }],
      appStore: { quickShow: { bpm: 128 } },
      showStore: {
        scenes: [{ id: 'scene-1' }],
        chasers: [{ id: 'chaser-1' }],
        effects: [{ id: 'effect-1' }],
        patchedFixtures: [{ id: 'fixture-1' }],
        universes: [{ id: 'universe-1', serialPort: 'COM6' }],
        fixtureGroups: [{ id: 'group-1', fixtureIds: ['fixture-1'] }],
        fixturePositions: { 'fixture-1': { x: 1, y: 2, h: 3 } },
        shows: [{ id: 'show-1', name: 'Show projet', duration: 2000, tracks: [{ type: 'scene', items: [] }] }],
      },
    };

    const show = parseWidgetShowDocument(JSON.stringify(source));
    expect(show.id).toBe('show-1');
    expect(show.tracks).toHaveLength(1);
    expect(show.scenes).toEqual(source.showStore.scenes);
    expect(show.chasers).toEqual(source.showStore.chasers);
    expect(show.effects).toEqual(source.showStore.effects);
    expect(show.customFixtures).toEqual(source.customFixtures);
    expect(show.quickShow).toEqual({ bpm: 128 });
  });

  it('refuse un projet multi-shows plutôt que de jouer le mauvais', () => {
    const content = JSON.stringify({ showStore: { shows: [{ tracks: [] }, { tracks: [] }] } });
    expect(() => parseWidgetShowDocument(content)).toThrow('SHOW_IMPORT_MULTIPLE_SHOWS');
  });

  it('refuse explicitement un JSON qui ne contient aucun show', () => {
    expect(() => parseWidgetShowDocument('{"foo":1}')).toThrow('SHOW_IMPORT_INVALID');
    expect(() => parseWidgetShowDocument('{"showStore":{"shows":[]}}')).toThrow('SHOW_IMPORT_EMPTY_PROJECT');
    expect(() => parseWidgetShowDocument('{broken')).toThrow();
  });
});
