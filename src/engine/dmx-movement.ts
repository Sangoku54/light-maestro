// ─── DMX Movement Utilities ───────────────────────────────
// Extracted from dmx-playback.ts — stage-aware pan/tilt clamping + smart movement patterns

export function clampPanToStage(panDmx: number, x: number): number {
   const nx = Math.max(0, Math.min(1, x)); // guard against out-of-bounds positions
   const d = panDmx - 128;
   return 128 + Math.max(-Math.round(nx * 128), Math.min(Math.round((1 - nx) * 128), d));
}

export function clampTiltToStage(tiltDmx: number, y: number): number {
  const d = tiltDmx - 128;
  return 128 + Math.max(-Math.round(Math.max(0.2, y) * 128), Math.min(Math.round(Math.min(1, y + 0.3) * 128), d));
}

/** Convert a pan/tilt half-sweep in degrees to a DMX offset from center (128).
 *  Pan full sweep = 270° each side, tilt full sweep = 90° each side (see Stage3D conversion). */
export function halfDegToDmxOffset(deg: number, axis: 'pan' | 'tilt'): number {
  const full = axis === 'pan' ? 270 : 90;
  const dmx = Math.round((deg / full) * 128);
  return Math.max(0, Math.min(128, dmx));
}

/** Point zéro (tare) pan/tilt en degrés → décalage DMX signé du centre 128.
 *  Signé (contrairement à halfDegToDmxOffset) pour exprimer un zéro à gauche/
 *  droite ou bas/haut du montage. Le mouvement autoscript oscille autour de
 *  `128 + zeroDmxOffset(...)`. 0 si non renseigné. */
export function zeroDmxOffset(deg: number | undefined, axis: 'pan' | 'tilt'): number {
    if (deg === undefined || deg === null || !Number.isFinite(deg)) return 0;
    // Inverse EXACT du décodage 3D ((byte-128)/255*540 pour pan, *180 pour tilt) :
    // le centre taré se redécode à la position capturée, sans double comptage ni dérive.
    const scale = axis === 'pan' ? 540 : 180;
    return Math.round((deg / scale) * 255);
  }

/**
 * Tare pan effective : `zeroPan` si définie, sinon 0 (convention standard :
 * pan 128 = centre mécanique = devant).
 *
 * Note : les gobos de l'utilisateur (mesure 16/12/2026 : pan 0 = public,
 * 128 = droite, 255 = fond, course 540°) ont un matériel NON-STANDARD qui
 * place le DEVANT au byte pan 0. Pour ces fixtures, l'utilisateur DOIT
 * régler `zeroPan = -90°` dans la modale 3D (boutons +/− ou saisie directe).
 * Cela place le devant au byte 170 (360° ≡ 0, mais au CENTRE de la zone
 * exploitable ±90° → balayage bidirectionnel vers le public).
 *
 * La valeur 0 (défaut) correspond à la convention standard des moving heads
 * professionnels (Martin, Clay Paky, etc.) : pan 128 = centre = devant.
 */
export function effectiveZeroPanDeg(zeroPanDeg: number | undefined, _mountMode: string | undefined): number {
  if (Number.isFinite(zeroPanDeg as number)) return zeroPanDeg as number;
  return 0;
}

/**
 * Zone 180° côté MOTEUR (option B) — miroir EXACT du clamp 3D
 * (`clampPanZone` + tare zeroPan) appliqué aux valeurs de pan ÉCRITES :
 * le matériel ne peut physiquement pas dépasser ±90° de la direction
 * par défaut de la fixture. Bornes asymétriques quand la tare (zeroPan)
 * décale le centre — même formule que le rendu 3D.
 * Contournement : une visée délibérée (centre capturé) BYPASSE ce clamp
 * (convention identique à clampPanToStage).
 */
