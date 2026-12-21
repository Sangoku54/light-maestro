/**
 * FixtureHealthMonitor — CAPACITÉ UNIVERSELLE de santé des fixtures.
 *
 * Zéro hypothèse sur le projet, le nombre de fixtures ou les defs : ça marche
 * pour 1 fixture comme pour 100, pour n'importe quel utilisateur/projet.
 *
 * Deux moments, une seule source de vérité (engine/fixture-health +
 * fixture-coverage) :
 *  1. AU BRANCHEMENT d'une fixture (patch) : analyse immédiate ; si un canal
 *     parlant n'est pas piloté → toast visible (plus jamais seulement la
 *     console DevTools).
 *  2. À CHAQUE LANCEMENT de projet : ré-audit de TOUTES les fixtures + détection
 *     des ajoutées/modifiées/supprimées depuis le dernier lancement de CE projet
 *     (empreintes comparées, persistées par projet) → rapport visible.
 *
 * Le rapport ne s'affiche QUE s'il y aalgo à signaler (problème ou changement) ;
 * un projet 100 % sain + inchangé reste silencieux (pas de bruit).
 */
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShowStore, type PatchedFixture } from '../stores/showStore';
import { useAppStore } from '../stores/appStore';
import { analyzeChannels } from '../engine/fixture-analyzer';
import {
  auditFixturesHealth, snapshotFixtures, diffFixtures,
  type FixtureChange, type FixtureHealthIssue, type FixtureFingerprintMap,
} from '../engine/fixture-health';
import { toast } from './Toast';
import type { DmxFixtureDefinition } from '../hooks/dmx-cues';

const SNAPSHOT_PREFIX = 'light-maestro:fixture-health:';

// Cache module-level des defs (persiste entre les montages ; les defs sont
// statiques par defId pendant une session).
const defCache = new Map<string, DmxFixtureDefinition | undefined>();
async function resolveDefAsync(defId: string): Promise<DmxFixtureDefinition | undefined> {
  if (defCache.has(defId)) return defCache.get(defId);
  let def: DmxFixtureDefinition | undefined;
  try { def = await window.lightMaestro?.fixtures?.getDefinition(defId); } catch { def = undefined; }
  defCache.set(defId, def);
  return def;
}
const resolveDefCached = (defId: string): DmxFixtureDefinition | undefined => defCache.get(defId);

interface LaunchReport {
  projectName: string;
  total: number;
  issues: FixtureHealthIssue[];
  changes: FixtureChange[];
}

function loadSnapshot(project: string): FixtureFingerprintMap | undefined {
  try {
    const raw = localStorage.getItem(SNAPSHOT_PREFIX + project);
    return raw ? (JSON.parse(raw) as FixtureFingerprintMap) : undefined;
  } catch { return undefined; }
}
function saveSnapshot(project: string, map: FixtureFingerprintMap): void {
  try { localStorage.setItem(SNAPSHOT_PREFIX + project, JSON.stringify(map)); } catch { /* quota — non bloquant */ }
}

const sigOf = (pf: PatchedFixture) => `${pf.id}:${pf.fixtureDefId}:${pf.modeIndex ?? 0}`;

