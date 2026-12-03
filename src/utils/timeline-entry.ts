/** Ajoute un bloc sur une piste existante et conserve l'ordre temporel.
 * La liste source n'est pas mutée ; à instant égal, le nouveau bloc passe
 * après les blocs déjà présents (ordre d'insertion stable).
 */
export function appendTimedEntry<T extends { time: number }>(entries: readonly T[], entry: T): T[] {
  return [...entries, entry].sort((a, b) => a.time - b.time);
}
