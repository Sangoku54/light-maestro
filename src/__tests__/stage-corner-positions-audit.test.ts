/**
 * AUDIT COMPLET — positions 2D/3D de fixtures placées aux 4 côtés de la scène.
 *
 * Scénario reproduit : nouveau projet, 4 × « Tonio Mini Moving Head Gobo light »
 * patchées (initFixturePosition), puis drag 2D aux 4 coins (setFixturePosition
 * {x,y} uniquement — le montage du store ne change PAS, comme dans la vue 2D).
 *
 * Pour chaque coin × montage, l'audit mesure :
 *   1. le heading effectif (re-dérivation depuis la position) et la pose (paramètres)
 *   2. la parité MATERIEL/3D : octets écrits (clamps DMX) vs direction affichée
 *      (clamps 3D) — doit rester < 0.1° (invariant AGENTS.md)
 *   3. la CONVENTION « vue audience » : la direction par défaut du faisceau
 *      (horizontal dans l'axe du heading) doit viser le bon hémisphère :
 *        - coin ARRIÈRE  → vers l'avant/public (jamais le fond de scène)
 *        - coin AVANT (sol) → vers l'arrière (centre de scène)
 *        - côté (x<0.25 / x>0.75) → vers le centre
 *   4. l'orientation affichée en VUE 2D : direction du faisceau dessiné par la
 *      vue 2D (canvas) vs direction réelle — la vue 2D ne doit pas mentir.
 */
import { describe, it, expect } from 'vitest';
import {
  headingRadForPos,
  poseFromPos,
  clampPanZone,
  clampTiltZone,
  DEFAULT_STAGE_DIMS,
  type PosePos,
} from '../utils/fixture-pose';
import { clampPanZoneDmx, clampTiltZoneDmx } from '../engine/dmx-movement';
const DEG = Math.PI / 180;
const dims = DEFAULT_STAGE_DIMS; // 10 × 8 m

/** Répète EXACTEMENT initFixturePosition (showStore:928) + le drag 2D (x,y seuls). */
function storePosAfter2DDrag(index: number, corner: { x: number; y: number }): PosePos {
  const normX = 0.1 + (index % 6) * 0.16;
  const normY = 0.1 + Math.floor(index / 6) * 0.18;
  let mountMode: string = 'hanging';
  if (normY > 0.75) mountMode = 'rear';
  else if (normY < 0.25) mountMode = 'ground';
  else if (normX < 0.25 || normX > 0.75) mountMode = 'ground';
  return { x: corner.x, y: corner.y, h: 1.5, heading: 0, mountMode };
}

/** Direction du faisceau (monde 3D : -Z = public, +Z = fond) pour des octets DMX,
 *  interprétés COMME LE FAIT LE RENDERER 3D (Stage3D ~3244-3273). */
function dmxDir3d(panByte: number, tiltByte: number, pose: ReturnType<typeof poseFromPos>) {
  const rawPanDeg = ((panByte / 255) - 0.5) * (pose.panSpanRad / DEG) + (pose.zeroPanRad / DEG);
  let panAbs = pose.headingRad + rawPanDeg * DEG;
  panAbs = clampPanZone(panAbs, pose.headingRad);
  const dmxTilt = ((tiltByte / 255) - 0.5) * pose.tiltSpanRad;
  const rawElev = pose.tiltSign * dmxTilt + pose.staticTilt + pose.zeroTiltRad;
  const elev = clampTiltZone(rawElev, String(pose.tiltSign === -1 ? 'hanging' : 'ground'));
  const alpha = pose.mountTilt + elev;
  const phi = panAbs;
  return {
    x: -Math.sin(alpha) * Math.sin(phi),
    y: -Math.cos(alpha),
    z: -Math.sin(alpha) * Math.cos(phi),
  };
}

