/**
 * AiShowPanel — Fenêtre AI « text → blocs » (CONCEPTION uniquement).
 *
 * L'utilisateur décrit ce qu'il veut en langage naturel ; un LLM (provider
 * compatible OpenAI, configurable) traduit en JSON ; `validatePlan` assainit
 * de façon déterministe ; l'aperçu liste les blocs PROPOSÉS — l'utilisateur
 * applique ou jette. Rien n'est écrit sans validation explicite.
 *
 * Le live ne voit que le résultat enregistré (pistes/show joués par les
 * widgets de la console virtuelle) — zéro IA, zéro réseau pendant le concert.
 *
 * Réutilisable : QuickShow (autoscript) et ShowManager passent le même
 * composant + leur propre `onApply`.
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  loadAiConfig, saveAiConfig, callAiProvider, validatePlan, extractJson, repairTruncatedJson,
  DEFAULT_AI_CONFIG,
  type AiConfig, type AiContext, type AiPlanResult, type AiTrackKind,
} from '../utils/ai-show-builder';
import {
  callShowAiProvider, validateShowPlan,
  type ShowAiContext, type ShowAiPlanResult, type ShowAiKind,
} from '../utils/show-ai-builder';

interface AiShowPanelProps {
  open: boolean;
  onClose: () => void;
  /**
   * 'quick' (défaut) : assistant QuickShow — pistes fines (couleur/dimmer/…).
   * 'show' : assistant SHOW MANAGER — items référencés par resourceId
   * (scènes, chasers, effets, slots de banques pré-programmées 6×4×32).
   */
  variant?: 'quick' | 'show';
  /** Contexte du show en cours de conception (durée, bpm, sections, fixtures, effets). */
  context: AiContext | ShowAiContext;
  /** Applique le plan validé (l'appelant écrit dans ses pistes + pushHistory). */
  onApply: (plan: AiPlanResult | ShowAiPlanResult) => void;
}

const KIND_META: Record<AiTrackKind, { icon: string; label: string; color: string }> = {
  color: { icon: '🎨', label: 'Couleur', color: 'text-pink-300' },
  dimmer: { icon: '🔆', label: 'Dimmer', color: 'text-orange-300' },
  strobe: { icon: '⚡', label: 'Strobe', color: 'text-purple-300' },
  efx: { icon: '✨', label: 'Effet', color: 'text-cyan-300' },
  blackout: { icon: '⚫', label: 'Blackout', color: 'text-slate-300' },
  movement: { icon: '🎥', label: 'Mouvement', color: 'text-blue-300' },
  scene: { icon: '🎭', label: 'Scène', color: 'text-rose-300' },
  chaser: { icon: '🌀', label: 'Chaser', color: 'text-amber-300' },
};

/** Providers prédéfinis — un seul modèle par requête suffit (tâche de
 *  traduction JSON : un instruct 70B+ se comporte très bien). */
