import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { computeShowFrame, diffShowFrame } from '../engine/show-playback';
import { sendChannelsToHardware, releaseSourceChannelsByFixture } from '../utils/dmx-helpers';
import { dmxBridge } from '../utils/dmx-bridge';
import { outputArbiter } from '../engine/output-arbiter';
import { VC_SHOW_SOURCE_ID } from '../engine/vc-playback-runtime';
import { mergeShowUniverses, mergeShowPatches } from '../utils/show-merge';

/**
 * Test d'INTÉGRATION du widget « Play Show » : on rejoue le tick réel du
 * moteur (computeShowFrame → diffShowFrame → sendChannelsToHardware →
 * releaseSourceChannelsByFixture) sur les données du `.lmshow` RÉEL, et on
 * vérifie les OCTETS réellement envoyés au matériel (`setChannels`).
 *
 * C'est le test qui prouve les trois bugs terrain :
 *   1. le show n'écrase pas les faders de l'opérateur ('vc') ;
 *   2. les canaux d'un step de chaser qui disparaît sont REMIS À ZÉRO
 *      (sinon la fixture précédente reste allumée) ;
 *   3. la frame DMX contient bien les scènes (lumières) ET pas seulement
 *      l'audio.
 */

const root = path.resolve(__dirname, '../..');

function loadShow(file: string): any {
  return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
}

/** Frames DMX réellement envoyées au matériel. */
let sentFrames: Array<Record<number, number>> = [];

beforeEach(() => {
  sentFrames = [];
  (globalThis as any).window = {
    lightMaestro: {
      dmx: {
        setChannels: async (_universe: number, channels: Record<number, number>) => {
          sentFrames.push({ ...channels });
        },
      },
    },
  };
  outputArbiter.release('vc', 0);
  outputArbiter.release(VC_SHOW_SOURCE_ID, 0);
});

afterEach(() => {
  outputArbiter.release('vc', 0);
  outputArbiter.release(VC_SHOW_SOURCE_ID, 0);
  delete (globalThis as any).window;
});

interface TickState {
  held: Map<string, Record<number, number>>;
  last: Record<number, number>;
}

/** Reproduit le tick du widget « Play Show » (src/views/PerformanceView.tsx). */
function tickShow(
  show: any,
  ctx: any,
  timeMs: number,
  state: TickState,
): void {
  const frame = computeShowFrame(show.tracks, ctx, timeMs, state.held);
  const { payload, released } = diffShowFrame(state.last, frame.merged);
  if (Object.keys(payload).length > 0) {
    void sendChannelsToHardware(
      payload, ctx.patchedFixtures, ctx.universes, VC_SHOW_SOURCE_ID,
    );
  }
  if (released.length > 0) {
    releaseSourceChannelsByFixture(
      VC_SHOW_SOURCE_ID, released, ctx.patchedFixtures, ctx.universes,
    );
  }
  state.last = frame.merged;
}