export const FixtureHealthMonitor: React.FC = () => {
  const { t } = useTranslation();
  const patchedFixtures = useShowStore((s) => s.patchedFixtures);
  const projectName = useAppStore((s) => s.projectName);
  const [report, setReport] = useState<LaunchReport | null>(null);

  const lastProjectRef = useRef<string>('');
  const lastSigRef = useRef<Map<string, string>>(new Map());
  const runningRef = useRef(false);

  // ── Lancement de projet : rapport santé + changements (A + B) ──────────────
  useEffect(() => {
    if (!projectName || projectName === lastProjectRef.current || runningRef.current) return;
    if (patchedFixtures.length === 0) return; // projet pas encore chargé
    lastProjectRef.current = projectName;
    runningRef.current = true;
    const sig = new Map(patchedFixtures.map((f) => [f.id, sigOf(f)]));
    lastSigRef.current = sig;
    void (async () => {
      try {
        for (const pf of patchedFixtures) await resolveDefAsync(pf.fixtureDefId);
        const { issues } = auditFixturesHealth(patchedFixtures, resolveDefCached, analyzeChannels);
        const { map, entries } = snapshotFixtures(patchedFixtures, resolveDefCached);
        const changes = diffFixtures(entries, loadSnapshot(projectName));
        saveSnapshot(projectName, map);
        if (issues.length > 0 || changes.length > 0) {
          setReport({ projectName, total: patchedFixtures.length, issues, changes });
        } else {
          toast(t('fixtureHealth.allHealthy', { count: patchedFixtures.length }), 'ok');
        }
      } finally {
        runningRef.current = false;
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectName, patchedFixtures.length]);

  // ── Branchement d'une fixture (même projet) : alerte immédiate ─────────────
  useEffect(() => {
    if (!projectName || projectName !== lastProjectRef.current || patchedFixtures.length === 0) return;
    const sig = new Map(patchedFixtures.map((f) => [f.id, sigOf(f)]));
    // Fixtures nouvelles ou modifiées depuis la dernière analyse.
    const touched = patchedFixtures.filter((f) => {
      const prev = lastSigRef.current.get(f.id);
      return prev === undefined || prev !== sigOf(f);
    });
    lastSigRef.current = sig;
    if (touched.length === 0) return;
    void (async () => {
      for (const pf of touched) await resolveDefAsync(pf.fixtureDefId);
      const { issues } = auditFixturesHealth(touched, resolveDefCached, analyzeChannels);
      for (const issue of issues) {
        const channels = issue.deadChannels.map((d) => `ch${d.offset} « ${d.name} »`).join(', ');
        toast(t('fixtureHealth.patchWarning', { name: issue.fixtureName, channels }), 'err');
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patchedFixtures, projectName]);

  if (!report) return null;
  return <FixtureHealthReportPanel report={report} onClose={() => setReport(null)} />;
};

// ── Rapport de lancement (visible, dismissable) ──────────────────────────────

const FixtureHealthReportPanel: React.FC<{ report: LaunchReport; onClose: () => void }> = ({ report, onClose }) => {
  const { t } = useTranslation();
  const healthy = report.total - report.issues.length;
  const changeLabel = (kind: FixtureChange['kind']) =>
    kind === 'added' ? t('fixtureHealth.changeAdded') : kind === 'modified' ? t('fixtureHealth.changeModified') : t('fixtureHealth.changeRemoved');
  return (
    // Identité app (tokens MA3/ChamSys : fond sombre + accent violet→cyan).
    // L'ambre reste SÉMANTIQUE (canaux en avertissement), plus accent décoratif
    // du cadre — il détonnait avec le violet/cyan du reste de l'app.
    <div className="fixed bottom-4 right-4 z-[9998] w-[380px] max-w-[92vw] rounded-xl border border-[#24243a] bg-[#12121a] shadow-2xl text-sm overflow-hidden">
      <div className="h-0.5 bg-gradient-to-r from-[#a855f7] to-[#06b6d4]" />
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-[#24243a]">
        <div className="flex items-center gap-2">
          <span className="text-[#06b6d4]">🩺</span>
          <span className="font-semibold text-gray-100">{t('fixtureHealth.title')}</span>
          <span className="text-[10px] text-gray-500 uppercase tracking-wider">{report.projectName}</span>
        </div>
        <button onClick={onClose} className="text-gray-500 hover:text-white text-xs">✕</button>
      </div>
      <div className="px-4 py-3 space-y-3">
        <div className="text-xs text-gray-300">
          <span className="font-semibold text-emerald-400">{healthy}/{report.total}</span> {t('fixtureHealth.healthyCount')}
          {report.issues.length > 0 && (
            <span className="text-amber-400"> {t('fixtureHealth.withIssues', { count: report.issues.length })}</span>
          )}
        </div>

        {report.issues.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[10px] text-amber-400/90 uppercase tracking-wider">{t('fixtureHealth.deadChannels')}</div>
            {report.issues.map((iss) => (
              <div key={iss.fixtureId} className="rounded-lg bg-[#1a1a2e] border border-[#2a2a45] px-2.5 py-1.5">
                <div className="text-xs text-gray-200 font-medium">{iss.fixtureName}</div>
                {iss.deadChannels.map((d, i) => (
                  <div key={i} className="text-[10px] text-amber-200/60">· {t('fixtureHealth.deadChannelLine', { offset: d.offset, name: d.name, type: d.type })}</div>
                ))}
              </div>
            ))}
          </div>
        )}

        {report.changes.length > 0 && (
          <div className="space-y-1">
            <div className="text-[10px] text-[#06b6d4] uppercase tracking-wider">{t('fixtureHealth.sinceLastLaunch')}</div>
            {report.changes.map((c, i) => (
              <div key={i} className="text-[11px] text-gray-300">
                <span className={c.kind === 'added' ? 'text-emerald-400' : c.kind === 'modified' ? 'text-amber-400' : 'text-red-400'}>
                  {c.kind === 'added' ? '+' : c.kind === 'modified' ? '~' : '−'}
                </span>{' '}
                {c.fixtureName} <span className="text-gray-500">({changeLabel(c.kind)})</span>
              </div>
            ))}
          </div>
        )}

        <div className="flex justify-end pt-1">
          <button onClick={onClose} className="px-3 py-1.5 rounded-lg text-xs bg-[#1a1a2e] border border-[#2a2a45] text-gray-300 hover:bg-[#24243a]">
            {t('fixtureHealth.understood')}
          </button>
        </div>
      </div>
    </div>
  );
};
