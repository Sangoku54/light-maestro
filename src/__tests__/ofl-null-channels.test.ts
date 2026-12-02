import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { FixtureLibrary } from '@electron/fixtures/library';

/** Régression Venue Tetra Bar : null = emplacement DMX inutilisé (schéma OFL). */
const fixtureWithNulls = JSON.stringify({
  name: 'Null Matrix',
  categories: ['Pixel Bar'],
  meta: { authors: ['Test'], createDate: '2026-12-02', lastModifyDate: '2026-12-02' },
  matrix: { pixelCount: [2, 1, 1] },
  templateChannels: {
    'Red $pixelKey': { capability: { type: 'ColorIntensity', color: 'Red' } },
    'Blue $pixelKey': { capability: { type: 'ColorIntensity', color: 'Blue' } },
  },
  modes: [
    {
      name: '6ch matrix',
      channels: [{
        insert: 'matrixChannels',
        repeatFor: ['1', '2'],
        channelOrder: 'perPixel',
        templateChannels: ['Red $pixelKey', null, 'Blue $pixelKey'],
      }],
    },
    { name: '2ch avec vide', channels: [null, 'Red 1'] },
  ],
});

describe('OFL — canaux null dans les modes et matrices', () => {
  it('conserve les emplacements inutilisés sans rejeter la fixture', () => {
    const lib = new FixtureLibrary();
    const def = lib.parseOFLFixture(fixtureWithNulls, 'venue');

    expect(def).not.toBeNull();
    expect(def?.modes[0].channels.map(c => [c.name, c.type])).toEqual([
      ['Red 1', 'Colour'], ['Unused', 'Nothing'], ['Blue 1', 'Colour'],
      ['Red 2', 'Colour'], ['Unused', 'Nothing'], ['Blue 2', 'Colour'],
    ]);
    expect(def?.modes[0].channels).toHaveLength(6);
    expect(def?.modes[1].channels.map(c => [c.name, c.type])).toEqual([
      ['Unused', 'Nothing'], ['Red 1', 'Colour'],
    ]);
  });

  it('charge le vrai mode 28 canaux de la Venue Tetra Bar', () => {
    const file = path.join(
      process.env.APPDATA || '',
      'light-maestro', 'ofl-fixtures', 'venue', 'tetra-bar.json',
    );
    if (!fs.existsSync(file)) return;
    const lib = new FixtureLibrary();
    const def = lib.parseOFLFixture(fs.readFileSync(file, 'utf8'), 'venue');

    expect(def).not.toBeNull();
    expect(def?.modes.find(m => m.name === 'Tetra Control 28-channel')?.channels).toHaveLength(28);
  });
});