export function clampPanZoneDmx(panDmx: number, panMaxDeg: number, zeroPanDeg: number | undefined, _mountMode?: string): number {
   // PAN unifié tous montages (bug balayage unilatéral hanging, 16/12/2026) :
   // l'ancienne branche `hanging` bornait à [0;127.5] (rawPan [0°;90°], heading
   // au bord de la plage → balayage UNILATÉRAL). Le pan utilise désormais la
   // même zone ±90° autour du heading pour TOUS les montages ; la sécurité
   // « jamais derrière » est assurée par clampPanToDefaultHemisphere (azimut
   // absolu), pas par une branche par montage. Le modèle TILT hanging (axe
   // inversé) est intact — clampTiltZoneDmx n'est pas touché.
   // Tare effective : 0 par défaut (convention standard), -90° si l'utilisateur
   // calibre ses gobos non-standards (zeroPan explicite).
   const z = effectiveZeroPanDeg(zeroPanDeg, undefined);
   const deg = Math.max(1, panMaxDeg); // avoid division by zero on malformed defs
   const up = 127.5 + ((90 - z) / deg) * 255;
   const lo = 127.5 - ((90 + z) / deg) * 255;
   return Math.max(0, Math.min(255, Math.max(lo, Math.min(up, panDmx))));
}

/**
 * Garde-fou AZIMUT : borne l'azimut du faisceau phi = heading + rawPan pour
 * qu'il reste dans l'hémisphère de sa direction par défaut (heading avant →
 * faisceau vers le public z<0 ; heading arrière → vers le fond z>0).
 *
 * Empêche le balayage autoscript (rawPan ±90° autour du heading) de pousser un
 * faisceau DERRIÈRE la scène quand le heading est incliné : pour heading=37°,
 * rawPan +90° donnerait phi=127° (arrière) alors que la fixture doit rester
 * avant. Bug « gobos éclairent derrière » + « balayage unilatéral » (Yolo).
 *
 * IMPORTANT — PAS de normalisation `% 360` : cette fonction est appelée APRÈS
 * `clampPanZoneDmx`, qui borne déjà rawPan à ±90°. Donc phi = heading + rawPan
 * vaut [heading-90, heading+90] — une bande de 180°, JAMAIS de wrap. Normaliser
 * phi (mod 360) ferait SAUTER rawPan de 360° et ré-encoderait un byte valide
 * (ex. 85) en un byte équivalent mais HORS zone (255) pour une fixture arrière
 * (heading≈±180°) — bug réel mesuré sur « Stage Wash #1 » (Yolo). On borne donc
 * phi dans sa branche NATURELLE, selon le signe du heading :
 *   - avant (cos(heading) ≥ 0)            : phi ∈ [-89.5, 89.5]
 *   - arrière, heading ∈ [90, 180]        : phi ∈ [90.5, 269.5]
 *   - arrière, heading ∈ [-180, -90)      : phi ∈ [-269.5, -90.5]
 * Dans les trois cas rawPanClamped = phiClamped - heading reste dans ±90° → le
 * byte ré-encodé stays dans la zone (parité 3D/matériel préservée).
 *
 * `panSpanDeg`/`zeroPanDeg` = décodage 3D/matériel du byte pan (identiques à
 * renderDirFromDmx). Retourne le byte pan borné (0-255, entier).
 */
export function clampPanToDefaultHemisphere(
  panDmx: number,
  panSpanDeg: number,
  zeroPanDeg: number | undefined,
  headingRad: number,
): number {
  const span = Math.max(1, panSpanDeg);
  const z = effectiveZeroPanDeg(zeroPanDeg, undefined);
  const headingDeg = (headingRad * 180) / Math.PI;
  const rawPan = ((panDmx / 255) - 0.5) * span + z;
  const phi = headingDeg + rawPan; // NON normalisé — branche naturelle (bande 180°)
  const frontFacing = Math.cos(headingRad) >= 0; // heading ∈ [-90°,90°] → avant
  let phiClamped: number;
  if (frontFacing) {
    phiClamped = Math.max(-89.5, Math.min(89.5, phi));
  } else if (headingDeg >= 0) {
    phiClamped = Math.max(90.5, Math.min(269.5, phi));
  } else {
    phiClamped = Math.max(-269.5, Math.min(-90.5, phi));
  }
  const rawPanClamped = phiClamped - headingDeg;
  const byte = ((rawPanClamped - z) / span + 0.5) * 255;
  return Math.max(0, Math.min(255, Math.round(byte)));
}

/**
 * Zone TILT côté MOTEUR — miroir de `clampTiltZone` : élévation dans [-90°, +90°]
 * (verticale basse à haute) ; au SOL ('ground') jamais sous l'horizon.
 * staticDeg = pos.tilt (tare statique panneau), zeroTiltDeg = pos.zeroTilt.
 */
