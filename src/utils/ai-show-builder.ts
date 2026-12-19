/**
 * ai-show-builder — Fenêtre AI « text → blocs » (CONCEPTION uniquement).
 *
 * Contrat : le LLM ne produit JAMAIS de DMX ni n'écrit directement dans les
 * pistes. Il traduit la demande en JSON structuré (schéma AiPlanEntry) ;
 * `validatePlan` valide/assainit ce JSON de façon DÉTERMINISTE (bornes de
 * temps, couleurs hex, cotes, correspondance floue des noms de fixtures et
 * d'effets — une entrée invalide est rejetée avec sa raison, jamais devinée).
 * L'application aux pistes se fait ensuite par l'appelant (QuickShowView /
 * ShowManager) via les setters de tracks existants.
 *
 * Usage : CONCEPTION (studio). Le live ne voit que le résultat enregistré
 * (pistes/show joués par les widgets) — zéro réseau, zéro IA au concert.
 *
 * Provider : tout endpoint compatible OpenAI `/chat/completions`
 *   - OpenAI      : https://api.openai.com/v1        (gpt-4o-mini)
 *   - OpenRouter  : https://openrouter.ai/api/v1
 *   - Groq        : https://api.groq.com/openai/v1
 *   - Ollama      : http://localhost:11434/v1        (clé quelconque)
 *   - LM Studio   : http://localhost:1234/v1
 */

// ═══════════════════════════════════════════════════════════
// Configuration (localStorage)
// ═══════════════════════════════════════════════════════════

const AI_CFG_KEY = 'light-maestro-ai-config';

export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export const DEFAULT_AI_CONFIG: AiConfig = {
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
};

export function loadAiConfig(): AiConfig {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(AI_CFG_KEY) : null;
    if (raw) return { ...DEFAULT_AI_CONFIG, ...(JSON.parse(raw) as Partial<AiConfig>) };
  } catch { /* config illisible → défauts */ }
  return { ...DEFAULT_AI_CONFIG };
}

export function saveAiConfig(cfg: AiConfig): void {
  try { localStorage.setItem(AI_CFG_KEY, JSON.stringify(cfg)); } catch { /* quota */ }
}

// ═══════════════════════════════════════════════════════════
// Contexte (données du show données au LLM)
// ═══════════════════════════════════════════════════════════

export interface AiContextFixture { id: string; name: string; tier: string; type: string; }
export interface AiContextEffect { id: string; name: string; pattern: string; }
export interface AiContextScene { id: string; name: string; }
export interface AiContextChaser { id: string; name: string; }
export interface AiContextSection { type: string; start: number; end: number; }

export interface AiContext {
  duration: number;      // secondes
  bpm: number;
  sections: AiContextSection[];
  fixtures: AiContextFixture[];
  effects: AiContextEffect[];
  /** Bibliothèque de scènes UTILISATEUR (looks complets programmés, canaux DMX réels). */
  scenes?: AiContextScene[];
  /** Bibliothèque de CHASERS utilisateur (séquences programmées). */
  chasers?: AiContextChaser[];
  /**
   * Transitoires audio détectés (onsets : coups, percussions, attaques) en
   * secondes — extraits de `TrackAnalysis.onsetCurve`. Permet au LLM d'aligner
   * les blocs sur les VRAIS événements sonores (« tirs au loin » calés sur les
   * transients réels) au lieu des heures déclarées à la main.
   */
  onsets?: number[];
}

/**
 * Extrait les temps (secondes) des onsets d'une courbe binaire 10 Hz.
 * Les frames actives contiguës sont regroupées en un événement (centre de la
 * rafale) ; au-delà de `maxEvents`, décimation uniforme (préserve la
 * répartition temporelle plutôt que de tronquer la fin du morceau).
 */
export function extractOnsetTimes(onsetCurve: number[] | undefined, maxEvents = 80, analysisRate = 10): number[] {
  if (!Array.isArray(onsetCurve) || onsetCurve.length === 0) return [];
  const times: number[] = [];
  let runStart = -1;
  for (let i = 0; i < onsetCurve.length; i++) {
    const on = Number(onsetCurve[i]) > 0.5;
    if (on && runStart < 0) runStart = i;
    if (!on && runStart >= 0) {
      times.push(((runStart + i - 1) / 2) / analysisRate); // centre de la rafale
      runStart = -1;
    }
  }
  if (runStart >= 0) times.push(runStart / analysisRate);
  if (times.length > maxEvents) {
    const step = times.length / maxEvents;
    const out: number[] = [];
    for (let k = 0; k < maxEvents; k++) out.push(times[Math.floor(k * step)]);
    times.length = 0;
    times.push(...out);
  }
  return times.map(t => Math.round(t * 10) / 10);
}

