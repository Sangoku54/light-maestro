import { describe, expect, it } from 'vitest';
import { appendTimedEntry, entryDragModeAt, entryResizeHandles } from '../utils/timeline-entry';

describe('ajout de plusieurs blocs sur une même piste', () => {
  it('conserve toutes les ressources et les trie par temps sans muter la piste source', () => {
    const existing = [
      { id: 'scene-b', sceneId: 'blue', time: 20, endTime: 30 },
      { id: 'scene-c', sceneId: 'green', time: 40, endTime: 50 },
    ];
    const added = { id: 'scene-a', sceneId: 'red', time: 5, endTime: 15 };
    const result = appendTimedEntry(existing, added);

    expect(result.map(e => e.sceneId)).toEqual(['red', 'blue', 'green']);
    expect(result.map(e => e.time)).toEqual([5, 20, 40]);
    expect(existing.map(e => e.sceneId)).toEqual(['blue', 'green']);
    expect(result).not.toBe(existing);
  });

  it('garde un ordre stable pour deux blocs commençant au même instant', () => {
    const first = { id: 'first', time: 10, endTime: 20 };
    const second = { id: 'second', time: 10, endTime: 20 };

    expect(appendTimedEntry([first], second).map(e => e.id)).toEqual(['first', 'second']);
  });

  it('cliquer au centre des diamants internes redimensionne au lieu de déplacer', () => {
    expect(entryResizeHandles(0, 100)).toEqual({ left: 5, right: 95, inset: 5 });
    expect(entryDragModeAt(5, 0, 100)).toBe('resize-left');
    expect(entryDragModeAt(6, 0, 100)).toBe('resize-left');
    expect(entryDragModeAt(95, 0, 100)).toBe('resize-right');
    expect(entryDragModeAt(94, 0, 100)).toBe('resize-right');
    expect(entryDragModeAt(50, 0, 100)).toBe('move');
    expect(entryDragModeAt(0, 0, 100)).toBe('resize-left');
  });

  it('les deux poignées restent saisissables sur un bloc très étroit', () => {
    expect(entryResizeHandles(0, 4)).toEqual({ left: 2, right: 2, inset: 2 });
    expect(entryDragModeAt(2, 0, 4)).toBe('resize-left');
    expect(entryDragModeAt(3, 0, 4)).toBe('resize-right');
  });
});