export function clampTiltZoneDmx(
  tiltDmx: number,
  tiltMaxDeg: number,
  mountMode: string | undefined,
  staticDeg: number | undefined,
  zeroTiltDeg: number | undefined,
): number {
  const s = Number.isFinite(staticDeg) ? (staticDeg as number) : 0;
  // Tare tilt : pour hanging, sanitize les tares dégénérées (ex. -90°) comme
  // dans poseFromPos, sinon la zone s'effondre à [0,0].
  const z = mountMode === 'hanging'
    ? sanitizeHangingTiltTare(tiltMaxDeg, staticDeg, zeroTiltDeg)
    : (Number.isFinite(zeroTiltDeg) ? (zeroTiltDeg as number) : 0);
  const deg = Math.max(1, tiltMaxDeg); // avoid division by zero on malformed defs
  // Élévation (deg) = (val - 127.5) / 255 * tiltMax + s + z
  const valOf = (elev: number): number => 127.5 + ((elev - s - z) / deg) * 255;
  if (mountMode === 'hanging') {
    // Tête SUSPENDUE : axe tilt INVERSÉ (mesuré : 0 = horizontal avant,
    // 128 = vertical bas, 255 = horizontal arrière). L'écriture est recentrée
    // sur l'hémisphère AVANT (élévation 0 = bas à 90 = horizontal avant) :
    //   val = 127.5 - ((elev - s - z) / deg) * 255
    // → zone utile [0, 127.5] : le faisceau ne part JAMAIS vers l'arrière.
    const valOfInv = (elev: number): number => 127.5 - ((elev - s - z) / deg) * 255;
    const a = valOfInv(0);   // vertical bas (neutre mécanique 128)
    const b = valOfInv(90);  // horizontal avant (cible autoscript)
    const lo2 = Math.min(a, b), up2 = Math.max(a, b);
    return Math.max(0, Math.min(255, Math.max(lo2, Math.min(up2, tiltDmx))));
  }
  const lo = mountMode === 'ground' ? valOf(0) : valOf(-90);
  const up = valOf(90);
  return Math.max(0, Math.min(255, Math.max(lo, Math.min(up, tiltDmx))));
}

/**
 * Nettoie une tare tilt pendante (hanging) dégénérée : si zeroTilt = -90°
 * (ou équivalent), la zone d'élévation utile s'effondre (0 à 90 → zone 0°).
 * Dans ce cas, on ignore la tare pour ne pas bloquer le balayage.
 * C'est le cas du GOBO 4 (Yolo) qui a zeroTilt = -90° dans le projet.
 */
export function sanitizeHangingTiltTare(
  tiltMaxDeg: number,
  staticTiltDeg: number | undefined,
  zeroTiltDeg: number | undefined,
): number {
  const z = Number.isFinite(zeroTiltDeg) ? (zeroTiltDeg as number) : 0;
  // Si zeroTilt = -90° (ou 270°), l'élévation min = -90 - (-90) = 0, max = 90 - (-90) = 180
  // → zone utile [0, 90] après clamp, mais le mapping inverse donne une zone d'octets
  // de 0 à 127.5, ce qui est correct. Le problème est quand la tare combinée
  // (static + zero) fait que l'élévation 0 (horizontal) tombe hors zone.
  // Détectons le cas où zeroTilt ≈ -90° (mod 360) : on ignore la tare.
  // -90° ≡ 270° (mod 360), pas 90°.
  const normalizedZ = ((z % 360) + 360) % 360;
  if (normalizedZ >= 265 && normalizedZ <= 275) { // -90° ≡ 270°
    return 0;
  }
  return z;
}

// Mapping: section → best suited movement patterns per fixture (ordered by energy)
export const SMART_MOVEMENTS: Record<string, string[]> = {
  intro:   ['static', 'panOnly', 'tiltOnly', 'sweep', 'wave'],
  verse:   ['sweep', 'wave', 'panOnly', 'figure8', 'randomWalk', 'panOnly'],
  chorus:  ['circle', 'sweep', 'spiral', 'diamond', 'figure8', 'bounce', 'wave'],
  bridge:  ['figure8', 'wave', 'zigzag', 'randomWalk', 'spiral', 'diamond'],
  drop:    ['bounce', 'zigzag', 'heartbeat', 'circle', 'spiral', 'diamond', 'randomWalk', 'wave'],
  outro:   ['tiltOnly', 'panOnly', 'sweep', 'static', 'wave'],
  build:   ['spiral', 'circle', 'wave', 'sweep', 'diamond', 'zigzag'],
};

