/**
 * hanging-tilt-model — l'axe tilt des têtes SUSPENDUES est inversé, et
 * l'autoscript balaie l'hémisphère AVANT (plus jamais sol + arrière).
 *
 * Mesures réelles de l'utilisateur (mini moving head gobo light, projet Yolo,
 * PC live, 13/12/2026) :
 *   - pan=128 / tilt=128 : faisceau VERTICAL BAS (le modèle historique
 *     `mountTilt=+90` le montrait horizontal avant → 90° d'écart 3D/réel) ;
 *   - tilt=255 / pan=170 : faisceau horizontal ARRIÈRE (pas vers le public).
 * Le modèle physique de ces têtes : tilt 0 = horizontal avant, 128 = vertical
 * bas, 255 = horizontal arrière. L'autoscript est recentré sur 0 = horizontal
 * avant (au lieu de 128 = bas).
 */
import { describe, it, expect } from 'vitest';
import { poseFromPos, renderDirFromDmx, mountTiltForMode, tiltSignForMode } from '../utils/fixture-pose';
import { clampTiltZoneDmx } from '../engine/dmx-movement';

// Position réelle de GOBO 1 (projet Yolo) : suspendue, fond de scène, 3 m.
const pos = { x: 0.63, y: 0.95, h: 3, mountMode: 'hanging' } as any;
const dims = { width: 10, depth: 8 };
const pose = poseFromPos(pos, 'hanging', dims, true, { panMaxDeg: 540, tiltMaxDeg: 180 });

describe('modèle tilt hanging — compensation et signe', () => {
  it('hanging : compensation 0 + axe inversé ; rear/ground inchangés', () => {
    expect(mountTiltForMode('hanging')).toBe(0);
    expect(tiltSignForMode('hanging')).toBe(-1);
    expect(mountTiltForMode('rear')).toBeCloseTo(Math.PI / 2, 6);
    expect(mountTiltForMode('ground')).toBeCloseTo(Math.PI / 2, 6);
    expect(tiltSignForMode('rear')).toBe(1);
    expect(tiltSignForMode('ground')).toBe(1);
    expect(tiltSignForMode('top')).toBe(1);
  });

  it('MESURE 1 : pan=128 / tilt=128 → faisceau VERTICAL BAS', () => {
    const d = renderDirFromDmx(128, 128, pose);
    expect(d.y).toBeLessThan(-0.95); // quasi vertical vers le sol
  });

  it('tilt=0 → horizontal AVANT (dir.z < 0), tilt=255 → horizontal ARRIÈRE (dir.z > 0)', () => {
    // PAN = 128 (repos du modèle unifié = heading avant) : le test porte sur
    // l'axe TILT, indépendamment du pan. (L'ancien modèle hang avait pan 0 =
    // public ; depuis la unification du pan, le repos avant est 128.)
    const front = renderDirFromDmx(128, 0, pose);
    expect(Math.abs(front.y)).toBeLessThan(0.05);
    expect(front.z).toBeLessThan(-0.5); // vers le public
    const back = renderDirFromDmx(128, 255, pose);
    expect(Math.abs(back.y)).toBeLessThan(0.05);
    expect(back.z).toBeGreaterThan(0.5); // vers l'arrière
  });
});

describe('clampTiltZoneDmx hanging — zone hémisphère avant', () => {
  it('toute la plage d\'entrée reste dans [0, 127.5] (jamais l\'arrière)', () => {
    for (let v = 0; v <= 255; v += 5) {
      const out = clampTiltZoneDmx(v, 180, 'hanging', 0, 0);
      expect(out).toBeGreaterThanOrEqual(0);
      expect(out).toBeLessThanOrEqual(127.5);
    }
  });

  it('ground / rear : comportement historique inchangé', () => {
    expect(clampTiltZoneDmx(0, 180, 'ground', 0, 0)).toBeCloseTo(127.5, 5);
    expect(clampTiltZoneDmx(255, 180, 'ground', 0, 0)).toBeCloseTo(255, 5);
    expect(clampTiltZoneDmx(0, 180, 'rear', 0, 0)).toBeCloseTo(0, 5);
    expect(clampTiltZoneDmx(255, 180, 'rear', 0, 0)).toBeCloseTo(255, 5);
  });
});

describe('autoscript hanging — recentrage 128 → 0 (horizontal avant)', () => {
  it('au repos (128), le faisceau est horizontal AVANT, plus vertical bas', () => {
    // Le tick soustrait 128 pour hanging AVANT le clamp (modèle TILT conservé) :
    const rest = 128 - 128;
    const tv = clampTiltZoneDmx(rest, 180, 'hanging', 0, 0);
    expect(tv).toBe(0);
    // PAN = 128 (repos avant du modèle unifié) — le test porte sur le tilt.
    const d = renderDirFromDmx(128, tv, pose);
    expect(Math.abs(d.y)).toBeLessThan(0.05); // horizontal
    expect(d.z).toBeLessThan(-0.5);            // vers le public
  });

  it('le balayage reste dans l\'hémisphère AVANT sur toute l\'amplitude', () => {
    for (let raw = 85; raw <= 170; raw += 5) {
      const tv = clampTiltZoneDmx(raw - 128, 180, 'hanging', 0, 0);
      const d = renderDirFromDmx(128, tv, pose); // pan 128 = heading avant
      expect(d.z, `raw=${raw} tv=${tv}`).toBeLessThanOrEqual(0.02); // jamais vers l'arrière
    }
  });
});