/**
 * Motifs de mouvement acceptés (miroir de MovementBlock['pattern'] dans
 * hooks/fixture-tracks.ts) + synonymes français/anglais pour le LLM.
 */
export const MOVEMENT_PATTERNS = [
  'static', 'sweep', 'circle', 'bounce', 'wave', 'figure8', 'zigzag',
  'diamond', 'spiral', 'heartbeat', 'randomWalk', 'panOnly', 'tiltOnly',
] as const;
export type MovementPatternName = typeof MOVEMENT_PATTERNS[number];

const MOVEMENT_SYNONYMS: Record<string, MovementPatternName> = {
  static: 'static', fixe: 'static', arret: 'static',
  sweep: 'sweep', balayage: 'sweep', searchlight: 'sweep', projecteur: 'sweep',
  helico: 'sweep', helicoptere: 'sweep', phare: 'sweep',
  circle: 'circle', cercle: 'circle', rond: 'circle',
  bounce: 'bounce', rebond: 'bounce',
  wave: 'wave', vague: 'wave',
  figure8: 'figure8', huit: 'figure8', figurehuit: 'figure8',
  zigzag: 'zigzag',
  diamond: 'diamond', diamant: 'diamond',
  spiral: 'spiral', spirale: 'spiral',
  heartbeat: 'heartbeat', pouls: 'heartbeat', cardiaque: 'heartbeat',
  randomwalk: 'randomWalk', aleatoire: 'randomWalk', hasard: 'randomWalk',
  panonly: 'panOnly', tiltOnly: 'tiltOnly',
};

// ═══════════════════════════════════════════════════════════
// Plan (sortie validée du LLM)
// ═══════════════════════════════════════════════════════════

export type AiTrackKind = 'color' | 'dimmer' | 'strobe' | 'efx' | 'blackout' | 'movement' | 'scene' | 'chaser';

export interface AiPlanEntry {
  kind: AiTrackKind;
  time: number;          // secondes (borné à [0, duration])
  endTime: number;       // secondes (> time)
  color?: string;        // '#rrggbb' (color)
  endColor?: string;
  value?: number;        // 0-100 (dimmer)
  endValue?: number;
  speed?: number;        // 1-25 Hz (strobe)
  endSpeed?: number;
  effectId?: string;     // efx (résolu depuis la bibliothèque)
  effectName?: string;
  pattern?: string;      // efx : motif de l'effet résolu
  movementPattern?: MovementPatternName; // movement : motif de faisceau validé
  movementAmplitude?: number; // 0-100 (défaut 70)
  movementSpeed?: number;     // Hz 0.1-8 (optionnel)
  sceneId?: string;      // scene (résolue depuis la bibliothèque utilisateur)
  sceneName?: string;
  chaserId?: string;     // chaser (résolu depuis la bibliothèque utilisateur)
  chaserName?: string;
  fixtureIds?: string[];   // vide/absent = toutes les fixtures
  fixtureNames?: string[];
  label?: string;
}

export interface AiPlanResult {
  entries: AiPlanEntry[];
  dropped: { reason: string; raw: unknown }[];
  /** Intentions déclarées par le LLM (tronqué 300 car.) — affichées dans l'aperçu. */
  note?: string;
}

// ═══════════════════════════════════════════════════════════
// Normalisation + correspondance floue des noms
// ═══════════════════════════════════════════════════════════

