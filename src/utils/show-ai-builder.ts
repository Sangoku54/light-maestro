/**
 * show-ai-builder — IA « text → blocs » pour le SHOW MANAGER.
 *
 * Même contrat que ai-show-builder (QuickShow) : le LLM traduit la demande en
 * JSON ; validateShowPlan assainit de façon DÉTERMINISTE (temps bornés à la
 * durée du show, scènes/chasers/effets résolus par nom sur les bibliothèques
 * RÉELLES, slots de banques valides 1-32) — jamais deviné, rejet avec motif.
 * L'application écrit des `ShowTrackItem` (MILLISECONDES) dans les pistes du
 * show (scene/chaser/efx/bankloop) via updateShow.
 *
 * Spécificité SHOW vs QuickShow : les ressources sont des ITEMS référencés
 * par resourceId (scène, chaser, effet, slot de banque `bank:<pack>:<banque>:<slot>`),
 * pas des pistes fines (couleur/dimmer/strobe).
 */

import { chatCompletion, extractJson, fuzzyFindName, normName, type AiConfig } from './ai-show-builder';

// ═══════════════════════════════════════════════════════════
// Contexte
// ═══════════════════════════════════════════════════════════

export interface ShowAiContext {
  duration: number;                    // secondes (show.duration / 1000)
  scenes: { id: string; name: string }[];
  chasers: { id: string; name: string }[];
  effects: { id: string; name: string; pattern?: string }[];
  matrices?: { id: string; name: string; pattern?: string }[];  // matrices RGB
  bankPacks: { id: string; label: string }[];   // THEME_PACKS (6)
  bankLabels: string[];                            // BANK_THEMES (4 libellés)
  /** Blocs DÉJÀ posés sur la timeline (l'IA complète au lieu d'empiler). */
  existing?: { kind: string; time: number; endTime: number; name: string }[];
}

// ═══════════════════════════════════════════════════════════
// Plan
// ═══════════════════════════════════════════════════════════

export type ShowAiKind = 'scene' | 'chaser' | 'efx' | 'bankloop' | 'matrix';

export interface ShowAiPlanEntry {
  kind: ShowAiKind;
  time: number;        // secondes (borné à [0, duration])
  endTime: number;     // secondes (> time)
  resourceId: string;  // sceneId / chaserId / effectId / bank:<pack>:<b>:<s>
  name: string;        // nom lisible (bibliothèque ou slot)
  label?: string;
}

export interface ShowAiPlanResult {
  entries: ShowAiPlanEntry[];
  dropped: { reason: string; raw: unknown }[];
  /** Intentions déclarées par le LLM (tronqué 300 car.) — affichées dans l'aperçu. */
  note?: string;
}

// ═══════════════════════════════════════════════════════════
// Prompt système
// ═══════════════════════════════════════════════════════════

export function buildShowSystemPrompt(ctx: ShowAiContext): string {
  const compact = {
    duree_secondes: Math.round(ctx.duration * 10) / 10,
    scenes: ctx.scenes.map(s => ({ nom: s.name })),
    chasers: ctx.chasers.map(c => ({ nom: c.name })),
    effets: ctx.effects.map(e => ({ nom: e.name, motif: e.pattern || '' })),
    matrices_rgb: (ctx.matrices ?? []).map(m => ({ nom: m.name, motif: m.pattern || '' })),
    banques_packs: ctx.bankPacks.map(p => ({ id: p.id, nom: p.label })),
    banques_categories: ctx.bankLabels,
    // Blocs déjà sur la timeline : l'IA doit COMPLÉTER le show, pas réécrire
    // par-dessus (sauf demande explicite de l'utilisateur).
    blocs_deja_places: (ctx.existing ?? []).slice(0, 60)
      .map(b => `${b.kind} ${Math.round(b.time)}-${Math.round(b.endTime)}s : ${b.name}`),
  };
  return `Tu es l'assistant création lumière de Light Maestro pour le SHOW MANAGER. Tu traduis une demande en FRANÇAIS (ou anglais) en BLOCS posés sur la timeline d'un show.

TIMELINE EN COURS (données réelles — ne dépasse JAMAIS la durée) :
${JSON.stringify(compact)}

RÈGLES DE TEMPS :
- Temps en SECONDES entre 0 et ${Math.round(ctx.duration * 10) / 10}.
- Chaque bloc : "debut" et "fin" (fin > debut).

TYPES DE BLOCS (les SEULES ressources possibles — tout dans les listes ci-dessus) :
- scene    : "scene":"<nom>" — un look complet programmé par l'utilisateur.
- chaser   : "chaser":"<nom>" — une séquence programmée (étapes défilantes).
- efx      : "effet":"<nom>" — un effet programmé.
- matrix   : "matrice":"<nom de la liste matrices_rgb>" (obligatoire) — une matrice
             RGB programmée (le moteur rgb-matrix la rend pendant la plage).
- bankloop : "pack":"<nom ou id d'un pack>","banque":"<une des 4 catégories>","slot":<1-32 optionnel, défaut 1>
             — un slot des BANQUES PRÉ-PROGRAMMÉES (6 packs thématiques × 4 banques × 32 slots).
             Exemple : {"type":"bankloop","debut":0,"fin":30,"pack":"EDM","banque":"Effets","slot":5}.

SCHÉMA JSON STRICT (réponds UNIQUEMENT avec cet objet JSON, aucun autre texte) :
{"entries":[{"type":"scene|chaser|efx|bankloop","debut":<s>,"fin":<s>,...champs spécifiques...}],"note":"<optionnel>"}

RÈGLES :
- N'utilise QUE des noms de la liste (approximations tolérées, préfère les noms exacts).
- Une ressource introuvable sera rejetée — ne jamais inventer.
- "libelle" optionnel pour nommer le bloc.
- Pour un show instrumental/démo sans audio, place les blocs sur toute la durée demandée.
- "blocs_deja_places" liste ce qui EST DÉJÀ sur la timeline : complète-le (trous,
  transitions, fin) au lieu de réécrire les mêmes plage/ressource — sauf si
  l'utilisateur demande explicitement de refaire un passage.`;
}

