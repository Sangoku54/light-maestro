/**
 * unified-pan-model — le modèle PAN est UNIFIÉ tous montages (fix « gobos
 * suspendus unilatéraux », Yolo 16/12/2026).
 *
 * AVANT : la tête suspendue avait un modèle PAN dédié (course 180°, zeroPan
 * +90°, autoscript recentré sur 0 = public). La direction par défaut (heading)
 * tombait au BORD de la plage pan → la moitié négative de l'oscillation était
 * rognée → balayage UNILATÉRAL (mesuré 23-67° au lieu de ~140°).
 *
 * DÉSORMAIS : suspendu = sol. Course = panMax (540°), défaut au CENTRE
 * (pan 128 = heading), balayage BIDIRECTIONNEL, avec sécurité azimut « jamais
 * derrière » (`clampPanUnified` = zone ±90° + hémisphère avant).
 *
 * Le modèle TILT suspendu (axe inversé, mountTilt=0) est CONSERVÉ — il est
 * testé dans hanging-tilt-model.test.ts / hanging-tilt-tare.test.ts.
 */
import { describe, it, expect } from 'vitest';
import {
  poseFromPos,
  renderDirFromDmx,
  clampPanUnified,
  headingRadForPos,
  DEFAULT_STAGE_DIMS,
  type PosePos,
} from '../utils/fixture-pose';
import { clampPanZoneDmx } from '../engine/dmx-movement';

const dims = DEFAULT_STAGE_DIMS;
// GOBO 1 réel (projet Yolo) : suspendu, côté droit (heading incliné ~37°).
const hangingPos: PosePos = { x: 0.74, y: 0.28, h: 3, heading: 0, mountMode: 'hanging' };
const groundPos: PosePos = { x: 0.74, y: 0.28, h: 3, heading: 0, mountMode: 'ground' };

const poseH = poseFromPos(hangingPos, 'hanging', dims, true, { panMaxDeg: 540, tiltMaxDeg: 180 });
const poseG = poseFromPos(groundPos, 'ground', dims, true, { panMaxDeg: 540, tiltMaxDeg: 180 });

describe('modèle pan UNIFIÉ — suspendu = sol', () => {
  it('poseFromPos : même span et même zeroPan pan pour hanging et ground', () => {
    expect(poseH.panSpanRad).toBeCloseTo(poseG.panSpanRad, 6);
    expect(poseH.zeroPanRad).toBeCloseTo(poseG.zeroPanRad, 6);
    // Course réelle (panMax) + tare (pos.zeroPan ?? 0) — plus de 180°/90° hang.
    expect(poseH.panSpanRad).toBeCloseTo((540 * Math.PI) / 180, 6);
    expect(poseH.zeroPanRad).toBeCloseTo(0, 6);
  });

  it('clampPanZoneDmx : plus de branche hanging — zone identique tous montages', () => {
    for (let v = -50; v <= 305; v += 5) {
      expect(clampPanZoneDmx(v, 540, 0, 'hanging')).toBe(clampPanZoneDmx(v, 540, 0, 'ground'));
      expect(clampPanZoneDmx(v, 540, 0, 'hanging')).toBe(clampPanZoneDmx(v, 540, 0, undefined));
    }
  });

  it('au repos (pan 128), le faisceau vise le heading (avant) pour les deux montages', () => {
    // Tilt horizontal : ground neutre 128, hanging 0 (axe inversé CONSERVÉ).
    const dh = renderDirFromDmx(128, 0, poseH);
    const dg = renderDirFromDmx(128, 128, poseG);
    expect(Math.abs(dh.y)).toBeLessThan(0.05); // horizontal
    expect(dh.z).toBeLessThan(-0.5);           // avant (public)
    expect(dg.z).toBeLessThan(-0.5);           // avant (public)
  });
});

describe('clampPanUnified — balayage bidirectionnel + jamais derrière', () => {
  const headingDeg = (headingRadForPos(hangingPos, 'hanging', dims, true) * 180) / Math.PI;

  /** Azimut absolu (deg) d'un byte pan décodé avec la pose hanging. */
  const phiOf = (panByte: number): number => {
    const rawPan = ((panByte / 255) - 0.5) * poseH.panSpanRad + poseH.zeroPanRad;
    return ((poseH.headingRad + rawPan) * 180) / Math.PI;
  };

  it('tout byte écrit reste dans l\'hémisphère AVANT (z ≤ 0)', () => {
    for (let pan = 0; pan <= 255; pan += 1) {
      const pv = clampPanUnified(pan, 540, hangingPos, dims);
      const d = renderDirFromDmx(pv, 0, poseH); // tilt 0 = horizontal (hanging)
      expect(d.z, `pan=${pan} pv=${pv}`).toBeLessThanOrEqual(0.02);
    }
  });

  it('le balayage écrit est BIDIRECTIONNEL autour du heading (pas unilatéral)', () => {
    // Bytes réellement écrits sur la pleine course : phi doit couvrir les DEUX
    // côtés du heading et dépasser 100° de plage (l'ancien modèle hang était
    // borné à un seul côté, ~23-67°).
    let phiMin = 999;
    let phiMax = -999;
    for (let pan = 0; pan <= 255; pan += 1) {
      const phi = phiOf(clampPanUnified(pan, 540, hangingPos, dims));
      phiMin = Math.min(phiMin, phi);
      phiMax = Math.max(phiMax, phi);
    }
    const span = phiMax - phiMin;
    expect(span, `plage phi [${phiMin.toFixed(0)}°;${phiMax.toFixed(0)}°] = ${span.toFixed(0)}°`).toBeGreaterThan(100);
    // Les deux extrêmes sont de part et d'autre du heading.
    expect(phiMin).toBeLessThan(headingDeg - 10);
    expect(phiMax).toBeGreaterThan(headingDeg - 90); // heading atteignable depuis les bytes
  });

  it('le repos (byte 128) décode sur le heading (direction par défaut)', () => {
    const rest = clampPanUnified(128, 540, hangingPos, dims);
    // Le neutre moteur est le byte 128 (centre réel 127.5) → ~+1° résiduel :
    // la direction par défaut est bien le heading, à l'arrondi de l'octet près.
    expect(Math.abs(phiOf(rest) - headingDeg)).toBeLessThan(2);
  });
});