export const DEFAULT_SMART_MOVEMENTS = ['sweep', 'circle', 'wave', 'figure8', 'zigzag'];

export function getSmartMovement(
  fixtureIndex: number,
  totalMobileFixtures: number,
  section: string,
  timeOffset?: number,
): string {
  const patterns = SMART_MOVEMENTS[section] || DEFAULT_SMART_MOVEMENTS;
  if (totalMobileFixtures <= 1) return patterns[0];
  let hash = 0;
  for (let i = 0; i < section.length; i++) hash = ((hash << 5) - hash) + section.charCodeAt(i);
  const timeIdx = timeOffset ? Math.floor(timeOffset / 8) : 0;
  const idx = (fixtureIndex + timeIdx + Math.abs(hash % 97)) % patterns.length;
  return patterns[idx];
}

/**
 * Pattern de mouvement PAR SECTION — identique pour TOUTES les fixtures
 * mobiles (harmonie de look). L'ancienne répartition par hash incluait
 * `fixtureIndex` : 3 têtes identiques recevaient 3 patterns sans rapport
 * (sweep / figure8 / randomWalk) → mouvement hétérétique, jamais synchrone.
 * La variété vient du TEMPS (timeIdx) et la géométrie du `spatialPhaseFor`
 * (vague/rond/expand sur les positions réelles du rig) — pas du hasard par
 * tête. Les fixtures identiques bougent ENSEMBLE, déphasées sur l'espace.
 */
export function getSectionMovement(
  section: string,
  timeOffset?: number,
): string {
  const patterns = SMART_MOVEMENTS[section] || DEFAULT_SMART_MOVEMENTS;
  let hash = 0;
  for (let i = 0; i < section.length; i++) hash = ((hash << 5) - hash) + section.charCodeAt(i);
  const timeIdx = timeOffset ? Math.floor(timeOffset / 8) : 0;
  return patterns[(timeIdx + Math.abs(hash % 97)) % patterns.length];
}

// ---- Spatial choreography -------------------------------------------------
// Per-fixture phase offsets derived from real stage positions (x,y normalized 0..1).
// Turns a uniform movement pattern into a wave/circle/expand across the whole rig.

export type SpatialPattern = 'off' | 'wave' | 'circle' | 'expand' | 'contract' | 'alternate';

export const SPATIAL_BY_SECTION: Record<string, SpatialPattern> = {
  intro:   'wave',
  verse:   'wave',
  chorus:  'circle',
  bridge:  'wave',
  drop:    'expand',
  outro:   'contract',
  build:   'alternate',
};

/** Fallback stage position: same grid formula as showStore.initFixturePosition. */
export function fallbackPosition(mobileIdx: number): { x: number; y: number } {
  const col = mobileIdx % 6;
  const row = Math.floor(mobileIdx / 6);
  return { x: 0.1 + col * 0.16, y: 0.1 + row * 0.18 };
}

/**
 * Per-fixture phase offset (radians) for a spatial pattern, added to the movement phase.
 * - wave:      phase ~ -x   -> cascade sweeping left to right (lambda = full stage)
 * - circle:    phase ~ +x   -> rotating ring along the line (Lissajous circle)
 * - expand:    phase ~ -dist to center -> impulse from center to the edges (drop)
 * - contract:  phase ~ +dist to center -> converge toward the center (outro)
 * - alternate: pi on odd mobile index -> alternating pair/impair groups (build)
 * Missing position -> grid fallback by index. Unknown/off -> 0 (current behavior).
 */
export function spatialPhaseFor(
  pos: { x: number; y: number } | undefined,
  pattern: string | undefined,
  mobileIdx: number,
): number {
  if (!pattern || pattern === 'off') return 0;
  if (pattern === 'alternate') return mobileIdx % 2 === 0 ? 0 : Math.PI;
  const p = pos ?? fallbackPosition(Math.max(0, mobileIdx));
  const cx = p.x - 0.5;
  const cy = p.y - 0.5;
  switch (pattern) {
    case 'wave': return -Math.PI * 2 * cx;
    case 'circle': return Math.PI * 2 * cx;
    case 'expand': return -Math.PI * 2 * Math.sqrt(cx * cx + cy * cy);
    case 'contract': return Math.PI * 2 * Math.sqrt(cx * cx + cy * cy);
    default: return 0;
  }
}