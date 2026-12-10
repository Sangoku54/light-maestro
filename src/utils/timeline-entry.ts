/** Ajoute un bloc sur une piste existante et conserve l'ordre temporel.
 * La liste source n'est pas mutée ; à instant égal, le nouveau bloc passe
 * après les blocs déjà présents (ordre d'insertion stable).
 */
export function appendTimedEntry<T extends { time: number }>(entries: readonly T[], entry: T): T[] {
  return [...entries, entry].sort((a, b) => a.time - b.time);
}

export interface EntryResizeHandles {
  left: number;
  right: number;
  inset: number;
}

/** Position unique des deux poignées, dessinées À L'INTÉRIEUR du bloc. */
export function entryResizeHandles(startX: number, endX: number): EntryResizeHandles {
  const width = Math.max(4, endX - startX);
  const inset = Math.min(5, width / 2);
  return { left: startX + inset, right: endX - inset, inset };
}

export type EntryDragMode = 'resize-left' | 'resize-right' | 'move' | null;

/** Hit-test aligné sur entryResizeHandles (bords ET diamants internes cliquables). */
export function entryDragModeAt(x: number, startX: number, endX: number, edge = 5): EntryDragMode {
  const handles = entryResizeHandles(startX, endX);
  const leftDistance = Math.abs(x - handles.left);
  const rightDistance = Math.abs(x - handles.right);
  const onLeft = leftDistance <= edge;
  const onRight = rightDistance <= edge;
  if (onLeft && onRight) {
    // Bloc très étroit : les poignées se rejoignent. Choisir la plus proche,
    // et la moitié du bloc quand elles sont exactement confondues — sinon le
    // bord droit devient impossible à saisir.
    if (handles.left === handles.right) {
      return x > (startX + endX) / 2 ? 'resize-right' : 'resize-left';
    }
    return leftDistance <= rightDistance ? 'resize-left' : 'resize-right';
  }
  if (onLeft) return 'resize-left';
  if (onRight) return 'resize-right';
  if (x > handles.left + edge && x < handles.right - edge) return 'move';
  return null;
}
