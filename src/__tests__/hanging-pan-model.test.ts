/**
 * hanging-pan-model — course PAN des têtes SUSPENDUES : 180° avec pan 0 =
 * public, 128 = droite, 255 = arrière (mesures PC live, mini moving head gobo
 * light, 14/12/2026). L'autoscript est recentré sur 0 = public.
 */
import { describe, it, expect } from 'vitest';
import { poseFromPos, renderDirFromDmx } from '../utils/fixture-pose';
import { clampPanZoneDmx } from '../engine/dmx-movement';

const pos = { x: 0.63, y: 0.95, h: 3, mountMode: 'hanging' } as any; // GOBO 1 réel
const dims = { width: 10, depth: 8 };
const pose = poseFromPos(pos, 'hanging', dims, true, { panMaxDeg: 540, tiltMaxDeg: 180 });

describe('modèle pan hanging — span 180°, zéro = public', () => {
  it('poseFromPos : span 180° et zeroPan +90° par défaut pour hanging', () => {
    expect(pose.panSpanRad).toBeCloseTo(Math.PI, 6);
    expect(pose.zeroPanRad).toBeCloseTo(Math.PI / 2, 6);
  });

  it('MESURE : pan 0 + tilt 0 → PUBLIC (horizontal, dir.z < 0)', () => {
    const d = renderDirFromDmx(0, 0, pose);
    expect(Math.abs(d.y)).toBeLessThan(0.05);
    expect(d.z).toBeLessThan(-0.5);
  });

  it('MESURE : pan 128 + tilt 0 → DROITE (dir.x dominant, vue de face)', () => {
    const d = renderDirFromDmx(128, 0, pose);
    expect(Math.abs(d.y)).toBeLessThan(0.05);
    expect(Math.abs(d.x)).toBeGreaterThan(0.8); // latéral
  });

  it('MESURE : pan 255 + tilt 0 → ARRIÈRE (dir.z > 0)', () => {
    const d = renderDirFromDmx(255, 0, pose);
    expect(Math.abs(d.y)).toBeLessThan(0.05);
    expect(d.z).toBeGreaterThan(0.5);
  });

  it('tilt 128 = vertical bas, tilt 255 (pan 0) = horizontal arrière', () => {
    expect(renderDirFromDmx(128, 128, pose).y).toBeLessThan(-0.95);
    // La mesure « tilt 255 = arrière » est faite à pan 0 (phi = heading) :
    const back = renderDirFromDmx(0, 255, pose);
    expect(Math.abs(back.y)).toBeLessThan(0.05);
    expect(back.z).toBeGreaterThan(0.5);
  });
});

describe('clampPanZoneDmx hanging + recentrage autoscript', () => {
  it('la zone écrite est [0, 127.5] (hémisphère avant-droit)', () => {
    for (let v = -50; v <= 300; v += 25) {
      const out = clampPanZoneDmx(v, 540, 0, 'hanging');
      expect(out).toBeGreaterThanOrEqual(0);
      expect(out).toBeLessThanOrEqual(127.5);
    }
  });

  it('au repos (128), le tick recentre pan sur 0 = public', () => {
    const rest = 128 - 128; // recentrage tick hanging
    const pv = clampPanZoneDmx(rest, 540, 0, 'hanging');
    expect(pv).toBe(0);
    const d = renderDirFromDmx(pv, 0, pose);
    expect(d.z).toBeLessThan(-0.5); // public
  });

  it('le balayage reste dans l\'hémisphère AVANT-DROIT (jamais arrière)', () => {
    for (let raw = 85; raw <= 170; raw += 5) {
      const pv = clampPanZoneDmx(raw - 128, 540, 0, 'hanging');
      const d = renderDirFromDmx(pv, 0, pose);
      expect(d.z, `raw=${raw} pv=${pv}`).toBeLessThanOrEqual(0.02);
    }
  });
});
