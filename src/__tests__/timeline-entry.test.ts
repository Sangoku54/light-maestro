import { describe, expect, it } from 'vitest';
import { appendTimedEntry } from '../utils/timeline-entry';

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
});
