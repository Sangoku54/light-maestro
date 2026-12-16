// ─── Autoloop — Module 2 : générateur « Autoscript » ───────
//
// Port TypeScript pur (zéro dépendance React/Electron/`window`/stores/hooks)
// du module `generator.py` du prototype Python. Ce module ne fait qu'importer
// les types figés de `autoloop-types` (module 1) : il ne les redéfinit jamais.
//
// Générateur de boucles auto : à partir d'un jeu de
// cues (positions + attributs), d'une liste de fixtures et d'une catégorie
// cible, on produit une `AutoloopTimeline` — une timeline continue alignée sur
// les bars, remplie de keyframes DMX (`ChannelKey`) triés par `beat`.
//
// ALGORITHME — vue d'ensemble
// ---------------------------
// On construit d'abord un « plan » par beat (liste de slots temporels), puis on
// applique les contraintes (greedy LRU avec lookahead sur les couleurs), puis on
// linéarise le plan en `ChannelKey`.
//
//   1. Normalisation   : fusion des règles, filtrage des fixtures par catégorie.
//   2. Planification   : placement des cues sur la grille `targetBars * 4`
//                        beats (grille = 1 beat).
//      a. Couleurs     : un nouveau cue couleur au début de chaque bloc de
//                        `colorChangeEveryBars` bars, choisi par greedy LRU
//                        (jamais la même couleur à moins de
//                        `minColorRepeatBars` bars).
//      b. Attributs    : les cues non-couleur (gobo/focus/zoom/…) sont posés à
//                        des beats discrets espacés d'au moins 2 bars.
//   3. Linéarisation   : chaque cue → ChannelKey DMX ABSOLUES, une par
//                        (fixture, canal logique). Rampe → 2 clés
//                        (ancre + cible) ; snap → 1 clé.
//   4. Position        : chaque PositionCue est échantillonné par beat, pour
//                        chaque fixture de la catégorie, en pan/tilt
//                        (interpolation linéaire entre beats, rampBeats = 1).
//   5. Tri stable par beat.

import {
  AttributeCue,
  AutoloopTimeline,
  AutoloopFixture,
  ChannelKey,
  FixtureCategory,
  PositionCue,
  BEATS_PER_BAR,
  clampDmx,
} from './autoloop-types';
import { findBestWheelCap } from './dmx-color';
import { capMid } from './fixture-analyzer';
import type { DmxFixtureCapability } from '../hooks/dmx-cues';
import { evalEffect, type EffectPattern } from './effect-engine';

// ---------------------------------------------------------------------------
// Constantes publiques
// ---------------------------------------------------------------------------

/** Règles par défaut du générateur (fusionnées avec `rules` si fourni). */
export const DEFAULT_RULES = {
  minColorRepeatBars: 2,
  colorChangeEveryBars: 4,
} as const;

/**
 * Espacement minimal entre deux cues d'attribut non-couleur, en bars.
 *
 * (Correspond à `MIN_ATTRIBUTE_SPACING_BARS` du Python.)
 */
export const MIN_ATTRIBUTE_SPACING_BARS = 2;

/** Entrée du générateur : cues, fixtures et règles cibles d'un Autoloop. */
export interface AutoscriptInput {
  /** Durée cible du loop en bars (8/16/32/64/128 ; ≥ 1 accepté). */
  targetBars: number;
  /** Fixtures disponibles (le générateur filtre par catégorie). */
  fixtures: AutoloopFixture[];
  /** Catégorie de fixtures ciblée par le loop. */
  category: FixtureCategory;
  /** Univers optionnel : évite les collisions d'adresses entre univers. */
  universe?: number;
  /** Identifiant stable sérialisé avec la timeline. */
  universeId?: string;
  /** Mouvements pan/tilt à matérialiser en keyframes. */
  positionCues: PositionCue[];
  /** Cues d'attribut (couleur, gobo, focus, zoom, …). */
  attributeCues: AttributeCue[];
  /**
   * Cues d'intensité (Control Track « dimmer ») : une « respiration » lumineuse.
   *
   * Contrairement aux AttributeCue (couleur/gobo/…), ces cues pilote le canal
   * logique `dimmer`/`intensity` avec une **rampe symétrique** (montée + descente)
   * qui produit un vrai effet de fondu, pas un snap. Elles sont réparties
   * uniformément sur le loop (≥ 1 bar d'écart) indépendamment des couleurs.
   * Aucune parmi elles n'est requise : si absente, le show reste en intensité
   * constante (comportement historique).
   */
  dimmerCues?: AttributeCue[];
  /**
   * Cues de strobe (Control Track « strobe ») : pics lumineux sur temps fort.
   *
   * Chaque cue écrit le canal logique `strobe`/`shutter` à 255 (plein flash) en
   * **snap** (interpolate interdit, les strobes ne balayent pas), placée aux
   * frontières de bar (beat multiple de 4). Aucune n'est requise : sans strobe,
   * les fixtures restent en continu (état historique).
   */
  strobeCues?: AttributeCue[];
  /** Surcharges de règles (fusionnées avec {@link DEFAULT_RULES}). */
  rules?: { minColorRepeatBars?: number; colorChangeEveryBars?: number };
  /**
   * Courbe d'énergie normalisée (0..1), une valeur par beat, pour une génération
   * **section-aware** : la cadence de changement de couleur s'accélère dans les
   * sections fortes (drop/chorus) et ralentit dans les calmes (intro/verse).
   * Absente → cadence uniforme (comportement historique, aucune régression).
   */
  energyCurve?: number[];
}

// ---------------------------------------------------------------------------
// État privé
// ---------------------------------------------------------------------------

/**
 * Compteur monotone d'identifiants de timelines (unicité intra-processus).
 *
 * Équivalent TypeScript de `itertools.count(1)` : chaque appel à
 * `generateAutoscript` consomme un id unique croissant.
 */
let idCounter = 1;

/**
 * Placement d'un cue sur la grille : un couple `(beat, cue)`.
 *
 * `beat` est un flottant (le pas de grille est de 1 beat, mais la répartition
 * uniforme des attributs non-couleur peut produire des beats fractionnaires).
 */