// ═══════════════════════════════════════════════════════════
// Appel provider
// ═══════════════════════════════════════════════════════════

export async function callShowAiProvider(cfg: AiConfig, userText: string, ctx: ShowAiContext): Promise<any> {
  return chatCompletion(cfg, buildShowSystemPrompt(ctx), userText);
}

// ═══════════════════════════════════════════════════════════
// Validation déterministe
// ═══════════════════════════════════════════════════════════

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const SHOW_KINDS: ShowAiKind[] = ['scene', 'chaser', 'efx', 'bankloop', 'matrix'];

/** Résout un pack de banques par id OU libellé (insensible casse/accents). */
function resolveBankPack(q: string, packs: { id: string; label: string }[]): string | null {
  const nq = normName(q).replace(/[^a-z0-9]/g, '');
  if (!nq) return null;
  for (const p of packs) {
    if (normName(p.id).replace(/[^a-z0-9]/g, '') === nq) return p.id;
    if (normName(p.label).replace(/[^a-z0-9]/g, '') === nq) return p.id;
  }
  for (const p of packs) {
    const np = normName(p.label).replace(/[^a-z0-9]/g, '');
    if (np && (np.includes(nq) || nq.includes(np))) return p.id;
  }
  return null;
}

/** Résout une banque (4) par index (0-3 ou 1-4) OU libellé. */
function resolveBankIndex(q: unknown, labels: string[]): number | null {
  if (num(q) !== null) {
    let i = Math.round(num(q)!);
    if (i >= 1 && i <= labels.length) i -= 1;      // « banque 2 » = index 1
    if (i >= 0 && i < labels.length) return i;
    return null;
  }
  const nq = normName(String(q ?? '')).replace(/[^a-z0-9]/g, '');
  if (!nq) return null;
  for (let i = 0; i < labels.length; i++) {
    const nl = normName(labels[i]).replace(/[^a-z0-9]/g, '');
    if (nl === nq || nl.includes(nq) || nq.includes(nl)) return i;
  }
  return null;
}

/**
 * Valide + assainit la sortie brute du LLM pour un show. Déterministe :
 * temps bornés à la durée, ressources résolues sur les bibliothèques RÉELLES
 * (scènes/chasers/effets par nom flou ; banques pack+catégorie+slot 1-32),
 * toute entrée invalide rejetée AVEC sa raison.
 */
