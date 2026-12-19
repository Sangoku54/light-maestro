/**
 * Bank loops (6 packs × 4 × 32) : le laser doit être exploité dans CHAQUE slot.
 *
 * Bug réel signalé au PC live : « dans les scènes pré enregistrées, le laser
 * n'est pas du tout exploité, ça fait toujours la même chose ». Avant, seuls
 * 2 slots spécifiques animaient le laser (souvent tronqués par la limite de
 * 32) et `laserMode` était écrit à 255 en dur.
 *
 * Garanties : pattern qui change (snap), vitesses scan ET pattern animées,
 * rotations oscillantes, mode = cap active réelle, blanking ouvert hors strobe.
 */
import { describe, it, expect } from 'vitest';
import { buildThemedBanks } from '../engine/autoloop-themes';
import { BANKS, PER_BANK } from '../engine/autoloop-banks';
import type { AutoloopFixture, AutoloopTimeline } from '../engine/autoloop-types';
import { capMid } from '../engine/fixture-analyzer';

const BASE = 260;
const laserFx: AutoloopFixture = {
  id: 'laser1',
  category: 'Spot',
  universe: 0,
  address: BASE,
  isLaser: true,
  channelMap: {
    laserMaster: 0,       // MASTER SWITCH
    laserColorGate: 1,    // COLOR
    laserSpeedScan: 2,    // COLOR SPEED
    pattern: 3,           // GRAPHIC GROUPE
    laserSpeedPattern: 6, // DYNAMIC EFFECT SPEED
    laserMode: 5,         // DYNAMIC EFFECT
    laserBlank: 7,        // blanking
    laserRot1: 9,         // PATTERN AROUND CENTRE
    laserRot2: 10,        // HORIZONTAL POSITION
  },
  capsByChannel: {
    laserMaster: [
      { min: 0, max: 9, name: 'Laser light closure' },
      { min: 10, max: 255, name: 'LASER SWITCH DIMMER' },
    ],
    laserMode: [
      { min: 0, max: 1, name: 'RIEN' },
      { min: 2, max: 206, name: 'EFFET RADIO PAS DE 2' },
    ],
    pattern: [
      { min: 0, max: 24, name: 'STATIC GRP 1' },
      { min: 25, max: 49, name: 'STATIC GRP 2' },
      { min: 50, max: 74, name: 'STATIC GRP 3' },
      { min: 75, max: 99, name: 'STATIC GRP 4' },
    ],
  },
};

function allLoops(): Array<{ bank: number; slot: number; tl: AutoloopTimeline }> {
  const banks = buildThemedBanks([laserFx]);
  const out: Array<{ bank: number; slot: number; tl: AutoloopTimeline }> = [];
  for (let b = 0; b < BANKS; b++) {
    for (let s = 0; s < PER_BANK; s++) {
      const tl = banks.get(b, s);
      if (tl) out.push({ bank: b, slot: s, tl });
    }
  }
  return out;
}

function valuesOn(tl: AutoloopTimeline, addr: number): number[] {
  return tl.keys.filter((k) => k.channel === String(addr)).map((k) => k.value);
}

describe('bank loops — dynamique laser dans chaque slot', () => {
  const loops = allLoops();

  it('les 128 slots sont présents', () => {
    expect(loops.length).toBe(BANKS * PER_BANK);
  });

  it('pattern : au moins 2 motifs distincts par slot (plus jamais figé)', () => {
    for (const { bank, slot, tl } of loops) {
      const vals = new Set(valuesOn(tl, BASE + 3));
      expect(vals.size, `banque ${bank} slot ${slot} : pattern figé (${[...vals].join(',')})`).toBeGreaterThan(1);
    }
  });

  it('pattern : les valeurs sont des milieux de caps (snap, pas d’interpolation)', () => {
    const mids = new Set(laserFx.capsByChannel!.pattern.map(capMid));
    for (const { tl } of loops) {
      for (const v of valuesOn(tl, BASE + 3)) expect(mids.has(v)).toBe(true);
      // Clés de motif uniquement : la clé de RACCORD de fin de boucle
      // (beat = bars*4, ramp 2 pour la continuité du loop) est légitime.
      const length = tl.bars * 4;
      for (const k of tl.keys.filter((k) => k.channel === String(BASE + 3) && k.beat < length)) {
        expect(k.rampBeats ?? 0).toBe(0);
      }
    }
  });

  it('vitesses scan ET pattern : animées (sinusoïdes, plusieurs valeurs)', () => {
    for (const { bank, slot, tl } of loops) {
      expect(new Set(valuesOn(tl, BASE + 2)).size, `scan figé b${bank}s${slot}`).toBeGreaterThan(2);
      expect(new Set(valuesOn(tl, BASE + 6)).size, `speed pattern figée b${bank}s${slot}`).toBeGreaterThan(2);
    }
  });

  it('rotations laserRot1/laserRot2 : oscillation présente', () => {
    for (const { bank, slot, tl } of loops) {
      expect(new Set(valuesOn(tl, BASE + 9)).size, `rot1 figée b${bank}s${slot}`).toBeGreaterThan(2);
      expect(new Set(valuesOn(tl, BASE + 10)).size, `rot2 figée b${bank}s${slot}`).toBeGreaterThan(2);
    }
  });

  it('laserMode = cap ACTIVE (jamais 255 en dur, jamais RIEN)', () => {
    const expected = capMid({ min: 2, max: 206, name: 'EFFET RADIO PAS DE 2' });
    for (const { bank, slot, tl } of loops) {
      const vals = valuesOn(tl, BASE + 5);
      expect(vals.length, `mode absent b${bank}s${slot}`).toBeGreaterThan(0);
      for (const v of vals) {
        expect(v).not.toBe(255);
        expect(v).toBe(expected);
      }
    }
  });

  it('blanking : ouvert (0) hors variante strobe rapide', () => {
    const withBlank = loops.filter(({ tl }) => valuesOn(tl, BASE + 7).length > 0);
    expect(withBlank.length).toBeGreaterThan(0);
    // Au moins un slot n'a que du 0 (pas de gate permanent).
    const alwaysOpen = withBlank.filter(({ tl }) => new Set(valuesOn(tl, BASE + 7)).size === 1 && valuesOn(tl, BASE + 7)[0] === 0);
    expect(alwaysOpen.length).toBeGreaterThan(0);
  });
});