describe('widget « Play Show » — intégration DMX (données réelles)', () => {
  it('everybody.lmshow : les scènes du chaser partent bien au matériel', () => {
    const show = loadShow('everybody.lmshow');

    // Univers LIVE (COM3) + univers du SHOW (COM6) → fusion : COM3 gagne.
    const liveUniverses = [{
      id: 'universe-1', name: 'Universe 1', type: 'usb-dmx', channels: 512, serialPort: 'COM3',
    }];
    const universes = mergeShowUniverses(liveUniverses, show.universes);
    expect(universes[0].serialPort).toBe('COM3');

    const patchedFixtures = mergeShowPatches([], show.patchedFixtures);
    const ctx = {
      scenes: show.scenes,
      chasers: show.chasers,
      effects: show.effects || [],
      patchedFixtures,
      universes,
      fixtureDefs: new Map(),
    };

    const state: TickState = { held: new Map(), last: {} };

    // ── Step 1 du chaser (« Wash bleu ») ────────────────────────────────
    tickShow(show, ctx, 1000, state);
    expect(sentFrames.length).toBeGreaterThan(0);
    const frame1 = sentFrames[sentFrames.length - 1];
    // La couleur du Wash bleu (canal 6) est bien écrite…
    expect(frame1[6]).toBe(255);
    // …et le pan (canal 1) aussi.
    expect(frame1[1]).toBe(122);
    // Le chaser n'allume PAS le Tonio à ce step.
    expect(frame1[200]).toBeUndefined();

    // ── Step 2 du chaser (« Red laser 6 arm ») ──────────────────────────
    sentFrames = [];
    tickShow(show, ctx, 12000, state);
    const frame2 = sentFrames[sentFrames.length - 1];
    // Le laser est allumé…
    expect(frame2[200]).toBe(255);
    expect(frame2[209]).toBe(255);
    // …et les canaux du Wash bleu sont TENUS (anti-saccade : une scène
    // chaser ne plonge pas les canaux absents à 0).
    expect(frame2[1]).toBe(122);

    // ── Fin de l'item chaser (25 s) : les canaux tombent à zéro ─────────
    sentFrames = [];
    tickShow(show, ctx, 26000, state);
    // 1re frame : l'écriture des zéros (le matériel reçoit réellement le
    // noir sur les canaux disparus).
    const zeroFrame = sentFrames[0];
    expect(zeroFrame[1]).toBe(0);
    expect(zeroFrame[200]).toBe(0);
    expect(zeroFrame[209]).toBe(0);
    // Frame suivante (après relâchement) : la source ne possède plus ces
    // canaux → les autres moteurs (HTP) peuvent les reprendre.
    const lastFrame = sentFrames[sentFrames.length - 1];
    expect(lastFrame[1]).toBeUndefined();

    // Après le relâchement, la source ne possède plus ces canaux.
    expect(outputArbiter.getSourceValues(VC_SHOW_SOURCE_ID, 0)?.[1]).toBeUndefined();
    expect(outputArbiter.getSourceValues(VC_SHOW_SOURCE_ID, 0)?.[200]).toBeUndefined();
  });

  it('le show n’écrase PAS les faders de l’opérateur', () => {
    const show = loadShow('everybody.lmshow');
    const universes = mergeShowUniverses(
      [{ id: 'universe-1', name: 'Universe 1', type: 'usb-dmx', channels: 512, serialPort: 'COM3' }],
      show.universes,
    );
    const ctx = {
      scenes: show.scenes,
      chasers: show.chasers,
      effects: show.effects || [],
      patchedFixtures: mergeShowPatches([], show.patchedFixtures),
      universes,
      fixtureDefs: new Map(),
    };

    // Fader de l'opérateur sur le canal 6 (couleur du Wash).
    dmxBridge.write('vc', 0, { 6: 200 });

    const state: TickState = { held: new Map(), last: {} };
    tickShow(show, ctx, 1000, state);

    // La contribution de l'opérateur est intacte…
    expect(outputArbiter.getSourceValues('vc', 0)?.[6]).toBe(200);
    // …et il garde la main sur le canal (LTP 80 > LTP 77 du show).
    expect(outputArbiter.getBuffer(0)[6]).toBe(200);
  });

  it('strobe.lmshow : les 6 pistes de scènes sont empilées dans UNE frame', () => {
    const show = loadShow('LM/strobe.lmshow');
    const universes = mergeShowUniverses(
      [{ id: 'universe-1', name: 'Universe 1', type: 'usb-dmx', channels: 512, serialPort: 'COM3' }],
      show.universes,
    );
    const ctx = {
      scenes: show.scenes,
      chasers: show.chasers || [],
      effects: show.effects || [],
      patchedFixtures: mergeShowPatches([], show.patchedFixtures),
      universes,
      fixtureDefs: new Map(),
    };
    const state: TickState = { held: new Map(), last: {} };
    tickShow(show, ctx, 1000, state);

    const frame = sentFrames[sentFrames.length - 1];
    // Canaux de plusieurs scènes AU MÊME instant (6 pistes à t=0).
    expect(frame[6]).toBe(220);    // « Wash 1 strobe »
    expect(frame[83]).toBe(255);   // « Gobo 2 strobe »
    expect(frame[209]).toBeDefined();
  });
});