export function validateShowPlan(raw: any, ctx: ShowAiContext): ShowAiPlanResult {
  const entries: ShowAiPlanEntry[] = [];
  const dropped: { reason: string; raw: unknown }[] = [];
  const duration = Math.max(1, ctx.duration);

  const list = Array.isArray(raw?.entries) ? raw.entries
    : Array.isArray(raw) ? raw
    : null;
  if (!list) {
    dropped.push({ reason: 'JSON sans tableau "entries"', raw });
    return { entries, dropped };
  }

  for (const item of list) {
    if (!item || typeof item !== 'object') { dropped.push({ reason: 'entrée non-objet', raw: item }); continue; }
    const it = item as Record<string, any>;

    // Type
    const kindRaw = String(it.type ?? it.track ?? it.kind ?? '').toLowerCase();
    const kind = SHOW_KINDS.find(k => k === kindRaw) ?? (
      kindRaw.startsWith('scen') || kindRaw === 'scn' ? 'scene'
        : kindRaw.startsWith('chas') || kindRaw === 'chase' || kindRaw === 'ch' ? 'chaser'
        : kindRaw.startsWith('ef') || kindRaw === 'effect' ? 'efx'
        : kindRaw.startsWith('bank') ? 'bankloop'
        : kindRaw.startsWith('mat') || kindRaw === 'rgb' ? 'matrix'
        : null
    ) as ShowAiKind | null;
    if (!kind) { dropped.push({ reason: `type inconnu « ${kindRaw} »`, raw: item }); continue; }

    // Temps (secondes, bornés à la durée du show)
    let t0 = num(it.debut ?? it.time ?? it.start);
    let t1 = num(it.fin ?? it.endTime ?? it.end);
    if (t0 === null && t1 === null) { dropped.push({ reason: 'temps manquants', raw: item }); continue; }
    t0 = clamp(t0 ?? 0, 0, duration - 0.1);
    t1 = clamp(t1 ?? t0 + 5, t0 + 0.1, duration);
    const time = Math.round(t0 * 100) / 100;
    const endTime = Math.round(t1 * 100) / 100;

    let entry: ShowAiPlanEntry | null = null;
    const label = (typeof it.libelle === 'string' && it.libelle) ? it.libelle.slice(0, 40)
      : (typeof it.label === 'string' && it.label) ? it.label.slice(0, 40) : undefined;

    if (kind === 'scene') {
      const q = it.scene ?? it.nom_scene ?? it.name;
      const matchName = typeof q === 'string' ? fuzzyFindName(q, ctx.scenes.map(s => s.name)) : null;
      if (!matchName) { dropped.push({ reason: `scène inconnue « ${q} »`, raw: item }); continue; }
      const sc = ctx.scenes.find(s => s.name === matchName)!;
      entry = { kind, time, endTime, resourceId: sc.id, name: matchName, label };
    } else if (kind === 'chaser') {
      const q = it.chaser ?? it.sequence ?? it.nom_chaser;
      const matchName = typeof q === 'string' ? fuzzyFindName(q, ctx.chasers.map(c => c.name)) : null;
      if (!matchName) { dropped.push({ reason: `chaser inconnu « ${q} »`, raw: item }); continue; }
      const ch = ctx.chasers.find(c => c.name === matchName)!;
      entry = { kind, time, endTime, resourceId: ch.id, name: matchName, label };
    } else if (kind === 'efx') {
      const q = it.effet ?? it.effect ?? it.nom_effet;
      const matchName = typeof q === 'string' ? fuzzyFindName(q, ctx.effects.map(e => e.name)) : null;
      if (!matchName) { dropped.push({ reason: `effet inconnu « ${q} »`, raw: item }); continue; }
      const eff = ctx.effects.find(e => e.name === matchName)!;
      entry = { kind, time, endTime, resourceId: eff.id, name: matchName, label };
    } else if (kind === 'matrix') {
      const q = it.matrice ?? it.matrix ?? it.nom_matrice;
      const matchName = typeof q === 'string' ? fuzzyFindName(q, (ctx.matrices ?? []).map(m => m.name)) : null;
      if (!matchName) { dropped.push({ reason: `matrice inconnue « ${q} »`, raw: item }); continue; }
      const mx = (ctx.matrices ?? []).find(m => m.name === matchName)!;
      entry = { kind, time, endTime, resourceId: mx.id, name: matchName, label };
    } else if (kind === 'bankloop') {
      const packQ = it.pack ?? it.banque_pack;
      const packId = typeof packQ === 'string' ? resolveBankPack(packQ, ctx.bankPacks) : null;
      if (!packId) { dropped.push({ reason: `pack de banques inconnu « ${packQ} »`, raw: item }); continue; }
      const bankQ = it.banque ?? it.category ?? it.categorie;
      const bankIdx = resolveBankIndex(bankQ, ctx.bankLabels);
      if (bankIdx === null) { dropped.push({ reason: `banque inconnue « ${bankQ} » (attendu : ${ctx.bankLabels.join(', ')})`, raw: item }); continue; }
      let slot = num(it.slot) !== null ? Math.round(num(it.slot)!) : 1;   // 1-32 (LLM) → 0-31 (interne)
      slot = clamp(slot, 1, 32) - 1;
      const packLabel = ctx.bankPacks.find(p => p.id === packId)?.label ?? packId;
      const bankLabel = ctx.bankLabels[bankIdx];
      const resourceId = `bank:${packId}:${bankIdx}:${slot}`;
      entry = { kind, time, endTime, resourceId, name: `${packLabel} · ${bankLabel} ${slot + 1}`, label };
    }
    if (!entry) { dropped.push({ reason: 'entrée incomplète', raw: item }); continue; }
    entries.push(entry);
  }

  entries.sort((a, b) => a.time - b.time);
  const note = typeof raw?.note === 'string' && raw.note.trim() ? raw.note.trim().slice(0, 300) : undefined;
  // Réponse tronquée réparée (voir repairTruncatedJson) : plan assumément
  // incomplet — signalé dans l'aperçu, jamais silencieux.
  const trunc = raw?.__lm_truncated
    ? '⚠ Réponse du modèle coupée — blocs complets récupérés, bloc inachevé ignoré. Régénérez pour un plan complet.'
    : undefined;
  return { entries, dropped, note: [trunc, note].filter(Boolean).join(' ') || undefined };
}