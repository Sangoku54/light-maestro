/**
 * show-merge.ts — Fusion des données d'un show avec l'état LIVE de l'app.
 *
 * CONTEXTE (bug corrigé)
 * ──────────────────────
 * Charger un show (widget « Play Show », ou bouton « Load » du Show Manager)
 * remplaçait les UNIVERSES du projet par ceux du fichier `.lmshow`. Les
 * univers portent le ROUTAGE DE SORTIE (port série USB-DMX, Art-Net, sACN).
 *
 * Or `App.tsx` resynchronise le moteur DMX sur `showStore.universes` à
 * chaque changement (effet `useEffect([showUniverses])` → `syncUniverses`) :
 * le moteur killed l'univers existant puis rouvre celui du show
 * (`engine.addUniverse` : config différente → `stopOutput` + `startOutput`).
 *
 * Conséquence terrain : le show impose le port COM6 d'un autre poste (ou un
 * port inexistant) → la sortie DMX physique MEURT, alors que l'audio (Web
 * Audio, indépendant du DMX) continue de jouer → « le widget ne joue que
 * l'audio ».
 *
 * RÈGLE
 * ─────
 * Un show apporte son CONTENU (scènes, chasers, EFX, patch), jamais le
 * ROUTAGE de la machine qui le rejoue :
 *   - univers : on garde la config LIVE des univers existants (port, Art-Net,
 *     sACN) et on n'ajoute que les univers du show inconnus de l'app ;
 *   - patch : on fusionne (les fixtures du show remplacent les fixtures de
 *     même id, les autres sont conservées) → le patch live n'est jamais
 *     vidé par un show sans patch.
 */

export interface ShowUniverseLike {
  id: string;
}

export interface ShowFixtureLike {
  id: string;
}

/**
 * Fusionne les univers d'un show avec les univers live.
 * - univers déjà connu → on CONSERVE la config live (routage de la machine) ;
 * - univers inconnu → on l'ajoute tel quel (le show a besoin de cet univers).
 */
export function mergeShowUniverses<T extends ShowUniverseLike>(
  current: T[] | undefined | null,
  incoming: T[] | undefined | null,
): T[] {
  const cur = Array.isArray(current) ? current : [];
  const inc = Array.isArray(incoming) ? incoming : [];
  if (inc.length === 0) return cur;
  // Aucun univers en cours (projet vierge) → on prend ceux du show.
  if (cur.length === 0) return [...inc];
  const known = new Set(cur.map((u) => String(u.id)));
  const out = [...cur];
  for (const u of inc) {
    const id = String(u.id);
    if (known.has(id)) continue; // routage live prioritaire
    known.add(id);
    out.push(u);
  }
  return out;
}

/**
 * Fusionne le patch d'un show avec le patch live.
 * - fixture de même id → celle du show (adresse, mode, univers…) ;
 * - fixture absente du show → conservée (le rig live n'est jamais amputé) ;
 * - show sans patch → le patch live est conservé tel quel.
 */
export function mergeShowPatches<T extends ShowFixtureLike>(
  current: T[] | undefined | null,
  incoming: T[] | undefined | null,
): T[] {
  const cur = Array.isArray(current) ? current : [];
  const inc = Array.isArray(incoming) ? incoming : [];
  if (inc.length === 0) return cur;
  const byId = new Map<string, T>();
  for (const f of cur) byId.set(String(f.id), f);
  for (const f of inc) byId.set(String(f.id), f);
  return [...byId.values()];
}