export function normName(s: string): string {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Trouve le nom de la liste le plus proche de `query` (exact → contient → mots-clés). */
export function fuzzyFindName(query: string, names: string[]): string | null {
  const q = normName(query);
  if (!q) return null;
  for (const n of names) if (normName(n) === q) return n;
  for (const n of names) {
    const nn = normName(n);
    if (nn && (nn.includes(q) || q.includes(nn))) return n;
  }
  const qt = q.split(' ').filter(Boolean);
  let best: string | null = null;
  let bestScore = 0;
  for (const n of names) {
    const nt = normName(n).split(' ').filter(Boolean);
    let score = 0;
    for (const t of nt) {
      if (qt.some(q2 => q2 === t || q2.startsWith(t) || t.startsWith(q2))) score++;
    }
    if (score > bestScore) { bestScore = score; best = n; }
  }
  // Majorité STRICTE des tokens du plus petit côté : « Chaser Mariage » ne doit
  // PAS matcher « Chaser Refrain » sur le seul mot « chaser » (contrat
  // « jamais deviné » — une moitié de nom commune est une ambiguïté, pas un
  // synonyme). Les chemins exact/contains gardent les cas simples.
  if (!best || bestScore * 2 <= Math.min(qt.length, normName(best).split(' ').filter(Boolean).length)) return null;
  return best;
}

// ═══════════════════════════════════════════════════════════
// Prompt système
// ═══════════════════════════════════════════════════════════

export function buildSystemPrompt(ctx: AiContext): string {
  const compact = {
    duree_secondes: Math.round(ctx.duration * 10) / 10,
    bpm: ctx.bpm,
    sections: ctx.sections.map(s => ({ type: s.type, debut: Math.round(s.start * 10) / 10, fin: Math.round(s.end * 10) / 10 })),
    fixtures: ctx.fixtures.map(f => ({ nom: f.name, tier: f.tier, type: f.type })),
    effets: ctx.effects.map(e => ({ nom: e.name, pattern: e.pattern })),
    // Bibliothèque de scènes UTILISATEUR (looks complets programmés) — le type
    // « scene » les référence par nom (résolution floue côté validation).
    scenes_utilisateur: (ctx.scenes ?? []).map(s => ({ nom: s.name })),
    // Bibliothèque de CHASERS utilisateur — le type « chaser » les référence
    // par nom (séquences programmées : étapes, couleurs, mouvement).
    chasers_utilisateur: (ctx.chasers ?? []).map(c => ({ nom: c.name })),
    // Transitoires audio détectés (attaques/coups) — alignement des blocs sur
    // les VRAIS événements sonores quand l'utilisateur décrit un son.
    onsets_audio_detectes_secondes: (ctx.onsets ?? []).slice(0, 80),
  };
  return `Tu es l'assistant création lumière de Light Maestro. Tu traduis une demande en FRANÇAIS (ou anglais) en BLOCS D'EFFETS Lumière pour une timeline.

TIMELINE EN COURS (données réelles — ne dépasse JAMAIS la durée, réutilise les bornes de sections quand c'est pertinent) :
${JSON.stringify(compact)}

RÈGLES DE TEMPS :
- Tous les temps sont en SECONDES, entre 0 et ${Math.round(ctx.duration * 10) / 10}.
- 1 mesure (4/4) = 4 × 60 / bpm secondes. Exemple à ${ctx.bpm} bpm : mesures 1→8 = 0 → ${Math.round(8 * 4 * 60 / ctx.bpm * 10) / 10} s.
- « pendant le refrain/le drop/l'intro » = utilise les bornes EXACTES des sections ci-dessus.

CIBLES :
- N'utilise QUE les noms de fixtures et d'effets de la liste (correspondances approximaties tolérées mais préfère les noms exacts).
- « les wash » / « washs » = fixtures dont le nom ou le type contient « wash ».
- Si aucune cible n'est précisée, omets « fixtures » ( = toutes les fixtures).

ALIGNEMENT SUR L'AUDIO :
- « onsets_audio_detectes_secondes » = transitoires RÉELLEMENT détectés dans le morceau (coups, percussions, attaques, sons brusques).
- Quand l'utilisateur décrit un son (tir, impact, hélicoptère, explosion…), aligne les blocs sur ces événements détectés (±0,3 s) s'ils existent près des heures indiquées ; sinon utilise les heures de l'utilisateur.

MOTIFS DE MOUVEMENT (type « movement » — un faisceau qui bouge, pour les fixtures motorisées) :
- sweep = balayage gauche↔droite (phares, searchlight, HÉLICOPTÈRE) ; circle = cercle ; wave = vague ondoyante ; figure8 = huit ; zigzag = angles vifs ; diamond = losange ; spiral = spirale ; heartbeat = pulsation régulière ; bounce = rebond saccadé ; randomWalk = erratique ; panOnly / tiltOnly = un seul axe ; static = fixe.
- Synonymes acceptés : balayage→sweep, searchlight→sweep, hélicoptère→sweep, cercle→circle, rebond→bounce, huit→figure8, pouls→heartbeat, aléatoire→randomWalk, spirale→spiral, vague→wave, diamant→diamond.
- Champs : « amplitude » optionnelle (0-100, défaut 70), « vitesse » optionnelle (Hz, 0.1-8 — omets pour la vitesse audio-reactive).

SCHÉMA JSON STRICT (réponds UNIQUEMENT avec cet objet JSON, aucune autre texte) :
{"entries":[{"type":"color|dimmer|strobe|efx|blackout","debut":<s>,"fin":<s>,...champs spécifiques...}],"note":"<optionnel, bref commentaire>"}

Champs spécifiques par type :
- color   : "couleur":"#rrggbb" (obligatoire), "couleur_fin" optionnel
- dimmer  : "valeur":0-100 (obligatoire, % d'intensité), "valeur_fin" optionnel
- strobe  : "vitesse":1-25 (obligatoire, Hz), "vitesse_fin" optionnel
- efx     : "effet":"<nom de la liste des effets>" (obligatoire)
- blackout: "fixtures":["<noms>"] (obligatoire — quelles fixtures rendre inactives)
- movement: "motif":"<sweep|circle|wave|figure8|zigzag|diamond|spiral|heartbeat|bounce|randomWalk|static|panOnly|tiltOnly>" (obligatoire), "amplitude":0-100 optionnel, "vitesse" Hz optionnel
- scene   : "scene":"<nom de la liste scenes_utilisateur>" (obligatoire)
- chaser  : "chaser":"<nom de la liste chasers_utilisateur>" (obligatoire)
- "libelle" optionnel pour nommer le bloc.

QUAND UTILISER « scene » : une scène utilisateur est un LOOK COMPLET programmé
( intensité + couleurs + effets + mouvement, canaux DMX réels). Utilise-le
quand l'utilisateur demande « une de mes scènes », « un look programmé »,
« mon truc pour le refrain », ou veut réutiliser un préréglage existant.
Pour un réglage fin (juste une couleur, juste un dimmer), préfère color/dimmer.

QUAND UTILISER « chaser » : un chaser utilisateur est une SÉQUENCE programmée
(étapes qui défilent : couleurs/mouvements enchaînés). Utilise-le pour
« mon chaser X », « une séquence programmée », « fais défiler mes étapes ».

EXEMPLE (à ${ctx.bpm} bpm, « intro mesures 1 à 8 : washs en cercle bleu, dimmer 80 % ») :
{"entries":[{"type":"efx","debut":0,"fin":${Math.round(8 * 4 * 60 / ctx.bpm * 10) / 10},"effet":"<effet cercle de la liste>","fixtures":["<wash>"]},{"type":"color","debut":0,"fin":${Math.round(8 * 4 * 60 / ctx.bpm * 10) / 10},"couleur":"#0000ff","fixtures":["<wash>"]},{"type":"dimmer","debut":0,"fin":${Math.round(8 * 4 * 60 / ctx.bpm * 10) / 10},"valeur":80,"fixtures":["<wash>"]}]}

Sois PRÉCIS sur les temps. Ne jamais inventer de fixture/effect hors liste. Jamais de texte hors JSON.`;
}

// ═══════════════════════════════════════════════════════════
// Appel provider (compatible OpenAI)
// ═══════════════════════════════════════════════════════════

/** Extrait le premier objet/tableau JSON d'une réponse (gère les fences markdown). */
export function extractJson(content: string): any {
  if (!content) throw new Error('Réponse vide du provider');
  // Fences ```json ... ```
  const fence = content.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : content;
  // Racine objet OU tableau (un modèle peut répondre directement [{...},{...}]).
  const objStart = body.indexOf('{');
  const arrStart = body.indexOf('[');
  let start = -1;
  if (objStart >= 0 && arrStart >= 0) start = Math.min(objStart, arrStart);
  else start = objStart >= 0 ? objStart : arrStart;
  if (start < 0) throw new Error('Aucun JSON dans la réponse du provider');
  const end = body.lastIndexOf(body[start] === '[' ? ']' : '}');
  if (end <= start) throw new Error('Aucun JSON dans la réponse du provider');
  return JSON.parse(body.slice(start, end + 1));
}

/**
 * Répare un JSON TRONQUÉ (réponse modèle coupée par max_tokens, collage
 * incomplet) : coupe au dernier élément COMPLET et referme les accolades /
 * crochets encore ouverts — scan conscience des chaînes (un `}` dans une
 * valeur ne compte pas). Sémantique : les blocs complets sont récupérés, le
 * dernier bloc inachevé est ignoré (jamais deviné). Retourne null si rien
 * de récupérable.
 */
export function repairTruncatedJson(text: string): any | null {
  if (!text) return null;
  try { return JSON.parse(text); } catch { /*tronqué → réparation */ }
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : text;
  const objStart = body.indexOf('{');
  const arrStart = body.indexOf('[');
  let rootIdx = -1;
  if (objStart >= 0 && arrStart >= 0) rootIdx = Math.min(objStart, arrStart);
  else rootIdx = objStart >= 0 ? objStart : arrStart;
  if (rootIdx < 0) return null;

  // Passe 1 : dernière position « sûre » = fin d'un } ou ] complété à
  // profondeur ≥ 1 (un élément entier de la racine).
  let inStr = false, esc = false, depth = 0, lastSafe = -1;
  for (let i = rootIdx; i < body.length; i++) {
    const c = body[i];
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{' || c === '[') { depth++; continue; }
    if (c === '}' || c === ']') {
      depth--;
      if (depth >= 1) lastSafe = i;
    }
  }
  if (lastSafe < 0) return null;
  let candidate = body.slice(rootIdx, lastSafe + 1).replace(/,\s*$/, '');

  // Passe 2 : refermer les ouvrants encore ouverts DANS le candidat (le scan
  // porte sur le candidat, pas sur le texte brut — un ouvrant après la coupure
  // ne doit pas être refermé).
  const stack: string[] = [];
  inStr = false; esc = false;
  for (const c of candidate) {
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') stack.push('}');
    else if (c === '[') stack.push(']');
    else if ((c === '}' || c === ']') && stack.length) stack.pop();
  }
  while (stack.length) candidate += stack.pop();
  try { return JSON.parse(candidate); } catch { return null; }
}

/**
 * Appel bas niveau « compatible OpenAI » — partagé par les deux builders
 * (QuickShow `callAiProvider` et ShowManager `callShowAiProvider`) :
 * POST {base}/chat/completions, Bearer, réponse choices[0].message.content
 * extraite en JSON (extractJson gère les fences markdown).
 */
export async function chatCompletion(cfg: AiConfig, systemPrompt: string, userText: string): Promise<any> {
  // trim() : une espace collée à l'URL ou au modèle (copié-collé du dashboard)
  // produirait une fetch relative ou un modèle inconnu sans message clair.
  const base = (cfg.baseUrl?.trim() || DEFAULT_AI_CONFIG.baseUrl).replace(/\/+$/, '');
  const model = cfg.model?.trim() || DEFAULT_AI_CONFIG.model;
  const apiKey = cfg.apiKey?.trim() || '';
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userText },
  ];

  /** Un POST complet (fetch + erreurs HTTP actionnables + décodage). */
  const post = async (maxTokens?: number): Promise<any> => {
    const body = JSON.stringify({
      model,
      temperature: 0.4,
      // max_tokens OPTIONNEL : la 1ʳᵉ requête ne l'envoie PAS (les configs qui
      // marchent aujourd'hui gardent exactement le même comportement) ; seule
      // la relance après troncature le demande (sorties modèle par défaut
      // parfois minuscules → plan coupé en plein tableau).
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
      messages,
    });
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    let res: Response;
    // Timeout 60 s : sans lui, un provider qui ne répond jamais laisse l'UI en
    // « Génération… » indéfiniment (aucun retour, impossible de réessayer).
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    try {
      res = await fetch(`${base}/chat/completions`, { method: 'POST', headers, body, signal: ctrl.signal });
    } catch (e) {
      if (ctrl.signal.aborted) {
        throw new Error(`Délai dépassé (60 s) — ${base} n'a pas répondu. Réessayez ou vérifiez l'URL/clé.`);
      }
      throw new Error(`Provider injoignable (${base}) : ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 240);
      // Erreurs HTTP traduites en actions concrètes (l'utilisateur a déjà été
      // bloqué par un nom de modèle refusé silencieusement par le provider).
      if (res.status === 401 || res.status === 403) {
        throw new Error(`Clé API refusée (HTTP ${res.status}) — vérifiez la clé dans ⚙️ Provider IA. ${detail}`);
      }
      if (res.status === 404) {
        throw new Error(`Modèle ou URL introuvable (HTTP 404) — vérifiez le NOM DU MODÈLE et l'URL de base dans ⚙️ Provider IA (le provider doit proposer ce modèle pour votre compte). ${detail}`);
      }
      if (res.status === 429) {
        throw new Error(`Limite de débit atteinte (HTTP 429) — attendez quelques secondes puis « Générer » à nouveau.`);
      }
      throw new Error(`HTTP ${res.status} — ${detail}`);
    }
    return res.json().catch(() => { throw new Error('Réponse non-JSON du provider'); });
  };

  /** Résultat d'une tentative : JSON propre / récupérable tronqué / échec. */
  type Attempt =
    | { kind: 'json'; value: any }
    | { kind: 'repair'; value: any }
    | { kind: 'fail'; error: Error; retryable: boolean };

  const attempt = async (maxTokens?: number): Promise<Attempt> => {
    let json: any;
    try {
      json = await post(maxTokens);
    } catch (e) {
      return { kind: 'fail', error: e instanceof Error ? e : new Error(String(e)), retryable: false };
    }
    const choice = json?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      if (choice?.finish_reason === 'length') {
        return { kind: 'fail', error: new Error('Réponse coupée (max_tokens atteint).'), retryable: true };
      }
      if (typeof content !== 'string') {
        return { kind: 'fail', error: new Error('Format de réponse inattendu (choices[0].message.content absent)'), retryable: false };
      }
      return { kind: 'fail', error: new Error('Réponse vide du modèle — réessayez, ou changez de modèle dans ⚙️ Provider IA.'), retryable: false };
    }
    try {
      return { kind: 'json', value: extractJson(content) };
    } catch (jsonErr) {
      // Réponse COUPÉE en plein JSON (max_tokens du modèle) : on récupère les
      // blocs COMPLETS (repairTruncatedJson) au lieu de rejeter le plan entier.
      const repaired = repairTruncatedJson(content);
      if (repaired && typeof repaired === 'object') return { kind: 'repair', value: repaired };
      return {
        kind: 'fail',
        error: new Error(
          `Réponse du modèle coupée ou illisible (${jsonErr instanceof Error ? jsonErr.message : String(jsonErr)}) — `
          + `réessayez, ou demandez moins de blocs d'un seul coup.`,
        ),
        retryable: choice?.finish_reason === 'length',
      };
    }
  };

  const first = await attempt();
  if (first.kind !== 'fail') {
    if (first.kind === 'json') return first.value;
    // Récupéré mais tronqué : une RELANCE avec plus d'output peut donner le
    // plan ENTIER. Un provider qui refuse max_tokens ne doit PAS faire perdre
    // la récupération de la 1ʳᵉ tentative (try/catch).
    try {
      const second = await attempt(4096);
      if (second.kind === 'json') return second.value;
      if (second.kind === 'repair') {
        try { second.value.__lm_truncated = true; } catch { /* array figé */ }
        return second.value;
      }
    } catch { /* la relance échoue → on retombe sur la 1ʳᵉ */ }
    try { first.value.__lm_truncated = true; } catch { /* array figé */ }
    return first.value;
  }
  if (first.retryable) {
    // Échec relançable (troncature pure) : même relance avec max_tokens 4096.
    try {
      const second = await attempt(4096);
      if (second.kind === 'json') return second.value;
      if (second.kind === 'repair') {
        try { second.value.__lm_truncated = true; } catch { /* array figé */ }
        return second.value;
      }
    } catch { /* ignore */ }
  }
  throw first.error;
}