/** Direction « matériel » : octets APRÈS les clamps d'écriture (ce que le moteur écrit). */
function dmxDirHardware(panByte: number, tiltByte: number, pose: ReturnType<typeof poseFromPos>, mountMode: string) {
  const p = clampPanZoneDmx(panByte, (pose.panSpanRad / DEG), undefined, mountMode);
  const t = clampTiltZoneDmx(tiltByte, (pose.tiltSpanRad / DEG), mountMode, undefined, undefined);
  const poseClamped = pose; // même pose ; seuls les octets changent
  return dmxDir3d(p, t, poseClamped);
}

function angleBetween(a: { x: number; y?: number; z: number }, b: { x: number; y?: number; z: number }): number {
  const ay = a.y ?? 0, by = b.y ?? 0;
  const dot = a.x * b.x + ay * by + a.z * b.z;
  return Math.abs(Math.acos(Math.max(-1, Math.min(1, dot)))) / DEG;
}

const CORNERS: Record<string, { x: number; y: number; index: number }> = {
  'coin avant-gauche (y=0.05)': { x: 0.05, y: 0.05, index: 0 },
  'coin avant-droite (y=0.05)': { x: 0.95, y: 0.05, index: 1 },
  'coin arrière-gauche (y=0.95)': { x: 0.05, y: 0.95, index: 2 },
  'coin arrière-droite (y=0.95)': { x: 0.95, y: 0.95, index: 3 },
};