type Placement = [beat: number, cue: AttributeCue];

// ---------------------------------------------------------------------------
// Helpers privés
// ---------------------------------------------------------------------------

/**
 * Adresse DMX absolue (1-based) du canal logique pour une fixture.
 *
 * `fixture.address` est l'adresse de base (1-based) ; `channelMap` donne
 * l'*offset* (0-based) d'un attribut logique. L'adresse absolue vaut donc
 * `address + offset`. Retourne `null` si la fixture ne possède pas ce canal.
 */
function channelAddress(fixture: AutoloopFixture, logical: string): number | null {
  const offset = fixture.channelMap[logical];
  return offset === undefined ? null : fixture.address + offset;
}

/**
 * Planifie les cues couleur sur les frontières de blocs (règles « jamais la
 * même couleur sur 2 mesures consécutives » + « changement toutes les N bars »).
 *
 * Chaque bloc de `changeEveryBars` bars reçoit un cue couleur au début du bloc.
 * Le choix est un **greedy avec lookahead LRU** (Least Recently Used) :
 *
 * - candidates « légales » : `id ≠` couleur du bloc précédent ET non utilisée
 *   depuis moins de `minRepeatBars` bars (`blockBeat - lastUsed ≥ minGapBeats`) ;
 * - parmi elles on prend la **plus anciennement utilisée** (LRU) pour maximiser
 *   la marge avant sa prochaine réutilisation et réduire les impasses ;
 * - dégradation en 2 paliers : si aucune légale, on exige seulement
 *   « ≠ précédente » ; dernier recours (une seule couleur effective) on
 *   réutilise la première.
 *
 * L'espacement minimal entre deux occurrences d'une même couleur vaut
 * `minRepeatBars * BEATS_PER_BAR` beats.
 *
 * SECTION-AWARE (optionnel) : si `energyCurve` (énergie 0..1 par beat) est fourni,
 * la taille du bloc varie selon l'énergie locale — haute énergie (drop/chorus)
 * raccourcit le bloc (changement de couleur plus fréquent), basse énergie
 * (intro/verse) l'allonge. La cadence oscille entre `0.5 ×` et `2 ×` de
 * `changeEveryBars`, sans jamais descendre sous 1 bar (contrainte de lisibilité).
 *
 * @returns Liste de paires `(beat, cue)` ordonnées chronologiquement.
 */
function scheduleColors(
  colorCues: AttributeCue[],
  lengthBeats: number,
  minRepeatBars: number,
  changeEveryBars: number,
  energyCurve?: number[],
): Placement[] {
  if (colorCues.length === 0) return [];

  const explicit = colorCues.filter((cue) => Number.isFinite(cue.startBeat));
  const periodic = colorCues.filter((cue) => !Number.isFinite(cue.startBeat));
  const explicitPlacements: Placement[] = explicit.map((cue) => [Math.max(0, cue.startBeat!), cue]);
  if (periodic.length === 0) return explicitPlacements.sort((a, b) => a[0] - b[0]);

  const placements: Placement[] = [];
  // Dernier beat où chaque couleur (par id) a été posée — contrainte de répétition.
  const lastUsed = new Map<string, number>();

  const minGapBeats = minRepeatBars * BEATS_PER_BAR;
  const baseBlockBeats = changeEveryBars * BEATS_PER_BAR;
  let previousId: string | null = null;

  /** Âge (dernier beat d'utilisation) d'une couleur ; `-Infinity` si jamais utilisée. */
  const age = (cue: AttributeCue): number =>
    lastUsed.get(cue.id) ?? Number.NEGATIVE_INFINITY;

  /** La cue d'âge minimal (LRU) ; conserve la première sur égalité, comme `min` en Python. */
  const oldest = (arr: AttributeCue[]): AttributeCue =>
    arr.reduce((best, cur) => (age(cur) < age(best) ? cur : best));

  /** Énergie locale (0..1) au bloc `blockBeat` : moyenne de la courbe sur le bloc. */
  const localEnergy = (blockBeat: number, blockLen: number): number => {
    if (!energyCurve || energyCurve.length === 0) return 0.5;
    const start = Math.min(energyCurve.length - 1, Math.floor(blockBeat));
    const end = Math.min(energyCurve.length, Math.floor(blockBeat + blockLen));
    if (end <= start) return energyCurve[start] ?? 0.5;
    let sum = 0;
    for (let i = start; i < end; i++) sum += energyCurve[i] ?? 0;
    return sum / (end - start);
  };

  let blockBeat = 0;
  while (blockBeat < lengthBeats) {
    // Taille du bloc : modulée par l'énergie si `energyCurve` fournie.
    let blockBeats = baseBlockBeats;
    if (energyCurve && energyCurve.length > 0) {
      const e = localEnergy(blockBeat, baseBlockBeats);
      // e ∈ [0,1] → multiplicateur ∈ [0.5, 2]. Énergie haute → bloc court (cadence rapide).
      const mult = 2 - 1.5 * e; // e=0 → 2× (lent), e=1 → 0.5× (rapide)
      blockBeats = Math.max(BEATS_PER_BAR, Math.round(baseBlockBeats * mult));
    }
    blockBeats = Math.min(blockBeats, lengthBeats - blockBeat);
    // 1) candidates strictes : légales sur les deux contraintes.
    const candidates = periodic.filter(
      (c) =>
        c.id !== previousId &&
        blockBeat - (lastUsed.get(c.id) ?? Number.NEGATIVE_INFINITY) >= minGapBeats,
    );

    let chosen: AttributeCue;
    if (candidates.length > 0) {
      chosen = oldest(candidates); // lookahead LRU
    } else {
      // 2) relaxe de la contrainte de répétition : juste « ≠ précédente ».
      const relaxed = periodic.filter((c) => c.id !== previousId);
      if (relaxed.length > 0) {
        chosen = oldest(relaxed);
      } else {
        // 3) une seule couleur effective : réutilisation (dégradation).
        chosen = periodic[0];
      }
    }

    placements.push([blockBeat, chosen]);
    lastUsed.set(chosen.id, blockBeat);
    previousId = chosen.id;
    blockBeat += blockBeats;
  }

  return [...explicitPlacements, ...placements].sort((a, b) => a[0] - b[0]);
}

