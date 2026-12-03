import { describe, expect, it } from 'vitest';
import { mergeSavedSongPresets, savedEntryToSongPreset, upsertNamedPreset } from '../utils/named-presets';

describe('sauvegarde des presets par nom', () => {
  it('remplace toutes les anciennes versions au lieu de créer un doublon', () => {
    const old = { name: 'Yolo', timestamp: 'old', data: { sceneTracks: [] } };
    const duplicate = { name: 'Yolo', timestamp: 'older', data: { sceneTracks: [] } };
    const other = { name: 'Autre', timestamp: 'other', data: {} };
    const current = {
      name: 'Yolo', timestamp: 'new',
      data: { sceneTracks: [{ id: 'track-1' }], audioDataBase64: 'QUJD' },
    };

    const result = upsertNamedPreset([old, other, duplicate], current);

    expect(result.filter(p => p.name === 'Yolo')).toHaveLength(1);
    expect(result).toHaveLength(2);
    expect(result.find(p => p.name === 'Yolo')).toBe(current);
    const savedYolo = result.find(p => p.name === 'Yolo') as any;
    expect(savedYolo?.data.sceneTracks).toHaveLength(1);
    expect(savedYolo?.data.audioDataBase64).toBe('QUJD');
    expect(result.find(p => p.name === 'Autre')).toBe(other);
  });

  it('ajoute un nouveau nom sans toucher aux presets existants', () => {
    const existing = [{ name: 'Yolo', timestamp: 'old', data: {} }];
    const next = { name: 'Nouveau', timestamp: 'new', data: {} };

    expect(upsertNamedPreset(existing, next)).toHaveLength(2);
    expect(existing).toHaveLength(1);
  });
});