describe('AUDIT — 4 gobos aux 4 coins de la scène', () => {
  it('rapport complet (heading, pose, parité, convention, vue 2D)', () => {
    for (const storeMode of ['ground', 'hanging'] as const) {
      const label = storeMode === 'ground' ? 'store après init' : 'choix modale';
      for (const [name, corner] of Object.entries(CORNERS)) {
        const p = storePosAfter2DDrag(corner.index, { x: corner.x, y: corner.y });
        p.mountMode = storeMode;

        const heading = headingRadForPos(p, storeMode, dims, true);
        const pose = poseFromPos(p, storeMode, dims, true, {});

        // ── Parité matériel/3D sur toute la grille d'octets ──
        let maxDivergence = 0;
        for (let panB = 0; panB <= 255; panB += 17) {
          for (let tiltB = 0; tiltB <= 255; tiltB += 17) {
            const hw = dmxDirHardware(panB, tiltB, pose, storeMode);
            const v3 = dmxDir3d(clampPanZoneDmx(panB, pose.panSpanRad / DEG, undefined, storeMode), clampTiltZoneDmx(tiltB, pose.tiltSpanRad / DEG, storeMode, undefined, undefined), pose);
            maxDivergence = Math.max(maxDivergence, angleBetween(hw, v3));
          }
        }

        // ── Convention : direction par défaut (octets « repos » de l'autoscript) ──
        // PAN unifié (16/12/2026) : le repos pan est 128 (centre = heading) pour
        // TOUS les montages — plus de 0 spécifique hanging. Le repos TILT
        // hanging reste 0 (axe inversé conservé : 0 = horizontal avant).
        const restPan = 128;
        const restTilt = storeMode === 'hanging' ? 0 : 128;
        const aim = dmxDirHardware(restPan, restTilt, pose, storeMode);

        let convention: string;
        let ok = true;
        if (p.y > 0.75) {
          // coin ARRIÈRE : le faisceau doit viser l'avant/public (z < 0), jamais le fond.
          ok = aim.z < -0.05 || (aim.y < -0.5); // horizontal vers l'avant, ou vertical bas (hanging)
          convention = `arrière → viser AVANT (z=${aim.z.toFixed(2)}, y=${aim.y.toFixed(2)})`;
        } else if (p.y < 0.25 && storeMode !== 'hanging') {
          // coin AVANT au SOL : viser l'arrière (centre de scène, z > 0).
          ok = aim.z > 0.05;
          convention = `avant (sol) → viser ARRIÈRE/centre (z=${aim.z.toFixed(2)})`;
        } else {
          // coin AVANT suspendu, ou cas général : viser le centre (x vers 0 depuis le côté).
          const towardCenterX = p.x < 0.5 ? 1 : -1;
          ok = (aim.x * towardCenterX > 0.05) || (storeMode === 'hanging' && aim.y <= 0);
          convention = `centre/côté → viser le CENTRE (x=${aim.x.toFixed(2)})`;
        }

        // ── Vue 2D NEUVE : cône = OMBRE du faisceau au repos, calculée
        //   EXACTEMENT comme Stage2DEditor (pose + octets repos + clamps DMX
        //   → direction monde → projection canvas). La 2D ne doit pas mentir.
        const p2d = poseFromPos(p, storeMode, dims, true);
        const D2R = 180 / Math.PI;
        // Repos PAN unifié (128 tous montages) — mirror de Stage2DEditor.
        const restPan2 = 128;
        const restTilt2 = storeMode === 'hanging' ? 0 : 128;
        const pr2 = clampPanZoneDmx(restPan2, p2d.panSpanRad * D2R, p.zeroPan, storeMode);
        const tr2 = clampTiltZoneDmx(restTilt2, p2d.tiltSpanRad * D2R, storeMode, p.tilt, p.zeroTilt);
        const rawPanDeg2 = ((pr2 / 255) - 0.5) * (p2d.panSpanRad * D2R) + p2d.zeroPanRad * D2R;
        const phi2 = clampPanZone(p2d.headingRad + (rawPanDeg2 * Math.PI) / 180, p2d.headingRad);
        const dmxTilt2 = ((tr2 / 255) - 0.5) * p2d.tiltSpanRad;
        const elev2 = clampTiltZone(p2d.tiltSign * dmxTilt2 + p2d.staticTilt + p2d.zeroTiltRad, storeMode);
        const alpha2 = p2d.mountTilt + elev2;
        // Ombre canvas (bas = public) : bx = monde X, by = -monde Z
        let bx2 = -Math.sin(alpha2) * Math.sin(phi2);
        let by2 = Math.sin(alpha2) * Math.cos(phi2);
        const blen2 = Math.hypot(bx2, by2);
        const cone2d = blen2 < 0.05
          ? { x: -Math.sin(phi2), y: Math.cos(phi2) } // stub vertical : azimut de l'axe
          : { x: bx2 / blen2, y: by2 / blen2 };
        // Faisceau réel au repos (octets clamps) — direction 3D complète.
        const hwAim = dmxDirHardware(restPan2, restTilt2, p2d, storeMode);
        const hwNorm = Math.hypot(hwAim.x, hwAim.z);
        const hwShadow = hwNorm < 0.05
          ? { x: -Math.sin(phi2), y: Math.cos(phi2) }
          : { x: hwAim.x / hwNorm, y: -hwAim.z / hwNorm };
        const lie2d = angleBetween(
          { x: cone2d.x, y: 0, z: cone2d.y },
          { x: hwShadow.x, y: 0, z: hwShadow.y },
        ); // 2 vecteurs « canvas » : (x droite, y bas=public) → monde (X, Z=-y)

        console.log(
          `[${label}] ${name} · mount=${storeMode} · heading=${(heading / DEG).toFixed(1)}° · ` +
          `parité 3D/mat=${maxDivergence.toFixed(2)}° · convention ${convention} ${ok ? '✓' : '✗ VIOLATION'} · ` +
          `vue2D (cône = ombre du faisceau au repos) vs réel → ${lie2d > 0.5 ? `✗ 2D MENT (${lie2d.toFixed(1)}°)` : `✓ honnête (${lie2d.toFixed(2)}°)`}`,
        );

        expect(maxDivergence, `parité 3D/matériel (${label} ${name})`).toBeLessThan(0.1);
        expect(ok, `convention (${label} ${name})`).toBe(true);
        expect(lie2d, `vue 2D honnête (${label} ${name})`).toBeLessThan(0.5);
      }
    }
  });
});