/**
 * Planifie les cues d'attribut non-couleur à des beats discrets.
 *
 * Espacement minimal de `minSpacingBars` bars entre deux cues. Si l'espace le
 * permet (`n * minGap ≤ lengthBeats`), on répartit **uniformément** sur la
 * boucle (`spacing = lengthBeats / n`, gap ≥ minGap) ; sinon on conserve
 * l'espacement minimal et on reboucle (**wraparound modulo**) pour ne perdre
 * aucun cue.
 *
 * @returns Liste de paires `(beat, cue)`.
 */
function scheduleAttributes(
  attributeCues: AttributeCue[],
  lengthBeats: number,
  minSpacingBars: number,
): Placement[] {
  if (attributeCues.length === 0) return [];

  const n = attributeCues.length;
  // Toujours répartir uniformément : quand minSpacingBars est impossible, on
  // relaxe cette contrainte au lieu de fusionner plusieurs cues au même beat.
  const spacing = lengthBeats / n;
  return attributeCues.map((cue, i): Placement => [i * spacing, cue]);
}

/**
 * Planifie les cues de strobe sur les frontières de bar (beats multiples de 4).
 *
  * Un strobe « pique » sur les temps forts : on les place donc sur
 * les frontières de bar (beat 0, 4, 8, …) pour une synchronisation musicale
 * naturelle. Chaque cue produit une seule impulsion (snap), répartie à raison
 * d'au plus un strobe par bar pour ne pas saturer visuellement.
 *
 * @param strobeCues cues de strobe (canaux `strobe`/`shutter`).
 * @param lengthBeats durée totale du loop en beats.
 * @returns Liste de paires `(beat, cue)` sur les frontières de bar.
 */
function scheduleStrobes(
  strobeCues: AttributeCue[],
  lengthBeats: number,
): Placement[] {
  if (strobeCues.length === 0) return [];

  const placements: Placement[] = [];
  const explicit = strobeCues.filter((cue) => Number.isFinite(cue.startBeat));
  const periodic = strobeCues.filter((cue) => !Number.isFinite(cue.startBeat));
  if (periodic.length > 0) {
    const barCount = Math.floor(lengthBeats / BEATS_PER_BAR);
    for (let b = 0; b < barCount; b++) placements.push([b * BEATS_PER_BAR, periodic[b % periodic.length]]);
  }
  for (const cue of explicit) {
    const start = Math.max(0, Math.ceil(cue.startBeat! / BEATS_PER_BAR) * BEATS_PER_BAR);
    const end = Math.min(lengthBeats, cue.endBeat ?? lengthBeats);
    for (let beat = start; beat < end; beat += BEATS_PER_BAR) placements.push([beat, cue]);
  }
  return placements.sort((a, b) => a[0] - b[0]);
}

/**
 * Planifie les cues d'intensité en « respiration » (rampe montée/descente).
 *
 * Chaque cue dimmer est réparti uniformément sur le loop (spacing = lengthBeats/n),
 * comme {@link scheduleAttributes}, mais la valeur produite est animée par une
 * rampe symétrique : le moteur monte puis descend autour de la valeur cible,
 * créant un fondu « respiratoire » plutôt qu'un palier statique.
 *
 * Cette répartition est **indépendante** de {@link scheduleColors} : couleur et
 * intensité évoluent chacune sur leur grille, ce qui évite la corrélation
 * monotone (toujours changer couleur ET intensité au même beat).
 *
 * @param dimmerCues cues d'intensité (canaux `dimmer`/`intensity`).
 * @param lengthBeats durée totale du loop en beats.
 * @returns Liste de paires `(beat, cue)`.
 */
function scheduleDimmers(
  dimmerCues: AttributeCue[],
  lengthBeats: number,
): Placement[] {
  if (dimmerCues.length === 0) return [];

  const explicit = dimmerCues.filter((cue) => Number.isFinite(cue.startBeat));
  const periodic = dimmerCues.filter((cue) => !Number.isFinite(cue.startBeat));
  const placements: Placement[] = explicit.map((cue) => [Math.max(0, cue.startBeat!), cue]);
  const spacing = periodic.length > 0 ? lengthBeats / periodic.length : 0;
  periodic.forEach((cue, i) => placements.push([i * spacing, cue]));
  return placements.sort((a, b) => a[0] - b[0]);
}

/**
 * Émet les clés des pistes de « contrôle » (strobe / intensité) avec **chaîne de fallback**.
 *
 * STROBE : strobe dédié → shutter → dimmer → laserMaster (on/off) → laserMode (closed/manual) → couleur (flash noir/blanc)
 * PULSE  : dimmer → laserMaster → laserMode → couleur
 *
 * Sans cette chaîne, une fixture RGB-only (UKing en mode 3 canaux), un laser
 * sans master (RGB ALIEN) ou un dimmer-less restait muet sur les slots
 * « Strobe » / « Respiration ».
 *
 * @param strobePlacements paires `(beat, cue)` des strobes.
 * @param dimmerPlacements paires `(beat, cue)` des intensités.
 * @param fixtures fixtures cibles (déjà filtrées par catégorie).
 * @returns Liste de `ChannelKey` (non triée ici).
 */
