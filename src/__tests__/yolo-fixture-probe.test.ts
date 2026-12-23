/**
 * Probe d'exploitation : analyse RÉELLE des 13 fixtures patchées du projet
 * « LM/Yolo.lmproj ». Résout chaque def (custom depuis customFixtures du
 * projet, UKing via le QXF embarqué) puis exécute le vrai moteur
 * (analyzeChannels + computeDmxForCue) comme en session live.
 *
 * But : montrer, fixture par fixture, quels canaux DMX le moteur dérive
 * (intensity / pan / tilt / RGB / shutter / strobe / macro) et sur quelles
 * adresses réelles du universe-1 — pour valider l'exploitation des fixtures
 * patchées et repérer d'éventuelles fixtures « muettes ».
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { unpackProject } from '../../electron/project-envelope';
import { FixtureLibrary } from '@electron/fixtures/library';
import { analyzeChannels } from '../engine/fixture-analyzer';
import { classifyGoboCap } from '../engine/gobo-engine';
import { computeDmxForCue } from '../hooks/dmx-playback';
import { toAutoloopFixtures } from '../engine/autoloop-runtime';
import { buildThemedBanks } from '../engine/autoloop-themes';
import { sectionMoveFor } from '../engine/autoscript-loops';
import { auditFixtureCoverage, formatCoverageWarning } from '../engine/fixture-coverage';
// @ts-ignore — le fichier contient du JSX, genCues est du TS pur
import { genCues } from '../views/QuickShowView';

const PROJECT = path.join(process.cwd(), 'LM', 'Yolo.lmproj');
const UKING_QXF = path.join(process.cwd(), 'resources', 'fixtures', 'UKing-Wall-Washer-24x3W.qxf');

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

// Les .lmproj sont des données de diagnostic locales (exclues du repo par le
// nettoyage des binaires) : la probe se skip si le projet est absent.
describe.skipIf(!fs.existsSync(PROJECT))('Yolo.lmproj — analyse des fixtures patchées (moteur réel)', () => {
  let lib: FixtureLibrary;
  let patched: any[];
  let customDefs: Map<string, any>;
  let ukingDef: any;
  let universes: any[] = [];
  let positions: Record<string, { centerPan?: number; centerTilt?: number }> | undefined;

  // Preset Yolo + analyse (pour le générateur de cues)
  let presetQ: any = null;
  let analysis: any = null;

  beforeAll(async () => {
    expect(fs.existsSync(PROJECT)).toBe(true);
    // Le projet peut être en JSON pur (ancien format) ou en conteneur binaire
    // "LMZPROJ1" (project-envelope) — unpackProject gère les deux.
    const packed = await unpackProject(PROJECT);
    const proj = JSON.parse(packed.content);
    if (packed.blobs.length > 0) {
      console.log(`[YOLO-PROBE] projet au format enveloppe LMZPROJ1 — ${packed.blobs.length} blob(s) audio embarqué(s)`);
    }
    patched = proj.showStore.patchedFixtures || [];
    universes = proj.showStore.universes || [];
    positions = proj.showStore.fixturePositions;
    customDefs = new Map((proj.customFixtures || []).map((d: any) => [d.id, d]));

    lib = new FixtureLibrary();
    const xml = fs.readFileSync(UKING_QXF, 'utf8');
    ukingDef = await lib.parseQLC(xml, UKING_QXF);
    if (ukingDef) lib.add(ukingDef);

    console.log(`[YOLO-PROBE] ${patched.length} fixtures patchées, universes=`,
      proj.showStore.universes.map((u: any) => `${u.name}(${u.type}:${u.serialPort})`).join(', '));

    // ── Preset « Yolo » : sections + quickShow (config) + analyse réelle ──
    const presetPath = path.join(process.cwd(), 'LM', 'Yolo.lmpreset');
    if (fs.existsSync(presetPath)) {
      presetQ = JSON.parse(fs.readFileSync(presetPath, 'utf8'));
      analysis = presetQ.analysis ?? null;
      console.log(`[YOLO-PROBE] preset chargé: bpm=${analysis?.bpm} duration=${analysis?.duration?.toFixed(1)}s, ${presetQ.sections?.length} sections`);
    } else {
      console.log('[YOLO-PROBE] pas de Yolo.lmpreset — sweep généré sur sections synthétiques');
    }
  }, 30000);

  it('résout chaque def et affiche l\'analyse moteur par fixture', async () => {
    const resolvedAll = patched.map((pf) => {
      let def: any;
      if (pf.fixtureDefId.startsWith('custom-')) {
        def = customDefs.get(pf.fixtureDefId);
      } else {
        def = lib.get(pf.fixtureDefId);
      }
      return { pf, def };
    });

    // Résolution de toutes les defs
    for (const { pf, def } of resolvedAll) {
      expect(def, `${pf.name} (${pf.fixtureDefId}) doit résoudre une def`).toBeTruthy();
    }

    // Analyse moteur
    console.log('\n=== ANALYSE MOTEUR (analyzeChannels) ===');
    // Le LASER 4W porte une vraie roue de graphiques laser (10 slots STATIC/ILDA
    // GRP) : ses caps ont `color:#ff0000` mais ce sont des GOBO/gfx, pas un
    // mélangeur couleur. hasColorCaps ne doit PAS les avaler (régression.
    // NON_COLOR_CAP_TYPE_RE) → goboOffset doit être détecté.
    const laser4w = resolvedAll.find((r) => r.pf.name.includes('LASER 4W'));
    expect(laser4w?.def, 'LASER 4W doit résoudre sa def').toBeTruthy();
    const faLaser = analyzeChannels(laser4w!.pf, laser4w!.def);
    expect(faLaser.goboOffset, 'LASER 4W : roue de graphiques gobo non détectée').not.toBeNull();
    expect(faLaser.goboCaps.length, 'LASER 4W : goboCaps vides').toBeGreaterThan(0);

    // Régression MAINTENANCE (Tonio Mini Beam Pro) : le canal 12 « MAINTENANCE »
    // (caps NO FONCTION / RESET) ne doit JAMAIS devenir un effet — l'écrire à
    // capMid (~228) déclencherait le RESET de la tête en pleine lecture.
    const beamPro = resolvedAll.find((r) => r.pf.name.includes('Beam Pro #1'));
    if (beamPro) {
      const faBeam = analyzeChannels(beamPro.pf, beamPro.def);
      expect(faBeam.effectOffset, 'Beam Pro : MAINTENANCE ne doit pas être un effet').toBeNull();
      expect(faBeam.presetOverrideOffsets, 'Beam Pro : MACRO/MAINTENANCE doivent être exclus des écritures')
        .toContain(11);
      expect(faBeam.presetOverrideOffsets, 'Beam Pro : MAINTENANCE doit être exclu des écritures')
        .toContain(12);
      expect(faBeam.wheelOffset, 'Beam Pro : la roue doit rester vide (RGB pur)').toBeNull();
    } else {
      // Le projet local peut être une version antérieure (sans Tonio Mini Beam
      // Pro) : la régression MAINTENANCE ne peut pas être vérifiée ici, mais le
      // reste de la probe (résolution des defs, couverture, sweep) reste actif.
      console.log('[YOLO-PROBE] fixture "Beam Pro #1" absente du projet local — régression MAINTENANCE non vérifiée');
    }

    // Régression RGB ALIEN : « MODE SELECTION » (laser) ne doit plus être avalé
    // comme roue de couleur → laserModeOffset, et la vraie roue « COLOR » (ch. 8)
    // doit être choisie (préférence nom explicitement couleur).
    const rAliens = resolvedAll.filter((r) => r.pf.name.includes('RGB ALIEN'));
    expect(rAliens.length).toBeGreaterThan(0);
    for (const rAli of rAliens) {
      const faAli = analyzeChannels(rAli.pf, rAli.def);
      expect(faAli.isLaser, 'RGB ALIEN : doit être laser').toBe(true);
      expect(faAli.laserModeOffset, 'RGB ALIEN : MODE SELECTION non détecté comme mode laser').not.toBeNull();
      expect(faAli.wheelOffset, 'RGB ALIEN : roue COLOR non détectée').not.toBeNull();
      expect(faAli.scanXOffset, 'RGB ALIEN : scanX non détecté').not.toBeNull();
      expect(faAli.scanYOffset, 'RGB ALIEN : scanY non détecté').not.toBeNull();
    }
    for (const { pf, def } of resolvedAll) {
      const mode = def?.modes?.[pf.modeIndex];
      const fa = analyzeChannels(pf, def);
      const base = pf.startAddress;
      const fmt = (path: string, ch: number) => (ch !== null && ch !== undefined ? `${ch}->${base + ch}` : '–');
      const rgb = (fa.rgbSegments || []).map((s: any) =>
        `[R${base + s.r}${s.g !== null ? ' G' + (base + s.g) : ''}${s.b !== null ? ' B' + (base + s.b) : ''}${s.w !== null ? ' W' + (base + s.w) : ''}]`);
      const doors = (fp: number[], fn: string) => (fp || []).map((x: number) => `${fn}${x}->${base + x}`).join(', ') || '–';
      console.log([
        `\n• ${pf.name}`,
        `  def=${pf.fixtureDefId} | mode=${mode?.name ?? '?'} (${pf.channelCount}ch) @${base}`,
        `  intensity=${fmt('', fa.intensityOffset)} | shutter=${fmt('', fa.shutterOffset)} | strobe=${fmt('', fa.strobeOffset)}`,
        `  pan=${doors(fa.panOffsets, 'p')} | tilt=${doors(fa.tiltOffsets, 't')}`,
        `  rgb=${rgb.length ? rgb.join(' ') : '–'} | rgbOffsets=${fa.rgbOffsets?.map((o: number) => o + '->' + (base + o)).join(',') || '–'}`,
        `  wheel=${fmt('', fa.wheelOffset)} | gobo=${fmt('', fa.goboOffset)} | zoom=${fmt('', fa.zoomOffset)} | beam=${fmt('', fa.beamOffset)}`,
        `  macros=${fa.macroOffsets.map((o: number) => o + '->' + (base + o)).join(',') || '–'} | isLaser=${fa.isLaser}`,
      ].join('\n'));
    }
  });

  it('computeDmxForCue produit bien de la lumière + du mouvement par fixture', () => {
    for (const { pf, def } of patched.map((pf) => {
      const def = pf.fixtureDefId.startsWith('custom-') ? customDefs.get(pf.fixtureDefId) : (
        lib.get(pf.fixtureDefId)
      );
      return { pf, def };
    })) {
      expect(def).toBeTruthy();
    }

    const defs = new Map<any, any>();
    for (const pf of patched) {
      const def = pf.fixtureDefId.startsWith('custom-') ? customDefs.get(pf.fixtureDefId) : lib.get(pf.fixtureDefId);
      defs.set(pf.fixtureDefId, def);
    }

    const cue = {
      time: 10, section: 'chorus', intensity: 'high', color: '#ff3333',
      movement: 'sweep', effect: 'vegas', energy: 0.85, colors: ['#ff3333', '#33ff33'],
    } as any;
    const dmx = computeDmxForCue(cue, patched, defs, [{ id: 'universe-1' }], {
      primary: 100, secondary: 70, tertiary: 40, other: 40,
    } as any);

    console.log('\n=== DMX RÉEL (computeDmxForCue, cue chorus high sweep) ===');
    let totalWritten = 0;
    for (const d of dmx) {
      const keys = Object.keys(d.channelValues).map(Number).sort((a, b) => a - b);
      totalWritten += keys.length;
      console.log(`universe=${d.universe} écrits=${keys.length} ch —`,
        keys.map((k) => `${k}=${d.channelValues[k]}`).join(' '));
    }
    expect(dmx.length).toBe(1);
    expect(totalWritten).toBeGreaterThan(0);

    // Chaque fixture doit avoir ≥1 canal non zéro (atténuation) dans sa plage
    for (const pf of patched) {
      const start = pf.startAddress;
      const end = start + pf.channelCount - 1;
      const written = dmx[0]?.channelValues || {};
      const nonZero = Object.keys(written)
        .map(Number)
        .filter((k) => k >= start && k <= end && (written[k] ?? 0) > 0);
      console.log(`[YOLO-PROBE] ${pad(pf.name, 38)} plage=${start}-${end} canaux>0=${nonZero.length}`);
    }

    // Vérifications douces mais utiles (régression) :
    // 1. Les washes/stage + beam + mini MH doivent avoir un intensity (ou segments RGB)
    for (const pf of patched) {
      const fa = analyzeChannels(pf, defs.get(pf.fixtureDefId));
      if (fa.isLaser) continue;
      expect(
        fa.intensityOffset !== null || (fa.rgbSegments && fa.rgbSegments.length > 0),
        `${pf.name} doit avoir intensity ou RGB pour être visible`,
      ).toBe(true);
    }
    // 2. Cohérence : si le mode déclare un canal Intensity/Shutter-dimmer, le
//    moteur DOIT trouver intensityOffset (jamais de fixture « muette » qui
//    possède pourtant un vrai dimmer). La 6 ARM (hybride laser+bee-eye) est
//    le cas d'école : isLaser=true mais DIMMER réel présent → intensity=9.
    for (const pf of patched) {
      const fa = analyzeChannels(pf, defs.get(pf.fixtureDefId));
      const mode = defs.get(pf.fixtureDefId)?.modes?.[pf.modeIndex];
      const hasIntensityChannel = (mode?.channels || []).some(
        (c: any) => c.type === 'Intensity' || (c.type === 'Shutter' && /\bdimmer\b/i.test(c.name || '')),
      );
      if (!hasIntensityChannel) continue;
      expect(fa.intensityOffset, `${pf.name} possède un canal Intensity mais le moteur ne l'a pas détecté`).not.toBe(null);
    }
  });

  it('centre du mouvement (capture) : le sweep est décalé par fixture, jamais hors plage', () => {
    const defs = new Map<any, any>();
    for (const pf of patched) {
      const def = pf.fixtureDefId.startsWith('custom-') ? customDefs.get(pf.fixtureDefId) : lib.get(pf.fixtureDefId);
      defs.set(pf.fixtureDefId, def);
    }

    // Une fixture mobile réelle (pan+tilt), non-laser : cas TONIO Mini Moving Head.
    const mobile = patched.find((pf) => {
      const fa = analyzeChannels(pf, defs.get(pf.fixtureDefId));
      return fa.panOffsets.length > 0 && fa.tiltOffsets.length > 0 && !fa.isLaser;
    });
    expect(mobile, 'au moins une fixture pan+tilt dans Yolo.lmproj').toBeTruthy();
    const mfa = analyzeChannels(mobile!, defs.get(mobile!.fixtureDefId));
    const panOff = mfa.panOffsets[0];
    const tiltOff = mfa.tiltOffsets[0];

    const cue = {
      time: 10, section: 'chorus', intensity: 'high', color: '#ff3333',
      movement: 'sweep', effect: 'vegas', energy: 0.85, colors: ['#ff3333', '#33ff33'],
    } as any;
    const tiers = { primary: 100, secondary: 70, tertiary: 40, other: 40 } as any;
    const uni = [{ id: 'universe-1' }];
    const NO = undefined;

    const sans = computeDmxForCue(cue, patched, defs, uni, tiers, NO, NO, NO, NO, NO, undefined);
    const positions: Record<string, any> = {};
    for (const pf of patched) positions[pf.id] = { x: 0.5, y: 0.3, h: 0.5, heading: 0, centerPan: 45, centerTilt: 30 };
    const avec = computeDmxForCue(cue, patched, defs, uni, tiers, NO, NO, NO, NO, NO, positions);

    // 1. Aucun canal pan/tilt hors plage avec tare, et la tête mobile bouge vraiment.
    let diff = 0;
    for (const d of avec) {
      for (const pf of patched) {
        const fa = analyzeChannels(pf, defs.get(pf.fixtureDefId));
        for (const off of fa.panOffsets) {
          const v = d.channelValues[pf.startAddress + off];
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(255);
          if (pf.id === mobile!.id) diff += Math.abs((v ?? 0) - (sans[0]?.channelValues?.[pf.startAddress + off] ?? 0));
        }
        for (const off of fa.tiltOffsets) {
          const v = d.channelValues[pf.startAddress + off];
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(255);
          if (pf.id === mobile!.id) diff += Math.abs((v ?? 0) - (sans[0]?.channelValues?.[pf.startAddress + off] ?? 0));
        }
      }
    }
    expect(diff).toBeGreaterThan(0);

    // 2. Le décalage suit la définition de degrés → DMX (21 pan / 43 tilt pour
    //    45°/30°, sauf quand le clamp 0-255 ou la scène corrige).
    const pA = sans[0]?.channelValues?.[mobile!.startAddress + panOff] ?? 128;
    const pB = avec[0]?.channelValues?.[mobile!.startAddress + panOff] ?? 128;
    const tA = sans[0]?.channelValues?.[mobile!.startAddress + tiltOff] ?? 128;
    const tB = avec[0]?.channelValues?.[mobile!.startAddress + tiltOff] ?? 128;
    const pDelta = pB - pA;
    const tDelta = tB - tA;
    // En cas de clampage, le delta finit plus petit : on vérifie l'énonce
    // « le zéro décale vers la droite/haut » (signe) + amplitude raisonnable.
    expect(Math.abs(pDelta)).toBeGreaterThanOrEqual(1);
    expect(Math.abs(pDelta)).toBeLessThanOrEqual(21);
    expect(Math.abs(tDelta)).toBeGreaterThanOrEqual(1);
    expect(Math.abs(tDelta)).toBeLessThanOrEqual(43);
    console.log(`[YOLO-PROBE] centre(mouvement) ${mobile!.name}: pan ${pA}→${pB} (Δ${pDelta}), tilt ${tA}→${tB} (Δ${tDelta})`);
  });

  it('roue couleur : les Mini Moving Head changent de couleur selon la palette (plus de rouge figé)', () => {
    const defs = new Map<any, any>();
    for (const pf of patched) {
      defs.set(pf.fixtureDefId, pf.fixtureDefId.startsWith('custom-')
        ? customDefs.get(pf.fixtureDefId)
        : lib.get(pf.fixtureDefId));
    }
    const minis = patched.filter((pf) => pf.fixtureDefId === 'custom-tonio-mini-moving-head');
    expect(minis.length).toBeGreaterThan(0);

    const wheelValueFor = (pf: any, color: string) => {
      const cue = {
        time: 10, section: 'chorus', intensity: 'high', color,
        movement: 'sweep', effect: 'vegas', energy: 0.85, colors: [color],
      } as any;
      const dmx = computeDmxForCue(cue, [pf], new Map([[pf.fixtureDefId, defs.get(pf.fixtureDefId)]]), [{ id: 'universe-1' }], {
        primary: 100, secondary: 70, tertiary: 40, other: 40,
      } as any);
      const fa = analyzeChannels(pf, defs.get(pf.fixtureDefId));
      return dmx[0]?.channelValues?.[pf.startAddress + fa.wheelOffset];
    };

    // La def COLOR peut être une roue de COULEURS (slots RED/GREEN/BLUE) comme
    // une roue d'EFFETS (COLOR EFFET / COUNTER FLOW / CLOCKWISE FLOW…). On ne
    // fige donc plus de sous-plages précises : elles dépendent de la def, que
    // l'utilisateur modifie volontairement. Les invariants robustes :
    //   (1) la valeur reste dans la plage DMX ET dans la plage d'un cap réel de
    //       la roue (le moteur écrit le milieu du cap choisi — jamais une valeur
    //       orpheline) ;
    //   (2) la roue RÉAGIT à la palette (≥ 2 valeurs distinctes) : c'est la
    //       régression historique (« scotchée sur #ff0000, même valeur partout »).
    const palettes = ['#ff2222', '#22ff22', '#0044ff'];
    for (const pf of minis) {
      const fa = analyzeChannels(pf, defs.get(pf.fixtureDefId));
      const wheelCaps: Array<{ min: number; max: number }> = fa.wheelCaps ?? [];
      const values: Record<string, number> = {};
      for (const hex of palettes) values[hex] = wheelValueFor(pf, hex);
      const distinct = new Set(Object.values(values)).size;
      console.log(`[ROUE] ${pf.name} @${pf.startAddress} ` + palettes.map((h) => `${h}=${values[h]}`).join(' '));

      for (const hex of palettes) {
        const v = values[hex];
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(255);
        if (wheelCaps.length > 0) {
          const inSomeCap = wheelCaps.some((c) => v >= c.min && v <= c.max);
          expect(inSomeCap, `${pf.name} : valeur roue ${v} (${hex}) hors de tous les caps de la roue`).toBe(true);
        }
      }
      // La roue ne doit pas être figée : au moins deux palettes → valeurs différentes.
      expect(
        distinct,
        `${pf.name} : roue figée sur une seule valeur (${palettes.map((h) => `${h}=${values[h]}`).join(', ')})`,
      ).toBeGreaterThan(1);
    }
  });

  it('gobos : exploitation intelligente (tenues + repos, jamais de défilé continu)', () => {
    const defs = new Map<any, any>();
    for (const pf of patched) {
      defs.set(pf.fixtureDefId, pf.fixtureDefId.startsWith('custom-')
        ? customDefs.get(pf.fixtureDefId)
        : lib.get(pf.fixtureDefId));
    }
    const goboFixtures = patched
      .map((pf) => ({ pf, fa: analyzeChannels(pf, defs.get(pf.fixtureDefId)) }))
      .filter((f) => f.fa.goboOffset !== null && f.fa.goboCaps && f.fa.goboCaps.length > 0);
    expect(goboFixtures.length, 'aucune fixture gobo détectée dans le show').toBeGreaterThan(0);
    for (const f of goboFixtures) {
      console.log(`[GOBO] ${f.pf.name} @${f.pf.startAddress} slots=${f.fa.goboCaps.map((c: any) => `${c.name}(${c.min}-${c.max})`).join(' · ')}`);
    }

    // Même config + mêmes sections que le sweep → mêmes cues.
    const qs = presetQ?.quickShow ?? {};
    const cfg = {
      musicStyle: qs.musicStyle || 'dance',
      colorScheme: qs.colorScheme || 'auto',
      intensity: qs.intensity ?? 'dynamic',
      movement: qs.movement ?? 'dynamic',
      beatDivision: qs.beatDivision ?? 4,
      audioReactive: qs.audioReactive !== false,
      sectionAware: qs.sectionAware !== false,
      customPalette: qs.customPalette ?? [],
    };
    let sections: any[];
    let bpm: number;
    if (presetQ?.sections?.length && analysis) {
      sections = presetQ.sections.map((s: any) => ({ type: s.type, startTime: s.startTime, endTime: s.endTime, energy: s.energy ?? 0.5, color: s.color ?? '#888' }));
      bpm = analysis.bpm || 120;
    } else {
      sections = [
        { type: 'intro', startTime: 0, endTime: 15, energy: 0.3, color: '#888' },
        { type: 'verse', startTime: 15, endTime: 35, energy: 0.5, color: '#888' },
        { type: 'build', startTime: 35, endTime: 45, energy: 0.7, color: '#888' },
        { type: 'chorus', startTime: 45, endTime: 70, energy: 0.9, color: '#888' },
        { type: 'verse', startTime: 70, endTime: 90, energy: 0.6, color: '#888' },
      ];
      bpm = 120;
    }
    const cues = genCues(sections, bpm, cfg.beatDivision, cfg, [], 7, analysis);
    expect(cues.length).toBeGreaterThan(0);

    for (const f of goboFixtures) {
      const gAddr = f.pf.startAddress + f.fa.goboOffset;
      const staticMids = new Set(
        f.fa.goboCaps.filter((c: any) => classifyGoboCap(c) !== 'animate')
          .map((c: any) => Math.round((c.min + c.max) / 2)),
      );
      const animMids = new Set(
        f.fa.goboCaps.filter((c: any) => classifyGoboCap(c) === 'animate')
          .map((c: any) => Math.round((c.min + c.max) / 2)),
      );
      const seq: number[] = [];
      for (const cue of cues) {
        const dmx = computeDmxForCue({ ...cue, energy: cue.energy, bpm }, patched, defs, [{ id: 'universe-1' }], {
          primary: 100, secondary: 70, tertiary: 40, other: 40,
        } as any);
        const written: Record<number, number> = {};
        for (const d of dmx) Object.assign(written, d.channelValues);
        const v = written[gAddr];
        if (v !== undefined) seq.push(v);
      }
      expect(seq.length, `${f.pf.name} : canal gobo jamais écrit`).toBeGreaterThan(0);

      // 1. Valeurs toujours À L'INTÉRIEUR des slots réels de la def.
      const allMids = new Set(f.fa.goboCaps.map((c: any) => Math.round((c.min + c.max) / 2)));
      for (const v of seq) {
        expect(allMids.has(v), `${f.pf.name} : valeur gobo hors slots reçue (${v})`).toBe(true);
      }
      // 2. La roue n'est pas figée sur un seul slot STATIQUE quand la def en propose plusieurs.
      //    (Les slots animate sont JAMAIS écrits — par design, ils font clignoter le matériel.)
      if (staticMids.size > 1) {
        expect(new Set(seq).size, `${f.pf.name} : gobo figé sur un seul slot statique`).toBeGreaterThan(1);
      }
      // 3. PAS de défilé continu : changements < 50 % + des plages constantes (tenues/repos).
      let tr = 0;
      for (let i = 1; i < seq.length; i++) if (seq[i] !== seq[i - 1]) tr++;
      expect(tr, `${f.pf.name} : défilement continu (${tr}/${seq.length} changements)`).toBeLessThan(seq.length * 0.5);
      let best = 0, cur = 0;
      let prev: number | null = null;
      for (const v of seq) {
        if (v === prev) cur++;
        else { best = Math.max(best, cur); cur = 1; }
        prev = v;
      }
      expect(Math.max(best, cur), `${f.pf.name} : aucun repos (toujours en train de changer)`).toBeGreaterThanOrEqual(4);
      // 4. Slots animate (AUTO/SPIN/CHANGE/DITHER…) rares : < 35 % de la timeline.
      if (animMids.size > 0) {
        const animCount = seq.filter((v) => animMids.has(v)).length;
        console.log(`[GOBO] ${f.pf.name} : ${tr}/${seq.length} changements, repos=${Math.max(best, cur)} samples, slots animate=${animCount}/${seq.length}`);
        expect(animCount, `${f.pf.name} : slots animate trop présents (${animCount}/${seq.length})`).toBeLessThan(seq.length * 0.35);
      }
    }
  }, 60_000);

  it('autoscript : les boucles section-aware font vraiment bouger les moteurs (Yolo)', () => {
    const defs = new Map<any, any>();
    for (const pf of patched) {
      defs.set(pf.fixtureDefId, pf.fixtureDefId.startsWith('custom-')
        ? customDefs.get(pf.fixtureDefId)
        : lib.get(pf.fixtureDefId));
    }
    const qs = presetQ?.quickShow ?? {};
    const cfg = {
      musicStyle: qs.musicStyle || 'dance',
      colorScheme: qs.colorScheme || 'auto',
      intensity: qs.intensity || 'dynamic',
      movement: qs.movement || 'dynamic',
      beatDivision: qs.beatDivision || 4,
      audioReactive: qs.audioReactive !== false,
      sectionAware: qs.sectionAware !== false,
      customPalette: qs.customPalette ?? [],
    };
    let sections: any[];
    let bpm: number;
    if (presetQ?.sections?.length && analysis) {
      sections = presetQ.sections.map((s: any) => ({ type: s.type, startTime: s.startTime, endTime: s.endTime, energy: s.energy ?? 0.5, color: s.color ?? '#888' }));
      bpm = analysis.bpm || 120;
    } else {
      sections = [
        { type: 'intro', startTime: 0, endTime: 15, energy: 0.3, color: '#888' },
        { type: 'verse', startTime: 15, endTime: 35, energy: 0.5, color: '#888' },
        { type: 'build', startTime: 35, endTime: 45, energy: 0.7, color: '#888' },
        { type: 'chorus', startTime: 45, endTime: 70, energy: 0.9, color: '#888' },
        { type: 'drop', startTime: 70, endTime: 90, energy: 0.95, color: '#888' },
      ];
      bpm = 120;
    }

    const cues: any[] = genCues(sections, bpm, cfg.beatDivision, cfg, [], 7, analysis);
    expect(cues.length).toBeGreaterThan(0);

    // 1. Chaque cue porte ses bornes de section → le moteur a une vraie boucle.
    const bounded = cues.filter((c) => typeof c.sectionStart === 'number' && typeof c.sectionEnd === 'number');
    expect(bounded.length, `${cues.length - bounded.length} cue(s) sans bornes de section`).toBe(cues.length);
    for (const cue of bounded) {
      expect(cue.sectionEnd, `cue @${cue.time} : fin ≤ début`).toBeGreaterThan(cue.sectionStart);
      expect(sectionMoveFor(cue, 2), `cue @${cue.time} sans boucle`).not.toBeNull();
    }

    // 2. Sweep complet : agréger pan/tilt réellement émis par fixture.
    const fixtures = patched
      .map((pf) => ({ pf, fa: analyzeChannels(pf, defs.get(pf.fixtureDefId)) }))
      .filter((f) => f.fa.panOffsets.length > 0 || f.fa.tiltOffsets.length > 0);
    const panSeq = new Map<string, number[]>();
    const tiltSeq = new Map<string, number[]>();
    const pushTo = (map: Map<string, number[]>, id: string, v: number) => {
      let arr = map.get(id);
      if (!arr) { arr = []; map.set(id, arr); }
      arr.push(v);
    };
    for (const cue of cues) {
      const dmx = computeDmxForCue({ ...cue, energy: cue.energy }, patched, defs, [{ id: 'universe-1' }], {
        primary: 100, secondary: 70, tertiary: 40, other: 40,
      } as any);
      const written: Record<number, number> = {};
      for (const d of dmx) Object.assign(written, d.channelValues);
      for (const { pf, fa } of fixtures) {
        const po = fa.panOffsets[0];
        const to = fa.tiltOffsets[0];
        if (po !== undefined) pushTo(panSeq, pf.id, written[pf.startAddress + po] ?? 0);
        if (to !== undefined) pushTo(tiltSeq, pf.id, written[pf.startAddress + to] ?? 0);
      }
    }

    // 3. Aucun moteur figé, aucune valeur plaquée sur une butée (headroom respecté).
    const failures: string[] = [];
    for (const { pf } of fixtures) {
      for (const [axis, seq] of [
        ['pan', panSeq.get(pf.id) ?? []],
        ['tilt', tiltSeq.get(pf.id) ?? []],
      ] as const) {
        if (seq.length === 0) { failures.push(`${pf.name}: ${axis} jamais écrit`); continue; }
        const swingV = Math.max(...seq) - Math.min(...seq);
        const distinct = new Set(seq).size;
        if (swingV < 25) failures.push(`${pf.name}: ${axis} quasi figé (swing=${swingV})`);
        if (distinct < 3) failures.push(`${pf.name}: ${axis} figé sur ${distinct} valeur(s)`);
        const pinned = seq.filter((v) => v === 0 || v === 255).length;
        if (pinned > seq.length * 0.1) {
          failures.push(`${pf.name}: ${axis} écrasé contre une butée (${pinned}/${seq.length} ticks)`);
        }
      }
    }
    console.log(`[YOLO-AUTOSCRIPT] ${cues.length} cues · ${panSeq.size} moteurs pan suivis`);
    expect(failures.slice(0, 8)).toEqual([]);
    expect(failures.length, `${failures.length} problème(s) de mouvement autoscript`).toBe(0);
  }, 60_000);

  it('sweep timeline complet : chaque fixture est éclairée, aucune valeur hors plage', () => {
    const defs = new Map<any, any>();
    for (const pf of patched) {
      defs.set(pf.fixtureDefId, pf.fixtureDefId.startsWith('custom-')
        ? customDefs.get(pf.fixtureDefId)
        : lib.get(pf.fixtureDefId));
    }

    // ── Config QuickShow du preset Yolo (ou défaut) ──
    const qs = presetQ?.quickShow ?? {};
    const cfg = {
      musicStyle: qs.musicStyle || 'dance',
      colorScheme: qs.colorScheme || 'auto',
      intensity: qs.intensity ?? 'dynamic',
      movement: qs.movement ?? 'dynamic',
      beatDivision: qs.beatDivision ?? 4,
      audioReactive: qs.audioReactive !== false,
      sectionAware: qs.sectionAware !== false,
      customPalette: qs.customPalette ?? [],
    };

    // ── Sections : réelles (preset) ou synthétiques de secours ──
    let sections: any[];
    let bpm: number;
    if (presetQ?.sections?.length && analysis) {
      sections = presetQ.sections.map((s: any) => ({ type: s.type, startTime: s.startTime, endTime: s.endTime, energy: s.energy ?? 0.5, color: s.color ?? '#888' }));
      bpm = analysis.bpm || 120;
    } else {
      sections = presetQ?.sections?.length ? presetQ.sections.map((s: any) => ({ type: s.type, startTime: 0, endTime: 10, energy: 0.5, color: '#888' })) : [
        { type: 'intro', startTime: 0, endTime: 15, energy: 0.3, color: '#888' },
        { type: 'verse', startTime: 15, endTime: 35, energy: 0.5, color: '#888' },
        { type: 'build', startTime: 35, endTime: 45, energy: 0.7, color: '#888' },
        { type: 'chorus', startTime: 45, endTime: 70, energy: 0.9, color: '#888' },
        { type: 'verse', startTime: 70, endTime: 90, energy: 0.6, color: '#888' },
      ];
      bpm = 120;
    }

    // ── Générer TOUS les cues du show (vrai moteur de génération) ──
    const cues: any[] = genCues(sections, bpm, cfg.beatDivision, cfg, [], 7, analysis);
    expect(cues.length).toBeGreaterThan(0);
    console.log(`\n[YOLO-SWEEP] ${cues.length} cues générés sur ${sections.length} sections (bpm=${bpm})`);

    // ── Construire la résolution fixture → canaux utiles ──
    const fixtures = patched.map((pf) => {
      const fa = analyzeChannels(pf, defs.get(pf.fixtureDefId));
      return { pf, fa, start: pf.startAddress, end: pf.startAddress + pf.channelCount - 1 };
    });

    // ── Exécuter le moteur sur CHAQUE cue et agréger ──
    const lit = new Set<string>();        // fixtures ayant reçu ≥1 canal non-zéro dans leur plage
    const overflowChannels = new Set<number>(); // canaux écrits hors de TOUTES les plages fixtures
    let totalCues = 0;
    let maxWritten = 0;
    for (const cue of cues) {
      const dmx = computeDmxForCue({ ...cue, energy: cue.energy }, patched, defs, [{ id: 'universe-1' }], {
        primary: 100, secondary: 70, tertiary: 40, other: 40,
      } as any);
      totalCues++;
      const written: Record<number, number> = {};
      for (const d of dmx) Object.assign(written, d.channelValues);
      const keys = Object.keys(written).map(Number);
      maxWritten = Math.max(maxWritten, keys.length);
      for (const f of fixtures) {
        const inRange = keys.filter((k) => (written[k] ?? 0) > 0 && k >= f.start && k <= f.end);
        if (inRange.length) lit.add(f.pf.id || f.pf.name);
      }
      // Détection débordement : canal écrit >0 mais dans AUCUNE plage fixture
      const inAnyRange = (k: number) => fixtures.some((f) => k >= f.start && k <= f.end);
      for (const k of keys) {
        if ((written[k] ?? 0) > 0 && !inAnyRange(k)) overflowChannels.add(k);
      }
    }

    console.log(`[YOLO-SWEEP] cue analysés=${totalCues}, max canaux/snapshot=${maxWritten}`);
    for (const f of fixtures) {
      const ok = lit.has(f.pf.id || f.pf.name);
      console.log(`${ok ? '✅' : '❌'} ${pad(f.pf.name, 38)} plage=${f.start}-${f.end} éclairée=${ok}`);
    }
    if (overflowChannels.size) {
      console.log(`\n[YOLO-SWEEP] ⚠ canaux écrits hors de toutes les plages: ${[...overflowChannels].sort((a, b) => a - b).join(', ')}`);
    }

    // Assertions dures : chaque fixture éclairée ≥1 fois, aucun débordement
    // hors des plages fixtures (plages exclusives = chaque canal écrit doit
    // appartenir à une fixture).
    for (const f of fixtures) {
      expect(
        lit.has(f.pf.id || f.pf.name),
        `Fixture ${f.pf.name} n'a reçu AUCUNE valeur dans sa plage sur toute la timeline`,
      ).toBe(true);
    }
    expect([...overflowChannels], 'Le moteur écrit sur des canaux hors de toutes les plages fixtures').toEqual([]);
  }, 60_000);

  it('timeline DENSE : dimmer continu, mouvement fluide, aucune valeur hors plage', () => {
    // La sonde « sweep timeline complet » n'échantillonne qu'AUX TEMPS DES
    // CUES : elle ne peut pas détecter un mouvement en escalier ni un
    // dimmer figé entre deux cues. Ici on rejoue le moteur réel à 50 ms
    // (cadence d'un frame à 20 fps) dans une section dense (drop/chorus).
    const defs = new Map<any, any>();
    for (const pf of patched) {
      defs.set(pf.fixtureDefId, pf.fixtureDefId.startsWith('custom-')
        ? customDefs.get(pf.fixtureDefId)
        : lib.get(pf.fixtureDefId));
    }
    const qs = presetQ?.quickShow ?? {};
    const cfg = {
      musicStyle: qs.musicStyle || 'dance',
      colorScheme: qs.colorScheme || 'auto',
      intensity: qs.intensity || 'dynamic',
      movement: qs.movement || 'dynamic',
      beatDivision: qs.beatDivision || 4,
      audioReactive: qs.audioReactive !== false,
      sectionAware: qs.sectionAware !== false,
      customPalette: qs.customPalette ?? [],
    };
    let sections: any[];
    let bpm: number;
    if (presetQ?.sections?.length) {
      sections = presetQ.sections.map((s: any) => ({ type: s.type, startTime: s.startTime, endTime: s.endTime, energy: s.energy ?? 0.5, color: s.color ?? '#888' }));
      bpm = analysis?.bpm || 120;
    } else {
      sections = [
        { type: 'intro', startTime: 0, endTime: 15, energy: 0.3, color: '#888' },
        { type: 'drop', startTime: 15, endTime: 35, energy: 0.95, color: '#888' },
      ];
      bpm = 120;
    }

    const cues: any[] = genCues(sections, bpm, cfg.beatDivision, cfg, [], 7, analysis);
    expect(cues.length).toBeGreaterThan(0);

    // Section la plus dense (drop/chorus/build) : c'est là que le défaut
    // « toujours rapide, sans nuance » était le plus visible.
    const dense = sections.find((s) => s.type === 'drop')
      ?? sections.find((s) => s.type === 'chorus')
      ?? sections[0];
    const baseCue = cues.find((c) => c.sectionStart === dense.startTime) ?? cues[0];
    expect(baseCue).toBeTruthy();

    const STEP = 0.05;                       // 50 ms
    const SPAN = Math.min(4, dense.endTime - dense.startTime);
    const STEPS = Math.max(20, Math.floor(SPAN / STEP));
    const dimSeq = new Map<string, number[]>();
    const panSeq = new Map<string, number[]>();
    const tiltSeq = new Map<string, number[]>();
    const pushTo = (map: Map<string, number[]>, id: string, v: number) => {
      let arr = map.get(id);
      if (!arr) { arr = []; map.set(id, arr); }
      arr.push(v);
    };

    const fixtures = patched.map((pf) => ({
      pf,
      fa: analyzeChannels(pf, defs.get(pf.fixtureDefId)),
    }));

    for (let i = 0; i <= STEPS; i++) {
      const t = dense.startTime + i * STEP;
      const dmx = computeDmxForCue(
        { ...baseCue, time: t, energy: baseCue.energy },
        patched,
        defs,
        [{ id: 'universe-1' }],
        { primary: 100, secondary: 70, tertiary: 40, other: 40 } as any,
      );
      const written: Record<number, number> = {};
      for (const d of dmx) Object.assign(written, d.channelValues);
      // ── Toutes les valeurs écrites doivent être des DMX valides ──
      for (const [addr, val] of Object.entries(written)) {
        expect(Number.isInteger(val), `canal ${addr} : valeur non entière (${val})`).toBe(true);
        expect(val, `canal ${addr} : valeur hors plage (${val})`).toBeGreaterThanOrEqual(0);
        expect(val, `canal ${addr} : valeur hors plage (${val})`).toBeLessThanOrEqual(255);
      }
      for (const { pf, fa } of fixtures) {
        if (fa.intensityOffset !== null) {
          pushTo(dimSeq, pf.id, written[pf.startAddress + fa.intensityOffset] ?? 0);
        }
        const po = fa.panOffsets[0];
        const to = fa.tiltOffsets[0];
        if (po !== undefined) pushTo(panSeq, pf.id, written[pf.startAddress + po] ?? 0);
        if (to !== undefined) pushTo(tiltSeq, pf.id, written[pf.startAddress + to] ?? 0);
      }
    }

    const failures: string[] = [];
    /** Ratio de paliers PLATS (valeur identique entre deux échantillons). */
    const flatRatio = (seq: number[]): number => {
      if (seq.length < 2) return 0;
      let flat = 0;
      for (let i = 1; i < seq.length; i++) if (seq[i] === seq[i - 1]) flat++;
      return flat / (seq.length - 1);
    };
    for (const { pf, fa } of fixtures) {
      if (fa.intensityOffset === null) continue;
      const seq = dimSeq.get(pf.id) ?? [];
      if (seq.length === 0) { failures.push(`${pf.name}: dimmer jamais écrit`); continue; }
      const distinct = new Set(seq).size;
      // AVANT : le dimmer tenait un palier par cue (5 valeurs max).
      // Le correctif impose une enveloppe continue → plusieurs dizaines.
      if (distinct < 8) failures.push(`${pf.name}: dimmer figé (${distinct} valeur(s) distinctes)`);
      if (Math.min(...seq) <= 0) failures.push(`${pf.name}: dimmer à 0 (fixture muette)`);
      // Le dimmer doit EVOLUER à chaque échantillon (enveloppe continue).
      // L'ancien chemin figeait la valeur jusqu'à la cue suivante → paliers.
      const flat = flatRatio(seq);
      if (flat > 0.25) failures.push(`${pf.name}: dimmer en paliers (${Math.round(flat * 100)} % d'échantillons immobiles)`);
    }
    for (const { pf } of fixtures) {
      for (const [axis, seq] of [['pan', panSeq.get(pf.id)], ['tilt', tiltSeq.get(pf.id)]] as const) {
        if (!seq || seq.length === 0) continue;
        const steps: number[] = [];
        for (let i = 1; i < seq.length; i++) steps.push(Math.abs(seq[i] - seq[i - 1]));
        const maxStep = Math.max(...steps);
        const sorted = steps.slice().sort((a, b) => a - b);
        const medianStep = sorted[Math.floor(sorted.length / 2)];
        // Un mouvement rapide mais CONTINU (bounce, heartbeat en drop) a un
        // pas MÉDIAN faible : la tête progresse en permanence.
        // Un escalier (ancien `Math.floor()`) a un pas médian ÉLEVÉ : la
        // tête ne bouge que par bonds réguliers.
        if (medianStep > 25) failures.push(`${pf.name}: ${axis} en escalier (pas médian ${medianStep} DMX / 50 ms)`);
        // Garde-fou : aucun saut ne doit dépasser la course utile en 50 ms.
        if (maxStep > 60) failures.push(`${pf.name}: ${axis} saut excessif (${maxStep} DMX / 50 ms)`);
        // NOTE : le ratio de paliers n'est PAS un critère sur pan/tilt —
        // certains patterns (bounce, heartbeat) ne déplacent qu'un seul
        // axe : l'autre reste légitimement immobile pendant une partie
        // du cycle. Le test « autoscript » couvre la non-immobilité
        // globale de chaque axe sur la timeline complète.
      }
    }

    console.log(`[YOLO-DENSE] section=${dense.type} · ${STEPS + 1} échantillons à 50 ms · ` +
      `${dimSeq.size} dimmers suivis`);
    for (const { pf, fa } of fixtures) {
      if (fa.intensityOffset === null) continue;
      const seq = dimSeq.get(pf.id) ?? [];
      if (!seq.length) continue;
      console.log(`  ${pad(pf.name, 38)} dimmer ${String(Math.min(...seq)).padStart(3)}..${String(Math.max(...seq)).padStart(3)} · ` +
        `${new Set(seq).size} valeurs · ${Math.round(flatRatio(seq) * 100)} % paliers`);
    }
    expect(failures.slice(0, 8)).toEqual([]);
    expect(failures.length, `${failures.length} problème(s) sur timeline dense`).toBe(0);
  }, 60_000);

  it('couverture : chaque canal parlant est détecté et piloté par le moteur (aucun mutisme)', () => {
    console.log('\n=== COUVERTURE CANAL-À-CANAL (auditFixtureCoverage) ===');
    for (const pf of patched) {
      const def = pf.fixtureDefId.startsWith('custom-') ? customDefs.get(pf.fixtureDefId) : lib.get(pf.fixtureDefId);
      expect(def, `${pf.name} : def non résolue`).toBeTruthy();
      const fa = analyzeChannels(pf, def);
      const report = auditFixtureCoverage(pf, def, fa);
      const msg = formatCoverageWarning(report);
      if (msg) console.log(msg);
      console.log(
        `  [COUV] ${report.writtenChannels}/${report.totalChannels} canaux écrits · ` +
        `${report.channels.filter(c => c.status !== 'written').length} exclus/parasites — ` +
        `${report.warnings.length} canal(aux) parlant(s) non écrit(s)`,
      );
      expect(
        report.warnings,
        `${pf.name} : canal(aux) parlant(s) jamais écrit(s) → def ou analyse à corriger : ` +
        report.warnings.map((c) => `ch${c.offset} "${c.name}" (${c.type})`).join(', '),
      ).toEqual([]);
      // L'analyse moteur doit produire un audit exploitable pour toute fixture résolue.
      expect(report.totalChannels).toBeGreaterThan(0);
    }
  });

  it('autoloops thématiques : 128 loops exploitent le patch (aucun bouton inactif)', () => {
    const defs = new Map<string, any>();
    for (const pf of patched) {
      const def = pf.fixtureDefId.startsWith('custom-') ? customDefs.get(pf.fixtureDefId) : lib.get(pf.fixtureDefId);
      expect(def, `${pf.name} : def non résolue`).toBeTruthy();
      defs.set(pf.fixtureDefId, def);
    }
    const fx = toAutoloopFixtures(patched, defs, universes, positions);
    expect(fx.length, 'toutes les fixtures patchées doivent entrer dans les loops').toBe(patched.length);
    const banks = buildThemedBanks(fx);

    // ── Structure : 4 × 32, tout rempli, tout dans les bornes ──
    const problems: string[] = [];
    for (const row of banks.banks) {
      expect(row.length).toBe(32);
      for (const loop of row) {
        if (!loop) { problems.push('slot vide'); continue; }
        if (loop.keys.length === 0) problems.push(`${loop.id}: aucune clé`);
        for (const k of loop.keys) {
          if (k.value < 0 || k.value > 255) problems.push(`${loop.id}: valeur ${k.value}`);
          if (k.beat < 0 || k.beat > loop.bars * 4) problems.push(`${loop.id}: beat ${k.beat}`);
        }
      }
    }
    expect(problems.slice(0, 10)).toEqual([]);

    const swing = (loop: any, addr: number): number => {
      let min = 255;
      let max = 0;
      let seen = false;
      for (const k of loop.keys) {
        if (Number(k.channel) !== addr) continue;
        seen = true;
        if (k.value < min) min = k.value;
        if (k.value > max) max = k.value;
      }
      return seen ? max - min : -1;
    };
    const reacts = (loop: any, f: any): boolean => {
      for (const off of Object.values(f.channelMap) as number[]) {
        if (swing(loop, f.address + off) > 0) return true;
      }
      return false;
    };
    const headroom = (center: number | undefined): number => {
      const c = center ?? 128;
      return Math.min(c, 255 - c);
    };

    // ── Banque Effets : les 21 patterns de mouvement bougent VRAIMENT ──
    const MOVE_SLOTS = 21;
    const SLOT_PAN_ONLY = 12;
    const SLOT_TILT_ONLY = 13;
    const moveFailures: string[] = [];
    for (let slot = 0; slot < MOVE_SLOTS; slot++) {
      const loop = banks.get(1, slot)!;
      for (const f of fx) {
        const panOff = f.channelMap['pan'];
        const tiltOff = f.channelMap['tilt'];
        if (slot !== SLOT_TILT_ONLY && panOff !== undefined) {
          const need = Math.min(60, 2 * headroom(f.centerPanDmx));
          if (swing(loop, f.address + panOff) < need) {
            moveFailures.push(`« ${loop.label} » / ${f.id}: pan ${swing(loop, f.address + panOff)} < ${need}`);
          }
        }
        if (slot !== SLOT_PAN_ONLY && tiltOff !== undefined) {
          const need = Math.min(60, 2 * headroom(f.centerTiltDmx));
          if (swing(loop, f.address + tiltOff) < need) {
            moveFailures.push(`« ${loop.label} » / ${f.id}: tilt ${swing(loop, f.address + tiltOff)} < ${need}`);
          }
        }
      }
    }
    expect(moveFailures.slice(0, 8)).toEqual([]);
    expect(moveFailures.length, `${moveFailures.length} axe(s) figé(s)`).toBe(0);

    // ── Strobe / Respiration : AUCUNE fixture muette (fallbacks) ──
    const lightFailures: string[] = [];
    for (const slot of [21, 22, 23, 24]) {
      const loop = banks.get(1, slot)!;
      for (const f of fx) {
        if (!reacts(loop, f)) lightFailures.push(`« ${loop.label} » / ${f.id}`);
      }
    }
    expect(lightFailures.slice(0, 8)).toEqual([]);
    expect(lightFailures.length, `${lightFailures.length} fixture(s) muette(s)`).toBe(0);

    console.log(
      `[YOLO-AUTOLOOP] 128 loops · ${MOVE_SLOTS} mouvements validés sur ${fx.length} fixtures · ` +
      `strobe/respiration 13/13 sans muet`,
    );
  });

  // ───────────────────────────────────────────────────────────────────────────
  // EXPLOITATION MAXIMALE — audit fin de chaque canal sur le show réel
  //
  // Ce bloc complète l'audit de couverture (« le canal est-il écrit ? ») par
  // l'audit de QUALITÉ (« le canal est-il piloté UTILEMENT ? ») :
  //   - pan/tilt 16 bits : le « fine » porte la sous-résolution (pas le coarse)
  //   - RGBW : le canal blanc est écrit sur une palette blanche
  //   - vitesses multiples : TOUTES les vitesse sont écrites
  //   - effet : écrit même hors RGB, et il VARIE
  //   - gates laser : binaires (0 / 255), jamais une valeur continue
  //   - master laser : ouvert (255)
  //   - presets/modes : JAMAIS écrits, et surtout jamais à 128
  // ───────────────────────────────────────────────────────────────────────────
  it('exploitation maximale : 16 bits, RGBW, vitesses, effet, gates laser, master, presets', () => {
    const defs = new Map<any, any>();
    for (const pf of patched) {
      defs.set(pf.fixtureDefId, pf.fixtureDefId.startsWith('custom-')
        ? customDefs.get(pf.fixtureDefId)
        : lib.get(pf.fixtureDefId));
    }
    const fixtures = patched.map((pf) => ({
      pf, fa: analyzeChannels(pf, defs.get(pf.fixtureDefId)),
    }));

    // ── Timeline dense (50 ms) sur la section la plus dense ─────────────
    const qs = presetQ?.quickShow ?? {};
    const cfg = {
      musicStyle: qs.musicStyle || 'dance',
      colorScheme: qs.colorScheme || 'auto',
      intensity: qs.intensity ?? 'dynamic',
      movement: qs.movement ?? 'dynamic',
      beatDivision: qs.beatDivision ?? 4,
      audioReactive: qs.audioReactive !== false,
      sectionAware: qs.sectionAware !== false,
      customPalette: qs.customPalette ?? [],
    };
    const sections = presetQ?.sections?.length
      ? presetQ.sections.map((s: any) => ({ type: s.type, startTime: s.startTime, endTime: s.endTime, energy: s.energy ?? 0.5, color: s.color ?? '#888' }))
      : [{ type: 'chorus', startTime: 0, endTime: 20, energy: 0.8, color: '#888' }];
    const cues: any[] = genCues(sections, analysis?.bpm || 120, cfg.beatDivision, cfg, [], 7, analysis);
    expect(cues.length).toBeGreaterThan(0);
    const dense = sections.find((s) => s.type === 'drop')
      ?? sections.find((s) => s.type === 'chorus')
      ?? sections[0];
    const baseCue = cues.find((c) => c.sectionStart === dense.startTime) ?? cues[0];

    // Séquence par fixture / offset : toutes les valeurs écrites.
    const seqs = new Map<string, number[]>();
    const key = (pfId: string, off: number) => `${pfId}|${off}`;
    const STEP = 0.05;
    const SPAN = Math.min(4, dense.endTime - dense.startTime);
    const STEPS = Math.max(20, Math.floor(SPAN / STEP));
    for (let i = 0; i <= STEPS; i++) {
      const t = dense.startTime + i * STEP;
      const dmx = computeDmxForCue(
        { ...baseCue, time: t, energy: baseCue.energy },
        patched, defs, [{ id: 'universe-1' }],
        { primary: 100, secondary: 70, tertiary: 40, other: 40 } as any,
      );
      const written: Record<number, number> = {};
      for (const d of dmx) Object.assign(written, d.channelValues);
      for (const { pf } of fixtures) {
        for (let off = 0; off < pf.channelCount; off++) {
          const v = written[pf.startAddress + off];
          if (v === undefined) continue;
          const k = key(pf.id, off);
          const arr = seqs.get(k) ?? [];
          arr.push(v);
          seqs.set(k, arr);
        }
      }
    }
    const seqOf = (pfId: string, off: number | null | undefined) =>
      off === null || off === undefined ? [] : (seqs.get(key(pfId, off)) ?? []);

    const failures: string[] = [];

    // ── 1. Pan/tilt 16 bits : le « fine » est écrit et porte la fraction ──
    for (const { pf, fa } of fixtures) {
      for (const [axis, coarseArr, fineArr] of [
        ['pan', fa.panOffsets, fa.panFineOffsets],
        ['tilt', fa.tiltOffsets, fa.tiltFineOffsets],
      ] as const) {
        for (let arm = 0; arm < coarseArr.length; arm++) {
          const coarseOff = coarseArr[arm];
          const fineOff = fineArr[arm];
          if (fineOff === null || fineOff === undefined) continue;
          const coarse = seqOf(pf.id, coarseOff);
          const fine = seqOf(pf.id, fineOff);
          if (fine.length === 0) {
            failures.push(`${pf.name}: ${axis} fine ch${fineOff} jamais écrit`);
            continue;
          }
          if (coarse.length === 0) {
            failures.push(`${pf.name}: ${axis} coarse ch${coarseOff} jamais écrit`);
            continue;
          }
          // 16 bits : coarse = partie entière, fine = fraction × 255.
          for (let k = 0; k < Math.min(coarse.length, fine.length); k++) {
            expect(fine[k], `${pf.name}: ${axis} fine hors plage`).toBeGreaterThanOrEqual(0);
            expect(fine[k], `${pf.name}: ${axis} fine hors plage`).toBeLessThanOrEqual(255);
            expect(coarse[k], `${pf.name}: ${axis} coarse hors plage`).toBeGreaterThanOrEqual(0);
            expect(coarse[k], `${pf.name}: ${axis} coarse hors plage`).toBeLessThanOrEqual(255);
            // Le « fine » ne doit jamais recopier le coarse (inversion 16 bits).
            if (fine[k] === coarse[k] && coarse[k] !== 0) {
              failures.push(`${pf.name}: ${axis} fine ch${fineOff} recopie le coarse (${coarse[k]})`);
              break;
            }
          }
          // La sous-résolution est réellement utilisée (≥ 2 valeurs distinctes).
          if (new Set(fine).size < 2) {
            failures.push(`${pf.name}: ${axis} fine ch${fineOff} figé (${new Set(fine).size} valeur(s))`);
          }
        }
      }
    }

    // ── 2. RGBW : le canal blanc est écrit sur une palette BLANCHE ──────
    const rgbw = fixtures.filter((f) => f.fa.rgbSegments.some((s) => s.w !== null));
    for (const { pf, fa } of rgbw) {
      const whiteCue = {
        ...baseCue, time: dense.startTime + 0.5, energy: baseCue.energy,
        color: '#ffffff', colors: ['#ffffff'], section: 'chorus',
      } as any;
      const dmx = computeDmxForCue(
        whiteCue, patched, defs, [{ id: 'universe-1' }],
        { primary: 100, secondary: 70, tertiary: 40, other: 40 } as any,
      );
      const written: Record<number, number> = {};
      for (const d of dmx) Object.assign(written, d.channelValues);
      for (const seg of fa.rgbSegments) {
        if (seg.w === null) continue;
        const w = written[pf.startAddress + seg.w];
        if (w === undefined) {
          failures.push(`${pf.name}: canal blanc ch${seg.w} jamais écrit`);
          continue;
        }
        // Palette blanche → le W doit être nettement alimenté (et pas figé à 0).
        if (w < 16) failures.push(`${pf.name}: canal blanc ch${seg.w} quasi éteint sur palette blanche (${w})`);
      }
    }

    // ── 3. TOUTES les vitesses sont écrites (une fixture peut en avoir 2) ─
    for (const { pf, fa } of fixtures) {
      for (const off of fa.speedOffsets) {
        const seq = seqOf(pf.id, off);
        if (seq.length === 0) failures.push(`${pf.name}: vitesse ch${off} jamais écrite`);
        else if (new Set(seq).size < 2) failures.push(`${pf.name}: vitesse ch${off} figée (${seq[0]})`);
      }
    }

    // ── 4. Effet : écrit même HORS RGB (et animé s'il a des capacités) ─
    for (const { pf, fa } of fixtures) {
      if (fa.effectOffset === null) continue;
      const seq = seqOf(pf.id, fa.effectOffset);
      if (seq.length === 0) {
        failures.push(`${pf.name}: effet ch${fa.effectOffset} jamais écrit`);
      } else if ((fa.effectCaps?.length ?? 0) > 0 && new Set(seq).size < 2) {
        // Avec des capabilities déclarées, le moteur DOIT parcourir les
        // slots (sinon l'effet est figé). Sans capabilities, la seule valeur
        // sûre est le neutre 0 (une valeur continue modifierait la couleur
        // sur les canaux « Hue » / « Color Temperature »).
        failures.push(`${pf.name}: effet ch${fa.effectOffset} figé (${seq[0]})`);
      } else if ((fa.effectCaps?.length ?? 0) === 0 && seq.some((v) => v !== 0)) {
        failures.push(`${pf.name}: effet ch${fa.effectOffset} sans caps mais non neutre (${[...new Set(seq)].join(',')})`);
      }
    }

    // ── 5. Gates laser : BINAIRES (0 / 255), jamais une valeur continue ──
    for (const { pf, fa } of fixtures) {
      for (const gate of fa.laserGateOffsets) {
        const seq = seqOf(pf.id, gate.offset);
        if (seq.length === 0) {
          failures.push(`${pf.name}: gate laser ch${gate.offset} jamais écrit`);
          continue;
        }
        for (const v of seq) {
          if (v !== 0 && v !== 255) {
            failures.push(`${pf.name}: gate laser ch${gate.offset} non binaire (${v})`);
            break;
          }
        }
      }
      // ── 6. Master laser : toujours OUVERT ───────────────────────
      // Lasers à pattern interne (TONIO 4W…) : le moteur écrit le DIMMER à
      // 200 par défaut (spec utilisateur) — seuil « ouvert » = 200.
      // Lasers standards : le moteur écrit le max du cap ON (255).
      if (fa.laserMasterOffset !== null) {
        const seq = seqOf(pf.id, fa.laserMasterOffset);
        if (seq.length === 0) failures.push(`${pf.name}: master laser jamais écrit`);
        else if (fa.hasInternalLaserPatterns) {
          if (Math.max(...seq) < 200) failures.push(`${pf.name}: master laser jamais ouvert (max=${Math.max(...seq)})`);
        } else if (Math.max(...seq) !== 255) {
          failures.push(`${pf.name}: master laser jamais ouvert (max=${Math.max(...seq)})`);
        }
      }
    }

    // ── 7. Presets / modes : JAMAIS pilotés (jamais de valeur non nulle,
    //       et surtout JAMAIS à 128 qui tomberait dans une zone « AUTO
    //       MODE 3 » ou « RESET ») ──────────────────────────────────────
    for (const { pf, fa } of fixtures) {
      for (const off of fa.presetOverrideOffsets) {
        const seq = seqOf(pf.id, off);
        if (seq.length === 0) continue; // attendu : jamais écrit
        for (const v of seq) {
          if (v !== 0) {
            failures.push(`${pf.name}: preset/mode ch${off} PILOTÉ (${v})`);
            break;
          }
        }
        if (seq.includes(128)) {
          failures.push(`${pf.name}: preset/mode ch${off} écrit à 128 (valeur neutre parasite)`);
        }
      }
    }

    console.log(`[YOLO-EXPLOIT] ${fixtures.length} fixtures · ${STEPS + 1} échantillons · ` +
      `${rgbw.length} fixtures RGBW · ${failures.length} anomalie(s)`);
    expect(failures.slice(0, 10)).toEqual([]);
    expect(failures.length, `${failures.length} anomalie(s) d'exploitation`).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TUTO PROBE — custom-tonio-mini-moving-head (projet utilisateur avec plateaux multiples)
// 32× TONIO Mini Moving Head en mode 9ch : Pan/Tilt RGBW, Dimmer/Strobe, Speed, Reset.
// Valide : pan/tilt fonctionnels, RGBW exploité, pas de muet, DMX écrit correctement.
// ─────────────────────────────────────────────────────────────────────────────
describe.skipIf(!fs.existsSync(path.join(process.cwd(), 'LM', 'tuto.lmproj')))('tuto.lmproj — TONIO Mini Moving Head (exploitation max)', () => {
  const TUTO = path.join(process.cwd(), 'LM', 'tuto.lmproj');
  let lib: FixtureLibrary;
  let patched: any[];
  let universes: any[];
  let customDefs: Map<string, any>;

  beforeAll(async () => {
    expect(fs.existsSync(TUTO)).toBe(true);
    const packed = await unpackProject(TUTO);
    const proj = JSON.parse(packed.content);
    patched = proj.showStore.patchedFixtures || [];
    universes = proj.showStore.universes || [];
    customDefs = new Map((proj.customFixtures || []).map((d: any) => [d.id, d]));
    lib = new FixtureLibrary();
  }, 30000);

  it('résout la def et analyseChannels (pan/tilt RGBW, dimmer/strobe)', () => {
    // NOTE: fixture count varies per project evolution; test structure, not count.
    expect(patched.length).toBeGreaterThan(0);
    const lib = new FixtureLibrary();
    for (const pf of patched) {
      // Resolve def: custom first, then built-in library
      const def = customDefs.get(pf.fixtureDefId) || lib.get(pf.fixtureDefId);
      expect(def, `def ${pf.fixtureDefId} doit se charger`).toBeTruthy();

      const fa = analyzeChannels(pf, def);
      console.log(`\n• ${pf.name} @${pf.startAddress} (${pf.channelCount}ch)`);
      console.log(`  panOffsets=[${fa.panOffsets}] tilt=[${fa.tiltOffsets}]`);
      console.log(`  rgbSegments=${fa.rgbSegments.length} R=${fa.rgbSegments[0]?.r} G=${fa.rgbSegments[0]?.g} B=${fa.rgbSegments[0]?.b} W=${fa.rgbSegments[0]?.w}`);
      console.log(`  intensity=${fa.intensityOffset} strobe=${fa.strobeOffset} shutter=${fa.shutterOffset}`);

      // Pan + Tilt présents
      expect(fa.panOffsets.length, 'pan').toBeGreaterThan(0);
      expect(fa.tiltOffsets.length, 'tilt').toBeGreaterThan(0);
      // RGBW : au moins R, G, B, W
      expect(fa.rgbSegments.length, 'au moins 1 pixel RGBW').toBeGreaterThanOrEqual(1);
      const seg0 = fa.rgbSegments[0];
      expect(seg0?.r != null && seg0?.g != null && seg0?.b != null, 'RGB présent').toBe(true);
      // Dimmer / strobe présent sur le canal intensity
      const hasDim = fa.intensityOffset !== null || (def?.modes?.[pf.modeIndex]?.channels || []).some((c: any) => /dimmer/i.test(c.name));
      expect(hasDim, 'dimmer/intensity').toBe(true);
    }
  });

  it('computeDmxForCue + auditCoverage : pas de muet, canaux utiles écrits', () => {
    const lib = new FixtureLibrary();
    const defs = new Map();
    for (const pf of patched) {
      const def = customDefs.get(pf.fixtureDefId) || lib.get(pf.fixtureDefId);
      defs.set(pf.fixtureDefId, def);
    }

    const cue = { time: 5, section: 'drop', intensity: 'high', color: '#4488ff', movement: 'sweep', energy: 0.9 } as any;
    // Utiliser les VRAIS univers du projet : une fixture rattachée à une
    // univers absente est volontairement ignorée par computeDmxForCue.
    const dmx = computeDmxForCue(cue, patched, defs, universes, { primary: 100, secondary: 70, tertiary: 40, other: 40 } as any);

    console.log('\n=== TUTO DMX (computeDmxForCue sur TONIO) ===');
    let written = 0;
    for (const d of dmx) written += Object.keys(d.channelValues).length;
    console.log(`universes écrits=${dmx.length} total canaux>0 ~ ${written}`);

    for (const pf of patched) {
      const start = pf.startAddress;
      const end = start + pf.channelCount - 1;
      const universeIndex = universes.findIndex((u: any) => String(u.id) === String(pf.universeId));
      const vals = dmx.find(d => d.universe === universeIndex)?.channelValues || {};
      const nonZero = Object.keys(vals).map(Number).filter(k => k >= start && k <= end && (vals[k] ?? 0) > 0);
      console.log(`  ${pad(pf.name, 20)} @${start}-${end} >0=${nonZero.length}`);
      expect(nonZero.length, `${pf.name} muette ou sous-exploitée`).toBeGreaterThan(3);
    }

    // Couverture par canal
    console.log('\n=== COUVERTURE TUTO ===');
    for (const pf of patched) {
      const def = defs.get(pf.fixtureDefId);
      const fa = analyzeChannels(pf, def);
      const report = auditFixtureCoverage(pf, def, fa);
      if (report.warnings.length) console.log('WARN', report.warnings);
      expect(report.warnings, `${pf.name} canaux non exploités`).toEqual([]);
    }
  });
});