const PROVIDER_PRESETS: { label: string; baseUrl: string; model: string }[] = [
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  // Agnes AI (agnes-ai.com) — API compatible OpenAI vérifiée dans leur doc :
  // POST https://apihub.agnes-ai.com/v1/chat/completions, Bearer key,
  // réponse choices[0].message.content. Modèle « Agnes Code » = agnes-3.0-flash
  // (512K de contexte, output OpenAI-compatible). Doc : wiki.agnes-ai.com.
  { label: 'Agnes AI (agnes-ai.com)', baseUrl: 'https://apihub.agnes-ai.com/v1', model: 'agnes-3.0-flash' },
  // NVIDIA NIM — catalogue VÉRIFIÉ le 20/12/2026 via GET /v1/models (integrate.api.nvidia.com) :
  // l'ancien « meta/llama-3.3-70b-instruct » a DISPARU du catalogue (→ 404). Génération
  // actuelle = Nemotron 3 / 3.5. Lightning 30B-A3B = rapide et économe en tokens
  // (idéal traduction JSON) ; alternatives valides :
  // « nvidia/nemotron-3-nano-omni-30b-a3b-reasoning » (raisonnement, verbeux) ou
  // « nvidia/nemotron-3-ultra-550b-a55b » (qualité max).
  { label: 'NVIDIA NIM — Nemotron Lightning (build.nvidia.com)', baseUrl: 'https://integrate.api.nvidia.com/v1', model: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
  { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'meta-llama/llama-3.3-70b-instruct' },
  { label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  { label: 'Ollama (local)', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' },
  { label: 'LM Studio (local)', baseUrl: 'http://localhost:1234/v1', model: 'local-model' },
  { label: 'Personnalisé…', baseUrl: '', model: '' },
];

const SHOW_KIND_META: Record<ShowAiKind, { icon: string; label: string; color: string }> = {
  scene: { icon: '🎭', label: 'Scène', color: 'text-rose-300' },
  chaser: { icon: '🌀', label: 'Chaser', color: 'text-amber-300' },
  efx: { icon: '✨', label: 'Effet', color: 'text-cyan-300' },
  bankloop: { icon: '🎰', label: 'Banque', color: 'text-emerald-300' },
  matrix: { icon: '🔢', label: 'Matrice', color: 'text-indigo-300' },
};

const describeShowEntry = (e: ShowAiPlanResult['entries'][number]): string => e.name || e.resourceId;

const fmtTime = (s: number) => {
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return `${m}:${sec.toFixed(1).padStart(4, '0')}`;
};

const describeEntry = (e: AiPlanResult['entries'][number]): string => {
  const target = e.fixtureNames && e.fixtureNames.length > 0
    ? e.fixtureNames.slice(0, 3).join(', ') + (e.fixtureNames.length > 3 ? '…' : '')
    : 'toutes';
  switch (e.kind) {
    case 'color': return `${e.color}${e.endColor ? '→' + e.endColor : ''} · ${target}`;
    case 'dimmer': return `${e.value}%${e.endValue !== undefined ? '→' + e.endValue + '%' : ''} · ${target}`;
    case 'strobe': return `${e.speed} Hz${e.endSpeed !== undefined ? '→' + e.endSpeed + ' Hz' : ''} · ${target}`;
    case 'efx': return `${e.effectName}${e.pattern ? ` (${e.pattern})` : ''} · ${target}`;
    case 'blackout': return `👁 ×${e.fixtureIds?.length ?? 0} · ${target}`;
    case 'movement': return `${e.movementPattern}${e.movementAmplitude !== undefined ? ` · amp ${e.movementAmplitude}%` : ''}${e.movementSpeed !== undefined ? ` · ${e.movementSpeed}Hz` : ''} · ${target}`;
    case 'scene': return `${e.sceneName ?? '?'}${e.fixtureNames && e.fixtureNames.length > 0 ? ` · ${e.fixtureNames.slice(0, 3).join(', ')}` : ''}`;
    case 'chaser': return `${e.chaserName ?? '?'}${e.fixtureNames && e.fixtureNames.length > 0 ? ` · ${e.fixtureNames.slice(0, 3).join(', ')}` : ''}`;
  }
};

export const AiShowPanel: React.FC<AiShowPanelProps> = ({ open, onClose, variant = 'quick', context, onApply }) => {
  const isShow = variant === 'show';
  const [text, setText] = useState('');
  const [cfg, setCfg] = useState<AiConfig>(() => loadAiConfig());
  const [showCfg, setShowCfg] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AiPlanResult | ShowAiPlanResult | null>(null);
  // Feedback de sauvegarde : le bouton était Muet (aucun retour visuel →
  // « le bouton ne marche pas » alors qu'il enregistrait). Feedback + auto-save.
  const [saveState, setSaveState] = useState<'idle' | 'saved' | 'error'>('idle');

  // ── Mode « Coller du JSON » : l'app devient indépendante de tout provider ──
  // N'importe quelle IA externe (dont l'agent de codage dans le chat) peut
  // produire le plan JSON ; on le colle ici → MÊME validation déterministe
  // (validatePlan) → même aperçu → même Appliquer. Le LLM ne touche jamais
  // au DMX : ce chemin court-circuite uniquement le provider, pas la
  // validation ni l'aperçu.
  const [showPaste, setShowPaste] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteError, setPasteError] = useState<string | null>(null);

  const loadPastedPlan = useCallback(() => {
    setPasteError(null);
    try {
      const raw = extractJson(pasteText);
      const plan = isShow
        ? validateShowPlan(raw, context as ShowAiContext)
        : validatePlan(raw, context as AiContext);
      setResult(plan);
      if (plan.entries.length === 0) {
        setPasteError('Aucun bloc valide dans ce JSON — motifs de rejet ci-dessous.');
      }
    } catch (e) {
      // JSON tronqué (IA externe qui coupe) : récupérer les blocs complets
      // plutôt que de rejeter le collage entier.
      const repaired = repairTruncatedJson(pasteText);
      if (repaired && typeof repaired === 'object') {
        try { (repaired as any).__lm_truncated = true; } catch { /* array figé */ }
        const plan = isShow
          ? validateShowPlan(repaired, context as ShowAiContext)
          : validatePlan(repaired, context as AiContext);
        if (plan.entries.length > 0) {
          setResult(plan);
          setPasteError(`JSON tronqué réparé — ${plan.entries.length} bloc(s) complet(s) récupéré(s), la fin incomplète est ignorée.`);
          return;
        }
      }
      setPasteError(e instanceof Error ? e.message : String(e));
    }
  }, [pasteText, context, isShow]);

  useEffect(() => {
    if (open) { setCfg(loadAiConfig()); setError(null); }
  }, [open]);

  // Auto-sauvegarde débouncée (800 ms) : plus besoin du bouton pour ne rien perdre.
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      try { saveAiConfig(cfg); } catch { /* quota — le bouton manuel affichera l'échec */ }
    }, 800);
    return () => clearTimeout(t);
  }, [cfg, open]);

  const saveNow = useCallback(() => {
    try {
      saveAiConfig(cfg);
      setSaveState('saved');
      setTimeout(() => setSaveState('idle'), 2000);
    } catch {
      setSaveState('error');
    }
  }, [cfg]);

  // ── « Tester la connexion » : GET /models → le modèle saisi existe-t-il
  // VRAIMENT dans le catalogue du provider ? Élimine d'un clic les 404 « nom
  // de modèle inconnu » (piège vécu : Agnes « 2.5 flash », NVIDIA Llama-3.3
  // retiré du catalogue). Aucune génération, aucun token dépensé.
  const [testState, setTestState] = useState<{ status: 'idle' | 'loading' | 'ok' | 'error'; message: string }>({ status: 'idle', message: '' });
  const testConnection = useCallback(async () => {
    const base = (cfg.baseUrl?.trim() || DEFAULT_AI_CONFIG.baseUrl).replace(/\/+$/, '');
    setTestState({ status: 'loading', message: '' });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const headers: Record<string, string> = {};
      if (cfg.apiKey?.trim()) headers.Authorization = `Bearer ${cfg.apiKey.trim()}`;
      const res = await fetch(`${base}/models`, { headers, signal: ctrl.signal });
      if (!res.ok) {
        setTestState({ status: 'error', message: `✗ HTTP ${res.status} — URL injoignable ou clé refusée par le provider.` });
        return;
      }
      const json = await res.json().catch(() => null);
      const ids: string[] = Array.isArray(json?.data) ? json.data.map((m: any) => String(m?.id ?? '')).filter(Boolean) : [];
      const model = cfg.model?.trim();
      if (model && ids.some(id => id.toLowerCase() === model.toLowerCase())) {
        setTestState({ status: 'ok', message: `✓ « ${model} » disponible chez ce provider (${ids.length} modèles au catalogue).` });
      } else {
        const sample = ids.slice(0, 10).join(', ');
        setTestState({
          status: 'error',
          message: `✗ « ${model || '(modèle vide)'} » ABSENT du catalogue. Exemples disponibles : ${sample || 'aucun'}.`,
        });
      }
    } catch (e) {
      setTestState({
        status: 'error',
        message: ctrl.signal.aborted
          ? '✗ Délai dépassé (15 s) — provider muet.'
          : `✗ Injoignable : ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      clearTimeout(timer);
    }
  }, [cfg]);

  const generate = useCallback(async () => {
    if (!text.trim() || loading) return;
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const raw = isShow
        ? await callShowAiProvider(cfg, text.trim(), context as ShowAiContext)
        : await callAiProvider(cfg, text.trim(), context as AiContext);
      const plan = isShow
        ? validateShowPlan(raw, context as ShowAiContext)
        : validatePlan(raw, context as AiContext);
      setResult(plan);
      if (plan.entries.length === 0) {
        setError('Aucun bloc valide dans la réponse — voir les motifs de rejet ci-dessous.');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [text, cfg, context, loading, isShow]);

  const apply = useCallback(() => {
    if (!result || result.entries.length === 0) return;
    onApply(result);
    setResult(null);
    setText('');
    onClose();
  }, [result, onApply, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70" onClick={onClose}>
      <div
        className="bg-[#141420] border border-purple-700/40 rounded-xl shadow-2xl w-[560px] max-w-[95vw] max-h-[85vh] overflow-y-auto"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-gray-800 sticky top-0 bg-[#141420] z-10">
          <div className="flex items-center gap-2">
            <span className="text-base">✨</span>
            <span className="text-sm font-semibold text-purple-200">
              {isShow ? 'Assistant IA — Show Manager' : 'Assistant IA — conception'}
            </span>
            <span className="text-[9px] text-gray-500 uppercase tracking-wider">texte → blocs</span>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-white text-sm">✕</button>
        </div>

        <div className="px-4 py-3 space-y-3">
          {/* Demande */}
          <textarea
            value={text}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              // Ctrl/Cmd+Entrée : générer sans quitter le clavier (le handler
              // est LOCAL au textarea — aucun risque avec les raccourcis globaux).
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); void generate(); }
            }}
            rows={3}
            placeholder={isShow
              ? 'Exemple : « commence par un slot EDM Effets pendant 30 s, puis ma scène Intro au milieu, et finis sur mon chaser Refrain. »'
              : 'Exemple : « pendant l\'intro (mesures 1 à 8), seulement les wash : effet cercle, couleur bleu, dimmer 80 %. Au drop, strobe 12 Hz sur tout le monde. »'}
            className="w-full px-3 py-2 bg-gray-900 border border-gray-700 rounded-lg text-xs text-gray-200 placeholder-gray-600 focus:border-purple-600 focus:outline-none resize-y"
            disabled={loading}
          />

          {/* Config provider (repliée) */}
          <div className="rounded-lg border border-gray-800">
            <button
              onClick={() => setShowCfg(v => !v)}
              className="w-full flex items-center justify-between px-3 py-1.5 text-[10px] text-gray-400 hover:text-gray-200"
            >
              <span>⚙️ Provider IA — {cfg.model || 'non configuré'} @ {cfg.baseUrl || 'défaut'}</span>
              <span className="text-gray-600">{showCfg ? '▲' : '▼'}</span>
            </button>
            {showCfg && (
              <div className="px-3 pb-2.5 space-y-1.5 border-t border-gray-800/70 pt-2">
                <div className="text-[9px] text-gray-500 leading-relaxed">
                  Provider prédéfini (URL + modèle remplis automatiquement) — un seul modèle suffit. La clé reste sur ce PC (localStorage).
                </div>
                <select
                  value={PROVIDER_PRESETS.find(p => p.baseUrl === cfg.baseUrl)?.label
                    ?? (cfg.baseUrl ? 'Personnalisé…' : PROVIDER_PRESETS[0].label)}
                  onChange={e => {
                    const p = PROVIDER_PRESETS.find(x => x.label === e.target.value);
                    if (p && p.baseUrl) setCfg(c => ({ ...c, baseUrl: p.baseUrl, model: p.model }));
                    else if (p) setCfg(c => ({ ...c })); // Personnalisé : champs libres
                  }}
                  className="w-full px-2 py-1 bg-gray-900 border border-gray-700 rounded text-[10px] text-gray-300 focus:border-purple-600 focus:outline-none"
                >
                  {PROVIDER_PRESETS.map(p => <option key={p.label} value={p.label}>{p.label}</option>)}
                </select>
                <input
                  value={cfg.baseUrl}
                  onChange={e => setCfg(c => ({ ...c, baseUrl: e.target.value }))}
                  placeholder="https://api.openai.com/v1"
                  className="w-full px-2 py-1 bg-gray-900 border border-gray-700 rounded text-[10px] text-gray-300 focus:border-purple-600 focus:outline-none"
                />
                <input
                  value={cfg.apiKey}
                  onChange={e => setCfg(c => ({ ...c, apiKey: e.target.value }))}
                  type="password"
                  placeholder="Clé API (vidée pour Ollama/LM Studio)"
                  className="w-full px-2 py-1 bg-gray-900 border border-gray-700 rounded text-[10px] text-gray-300 focus:border-purple-600 focus:outline-none"
                />
                <input
                  value={cfg.model}
                  onChange={e => setCfg(c => ({ ...c, model: e.target.value }))}
                  placeholder="gpt-4o-mini"
                  className="w-full px-2 py-1 bg-gray-900 border border-gray-700 rounded text-[10px] text-gray-300 focus:border-purple-600 focus:outline-none"
                />
                <div className="flex gap-1.5">
                  <button
                    onClick={saveNow}
                    className={`flex-1 px-2 py-1 rounded text-[10px] transition-colors ${
                      saveState === 'saved' ? 'bg-emerald-700/40 text-emerald-200'
                        : saveState === 'error' ? 'bg-red-700/40 text-red-200'
                        : 'bg-gray-800 text-gray-300 hover:bg-gray-700'
                    }`}
                  >
                    {saveState === 'saved' ? '✓ Config enregistrée'
                      : saveState === 'error' ? '✗ Échec — localStorage indisponible'
                      : '💾 Enregistrer la config'}
                  </button>
                  <button
                    onClick={testConnection}
                    disabled={testState.status === 'loading'}
                    className="flex-1 px-2 py-1 rounded text-[10px] bg-gray-800 text-gray-300 hover:bg-gray-700 disabled:opacity-50 transition-colors"
                    title="Vérifie (sans générer) que le modèle saisi existe dans le catalogue du provider"
                  >
                    {testState.status === 'loading' ? '⏳ Test…' : '🔌 Tester la connexion'}
                  </button>
                </div>
                {testState.message && (
                  <div className={`text-[9px] leading-relaxed break-words ${
                    testState.status === 'ok' ? 'text-emerald-400' : testState.status === 'error' ? 'text-amber-400' : 'text-gray-500'
                  }`}>
                    {testState.message}
                  </div>
                )}
                {/* Alertes de format (non bloquantes — l'enregistrement est aveugle,
                    c'est « Générer » qui révèlerait une coordonnée invalide) */}
                {cfg.baseUrl && !/^https?:\/\//i.test(cfg.baseUrl.trim()) && (
                  <div className="text-[9px] text-amber-400">
                    ⚠ L'URL doit commencer par <code>http://</code> ou <code>https://</code> (ex: <code>https://apihub.agnes-ai.com/v1</code>)
                  </div>
                )}
                {!cfg.apiKey.trim() && !/localhost|127\.0\.0\.1/.test(cfg.baseUrl) && (
                  <div className="text-[9px] text-amber-400">
                    ⚠ Clé API vide — requise par les providers cloud (inutile pour Ollama / LM Studio en local)
                  </div>
                )}
                {!cfg.model.trim() && (
                  <div className="text-[9px] text-amber-400">
                    ⚠ Nom de modèle vide (ex: <code>agnes-3.0-flash</code>)
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Générer */}
          <div className="flex gap-2">
            <button
              onClick={generate}
              disabled={loading || !text.trim()}
              title="Ctrl+Entrée aussi"
              className="flex-1 px-3 py-2 rounded-lg text-xs font-semibold bg-purple-600/30 text-purple-200 border border-purple-600/40 hover:bg-purple-600/45 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              {loading ? '⏳ Génération…' : '✨ Générer les blocs'}
            </button>
            <button
              onClick={() => setShowPaste(v => !v)}
              className={`px-3 py-2 rounded-lg text-xs font-semibold border transition-colors ${
                showPaste
                  ? 'bg-cyan-600/30 text-cyan-200 border-cyan-600/40'
                  : 'bg-gray-800/50 text-gray-400 border-gray-700 hover:text-gray-200'
              }`}
              title="Charger un plan JSON produit par une IA externe (autre provider, chat, script…)"
            >
              📋 JSON
            </button>
          </div>

          {/* Mode « Coller du JSON » — plan produit par n'importe quelle IA externe */}
          {showPaste && (
            <div className="space-y-1.5 px-3 py-2 rounded-lg border border-cyan-800/40 bg-cyan-950/20">
              <div className="text-[9px] text-cyan-400/80 leading-relaxed">
                Collez le JSON d'un plan (produit par n'importe quelle IA : chat, autre provider, script).
                La validation et l'aperçu sont <strong>identiques</strong> au mode provider — aucun saut de sécurité.
              </div>
              <textarea
                value={pasteText}
                onChange={e => setPasteText(e.target.value)}
                rows={5}
                placeholder={isShow
                  ? '{"entries":[{"type":"bankloop","debut":0,"fin":30,"pack":"EDM","banque":"Effets","slot":5}]}'
                  : '{"entries":[{"type":"color","debut":0,"fin":15,"couleur":"#0000ff","couleur_fin":"#ffff00","fixtures":["wash"]}]}'}
                className="w-full px-2 py-1.5 bg-gray-900 border border-gray-700 rounded text-[10px] font-mono text-gray-300 focus:border-cyan-600 focus:outline-none resize-y"
              />
              <div className="flex gap-2">
                <button
                  onClick={loadPastedPlan}
                  disabled={!pasteText.trim()}
                  className="flex-1 px-2 py-1.5 rounded text-[10px] font-semibold bg-cyan-600/30 text-cyan-200 border border-cyan-600/40 hover:bg-cyan-600/45 disabled:opacity-40 transition-colors"
                >
                  Charger ce JSON
                </button>
                {pasteText && (
                  <button
                    onClick={() => { setPasteText(''); setPasteError(null); }}
                    className="px-2 py-1.5 rounded text-[10px] text-gray-400 border border-gray-700 hover:bg-gray-800"
                  >
                    Vider
                  </button>
                )}
              </div>
              {pasteError && (
                <div className="text-[9px] text-amber-400 leading-relaxed">{pasteError}</div>
              )}
            </div>
          )}

          {/* Erreur */}
          {error && (
            <div className="px-3 py-2 rounded-lg bg-red-900/20 border border-red-700/40 text-[10px] text-red-300 leading-relaxed">
              {error}
            </div>
          )}

          {/* Aperçu du plan */}
          {result && (
            <div className="space-y-1.5">
              <div className="text-[10px] text-gray-400 uppercase tracking-wider">
                Aperçu — {result.entries.length} bloc(s) proposé(s)
              </div>
              {(result as { note?: string }).note && (
                <div className="text-[10px] text-gray-400 italic leading-relaxed px-0.5">
                  💬 {(result as { note?: string }).note}
                </div>
              )}
              {result.entries.map((e, i) => {
                const meta = isShow
                  ? SHOW_KIND_META[(e as ShowAiPlanResult['entries'][number]).kind]
                  : KIND_META[(e as AiPlanResult['entries'][number]).kind];
                const desc = isShow
                  ? describeShowEntry(e as ShowAiPlanResult['entries'][number])
                  : describeEntry(e as AiPlanResult['entries'][number]);
                return (
                  <div key={i} className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-gray-900/60 border border-gray-800">
                    <span className="text-sm">{meta.icon}</span>
                    <span className={`text-[10px] font-semibold w-16 ${meta.color}`}>{meta.label}</span>
                    <span className="text-[10px] font-mono text-gray-400">{fmtTime(e.time)} → {fmtTime(e.endTime)}</span>
                    <span className="text-[10px] text-gray-300 flex-1 truncate" title={desc}>{desc}</span>
                  </div>
                );
              })}
              {result.dropped.length > 0 && (
                <div className="px-2.5 py-1.5 rounded-lg bg-amber-900/15 border border-amber-700/30">
                  <div className="text-[9px] text-amber-400 uppercase tracking-wider mb-1">
                    {result.dropped.length} élément(s) rejeté(s)
                  </div>
                  {result.dropped.slice(0, 6).map((d, i) => (
                    <div key={i} className="text-[9px] text-amber-200/70">• {d.reason}</div>
                  ))}
                </div>
              )}
              <div className="flex gap-2 pt-1">
                <button
                  onClick={apply}
                  disabled={result.entries.length === 0}
                  className="flex-1 px-3 py-2 rounded-lg text-xs font-semibold bg-emerald-600/30 text-emerald-200 border border-emerald-600/40 hover:bg-emerald-600/45 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                  {isShow ? '✓ Appliquer au show' : '✓ Appliquer à la timeline'}
                </button>
                <button
                  onClick={() => setResult(null)}
                  className="px-3 py-2 rounded-lg text-xs text-gray-400 border border-gray-700 hover:bg-gray-800 transition-colors"
                >
                  Jeter
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};