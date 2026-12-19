/**
 * Tare tilt DÉGÉNÉRÉE sur tête suspendue (cas réel GOBO 4, canal DMX 124) :
 * zeroTilt=-90 (calibration faite sous l'ancien modèle) effondrait la zone
 * DMX utile à UNE seule valeur (0) → le gobo ne suivait plus les 3 autres.
 *
 * La garde `sanitizeHangingTiltTare` ignore la tare dans ce cas, des DEUX
 * côtés (écriture DMX + pose 3D) pour préserver la parité 3D/matériel.
 */
import { describe, it, expect } from 'vitest';
import { clampTiltZoneDmx, sanitizeHangingTiltTare } from '../engine/dmx-movement';
import { poseFromPos, DEFAULT_STAGE_DIMS } from '../utils/fixture-pose';

describe('sanitizeHangingTiltTare — tare dégénérée (GOBO 4)', () => {
  it('zeroTilt=-90 : zone effondrée → tare ignorée (0)', () => {
    expect(sanitizeHangingTiltTare(180, undefined, -90)).toBe(0);
  });

  it('zeroTilt=7 : zone exploitable → tare conservée', () => {
    expect(sanitizeHangingTiltTare(180, undefined, 7)).toBe(7);
  });

  it('zeroTilt absent → 0', () => {
    expect(sanitizeHangingTiltTare(180, undefined, undefined)).toBe(0);
  });
});

describe('clampTiltZoneDmx — hanging avec tare dégénérée', () => {
  it('GOBO 4 (zeroTilt=-90) : le tilt n’est PLUS figé à 0', () => {
    // Avant : toute valeur était clampée à 0 (seule valeur écrivable).
    expect(clampTiltZoneDmx(64, 180, 'hanging', undefined, -90)).toBe(64);
    expect(clampTiltZoneDmx(32, 180, 'hanging', undefined, -90)).toBe(32);
  });

  it('GOBO 4 : la zone reste l’hémisphère AVANT [0,127.5]', () => {
    expect(clampTiltZoneDmx(200, 180, 'hanging', undefined, -90)).toBe(127.5);
    expect(clampTiltZoneDmx(-10, 180, 'hanging', undefined, -90)).toBe(0);
  });

  it('tare saine (zeroTilt=7) : fenêtre décalée conservée', () => {
    const v = clampTiltZoneDmx(64, 180, 'hanging', undefined, 7);
    expect(v).toBe(64); // dans la fenêtre [≈9.9, ≈137.4]
    expect(clampTiltZoneDmx(200, 180, 'hanging', undefined, 7)).toBeCloseTo(137.4, 0);
  });
});

describe('poseFromPos — parité 3D avec la garde', () => {
  const pos = { x: 0.8, y: 0.97, h: 3, zeroPan: 80, zeroTilt: -90 };

  it('zeroTilt=-90 : la pose 3D ignore aussi la tare (zeroTiltRad = 0)', () => {
    const pose = poseFromPos(pos, 'hanging', DEFAULT_STAGE_DIMS, true, { tiltMaxDeg: 180 });
    expect(pose.zeroTiltRad).toBe(0);
  });

  it('zeroTilt=7 : la pose conserve la tare (7° en rad)', () => {
    const pose = poseFromPos({ ...pos, zeroTilt: 7 }, 'hanging', DEFAULT_STAGE_DIMS, true, { tiltMaxDeg: 180 });
    expect(pose.zeroTiltRad).toBeCloseTo((7 * Math.PI) / 180, 6);
  });

  it('non-hanging : la tare n’est pas sanitizée', () => {
    const pose = poseFromPos({ ...pos }, 'rear', DEFAULT_STAGE_DIMS, true, { tiltMaxDeg: 180 });
    expect(pose.zeroTiltRad).toBeCloseTo((-90 * Math.PI) / 180, 6);
  });
});
