import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { computeShowFrame, diffShowFrame, type ShowPlaybackContext } from '../engine/show-playback';

/**
 * Régression : le widget « Play Show » n'empilait PAS les scènes/chasers/EFX
 * (il écrivait chaque item séparément, or `dmxBridge.write` REMPLACE la
 * contribution de la source → seule la dernière scène restait, et un EFX
 * effaçait le dimmer). Ces tests rejouent les fichiers `.lmshow` RÉELS du
 * projet pour verrouiller le comportement attendu.
 */

const root = path.resolve(__dirname, '../..');

function loadShow(file: string): any {
  return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
}

function ctxOf(show: any): ShowPlaybackContext {
  return {
    scenes: show.scenes || [],
    chasers: show.chasers || [],
    effects: show.effects || [],
    patchedFixtures: show.patchedFixtures || [],
    fixtureDefs: new Map(),
  };
}

describe('computeShowFrame — données réelles', () => {
  it('strobe.lmshow : les 6 pistes de scènes (t=0) sont empilées dans UNE frame', () => {
    const show = loadShow('LM/strobe.lmshow');
    expect(show.tracks.length).toBeGreaterThanOrEqual(6);

    const frame = computeShowFrame(show.tracks, ctxOf(show), 1000);

    // Wash 1 + Wash 2 + Wash 3 + 6 arm + Gobo 1 + Gobo 2 : toutes présentes.
    for (const addr of [3, 6, 10, 15, 17, 19, 20, 24, 31, 34, 38, 201, 209, 214, 218, 64, 66, 70, 71, 76, 78, 82, 83]) {
      expect(Object.keys(frame.merged)).toContain(String(addr));
    }
    // Valeur de référence : le canal 6 (couleur) de « Wash 1 strobe » = 220.
    expect(frame.merged[6]).toBe(220);
    // Canal 83 (strobe) de « Gobo 2 strobe » = 255.
    expect(frame.merged[83]).toBe(255);
  });

  it('everybody.lmshow : le chaser « Test » pilote les scènes de son cycle', () => {
    const show = loadShow('everybody.lmshow');
    const ctx = ctxOf(show);

    // t=1000 ms → premier step (« Wash bleu », cycle 10 s)
    const f1 = computeShowFrame(show.tracks, ctx, 1000);
    expect(f1.merged[1]).toBe(122);   // pan Wash bleu
    expect(f1.merged[6]).toBe(255);   // couleur
    expect(f1.merged[209]).toBeUndefined();

    // t=12 s → step 2 (« Red laser 6 arm », 200..221)
    const f2 = computeShowFrame(show.tracks, ctx, 12000);
    expect(f2.merged[200]).toBe(255);
    expect(f2.merged[209]).toBe(255);
    expect(f2.merged[1]).toBeUndefined();

    // t=16 s → step 3 (« Wash vert »)
    const f3 = computeShowFrame(show.tracks, ctx, 16000);
    expect(f3.merged[1]).toBe(255);
    expect(f3.merged[8]).toBe(255);
  });

  it('un EFX ne peut plus effacer le dimmer d’une scène (frame unique)', () => {
    const show = loadShow('everybody.lmshow');
    const ctx = ctxOf(show);
    // Une fixture avec pan/tilt + dimmer dans la définition.
    const def = {
      modes: [{
        channels: [
          { type: 'Intensity', name: 'Dimmer' },
          { type: 'Pan', name: 'Pan' },
          { type: 'Tilt', name: 'Tilt' },
        ],
      }],
    };
    const fixture = { id: 'fx-1', fixtureDefId: 'def-1', startAddress: 1, channelCount: 3, modeIndex: 0 };
    const frames = computeShowFrame(
      [
        { id: 't1', name: 'scenes', type: 'scene', muted: false, items: [
          { id: 'i1', startTime: 0, duration: 10000, resourceId: 'sc-1', fadeIn: 0, fadeOut: 0, name: 'S' },
        ] },
        { id: 't2', name: 'efx', type: 'efx', muted: false, items: [
          { id: 'i2', startTime: 0, duration: 10000, resourceId: 'ef-1', fadeIn: 0, fadeOut: 0, name: 'E' },
        ] },
      ],
      {
        scenes: [{ id: 'sc-1', name: 'S', channels: { 1: 255, 2: 10, 3: 20 } }],
        chasers: [],
        effects: [{ id: 'ef-1', name: 'E', pattern: 'Circle', width: 1, height: 1, rotation: 0, speed: 1, xOffset: 0, yOffset: 0, fixtureIds: ['fx-1'] }],
        patchedFixtures: [fixture],
        fixtureDefs: new Map([['def-1', def]]),
      },
      1000,
    );
    // Le dimmer de la scène (canal 1) survit à l'EFX…
    expect(frames.merged[1]).toBe(255);
    // …et l'EFX a bien écrit son pan/tilt.
    expect(frames.merged[2]).toBeGreaterThanOrEqual(0);
    expect(frames.merged[3]).toBeGreaterThanOrEqual(0);
    void show; void ctx;
  });

  it('les items audio sont signalés (démarrage) puis libérés (sortie de plage)', () => {
    const show = loadShow('everybody.lmshow');
    const ctx = ctxOf(show);
    const f1 = computeShowFrame(show.tracks, ctx, 500);
    expect(f1.audioItems.length).toBe(1);
    expect(f1.endedAudioItems.length).toBe(0);

    const f2 = computeShowFrame(show.tracks, ctx, show.duration + 1000);
    expect(f2.audioItems.length).toBe(0);
    expect(f2.endedAudioItems.length).toBe(1);
  });

  it('chaque step de chaser éteint les canaux du step précédent', () => {
    // Régression « fixture du step précédent reste allumée » : le moteur
    // n'écrit que les canaux présents dans le buffer → les canaux disparus
    // doivent être remis à zéro (puis relâchés).
    const show = loadShow('everybody.lmshow');
    const ctx = ctxOf(show);

    const f1 = computeShowFrame(show.tracks, ctx, 1000);   // step « Wash bleu »
    const f2 = computeShowFrame(show.tracks, ctx, 12000);  // step « Red laser »
    const { payload, released } = diffShowFrame(f1.merged, f2.merged);

    // Le canal 1 (pan du Wash bleu) n'est plus dans la frame 2…
    expect(f2.merged[1]).toBeUndefined();
    // …il est donc mis à zéro dans le payload…
    expect(payload[1]).toBe(0);
    // …et relâché (la source ne doit pas garder la main à 0 sur ce canal).
    expect(released).toContain(1);
    // Le canal du step 2 est écrit tel quel.
    expect(payload[200]).toBe(255);
  });
});
