import { describe, it, expect } from 'vitest';
import { audioPresetAvailable, filterAvailableAudioPresets } from '../utils/audio-resource-filter';

describe('audio-resource-filter — ne liste que les pistes dont l\'audio existe', () => {
  it('conserve un preset avec base64 embarqué (aucun IPC nécessaire)', async () => {
    expect(await audioPresetAvailable({ name: 'a', audioFileBase64: 'AAA' }, { has: async () => { throw new Error('ne doit pas être appelé'); } })).toBe(true);
    expect(await audioPresetAvailable({ name: 'a', audioDataBase64: 'BBB' })).toBe(true);
  });

  it('conserve un preset dont le blob audioRef existe sur disque', async () => {
    const p = { name: 'Song A', audioRef: 'audio-abc' };
    expect(await audioPresetAvailable(p, { has: async (k) => k === 'audio-abc', registry: {} })).toBe(true);
  });

  it('EXCLUT un preset dont le blob audioRef est absent et sans secours registre (le cas obsolète)', async () => {
    const p = { name: 'Song B', audioRef: 'audio-missing' };
    expect(await audioPresetAvailable(p, { has: async () => false, registry: {} })).toBe(false);
  });

  it('conserve un preset sans blob mais présent dans le registre last-audio (nom du preset OU nom du fichier)', async () => {
    const registry = { 'Song C': { base64: 'AAA', fileName: 'c.mp3', ts: 'now' } };
    expect(await audioPresetAvailable({ name: 'Song C' }, { registry })).toBe(true);
    const regByFile = { 'd.mp3': { base64: 'BBB', fileName: 'd.mp3', ts: 'now' } };
    expect(await audioPresetAvailable({ name: 'Preset D', audioFileName: 'd.mp3' }, { registry: regByFile })).toBe(true);
  });

  it('EXCLUT un preset sans aucun audio (ni base64, ni ref, ni registre)', async () => {
    expect(await audioPresetAvailable({ name: 'Analyse sans son', trackAnalysis: {} } as any, { registry: {} })).toBe(false);
    expect(await audioPresetAvailable(null)).toBe(false);
    expect(await audioPresetAvailable(undefined)).toBe(false);
  });

  it('un blob illisible (IPC en échec) retombe sur le registre au lieu de crasher', async () => {
    const p = { name: 'Song E', audioRef: 'audio-xyz' };
    expect(await audioPresetAvailable(p, {
      has: async () => { throw new Error('ipc down'); },
      registry: { 'Song E': { base64: 'CCC', fileName: 'e.mp3', ts: 'now' } },
    })).toBe(true);
  });

  it('filtre une liste mixte en conservant l\'ordre et les objets', async () => {
    const keepB64 = { id: '1', name: 'K1', audioFileBase64: 'AAA' };
    const keepRef = { id: '2', name: 'K2', audioRef: 'audio-2' };
    const keepReg = { id: '3', name: 'K3' };
    const dropNoBlob = { id: '4', name: 'D1', audioRef: 'audio-missing' };
    const dropNoAudio = { id: '5', name: 'D2' };
    const list = [keepB64, dropNoBlob, keepRef, dropNoAudio, keepReg];
    const out = await filterAvailableAudioPresets(list, {
      has: async (k) => k === 'audio-2',
      registry: { K3: { base64: 'DDD', fileName: 'k3.mp3', ts: 'now' } },
    });
    expect(out.map((p) => p.id)).toEqual(['1', '2', '3']);
    expect(out[0]).toBe(keepB64);
    expect(out[1]).toBe(keepRef);
    expect(out[2]).toBe(keepReg);
  });

  it('liste vide / absente → liste vide (le bouton ne doit rien lister)', async () => {
    expect(await filterAvailableAudioPresets([], { registry: {} })).toEqual([]);
    expect(await filterAvailableAudioPresets(null, { registry: {} })).toEqual([]);
    expect(await filterAvailableAudioPresets(undefined, { registry: {} })).toEqual([]);
  });

  it('sans IPC storage (mode web) : un preset ref-only sans registre est exclu, pas de crash', async () => {
    const oldWindow = (globalThis as any).window;
    (globalThis as any).window = {}; // pas d'API Electron
    try {
      expect(await audioPresetAvailable({ name: 'nope', audioRef: 'audio-x' }, { registry: {} })).toBe(false);
    } finally {
      if (oldWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = oldWindow;
    }
  });
});
