import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  vcZeroAllUniverses,
  VC_PLAYBACK_SOURCE_ID,
  VC_SHOW_SOURCE_ID,
} from '../engine/vc-playback-runtime';
import { dmxBridge } from '../utils/dmx-bridge';
import { outputArbiter } from '../engine/output-arbiter';
import { useShowStore } from '../stores/showStore';
import { diffShowFrame } from '../engine/show-playback';

/**
 * Les lectures de la console (widget « Play Show », audioAutoScript) doivent :
 *   - écrire sur leur PROPRE source ('vc-show' / 'vc-playback') → les
 *     faders/scènes de l'opérateur ('vc') ne sont ni écrasés ni écrasants ;
 *   - s'éteindre en relâchant leur source (les zéros restent au matériel,
 *     les autres moteurs reprennent la main).
 */
describe('sources dédiées aux lectures VC', () => {
  beforeEach(() => {
    useShowStore.setState({
      universes: [{ id: 'universe-1', name: 'Universe 1', type: 'usb-dmx', channels: 512, serialPort: 'COM3' }] as any,
      patchedFixtures: [{ id: 'fx-1', fixtureDefId: 'd', universeId: 'universe-1', startAddress: 1, channelCount: 3 }] as any,
    } as any);
    outputArbiter.release('vc', 0);
    outputArbiter.release(VC_PLAYBACK_SOURCE_ID, 0);
    outputArbiter.release(VC_SHOW_SOURCE_ID, 0);
  });

  afterEach(() => {
    outputArbiter.release('vc', 0);
    outputArbiter.release(VC_PLAYBACK_SOURCE_ID, 0);
    outputArbiter.release(VC_SHOW_SOURCE_ID, 0);
  });

  it('les deux sources de lecture sont enregistrées (LTP, sous les contrôles opérateur)', () => {
    expect(outputArbiter.isRegistered(VC_PLAYBACK_SOURCE_ID)).toBe(true);
    expect(outputArbiter.isRegistered(VC_SHOW_SOURCE_ID)).toBe(true);
  });

  it('l’extinction du show écrit les zéros puis relâche SA source', () => {
    // Fader de l'opérateur sur le canal 1, lecture du show sur le canal 2.
    dmxBridge.write('vc', 0, { 1: 200 });
    dmxBridge.write(VC_SHOW_SOURCE_ID, 0, { 2: 255 });

    vcZeroAllUniverses(VC_SHOW_SOURCE_ID);

    // La lecture a relâché : elle ne garde plus la main.
    expect(outputArbiter.getSourceValues(VC_SHOW_SOURCE_ID, 0)).toBeUndefined();
    // Le fader de l'opérateur est INTACT (la lecture ne l'écrase pas).
    expect(outputArbiter.getSourceValues('vc', 0)?.[1]).toBe(200);
    // Et le fader reste prioritaire sur le contenu.
    const buf = outputArbiter.getBuffer(0);
    expect(buf[1]).toBe(200);
  });

  it('l’extinction de l’audioAutoScript ne touche pas le show', () => {
    dmxBridge.write(VC_SHOW_SOURCE_ID, 0, { 2: 255 });
    dmxBridge.write(VC_PLAYBACK_SOURCE_ID, 0, { 3: 128 });

    vcZeroAllUniverses(VC_PLAYBACK_SOURCE_ID);

    expect(outputArbiter.getSourceValues(VC_PLAYBACK_SOURCE_ID, 0)).toBeUndefined();
    // Le show continue de tourner.
    expect(outputArbiter.getSourceValues(VC_SHOW_SOURCE_ID, 0)?.[2]).toBe(255);
  });

  it('la couche opérateur n’est JAMAIS relâchée (les faders gardent leur état)', () => {
    dmxBridge.write('vc', 0, { 1: 200 });
    vcZeroAllUniverses(); // défaut : couche opérateur
    // La source existe toujours (relâchée elle, les faders perdraient leurs
    // valeurs jusqu’au prochain mouvement).
    expect(outputArbiter.getSourceValues('vc', 0)).toBeDefined();
  });
});

describe('diffShowFrame — les canaux disparus sont remis à zéro puis relâchés', () => {
  it('met à zéro les canaux absents de la frame courante', () => {
    const prev = { 1: 255, 5: 200 };
    const next = { 5: 100 };
    const { payload, released } = diffShowFrame(prev, next);
    expect(payload[1]).toBe(0);
    expect(payload[5]).toBe(100);
    expect(released).toEqual([1]);
  });

  it('ne relâche rien quand la frame ne perd aucun canal', () => {
    const { payload, released } = diffShowFrame({ 1: 255 }, { 1: 128 });
    expect(payload).toEqual({ 1: 128 });
    expect(released).toEqual([]);
  });

  it('première frame : aucun canal à relâcher', () => {
    const { payload, released } = diffShowFrame(undefined, { 1: 255 });
    expect(payload).toEqual({ 1: 255 });
    expect(released).toEqual([]);
  });
});
