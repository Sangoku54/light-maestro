/**
 * fixture-health — SANTÉ DES FIXTURES, pour TOUT utilisateur / TOUT projet.
 *
 * Capacités permanentes du logiciel (pas une feature « projet Yolo ») :
 *  1. AU BRANCHEMENT d'une fixture : analyse immédiate et poussée (chaque canal
 *     est-il piloté ? sélecteur sans risque ? ou vrai bug d'exploitation ?).
 *     Réutilise `auditFixtureCoverage` (fixture-coverage) — la même définition
 *     de référence que tous les audits.
 *  2. À CHAQUE LANCEMENT de projet : ré-audit de TOUTES les fixtures patchées
 *     + détection de celles qui sont NOUVELLES ou MODIFIÉES depuis le dernier
 *     lancement (empreintes comparées), pour un rapport « santé + changements ».
 *
 * Zéro hypothèse sur le projet, le nombre de fixtures ou les defs : les
 * fonctions sont PURES (empreinte / diff / résumé) ; la persistance (où on
 * range l'état précédent) et le déclenchement appartiennent à l'appelant.
 * Fonctionne pour 1 fixture comme pour 100.
 */

import { auditFixtureCoverage, type FixtureCoverageReport } from './fixture-coverage';
import type { PatchedFixture } from '../stores/showStore';
import type { DmxFixtureDefinition } from '../hooks/dmx-cues';

// ─── Empreinte d'une fixture (détection « modifiée ») ────────────────────────

/**
 * Empreinte STABLE d'une fixture patchée : change si la définition (canaux,
 * types, capacités) ou le mode change. Sert à détecter entre deux lancements
 * qu'une fixture a été AJOUTÉE, MODIFIÉE ou SUPPRIMÉE.
 *
 * On hashe la structure des canaux du mode (nom + type + nombre de caps) — pas
 * seulement l'adresse : déplacer une fixture (startAddress) n'est PAS une
 * « modification de def » (le pilotage reste le même) ; changer un canal (ex.
 * la roue couleur → effets) l'est.
 */
export function fixtureFingerprint(pf: PatchedFixture, def: DmxFixtureDefinition | undefined): string {
  const mode = def?.modes?.[pf.modeIndex ?? 0];
  const chans = (mode?.channels ?? [])
    .map((c) => `${c.name ?? ''}:${String(c.type ?? '')}:${(c.capabilities ?? []).length}`)
    .join('|');
  const raw = `${pf.fixtureDefId}#${pf.modeIndex ?? 0}#${chans}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193) | 0; // FNV-1a 32 bits
  }
  return (h >>> 0).toString(16);
}

/** Carte empreinte : fixtureId → fingerprint (à persister entre les lancements). */
export type FixtureFingerprintMap = Record<string, string>;

export interface FixtureSnapshotEntry {
  id: string;
  name: string;
  fingerprint: string;
}

/** Construit l'instantané d'un jeu de fixtures patchées (defs résolues). */
export function snapshotFixtures(
  patched: PatchedFixture[],
  resolveDef: (defId: string) => DmxFixtureDefinition | undefined,
): { map: FixtureFingerprintMap; entries: FixtureSnapshotEntry[] } {
  const map: FixtureFingerprintMap = {};
  const entries: FixtureSnapshotEntry[] = [];
  for (const pf of patched) {
    const fp = fixtureFingerprint(pf, resolveDef(pf.fixtureDefId));
    map[pf.id] = fp;
    entries.push({ id: pf.id, name: pf.name, fingerprint: fp });
  }
  return { map, entries };
}

// ─── Détection des changements (A + B : « supplémentaire ou modifiée ») ──────

export type FixtureChangeKind = 'added' | 'modified' | 'removed';

export interface FixtureChange {
  kind: FixtureChangeKind;
  fixtureId: string;
  fixtureName: string;
}

/**
 * Compare l'instantané courant à celui du dernier lancement :
 *  - added    : fixture présente maintenant, absente avant ;
 *  - removed  : fixture absente maintenant, présente avant ;
 *  - modified : présente aux deux mais empreinte différente (def/mode changé).
 * Ordre stable (nom) pour un rapport lisible. Fonctionne pour 0…N fixtures.
 */
export function diffFixtures(
  current: FixtureSnapshotEntry[],
  previous: FixtureFingerprintMap | undefined,
): FixtureChange[] {
  const changes: FixtureChange[] = [];
  const prev = previous ?? {};
  const currentIds = new Set<string>();
  for (const entry of current) {
    currentIds.add(entry.id);
    const before = prev[entry.id];
    if (before === undefined) {
      changes.push({ kind: 'added', fixtureId: entry.id, fixtureName: entry.name });
    } else if (before !== entry.fingerprint) {
      changes.push({ kind: 'modified', fixtureId: entry.id, fixtureName: entry.name });
    }
  }
  for (const [id, ] of Object.entries(prev)) {
    if (!currentIds.has(id)) {
      // Nom inconnu côté courant (fixture supprimée) : on retombe sur l'identifiant.
      const name = (current.find((c) => c.id === id)?.name) ?? id;
      changes.push({ kind: 'removed', fixtureId: id, fixtureName: name });
    }
  }
  const order: Record<FixtureChangeKind, number> = { added: 0, modified: 1, removed: 2 };
  changes.sort((a, b) => order[a.kind] - order[b.kind] || a.fixtureName.localeCompare(b.fixtureName));
  return changes;
}

// ─── Résumé de santé (A : « lesquelles ont un point faible ») ────────────────

export interface FixtureHealthIssue {
  fixtureId: string;
  fixtureName: string;
  /** Canaux parlants que le moteur n'écrira jamais (défaillance def/analyse). */
  deadChannels: Array<{ offset: number; name: string; type: string }>;
  /** Total de canaux / canaux réellement pilotés (pour le rapport). */
  written: number;
  total: number;
}

/**
 * Audit de santé COMPLET d un jeu de fixtures (pur) : analyse chaque fixture,
 * retourne les rapports de couverture + les « fixtures à problème » (au moins
 * un canal parlant NON piloté — silent-risk). Les sélecteurs/macro/paramètres
 * secondaires (volontairement silencieux) ne sont PAS des problèmes — cf.
 * fixture-coverage. L'appelant fourni le résolveur de defs et l'analyseur
 * (injection de dépendances → testable sans Electron, universel, 0…N fixtures).
 */
export function auditFixturesHealth(
  patched: PatchedFixture[],
  resolveDef: (defId: string) => DmxFixtureDefinition | undefined,
  analyze: (pf: PatchedFixture, def: DmxFixtureDefinition | undefined) => import('./fixture-analyzer').FixtureChannelAnalysis,
): { reports: FixtureCoverageReport[]; issues: FixtureHealthIssue[] } {
  const reports: FixtureCoverageReport[] = [];
  const issues: FixtureHealthIssue[] = [];
  for (const pf of patched) {
    const def = resolveDef(pf.fixtureDefId);
    if (!def) continue; // def non résolue : signalée ailleurs (résolution), pas ici
    let fa;
    try { fa = analyze(pf, def); } catch { fa = undefined; }
    const report = auditFixtureCoverage(pf, def, fa);
    reports.push(report);
    if (report.warnings.length > 0) {
      issues.push({
        fixtureId: pf.id,
        fixtureName: pf.name,
        deadChannels: report.warnings.map((w) => ({ offset: w.offset, name: w.name, type: w.type })),
        written: report.writtenChannels,
        total: report.totalChannels,
      });
    }
  }
  return { reports, issues };
}