function emitControlTrackKeys(
  strobePlacements: Placement[],
  dimmerPlacements: Placement[],
  fixtures: AutoloopFixture[],
): ChannelKey[] {
  const keys: ChannelKey[] = [];

  /** Calcule la valeur milieu d'une capacité. */
  const capMid = (cap: { min: number; max: number }): number => Math.round((cap.min + cap.max) / 2);

  /** Cible de modulation d'intensité, par ordre de préférence. */
  interface PulseTarget {
    addrs: number[];
    lo: number[];
    hi: number[];
  }

  /** Trouve la meilleure cible pour strobe/pulse sur une fixture. */
  function pulseTargetOf(
    fixture: AutoloopFixture,
    kind: 'strobe' | 'pulse',
  ): PulseTarget | null {
    // 1. Strobe dédié — écrit 255 (compat comportement historique : flash plein)
    if (kind === 'strobe') {
      const dedicated = channelAddress(fixture, 'strobe');
      if (dedicated !== null) return { addrs: [dedicated], lo: [0], hi: [255] };
      const shutter = channelAddress(fixture, 'shutter');
      if (shutter !== null) return { addrs: [shutter], lo: [0], hi: [255] };
    }

    // 2. Dimmer (remappé si plage hybride) + têtes LED secondaires (led1..ledN)
    const dim = channelAddress(fixture, 'dimmer');
    if (dim !== null) {
      const range = fixture.dimmerRange;
      const mapDimmer = (raw: number): number => {
        if (!range || range.max <= range.min) return raw;
        return range.min + Math.round((Math.max(0, Math.min(255, raw)) / 255) * (range.max - range.min));
      };
      const addrs = [dim];
      const lo = [mapDimmer(0)];
      const hi = [mapDimmer(255)];
      // Ajoute les têtes LED secondaires (led1, led2, ...) — même logique que pushToAllLeds
      const ledKeys = Object.keys(fixture.channelMap).filter((k) => /^led\d+$/.test(k)).sort();
      for (const lk of ledKeys) {
        const lAddr = channelAddress(fixture, lk);
        if (lAddr !== null) { addrs.push(lAddr); lo.push(mapDimmer(0)); hi.push(mapDimmer(255)); }
      }
      return { addrs, lo, hi };
    }

    // 3. Laser master
    const master = channelAddress(fixture, 'laserMaster');
    if (master !== null) {
      const caps = fixture.capsByChannel?.['laserMaster'] ?? [];
      if (caps.length === 0) return { addrs: [master], lo: [0], hi: [255] };
      const on = caps.find((c) => /^(on|open|enable|actif)/i.test(c.name ?? ''));
      return {
        addrs: [master],
        lo: [capMid(caps[0])],
        hi: [on ? capMid(on) : capMid(caps[caps.length - 1])],
      };
    }

    // 4. Laser mode (closed ↔ manual)
    const mode = channelAddress(fixture, 'laserMode');
    if (mode !== null) {
      const caps = fixture.capsByChannel?.['laserMode'] ?? [];
      const closed = caps.find((c) => /closed|close|off|rien|ferm|blackout/i.test(c.name ?? ''));
      const manual = caps.find((c) => /^(manual|open|on\b|actif|enable)/i.test(c.name ?? ''));
      if (closed !== undefined && manual !== undefined) {
        return { addrs: [mode], lo: [capMid(closed)], hi: [capMid(manual)] };
      }
    }

    // 5. Couleur (flash noir/blanc) — dernière chance
    const colorAddrs: number[] = [];
    for (const key of ['red', 'green', 'blue', 'white', 'amber', 'uv'] as const) {
      for (const segKey of colorSegmentKeys(fixture, key)) {
        const addr = channelAddress(fixture, segKey);
        if (addr !== null) colorAddrs.push(addr);
      }
    }
    for (const addr of Object.keys(fixture.channelMap)
      .filter((k) => /^led\d+$/.test(k))
      .map((k) => channelAddress(fixture, k)!)
      .filter((v): v is number => v !== null)) {
      colorAddrs.push(addr);
    }
    if (colorAddrs.length > 0) {
      return {
        addrs: colorAddrs,
        lo: colorAddrs.map(() => 0),
        hi: colorAddrs.map((a) => 255),
      };
    }
    return null;
  }

  /** Clés logiques des têtes LED secondaires (led1, led2…) — multi-têtes. */
  const ledKeys = (fixture: AutoloopFixture): string[] =>
    Object.keys(fixture.channelMap).filter((k) => /^led\d+$/.test(k)).sort();

  /** Propage une écriture sur TOUTES les têtes LED (led1..ledN). */
  const pushToAllLeds = (
    fixture: AutoloopFixture, baseLogical: string, value: number, beat: number, ramp: number,
  ): void => {
    const addr = channelAddress(fixture, baseLogical);
    if (addr !== null) keys.push({ channel: String(addr), beat, value, rampBeats: ramp });
    for (const lk of ledKeys(fixture)) {
      const lAddr = channelAddress(fixture, lk);
      if (lAddr !== null) keys.push({ channel: String(lAddr), beat, value, rampBeats: ramp });
    }
  };

  // ── Strobe : snap hi puis lo au beat suivant (ramp=0). ──
  for (const [beat, _cue] of strobePlacements) {
    for (const fixture of fixtures) {
      const target = pulseTargetOf(fixture, 'strobe');
      if (target === null) continue;
      for (let i = 0; i < target.addrs.length; i++) {
        keys.push({ channel: String(target.addrs[i]), beat, value: target.hi[i], rampBeats: 0 });
        keys.push({ channel: String(target.addrs[i]), beat: beat + 1, value: target.lo[i], rampBeats: 0 });
      }
    }
  }

  // ── Intensité : cible RÉELLE du cue, respiration GENTLE puis RETOUR à la
  // cible. Bug « gobos presque toujours éteints » (Yolo, confirmé 16/12) :
  // l'ancien code écrivait la cible au beat puis retombait à lo=mapDimmer(0)=0
  // et LA TENAIT jusqu'à la cue dimmer suivante (une par section, ~16-32 beats)
  // → fixture ÉTEINTE ~85 % du loop (sonde : 28/33 échantillons à 0), et en
  // fusion ce dimmer écrasait la baseline saine du tick live.
  //
  // Correction : la respiration est un plongeon BREF (~18 % sous la cible, dans
  // la plage mappée [lo, value]) puis le RETOUR à la cible. La fixture tient
  // donc au niveau d'intensité de la section (allumée) avec un souffle doux —
  // plus de chute au noir. `dip` reste dans [lo, hi] (respects dimmerRange).
  for (const [beat, cue] of dimmerPlacements) {
    const ramp = Math.max(0, cue.rampBeats ?? 1);
    const rawTarget = cue.values.dimmer ?? cue.values.intensity ?? 255;
    for (const fixture of fixtures) {
      const target = pulseTargetOf(fixture, 'pulse');
      if (target === null) continue;
      for (let i = 0; i < target.addrs.length; i++) {
        const span = target.hi[i] - target.lo[i];
        const value = clampDmx(target.lo[i] + span * Math.max(0, Math.min(255, rawTarget)) / 255);
        keys.push({ channel: String(target.addrs[i]), beat, value, rampBeats: 0 });
        if (ramp > 0 && value > target.lo[i]) {
          // Respiration : plongeon BREF (~15 % sous la cible, jamais sous lo) puis
          // fixation à ce niveau sain. La fixture tient ~85 % de l'intensité de
          // section (ALLUMÉE) avec un souffle doux.
          //
          // PAS de clé « retour à value » à beat+2·ramp : elle retomberait pile
          // sur le beat du cue dimmer suivant (cues espacés de 2 mesures) et le
          // moteur / keyAt lirait la mauvaise valeur (frontière de section).
          // L'ancien code retombait à lo=mapDimmer(0)=0 et LA TENAIT → fixture
          // éteinte ~85 % du loop (« gobos presque toujours éteints », Yolo).
          const dip = clampDmx(target.lo[i] + (value - target.lo[i]) * 0.85);
          keys.push({ channel: String(target.addrs[i]), beat: beat + ramp, value: dip, rampBeats: ramp });
        }
      }
    }
  }

  return keys;
}

