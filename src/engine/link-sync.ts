/**
 * Logique pure de la synchronisation Ableton Link (renderer).
 *
 * Séparée du hook et du store pour être TESTABLE sans navigateur (vitest
 * tourne sous node : pas de window, pas de requestAnimationFrame).
 *
 * ── Ce que Link apporte ────────────────────────────────────────────────────
 * Link transporte le tempo ET la phase du temps musical. Le helper (programme
 * GPL séparé) échantillonne la session Link ~50 fois/s et publie :
 *   { bpm, phase, beat, barPhase, playing, peers, timestamp }
 *
 * `phase` est la position dans la NOIRE (0..1). C'est cette valeur qui
 * verrouille le rig : sans elle, un chaser qui rejoue ses steps avec la bonne
 * durée dérive progressivement par rapport au logiciel DJ.
 */

/** État Link minimal dont la logique a besoin (compatible helper + preload). */
export interface LinkStateLike {
  /** Tempo de la session (BPM). */
  bpm: number;
  /** Phase dans la noire (0..1). */
  phase: number;
  /** Transport de la session (start/stop sync). */
  playing: boolean;
  /** Nombre de participants Link sur le réseau (0 = aucun logiciel DJ). */
  peers: number;
  /** Date.now() de l'échantillon (ms epoch). */
  timestamp: number;
}

/** Partie fractionnaire (0..1), y compris pour les valeurs négatives. */
export function frac(v: number): number {
  return v - Math.floor(v);
}

/**
 * Phase Link à l'instant `nowMs`, extrapolée depuis l'échantillon.
 *
 * L'échantillon arrive au renderer avec un léger retard (IPC + aller-retour
 * TCP) : sans extrapolation, la phase serait systématiquement en retard de
 * quelques millisecondes sur le DJ — soit jusqu'à 1/20 de temps à 120 BPM.
 * On avance donc la phase du temps écoulé entre l'échantillon et l'usage.
 *
 * ⚠️ La timeline Link avance même quand le transport est arrêté (c'est le
 * SDK qui le documente) : on n'extrapole donc que si le transport joue.
 */
export function extrapolateLinkPhase(st: LinkStateLike, nowMs: number): number {
  const phase = frac(st.phase);
  if (!st.playing) return phase;
  if (!Number.isFinite(st.bpm) || st.bpm <= 0) return phase;
  if (!Number.isFinite(st.timestamp)) return phase;
  const elapsedMs = Math.max(0, nowMs - st.timestamp);
  if (!Number.isFinite(elapsedMs)) return phase;
  const beatMs = 60000 / st.bpm;
  return frac(phase + elapsedMs / beatMs);
}

/**
 * Link a-t-il autorité sur le tempo ?
 *
 * Réponse : OUI seulement s'il y a au moins un AUTRE participant sur le
 * réseau (un logiciel DJ). Seul, le helper Link impose son tempo par défaut
 * (120 BPM) : prendre ce tempo comme référence écraserait le tempo choisi par
 * l'utilisateur et tuerait la sync MIDI Clock.
 */
export function linkHasAuthority(peers: number): boolean {
  return Number.isFinite(peers) && peers > 0;
}
