import { describe, it, expect, vi } from 'vitest';
import { decodeAudioUrl, normalizeAudioUrl, pickAudioUrl } from '../utils/audio-cache';

describe('normalizeAudioUrl (lecture audio des presets)', () => {
  it('laisse les data URLs complets intacts (format actuel des .lmproj)', () => {
    expect(normalizeAudioUrl('data:audio/mpeg;base64,UklGRra2ZQ==')).toBe('data:audio/mpeg;base64,UklGRra2ZQ==');
    expect(normalizeAudioUrl('data:audio/wav;base64,UklGRhTSlg==')).toBe('data:audio/wav;base64,UklGRhTSlg==');
  });

  it('préfixe le base64 nu legacy (audioDataBase64 des vieux .lmpreset)', () => {
    expect(normalizeAudioUrl('UklGRra2ZQJXQVZFZm10IBAAAA')).toBe('data:audio/mpeg;base64,UklGRra2ZQJXQVZFZm10IBAAAA');
  });

  it('laisse les vraies URLs (http/blob/file) intactes', () => {
    expect(normalizeAudioUrl('https://cdn.example.com/song.mp3')).toBe('https://cdn.example.com/song.mp3');
    expect(normalizeAudioUrl('blob:file:///abc-123')).toBe('blob:file:///abc-123');
  });

  it('retourne null pour les valeurs manquantes', () => {
    expect(normalizeAudioUrl(undefined)).toBeNull();
    expect(normalizeAudioUrl(null)).toBeNull();
    expect(normalizeAudioUrl('')).toBeNull();
  });
});

describe('pickAudioUrl (audio robuste des presets — pas de perte de son)', () => {
  it('priorise l’audio du fichier/preset chargé', () => {
    const file = 'data:audio/mpeg;base64,UklGRa1bWgAA';
    const store = 'data:audio/mpeg;base64,RIFFxxxx';
    expect(pickAudioUrl(file, store)).toBe(file);
  });

  it('retombe sur l’audio en store quand le .lmpreset n’embarque pas l’audio (fichier vide)', () => {
    const store = 'data:audio/mpeg;base64,UklGRmToewNXQVZFZm10IBAAAA';
    expect(pickAudioUrl('', store)).toBe(store);
    expect(pickAudioUrl(undefined, store)).toBe(store);
    expect(pickAudioUrl(null, store)).toBe(store);
  });

  it('normalise l’audio en store quand il est en base64 nu', () => {
    const store = 'UklGRgAAAAJXQVZFZm10IBAAAA';
    expect(pickAudioUrl(undefined, store)).toBe(`data:audio/mpeg;base64,${store}`);
  });

  it('retourne null quand aucune source audio n’est disponible', () => {
    expect(pickAudioUrl(undefined, undefined)).toBeNull();
    expect(pickAudioUrl('', '')).toBeNull();
    expect(pickAudioUrl('', null)).toBeNull();
  });
});

describe('decodeAudioUrl — base64 brut et décodages en vol', () => {
  it('data: URL décodées EN PROCÈS (plus de fetch fragile sur les gros payloads)', async () => {
    const oldWindow = (globalThis as any).window;
    const oldFetch = globalThis.fetch;
    const fetched: string[] = [];
    const decodes: ArrayBuffer[] = [];
    globalThis.fetch = vi.fn(async (input: any) => {
      fetched.push(String(input));
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) } as any;
    });
    (globalThis as any).window = {
      AudioContext: class {
        async decodeAudioData(ab: ArrayBuffer) {
          decodes.push(ab);
          return { length: 1, numberOfChannels: 1, sampleRate: 44100 };
        }
      },
    };
    try {
      const raw = 'UklGRkFCQ0Q=';
      const [a, b] = await Promise.all([decodeAudioUrl(raw), decodeAudioUrl(raw)]);
      expect(a).toBe(b);
      // Aucun fetch pour les data: URL — le payload est atob'directement.
      expect(fetched).toHaveLength(0);
      // decodeAudioData a reçu les octets DÉCODÉS (RIFDFBCDE), pas la chaîne.
      expect(decodes).toHaveLength(1);
      expect(Array.from(new Uint8Array(decodes[0]))).toEqual([0x52, 0x49, 0x46, 0x46, 0x41, 0x42, 0x43, 0x44]);
      // La data URL équivalente partage le cache (même clé normalisée) :
      // aucun second décodage, aucun second fetch.
      await decodeAudioUrl(`data:audio/mpeg;base64,${raw}`);
      expect(decodes).toHaveLength(1);
      expect(fetched).toHaveLength(0);
      // Les vraies URLs passent toujours par fetch.
      await decodeAudioUrl('https://cdn.example.com/song.mp3');
      expect(fetched).toEqual(['https://cdn.example.com/song.mp3']);
      expect(decodes).toHaveLength(2);
    } finally {
      globalThis.fetch = oldFetch;
      if (oldWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = oldWindow;
    }
  });
});