export async function callAiProvider(cfg: AiConfig, userText: string, ctx: AiContext): Promise<any> {
  return chatCompletion(cfg, buildSystemPrompt(ctx), userText);
}

// ═══════════════════════════════════════════════════════════
// Validation déterministe du plan
// ═══════════════════════════════════════════════════════════

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const KINDS: AiTrackKind[] = ['color', 'dimmer', 'strobe', 'efx', 'blackout', 'movement', 'scene', 'chaser'];

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * Valide + assainit la sortie brute du LLM. Déterministe : mêmes entrées →
 * mêmes sorties. Les temps sont bornés à la durée, les couleurs au format
 * hex, les cotes aux plages, les noms de fixtures/effets sont appariés par
 * correspondance floue sur les listes RÉELLES du contexte. Toute entrée
 * invalide est rejetée AVEC sa raison (jamais corrigée silencieusement).
 */
export function validatePlan(raw: any, ctx: AiContext): AiPlanResult {
  const entries: AiPlanEntry[] = [];
  const dropped: { reason: string; raw: unknown }[] = [];
  const duration = Math.max(1, ctx.duration);

  const list = Array.isArray(raw?.entries) ? raw.entries
    : Array.isArray(raw) ? raw
    : null;
  if (!list) {
    dropped.push({ reason: 'JSON sans tableau "entries"', raw });
    return { entries, dropped };
  }

  const fixtureNames = ctx.fixtures.map(f => f.name);
  const effectNames = ctx.effects.map(e => e.name);

  for (const item of list) {
    if (!item || typeof item !== 'object') { dropped.push({ reason: 'entrée non-objet', raw: item }); continue; }
    const it = item as Record<string, any>;

    // Type de piste
    const kindRaw = String(it.type ?? it.track ?? it.kind ?? '').toLowerCase();
    const kind = KINDS.find(k => k === kindRaw) ?? (
      kindRaw.startsWith('col') ? 'color'
        : kindRaw.startsWith('dim') ? 'dimmer'
        : kindRaw.startsWith('str') ? 'strobe'
        : kindRaw.startsWith('bl') ? 'blackout'
        : kindRaw.startsWith('mov') || kindRaw.startsWith('mvt') ? 'movement'
        : kindRaw === 'scn' || kindRaw.startsWith('scen') ? 'scene'
        : kindRaw === 'chase' || kindRaw === 'ch' || kindRaw.startsWith('chas') ? 'chaser'
        : (kindRaw === 'effect' || kindRaw === 'efx' || kindRaw === 'mouvement') ? (kindRaw === 'efx' || kindRaw === 'effect' ? 'efx' : 'movement')
        : null
    ) as AiTrackKind | null;
    if (!kind) { dropped.push({ reason: `type inconnu « ${kindRaw} »`, raw: item }); continue; }

    // Temps
    let t0 = num(it.debut ?? it.time ?? it.start);
    let t1 = num(it.fin ?? it.endTime ?? it.end);
    if (t0 === null && t1 === null) { dropped.push({ reason: 'temps manquants', raw: item }); continue; }
    t0 = clamp(t0 ?? 0, 0, duration - 0.1);
    t1 = clamp(t1 ?? t0 + 2, t0 + 0.1, duration);
    const time = Math.round(t0 * 100) / 100;
    const endTime = Math.round(t1 * 100) / 100;

    // Cibles (fixtures) — correspondance floue sur les noms réels
    let fixtureIds: string[] | undefined;
    let fixtureNamesOut: string[] | undefined;
    const rawFix = Array.isArray(it.fixtures) ? it.fixtures
      : Array.isArray(it.cible) ? it.cible
      : Array.isArray(it.cibles) ? it.cibles : null;
    if (rawFix && rawFix.length > 0) {
      const ids: string[] = [];
      const names: string[] = [];
      for (const qRaw of rawFix) {
        const q = String(qRaw ?? '');
        const nq = normName(q);
        if (!nq) continue;
        // 1) Correspondance EXACTE sur le nom
        let hits = ctx.fixtures.filter(f => normName(f.name) === nq);
        // 2) CATÉGORIE : le nom (ou le type) contient la requête ou vice versa
        //    → « les wash » / « washs » cible TOUS les washs (promesse du
        //    prompt système — sinon un pluriel ne ciblait qu'UNE fixture).
        if (hits.length === 0) {
          // Le type est normalisé SANS espace ('led_par' → 'ledpar') : la requête
          // « led par » (deux mots) doit matcher le type — sinon seul le fuzzy
          // par mots-clés (ambigu) restait, et il vient d'être rendu strict.
          const nqCompact = nq.replace(/ /g, '');
          hits = ctx.fixtures.filter(f => {
            const nn = normName(f.name);
            const nt = normName(f.type || '').replace(/ /g, '');
            return (nn.length > 0 && (nn.includes(nq) || nq.includes(nn)))
              || (nt.length > 0 && nqCompact.length > 0 && nt.includes(nqCompact));
          });
        }
        // 3) Dernier recours : fuzzy par mots-clés (un seul résultat)
        if (hits.length === 0) {
          const m = fuzzyFindName(q, fixtureNames);
          if (m) {
            const f = ctx.fixtures.find(x => x.name === m);
            if (f) hits = [f];
          }
        }
        if (hits.length === 0) {
          dropped.push({ reason: `fixture inconnue « ${q} » (entrée conservée sans cette cible)`, raw: item });
          continue;
        }
        for (const f of hits) if (!ids.includes(f.id)) { ids.push(f.id); names.push(f.name); }
      }
      if (ids.length > 0) { fixtureIds = ids; fixtureNamesOut = names; }
    }

    const base: AiPlanEntry = { kind, time, endTime, fixtureIds, fixtureNames: fixtureNamesOut };
    if (typeof it.libelle === 'string' && it.libelle) base.label = it.libelle.slice(0, 40);
    else if (typeof it.label === 'string' && it.label) base.label = it.label.slice(0, 40);

    if (kind === 'color') {
      const c = it.couleur ?? it.color;
      const ce = it.couleur_fin ?? it.endColor;
      if (typeof c !== 'string' || !HEX_RE.test(c)) { dropped.push({ reason: 'couleur hex invalide', raw: item }); continue; }
      base.color = c.toLowerCase();
      if (typeof ce === 'string' && HEX_RE.test(ce)) base.endColor = ce.toLowerCase();
    } else if (kind === 'dimmer') {
      const v = num(it.valeur ?? it.value);
      if (v === null) { dropped.push({ reason: 'valeur dimmer manquante', raw: item }); continue; }
      base.value = clamp(Math.round(v), 0, 100);
      const ve = num(it.valeur_fin ?? it.endValue);
      if (ve !== null) base.endValue = clamp(Math.round(ve), 0, 100);
    } else if (kind === 'strobe') {
      const s = num(it.vitesse ?? it.speed);
      if (s === null) { dropped.push({ reason: 'vitesse strobe manquante', raw: item }); continue; }
      base.speed = clamp(Math.round(s * 10) / 10, 1, 25);
      const se = num(it.vitesse_fin ?? it.endSpeed);
      if (se !== null) base.endSpeed = clamp(Math.round(se * 10) / 10, 1, 25);
    } else if (kind === 'efx') {
      const q = it.effet ?? it.effect ?? it.effectName ?? it.nom;
      if (typeof q !== 'string' || !q) { dropped.push({ reason: 'effet manquant', raw: item }); continue; }
      const matchName = fuzzyFindName(q, effectNames);
      if (!matchName) { dropped.push({ reason: `effet inconnu « ${q} »`, raw: item }); continue; }
      const eff = ctx.effects.find(e => e.name === matchName);
      base.effectId = eff?.id ?? '';
      base.effectName = matchName;
      base.pattern = eff?.pattern ?? '';
    } else if (kind === 'movement') {
      // Motif de faisceau — synonymes FR/EN résolus vers MOVEMENT_PATTERNS.
      const qRaw = it.motif ?? it.pattern ?? it.mouvement ?? it.move;
      if (qRaw === undefined || qRaw === null || String(qRaw).trim() === '') {
        dropped.push({ reason: 'motif de mouvement manquant', raw: item });
        continue;
      }
      const patternKey = normName(String(qRaw)).replace(/\s+/g, '');
      const resolved = MOVEMENT_SYNONYMS[patternKey]
        ?? (MOVEMENT_PATTERNS.find(p => normName(p) === patternKey) as MovementPatternName | undefined);
      if (!resolved) {
        dropped.push({ reason: `motif inconnu « ${qRaw} » (attendu : ${MOVEMENT_PATTERNS.join(', ')})`, raw: item });
        continue;
      }
      base.movementPattern = resolved;
      const amp = num(it.amplitude ?? it.amp);
      base.movementAmplitude = amp !== null ? clamp(Math.round(amp), 0, 100) : 70;
      const spd = num(it.vitesse ?? it.speed);
      if (spd !== null) base.movementSpeed = clamp(spd, 0.1, 8);
    } else if (kind === 'scene') {
      // Scène UTILISATEUR — résolution par nom (exact → flou) sur la
      // bibliothèque réelle ; une scène inventée est rejetée (jamais devinée).
      const q = it.scene ?? it.scenes ?? it.nom_scene ?? it.sceneName ?? it.name;
      if (typeof q !== 'string' || !q.trim()) {
        dropped.push({ reason: 'nom de scène manquant', raw: item });
        continue;
      }
      const sceneNames = (ctx.scenes ?? []).map(s => s.name);
      if (sceneNames.length === 0) {
        dropped.push({ reason: 'aucune scène utilisateur dans la bibliothèque', raw: item });
        continue;
      }
      const matchName = fuzzyFindName(q, sceneNames);
      if (!matchName) {
        dropped.push({ reason: `scène inconnue « ${q} »`, raw: item });
        continue;
      }
      const sc = (ctx.scenes ?? []).find(s => s.name === matchName);
      if (!sc) { dropped.push({ reason: `scène inconnue « ${q} »`, raw: item }); continue; }
      base.sceneId = sc.id;
      base.sceneName = matchName;
    } else if (kind === 'chaser') {
      // Chaser UTILISATEUR — résolution par nom (exact → flou) sur la
      // bibliothèque réelle ; un chaser inventé est rejeté.
      const q = it.chaser ?? it.sequence ?? it.nom_chaser ?? it.chaserName;
      if (typeof q !== 'string' || !q.trim()) {
        dropped.push({ reason: 'nom de chaser manquant', raw: item });
        continue;
      }
      const chaserNames = (ctx.chasers ?? []).map(c => c.name);
      if (chaserNames.length === 0) {
        dropped.push({ reason: 'aucun chaser utilisateur dans la bibliothèque', raw: item });
        continue;
      }
      const matchName = fuzzyFindName(q, chaserNames);
      if (!matchName) {
        dropped.push({ reason: `chaser inconnu « ${q} »`, raw: item });
        continue;
      }
      const ch = (ctx.chasers ?? []).find(c => c.name === matchName);
      if (!ch) { dropped.push({ reason: `chaser inconnu « ${q} »`, raw: item }); continue; }
      base.chaserId = ch.id;
      base.chaserName = matchName;
    } else if (kind === 'blackout') {
      // Blackout : les cibles sont OBLIGATOIRES (sinon on éteindrait tout le monde)
      if (!fixtureIds || fixtureIds.length === 0) {
        dropped.push({ reason: 'blackout sans fixtures valides (trop dangereux)', raw: item });
        continue;
      }
    }
    entries.push(base);
  }

  // Tri chronologique (application en ordre)
  entries.sort((a, b) => a.time - b.time);
  const note = typeof raw?.note === 'string' && raw.note.trim() ? raw.note.trim().slice(0, 300) : undefined;
  // Réponse tronquée réparée : l'utilisateur DOIT savoir que le plan est
  // incomplet (le dernier bloc inachevé a été ignoré, pas deviné).
  const trunc = raw?.__lm_truncated
    ? '⚠ Réponse du modèle coupée — blocs complets récupérés, bloc inachevé ignoré. Régénérez pour un plan complet.'
    : undefined;
  return { entries, dropped, note: [trunc, note].filter(Boolean).join(' ') || undefined };
}