/** Clés logiques d'un canal couleur sur TOUS les pixels (red, red2, red3…). */
function colorSegmentKeys(fixture: AutoloopFixture, logical: string): string[] {
  return Object.keys(fixture.channelMap)
    .filter((key) => key === logical || new RegExp(`^${logical}\\d+$`).test(key))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function closestCap(caps: DmxFixtureCapability[], target: number): DmxFixtureCapability {
  const containing = caps.find((cap) => target >= cap.min && target <= cap.max);
  if (containing) return containing;
  return caps.reduce((best, cap) => {
    const distance = target < cap.min ? cap.min - target : target > cap.max ? target - cap.max : 0;
    const bestDistance = target < best.min ? best.min - target : target > best.max ? target - best.max : 0;
    return distance < bestDistance ? cap : best;
  }, caps[0]);
}

/** Récupère la valeur DMX caps-aware pour un attribut logique. */
function getCapsAwareValue(
  fixture: AutoloopFixture,
  logical: string,
  targetValue: number,
  paletteHex?: string | number,
): number {
  const caps = fixture.capsByChannel?.[logical] ?? [];
  if (caps.length === 0) return targetValue;

  // Roue couleur : trouve le cap le plus proche de la teinte demandée
  if (logical === 'wheel') {
    let hex: string | undefined;
    if (typeof paletteHex === 'string') hex = paletteHex;
    else if (typeof paletteHex === 'number') hex = '#' + paletteHex.toString(16).padStart(6, '0');

    if (hex) {
      const best = findBestWheelCap(caps, hex);
      return best ? capMid(best) : capMid(closestCap(caps, targetValue));
    }
    return capMid(closestCap(caps, targetValue));
  }

  // Gobo : privilégie les gobos statiques (pas d'animation)
  if (logical === 'gobo') {
    const staticCaps = caps.filter((c) => !/spin|rotate|animation|scroll/i.test(c.name ?? ''));
    const pool = staticCaps.length > 0 ? staticCaps : caps;
    return capMid(closestCap(pool, targetValue));
  }

  // Prism, focus, zoom, frost, iris, effect : cap contenant le plus proche.
  return capMid(closestCap(caps, targetValue));
}

/** Écrit la teinte sur chaque segment RGB, avec ses propres canaux W/A/UV. */
function putRgbOnAllSegments(
  keys: ChannelKey[],
  current: Map<string, number>,
  fixture: AutoloopFixture,
  values: AttributeCue['values'],
  beat: number,
  ramp: number,
  currentBeat: Map<string, number>,
): void {
  const rgb: [number, number, number] = [values.red ?? 0, values.green ?? 0, values.blue ?? 0];
  const reds = colorSegmentKeys(fixture, 'red');
  const greens = colorSegmentKeys(fixture, 'green');
  const blues = colorSegmentKeys(fixture, 'blue');
  const whites = colorSegmentKeys(fixture, 'white');
  const ambers = colorSegmentKeys(fixture, 'amber');
  const uvs = colorSegmentKeys(fixture, 'uv');
  const count = Math.max(reds.length, greens.length, blues.length, whites.length, ambers.length, uvs.length);
  const emit = (address: number, value: number): void => {
    const channel = String(address);
    const previousBeat = currentBeat.get(channel);
    const effectiveRamp = ramp > 0 && current.has(channel) && previousBeat !== undefined
      ? Math.min(ramp, Math.max(0, beat - previousBeat))
      : 0;
    keys.push({ channel, beat, value: clampDmx(value), rampBeats: effectiveRamp });
    current.set(channel, clampDmx(value));
    currentBeat.set(channel, beat);
  };

  for (let i = 0; i < count; i++) {
    const r = reds[i] ? channelAddress(fixture, reds[i]) : null;
    const g = greens[i] ? channelAddress(fixture, greens[i]) : null;
    const b = blues[i] ? channelAddress(fixture, blues[i]) : null;
    if (r !== null && g !== null && b !== null) {
      emit(r, rgb[0]);
      emit(g, rgb[1]);
      emit(b, rgb[2]);
    }
    const w = whites[i] ? channelAddress(fixture, whites[i]) : null;
    if (w !== null) {
      const val = values.white ?? ((rgb[0] > 200 && rgb[1] > 200 && rgb[2] > 200) ? 255 : 0);
      emit(w, val);
    }
    const a = ambers[i] ? channelAddress(fixture, ambers[i]) : null;
    if (a !== null) {
      const val = values.amber ?? ((rgb[0] >= 200 && rgb[1] >= 110 && rgb[2] <= 90 && rgb[0] - rgb[2] > 70) ? Math.round((rgb[0] - rgb[2]) * 0.5) : 0);
      emit(a, val);
    }
    const u = uvs[i] ? channelAddress(fixture, uvs[i]) : null;
    if (u !== null) {
      const val = values.uv ?? ((rgb[2] >= 170 && rgb[0] <= 150 && rgb[1] <= 100) ? Math.round(rgb[2] * 0.6) : 0);
      emit(u, val);
    }
  }
}

/**
 * Linéarise les placements d'attribut en `ChannelKey` DMX absolues.
 *
 * - **Adresse absolue en chaîne.** `channel = String(fixture.address +
 *   fixture.channelMap[logical])`. La timeline ne transporte AUCUNE table de
 *   fixtures (uniquement la catégorie) : le moteur de playback ne pourrait pas
 *   remapper un nom logique (« pan ») vers une adresse. On encode donc l'adresse
 *   absolue en chaîne, ce qui rend chaque clé auto-suffisante pour l'émission DMX.
 * - **Rampe effective.** `ramp = rampBeats` si `rampBeats > 0` ET
 *   `interpolate !== false`, sinon 0 (snap). Un gobo en `interpolate === false`
 *   ne « balaye » pas les gobos intermédiaires.
 * - **Rampe → 2 clés** : une ancre à `max(0, beat - ramp)` avec la valeur
 *   précédente du canal (snap), puis la cible à `beat` avec `rampBeats = ramp`.
 *   **Snap ou première occurrence du canal → 1 clé.**
 * - La « valeur précédente » est suivie par canal absolu (`current`) ; pour la
 *   première occurrence d'un canal on fait un snap (rien à interpoler).
 * - **Multi-segment RGB** : tous les segments (red/red2/…, white/white2/…,
 *   amber/amber2/…, uv/uv2/…) reçoivent la couleur avec leurs canaux W/A/UV.
 *
 * Note (limite connue) : si une rampe chevauche un cue antérieur du même canal,
 * l'ancre reprend la dernière valeur connue (approximation).
 *
 * @param placements paires `(beat, cue)`, traitées dans l'ordre chronologique
 *                   (la fonction les trie elle-même par `beat`).
 * @param fixtures   fixtures cibles (déjà filtrées par catégorie).
 * @returns Liste de `ChannelKey` (non triée ici).
 */
function emitAttributeKeys(
  placements: Placement[],
  fixtures: AutoloopFixture[],
): ChannelKey[] {
  const keys: ChannelKey[] = [];
  const current = new Map<string, number>(); // adresse DMX (str) → dernière valeur posée
  const currentBeat = new Map<string, number>();

  const sorted = [...placements].sort((a, b) => a[0] - b[0]);

  for (const [beat, cue] of sorted) {
    const rawRamp = cue.rampBeats ?? 0;
    const ramp = rawRamp > 0 && cue.interpolate !== false ? rawRamp : 0;

    // Détecter si c'est un cue couleur (a red/green/blue)
    const isColorCue = ['red', 'green', 'blue', 'white', 'amber', 'uv']
      .some((logical) => logical in cue.values);

    // Pour wheel : extraire la teinte hex si fournie dans le cue
    const paletteHex = cue.values.wheelHex ?? cue.values.paletteHex;

    for (const fixture of fixtures) {
      if (isColorCue) {
        // Couleur RGB → propage sur TOUS les segments (multi-pixel) — UNE SEULE FOIS par cue.
        putRgbOnAllSegments(keys, current, fixture, cue.values, beat, ramp, currentBeat);
        // Ne pas traiter red/green/blue individuellement
      } else {
        // Attributs non-couleur (gobo, dimmer, wheel, etc.)
        for (const [logical, value] of Object.entries(cue.values)) {
          // Un cue dimmer/intensity dans attributeCues est propagé sur TOUTES
          // les têtes LED (led1..ledN) — même sémantique que le Control Track.
          const extras = (logical === 'dimmer' || logical === 'intensity')
            ? Object.keys(fixture.channelMap).filter((k) => /^led\d+$/.test(k)).sort()
            : [];
          const targets = [logical, ...extras];
          for (const tgt of targets) {
            const address = channelAddress(fixture, tgt);
            if (address === null) continue; // fixture sans ce canal : on saute
            const ch = String(address);

            // Valeur caps-aware pour wheel, gobo, prism, focus, zoom, frost, iris, effect
            const capsAwareValue = (tgt === 'wheel' || tgt === 'gobo' || 
                ['prism', 'focus', 'zoom', 'frost', 'iris', 'effect'].includes(tgt))
              ? getCapsAwareValue(fixture, tgt, value, paletteHex)
              : value;

            const previousBeat = currentBeat.get(ch);
            const effectiveRamp = ramp > 0 && current.has(ch) && previousBeat !== undefined
              ? Math.min(ramp, Math.max(0, beat - previousBeat))
              : 0;
            keys.push({ channel: ch, beat, value: capsAwareValue, rampBeats: effectiveRamp });
            current.set(ch, capsAwareValue);
            currentBeat.set(ch, beat);
          }
        }
      }
    }
  }

  return keys;
}

/**
 * Échantillonne les `PositionCue` en pan/tilt avec **échantillonnage adaptatif**
 * et **normalisation d'amplitude** (pattern `autoloop-themes`).
 *
 * Au lieu d'un keyframe par beat (32 keys/axe pour 8 bars, 256 pour 64 bars),
 * on calcule `samples = clamp(8, 128, lengthBeats * 8 / beatsPerCycle)` points
 * par cycle → 8 à 128 keys/axe, avec rampe réelle entre points (setRun).
 *
 * L'amplitude `radius` est normalisée sur la plage RÉELLE du pattern échantillonné
 * (mesure min/max sur les points) et bornée par la course dispo (headroom centre).
 *
 * @param positionCues liste des mouvements à matérialiser.
 * @param fixtures     fixtures cibles (déjà filtrées par catégorie).
 * @param lengthBeats  durée totale du loop en beats.
 * @returns Liste de `ChannelKey` (non triée ici).
 */
function emitPositionKeys(
  positionCues: PositionCue[],
  fixtures: AutoloopFixture[],
  lengthBeats: number,
): ChannelKey[] {
  const keys: ChannelKey[] = [];
  const unbounded = positionCues.filter((cue) => !Number.isFinite(cue.startBeat));
  const expanded = positionCues.map((cue) => {
    if (Number.isFinite(cue.startBeat)) return { ...cue };
    const index = unbounded.indexOf(cue);
    return {
      ...cue,
      startBeat: unbounded.length > 0 ? index * lengthBeats / unbounded.length : 0,
      endBeat: unbounded.length > 0 ? (index + 1) * lengthBeats / unbounded.length : lengthBeats,
    };
  }).sort((a, b) => (a.startBeat ?? 0) - (b.startBeat ?? 0));
  const scheduled: PositionCue[] = [];
  for (const cue of expanded) {
    const start = Math.max(0, cue.startBeat ?? 0);
    const end = Math.min(lengthBeats, cue.endBeat ?? lengthBeats);
    const previous = scheduled[scheduled.length - 1];
    if (previous && (previous.endBeat ?? lengthBeats) > start) previous.endBeat = start;
    if (end > start) scheduled.push({ ...cue, startBeat: start, endBeat: end });
  }

  for (const cue of scheduled) {
    const cueStart = cue.startBeat ?? 0;
    const cueDuration = Math.max(0, (cue.endBeat ?? lengthBeats) - cueStart);
    const beatsPerCycle = Math.max(0.5, (2 * Math.PI) / Math.max(0.01, cue.speed));
    for (const fixture of fixtures) {
      // Noms logiques pan/tilt (multi-bras) : pan, pan2, pan3… / tilt, tilt2…
      const panKeys = Object.keys(fixture.channelMap)
        .filter((k) => /^pan\d*$/.test(k))
        .sort();
      const tiltKeys = Object.keys(fixture.channelMap)
        .filter((k) => /^tilt\d*$/.test(k))
        .sort();

      // Nombre de moteurs (règle multi-pan-tilt : motorCount = max(pan, tilt)).
      // Un pan unique = « pan master partagé » (écrit une fois) ; sinon chaque
      // pan est un bras (phase décalée). Chaque tilt est un bras (effet vague).
      const panCount = panKeys.length;
      const tiltCount = tiltKeys.length;
      const motorCount = Math.max(panCount, tiltCount, 1);
      const phaseStep = (2 * Math.PI) / motorCount;

      // ≥ 8 échantillons par cycle (borné à 128 clés par axe).
      const samples = Math.min(128, Math.max(8, Math.round((cueDuration * 8) / beatsPerCycle)));
      const step = cueDuration / samples;

      // Centres (tare capture) — décalage DMX du centre optique.
      const centerPan = fixture.centerPanDmx ?? cue.centerPan ?? 128;
      const centerTilt = fixture.centerTiltDmx ?? cue.centerTilt ?? 128;

      // ── Mesure de la plage RÉELLE du pattern sur les points échantillonnés. ──
      let pMin = Infinity, pMax = -Infinity;
      let tMin = Infinity, tMax = -Infinity;
      for (let i = 0; i < samples; i++) {
        const phase = ((i * step) / beatsPerCycle) * Math.PI * 2;
        for (let m = 0; m < motorCount; m++) {
          const [px, py] = computePanTiltAtPhase(cue, phase, m * phaseStep);
          if (px < pMin) pMin = px;
          if (px > pMax) pMax = px;
          if (py < tMin) tMin = py;
          if (py > tMax) tMax = py;
        }
      }

      // Amplitude utilisable : demi-plage observée, bornée par headroom (centre ± marge).
      const amplitude = (min: number, max: number, center: number, radius: number): number => {
        const half = (max - min) / 2;
        if (!Number.isFinite(half) || half < 1e-9) return 0; // axe inactif
        const headroom = Math.min(center, 255 - center); // course réellement disponible
        return Math.min(radius, headroom);
      };
      const rescale = (v: number, min: number, max: number, center: number, amp: number): number => {
        const half = (max - min) / 2;
        if (amp <= 0 || half < 1e-9) return center;
        return center + ((v - (min + max) / 2) * amp) / half;
      };

      const panAmp = amplitude(pMin, pMax, centerPan, cue.radius);
      const tiltAmp = amplitude(tMin, tMax, centerTilt, cue.radius);

      // Helper : émet une série dense de points pour un axe (setRun = rampe réelle).
      const emitAxis = (
        addrs: number[],
        pick: (px: number, py: number) => number,
        min: number, max: number, center: number, amp: number,
        basePhase: number,
      ): void => {
        for (let a = 0; a < addrs.length; a++) {
          const addr = addrs[a];
          if (amp <= 0) {
            keys.push({ channel: String(addr), beat: cueStart, value: center, rampBeats: 0 });
            continue;
          }
          const points: Array<{ beat: number; value: number }> = [];
          const spread = a * phaseStep + basePhase;
          for (let i = 0; i < samples; i++) {
            const phase = ((i * step) / beatsPerCycle) * Math.PI * 2;
            const [px, py] = computePanTiltAtPhase(cue, phase, spread);
            points.push({ beat: cueStart + i * step, value: rescale(pick(px, py), min, max, center, amp) });
          }
          // Écriture dense avec rampe = écart réel entre points (interpolation fidèle).
          for (let i = 0; i < points.length; i++) {
            const ramp = i === 0 ? 0 : points[i].beat - points[i - 1].beat;
            keys.push({ channel: String(addr), beat: points[i].beat, value: clampDmx(points[i].value), rampBeats: ramp });
          }
        }
      };

      // Adresses DMX absolues pour les axes.
      const panAddrs = panKeys.map(k => channelAddress(fixture, k)!).filter((v): v is number => v !== null);
      const tiltAddrs = tiltKeys.map(k => channelAddress(fixture, k)!).filter((v): v is number => v !== null);

      // Pan : si un seul pan (master partagé), phase = 0 pour tous les tilts.
      const panPhaseBase = cue.phase;
      emitAxis(panAddrs, (px) => px, pMin, pMax, centerPan, panAmp, panPhaseBase);
      emitAxis(tiltAddrs, (_px, py) => py, tMin, tMax, centerTilt, tiltAmp, cue.phase);
    }
  }

  return keys;
}

/** Calcule pan/tilt à une phase donnée (sans incrément de beat).
 * Utilise le VRAI pattern (computePan/computeTilt) pour que la plage mesurée
 * soit exacte pour TOUS les patterns (circle, figure8, sweep, wave, zigzag…),
 * pas seulement une approximation cos/sin. */
function computePanTiltAtPhase(cue: PositionCue, phase: number, spread: number): [number, number] {
  // Évalue le pattern BRUT normalisé (-1..1), sans centre, rayon ni clamp.
  // Mesurer après clamp déformait les trajectoires excentrées près d'une butée.
  const angle = phase + spread;
  if (cue.shape === 'circle') return [Math.cos(angle), Math.sin(angle)];
  if (cue.shape === 'figure_eight') return [Math.sin(angle), Math.sin(2 * angle)];
  return evalEffect(cue.shape as EffectPattern, angle, 0);
}

// ---------------------------------------------------------------------------
// Raccord de boucle (closeLoop) — pattern autoloop-themes
// ---------------------------------------------------------------------------

const CLOSE_MAX = 2; // beats max pour le raccord fin→début

/** Ajoute à chaque canal une clé de raccord à `lengthBeats` (valeur initiale). */
export function closeAutoloopLoop(keys: ChannelKey[], lengthBeats: number): void {
  const byChannel = new Map<string, ChannelKey[]>();
  for (const key of keys) {
    const arr = byChannel.get(key.channel);
    if (arr) arr.push(key);
    else byChannel.set(key.channel, [key]);
  }
  for (const [channel, chKeys] of byChannel) {
    chKeys.sort((a, b) => a.beat - b.beat);
    const first = chKeys[0];
    const last = chKeys[chKeys.length - 1];
    if (last.beat >= lengthBeats) continue;
    if (last.value === first.value) continue; // déjà raccord
    const addr = parseInt(channel, 10);
    if (Number.isNaN(addr)) continue;
    const span = lengthBeats - last.beat;
    if (span > CLOSE_MAX) {
      keys.push({ channel, beat: lengthBeats - CLOSE_MAX, value: last.value, rampBeats: 0 });
    }
    keys.push({ channel, beat: lengthBeats, value: first.value, rampBeats: Math.min(span, CLOSE_MAX) });
  }
}

// ---------------------------------------------------------------------------
// API publique
// ---------------------------------------------------------------------------

/**
 * Génère la timeline DMX procédurale d'un Autoloop.
 *
 * @param input entrée figée du générateur (voir {@link AutoscriptInput}).
 * @returns Une `AutoloopTimeline` dont `keys` est la liste des `ChannelKey`
 *          (adresses DMX absolues, triés par `beat`).
 */
export function generateAutoscript(input: AutoscriptInput): AutoloopTimeline {
  // --- 1. Règles : fusion des défauts avec les éventuelles surcharges. ---
  const mergedRules = { ...DEFAULT_RULES, ...(input.rules ?? {}) };
  const minRepeatBars = Math.max(1, Math.trunc(mergedRules.minColorRepeatBars));
  const changeEveryBars = Math.max(1, Math.trunc(mergedRules.colorChangeEveryBars));
  const targetBars = Math.max(1, Math.trunc(input.targetBars));

  // --- 2. Extraction + filtrage des fixtures par catégorie cible. ---
  const category = input.category;
  const fixtures = input.fixtures.filter((f) =>
    f.category === category && (input.universe === undefined || f.universe === input.universe),
  );
  const positionCues = input.positionCues;
  const attributeCues = input.attributeCues;

  const lengthBeats = targetBars * BEATS_PER_BAR;

  const colorCues = attributeCues.filter((c) => c.attribute === 'color');
  const otherCues = attributeCues.filter((c) =>
    c.attribute !== 'color' && c.attribute !== 'dimmer' &&
    c.attribute !== 'intensity' && c.attribute !== 'strobe',
  );

  // ── Pistes de contrôle (intensité + strobe) : ──
  // Extraites de `attributeCues` si elles portent l'attribut dédié, sinon des
  // listes dédiées fournies explicitement par l'hôte (dimmerCues / strobeCues).
  const dimmerCues = input.dimmerCues
    ? input.dimmerCues
    : attributeCues.filter((c) => c.attribute === 'dimmer' || c.attribute === 'intensity');
  const strobeCues = input.strobeCues
    ? input.strobeCues
    : attributeCues.filter((c) => c.attribute === 'strobe');

  // --- 3. Plan par beat (slots temporels). ---
  const colorPlacements = scheduleColors(
    colorCues,
    lengthBeats,
    minRepeatBars,
    changeEveryBars,
    input.energyCurve,
  );
  const attrPlacements = scheduleAttributes(
    otherCues,
    lengthBeats,
    MIN_ATTRIBUTE_SPACING_BARS,
  );
  const strobePlacements = scheduleStrobes(strobeCues, lengthBeats);
  const dimmerPlacements = scheduleDimmers(dimmerCues, lengthBeats);

  // --- 4. Linéarisation en ChannelKey. ---
  const keys: ChannelKey[] = [];
  keys.push(...emitAttributeKeys([...colorPlacements, ...attrPlacements], fixtures));
  keys.push(...emitPositionKeys(positionCues, fixtures, lengthBeats));
  keys.push(...emitControlTrackKeys(strobePlacements, dimmerPlacements, fixtures));

  // --- 5. Tri stable par beat (exigence du contrat). ---
  keys.sort((a, b) => a.beat - b.beat);

  // --- 6. Raccord de fin de boucle (closeLoop) : dernier → premier sans saut. ---
  closeAutoloopLoop(keys, lengthBeats);

  // Re-tri après closeLoop (les clés de raccord sont ajoutées à la fin).
  keys.sort((a, b) => a.beat - b.beat);

  // Identifiant unique (compteur monotone, sans état global partagé).
  const loopId = `autoscript-${category}-${targetBars}b-${idCounter++}`;

  // `positionCue` reste null : le mouvement est intégralement matérialisé en
  // keyframes pan/tilt ci-dessus, pour éviter une double application par le
  // moteur de playback.
  return {
    id: loopId,
    bars: targetBars,
    category,
    universe: input.universe,
    universeId: input.universeId,
    keys,
    positionCue: null,
  };
}
