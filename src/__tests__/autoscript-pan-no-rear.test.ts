/**
 * NON-RÉGRESSION — le balayage pan de l'autoscript ne doit JAMAIS pousser un
 * faisceau dans l'hémisphère ARRIÈRE quand sa direction par défaut est avant.
 *
 * Bug (projet Yolo, 15/12/2026) : « au repos les gobos sont en bonne position,
 * mais dès que l'autoscript se met en marche les faisceaux tournent à 180° et
 * éclairent derrière ». Cause : un centre capturé (centerPan → zeroPd ≠ 0)
 * court-circuitait `clampPanToStage` ; le balayage (rawPan ±90° autour du
 * centre) portait alors phi = heading + rawPan au-delà de 90° pour une fixture
 * de côté (heading incliné) → faisceau derrière la scène.
 *
 * Fix : `clampPanToStage` est TOUJOURS appliqué dans les deux chemins de
 * mouvement (tick legacy + fusion timeline optimisée). Le centre capturé reste
 * le CENTRE du balayage ; la sécurité ne borne que les extrêmes.
 *
 * Spécification utilisateur (vue de face) : projecteurs de droite → faisceaux à
 * gauche, de gauche → à droite, de devant → vers l'arrière, de derrière → vers
 * le public ; faisceaux parallèles au sol ; pan/tilt adapté au mount. Un
 * projecteur de côté (heading avant) ne doit donc jamais finir derrière.
 *
 * Ce test rejoue le calcul pan réel (MÊMES fonctions que le moteur :
 * clampPanToStage + clampPanUnified + poseFromPos + renderDirFromDmx) sur un
 * balayage complet pour des positions de côté, AVEC centre capturé, et exige
 * que z (composante arrière) reste ≤ 0 en tout point.
 *
 * Mise à jour 16/12/2026 : le modèle pan est désormait UNIFIÉ (suspendu = sol,
 * défaut au centre → balayage bidirectionnel). `clampPanUnified` (zone ±90° +
 * sécurité azimut « jamais derrière ») est LA fonction du moteur — le test
 * l'appelle directement (pas de duplication fragile).
 */
import { describe, it, expect } from 'vitest';
import {
  headingRadForPos,
  poseFromPos,
  renderDirFromDmx,
  clampPanUnified,
  DEFAULT_STAGE_DIMS,
  type PosePos,
} from '../utils/fixture-pose';
import { clampPanToStage, zeroDmxOffset } from '../engine/dmx-movement';

const dims = DEFAULT_STAGE_DIMS;

/** Positions de côté réelles du projet Yolo (2 droites, 2 gauches). */
const SIDE_GOBOS = [
  { n: 1, x: 0.74, y: 0.28, mount: 'hanging' },
  { n: 2, x: 0.9, y: 0.28, mount: 'ground' },
  { n: 3, x: 0.1, y: 0.46, mount: 'ground' },
  { n: 4, x: 0.26, y: 0.46, mount: 'hanging' },
] as const;

/**
 * Reproduit le calcul pan du mouvement autoscript (dmx-playback) : oscillation
 * autour du centre (128 + zeroPd), puis SÉCURITÉ SCÈNE (clampPanToStage —
 * toujours appliqué), puis clampPanUnified (zone ±90° + hémisphère avant) — la
 * MÊME fonction que le moteur écrit.
 */
function sweepPan(g: { x: number; y: number; mount: string }, px: number, zeroPd: number, panLimit = 128): number {
  const raw = Math.max(0, Math.min(255, Math.round(128 + zeroPd + px * panLimit)));
  let pv = clampPanToStage(raw, g.x); // ← sécurité scène : TOUJOURS appliquée
  pv = Math.max(128 + zeroPd - panLimit, Math.min(128 + zeroPd + panLimit, pv));
  return clampPanUnified(pv, 540, { x: g.x, y: g.y, h: 1.5, mountMode: g.mount }, dims);
}

/** Composante « arrière » (z > 0) du faisceau pour un octet de pan, tilt horizontal. */
function rearComponent(g: { x: number; y: number; mount: string }, panByte: number): number {
  const pos: PosePos = { x: g.x, y: g.y, h: 1.5, heading: 0, mountMode: g.mount };
  const pose = poseFromPos(pos, g.mount, dims, true, {});
  // Tilt qui donne un faisceau HORIZONTAL (alpha = 90°) : ground neutre 128,
  // hanging 0 (axe inversé, 0 = horizontal avant).
  const tiltByte = g.mount === 'hanging' ? 0 : 128;
  return renderDirFromDmx(panByte, tiltByte, pose).z;
}

describe('autoscript — pan jamais derrière (spec vue de face)', () => {
  const centers = [0, zeroDmxOffset(30, 'pan'), zeroDmxOffset(-40, 'pan'), zeroDmxOffset(60, 'pan')];

  for (const g of SIDE_GOBOS) {
    it(`GOBO ${g.n} (${g.mount}) à x=${g.x} : faisceau avant sur tout le balayage, quel que soit le centre capturé`, () => {
      const heading = headingRadForPos({ x: g.x, y: g.y, h: 1.5, heading: 0, mountMode: g.mount }, g.mount, dims, true);
      // Sanity : la direction par défaut est bien vers l'avant (z < 0) au repos.
      // Modèle pan UNIFIÉ : le repos est 128 (centre = heading) pour TOUS les
      // montages (plus de 0 spécifique hanging).
      const restPan = 128;
      expect(rearComponent(g, restPan), `heading ${(heading * 180 / Math.PI).toFixed(0)}° doit viser l'avant au repos`).toBeLessThan(0);

      for (const zeroPd of centers) {
        let maxRear = -1;
        for (let i = 0; i <= 80; i++) {
          const px = -1 + (2 * i) / 80;
          maxRear = Math.max(maxRear, rearComponent(g, sweepPan(g, px, zeroPd)));
        }
        expect(
          maxRear,
          `GOBO ${g.n} centre capturé zeroPd=${zeroPd} : z_max=${maxRear.toFixed(2)} (doit rester ≤ 0 = jamais derrière)`,
        ).toBeLessThanOrEqual(0.001);
      }
    });
  }

  it('le centre capturé reste respecté comme CENTRE du balayage (pas d\'écrasement vers 128)', () => {
    // Un centre capturé doit décaler le point médian du balayage (le fix le
    // borne mais ne l'annule pas) : le pan médian diffère selon zeroPd.
    const g = SIDE_GOBOS[1]; // GOBO 2 ground x=0.9
    const mid0 = sweepPan(g, 0, 0);
    const midCaptured = sweepPan(g, 0, zeroDmxOffset(30, 'pan'));
    expect(midCaptured).not.toBe(mid0);
    // Et les deux restent dans la zone avant.
    expect(rearComponent(g, mid0)).toBeLessThan(0);
    expect(rearComponent(g, midCaptured)).toBeLessThan(0);
  });
});
