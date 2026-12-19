/**
 * Pistes `bankloop` du Show Manager : les slots de banques pré-programmées
 * (4 × 32) sont rejoués par le moteur partagé `computeShowFrame`, comme les
 * chasers / EFX.
 *
 * Garanties :
 *  1. Un item bankloop écrit les canaux du slot pendant sa plage.
 *  2. La phase est déduite du temps DANS L'ITEM (déterministe au seek).
 *  3. fadeIn/fadeOut dose l'intensité, JAMAIS le pan/tilt.
 *  4. Hors plage : canaux absents + moteur purgé (diffShowFrame → zéro).
 *  5. Le moteur est réutilisé entre frames (pas de recréation par tick).
 */
import { describe, it, expect } from 'vitest';
import { computeShowFrame, type BankLoopRuntimeMap } from '../engine/show-playback';
import { bankSlotResourceId, legacyBankSlotResourceId, parseBankSlotResourceId } from '../engine/show-bankloops';
import type { AutoloopTimeline } from '../engine/autoloop-types';

const TIMELINE: AutoloopTimeline = {
  id: 'tl-test',
  bars: 8,
  category: 'Wash_Primary',
  keys: [
    { channel: '1', beat: 0, value: 128 },           // pan (axe)
    { channel: '1', beat: 32, value: 128 },
    { channel: '2', beat: 0, value: 200 },           // dimmer
    { channel: '2', beat: 32, value: 200 },
  ],
  label: 'Test slot',
} as AutoloopTimeline;

const PF = { id: 'f1', fixtureDefId: 'def1', startAddress: 1, channelCount: 2, modeIndex: 0 };
const DEFS = new Map([
  ['def1', { id: 'def1', modes: [{ name: 'm', channels: [{ name: 'Pan', type: 'Pan' }, { name: 'Dimmer', type: 'Intensity' }] }] }],
]);

function ctx(bankLoops?: Map<string, AutoloopTimeline>) {
  return {
    scenes: [],
    chasers: [],
    effects: [],
    patchedFixtures: [PF],
    fixtureDefs: DEFS,
    bankLoops: bankLoops ?? new Map([['bank:0:0', TIMELINE]]),
    bankLoopBpm: 120,
  } as any;
}

function track(item: Partial<{ startTime: number; duration: number; fadeIn: number; fadeOut: number; resourceId: string }> = {}) {
  return [{
    id: 'trk1',
    name: 'Bank Slots Track',
    type: 'bankloop',
    muted: false,
    items: [{
      id: 'item1',
      startTime: item.startTime ?? 0,
      duration: item.duration ?? 4000,
      resourceId: item.resourceId ?? 'bank:0:0',
      fadeIn: item.fadeIn ?? 0,
      fadeOut: item.fadeOut ?? 0,
      name: 'Couleurs 1 · Test slot',
    }],
  }] as any;
}

describe('computeShowFrame — pistes bankloop (slots 4 × 32)', () => {
  it('écrit les canaux du slot pendant la plage de l’item', () => {
    const rt: BankLoopRuntimeMap = new Map();
    const f = computeShowFrame(track(), ctx(), 2000, new Map(), rt);
    expect(f.merged[1]).toBe(128); // pan
    expect(f.merged[2]).toBe(200); // dimmer
    expect(rt.has('item1')).toBe(true);
  });

  it('est déterministe : deux frames au même instant donnent les mêmes valeurs', () => {
    const rt: BankLoopRuntimeMap = new Map();
    const a = computeShowFrame(track(), ctx(), 2000, new Map(), rt);
    const b = computeShowFrame(track(), ctx(), 2000, new Map(), rt);
    expect(a.merged).toEqual(b.merged);
  });

  it('réutilise le moteur entre frames (pas de recréation par tick)', () => {
    const rt: BankLoopRuntimeMap = new Map();
    computeShowFrame(track(), ctx(), 1000, new Map(), rt);
    const first = rt.get('item1');
    computeShowFrame(track(), ctx(), 1500, new Map(), rt);
    expect(rt.get('item1')).toBe(first);
  });

  it('fadeIn dose le dimmer mais JAMAIS le pan', () => {
    const rt: BankLoopRuntimeMap = new Map();
    const f = computeShowFrame(track({ fadeIn: 1000 }), ctx(), 500, new Map(), rt);
    expect(f.merged[2]).toBe(100); // 200 × 0.5
    expect(f.merged[1]).toBe(128); // axe non fondu
  });

  it('fadeOut dose le dimmer en fin d’item', () => {
    const rt: BankLoopRuntimeMap = new Map();
    const f = computeShowFrame(track({ duration: 4000, fadeOut: 1000 }), ctx(), 3500, new Map(), rt);
    expect(f.merged[2]).toBe(100); // 200 × 0.5
  });

  it('hors plage : canaux absents + moteur purgé', () => {
    const rt: BankLoopRuntimeMap = new Map();
    computeShowFrame(track(), ctx(), 2000, new Map(), rt);
    expect(rt.has('item1')).toBe(true);
    const f = computeShowFrame(track(), ctx(), 5000, new Map(), rt);
    expect(f.merged[1]).toBeUndefined();
    expect(f.merged[2]).toBeUndefined();
    expect(rt.has('item1')).toBe(false);
  });

  it('resourceId inconnu : rien n’est écrit (slot non résolu)', () => {
    const rt: BankLoopRuntimeMap = new Map();
    const f = computeShowFrame(track({ resourceId: 'bank:3:31' }), ctx(), 2000, new Map(), rt);
    expect(Object.keys(f.merged)).toHaveLength(0);
  });

  it('sans bankLoops dans le contexte : aucun crash, aucun canal', () => {
    const rt: BankLoopRuntimeMap = new Map();
    const f = computeShowFrame(track(), ctx(new Map()), 2000, new Map(), rt);
    expect(Object.keys(f.merged)).toHaveLength(0);
  });
});

describe('resourceIds bankloop — packs (6 × 4 × 32) et compatibilité', () => {
  it('forme pack : bank:<pack>:<banque>:<slot>', () => {
    expect(bankSlotResourceId('edm', 2, 7)).toBe('bank:edm:2:7');
    expect(parseBankSlotResourceId('bank:edm:2:7')).toEqual({ packId: 'edm', bank: 2, slot: 7 });
  });

  it('forme historique (avant packs) = pack Défaut', () => {
    expect(legacyBankSlotResourceId(1, 5)).toBe('bank:1:5');
    expect(parseBankSlotResourceId('bank:1:5')).toEqual({ packId: 'default', bank: 1, slot: 5 });
  });

  it('resourceIds invalides → null', () => {
    expect(parseBankSlotResourceId('scene-12')).toBeNull();
    expect(parseBankSlotResourceId('bank:x:y')).toBeNull();
    expect(parseBankSlotResourceId('')).toBeNull();
    expect(parseBankSlotResourceId('bank:1')).toBeNull();
  });
});
