import { describe, it, expect } from 'vitest';
import { mergeShowUniverses, mergeShowPatches } from '../utils/show-merge';
import { buildShowFilePayload } from '../utils/show-file';
import { lastAudioInvalidate } from '../utils/last-audio';

/**
 * Régression : charger un show ne doit PAS remplacer le ROUTAGE de sortie
 * (port USB-DMX / Art-Net / sACN) de la machine qui le rejoue.
 *
 * Symptôme terrain : le widget « Play Show » n'affichait que l'audio — le
 * fichier `.lmshow` imposait son port (COM6 d'un autre poste), le moteur
 * DMX resynchronisait dessus, la sortie physique mourait, l'audio (Web
 * Audio) continuait.
 */
describe('mergeShowUniverses — le show n’hijacke pas le port de sortie', () => {
  it('conserve le port live pour un univers déjà connu', () => {
    const live = [{ id: 'universe-1', type: 'usb-dmx', serialPort: 'COM3' }];
    const show = [{ id: 'universe-1', type: 'usb-dmx', serialPort: 'COM6' }];
    const merged = mergeShowUniverses(live, show);
    expect(merged).toHaveLength(1);
    expect(merged[0].serialPort).toBe('COM3');
  });

  it('ajoute les univers du show inconnus de l’app', () => {
    const live = [{ id: 'universe-1', serialPort: 'COM3' }];
    const show = [{ id: 'universe-1', serialPort: 'COM6' }, { id: 'universe-2', serialPort: 'COM7' }];
    const merged = mergeShowUniverses(live, show);
    expect(merged.map((u) => u.id)).toEqual(['universe-1', 'universe-2']);
    expect(merged[0].serialPort).toBe('COM3');
    expect(merged[1].serialPort).toBe('COM7');
  });

  it('projet vierge → les univers du show sont pris', () => {
    const show = [{ id: 'universe-1', serialPort: 'COM6' }];
    expect(mergeShowUniverses([], show)).toEqual(show);
    expect(mergeShowUniverses(undefined, show)).toEqual(show);
  });

  it('show sans univers → les univers live sont intacts', () => {
    const live = [{ id: 'universe-1', serialPort: 'COM3' }];
    expect(mergeShowUniverses(live, undefined)).toEqual(live);
    expect(mergeShowUniverses(live, [])).toEqual(live);
  });
});

describe('mergeShowPatches — le show n’ampute jamais le rig live', () => {
  it('les fixtures du show remplacent les fixtures de même id', () => {
    const live = [{ id: 'fx-1', startAddress: 1 }, { id: 'fx-2', startAddress: 20 }];
    const show = [{ id: 'fx-1', startAddress: 5 }];
    const merged = mergeShowPatches(live, show);
    expect(merged).toHaveLength(2);
    expect(merged.find((f) => f.id === 'fx-1')!.startAddress).toBe(5);
    expect(merged.find((f) => f.id === 'fx-2')!.startAddress).toBe(20);
  });

  it('un show sans patch ne vide pas le patch live', () => {
    const live = [{ id: 'fx-1', startAddress: 1 }];
    expect(mergeShowPatches(live, undefined)).toEqual(live);
    expect(mergeShowPatches(live, [])).toEqual(live);
  });
});

describe('buildShowFilePayload — le .lmshow embarque son audio', () => {
  it('résout un audioRef en base64 dans le fichier', async () => {
    const show = {
      id: 'show-1',
      name: 'Test',
      duration: 1000,
      tracks: [{
        id: 't1', name: 'Audio', type: 'audio', muted: false,
        items: [{ id: 'i1', startTime: 0, duration: 1000, resourceId: 'local-1', fadeIn: 0, fadeOut: 0, name: 'a.mp3', audioRef: 'audio-abc' }],
      }],
    };
    // Blob présent dans le userData → le .lmshow doit l'embarquer.
    (globalThis as any).window = {
      lightMaestro: {
        storage: {
          get: async (key: string) => (key === 'audio-abc' ? { audioFileBase64: 'AAAABBBB' } : null),
        },
      },
    };
    const payload = await buildShowFilePayload({ show, scenes: [], chasers: [] } as any);
    const item = payload.tracks[0].items[0];
    expect(item.audioFileBase64).toBe('AAAABBBB');
    expect(item.audioRef).toBeUndefined();

    // Blob ABSENT → on conserve la référence (le fichier reste jouable
    // sur la machine qui a le blob), on n'invente pas d'audio.
    (globalThis as any).window.lightMaestro.storage.get = async () => null;
    const payload2 = await buildShowFilePayload({ show, scenes: [], chasers: [] } as any);
    expect(payload2.tracks[0].items[0].audioRef).toBe('audio-abc');
    delete (globalThis as any).window;
  });

  it('conserve un audio déjà en base64 et ajoute le contenu du show', async () => {
    const show = {
      id: 'show-2',
      name: 'Test 2',
      duration: 2000,
      tracks: [{
        id: 't1', name: 'Audio', type: 'audio', muted: false,
        items: [{ id: 'i1', startTime: 0, duration: 1000, resourceId: 'x', fadeIn: 0, fadeOut: 0, name: 'b.wav', audioFileBase64: 'ZZZZ' }],
      }],
    };
    const payload = await buildShowFilePayload({
      show,
      scenes: [{ id: 'sc-1' }],
      chasers: [{ id: 'ch-1' }],
      effects: [{ id: 'ef-1' }],
      patchedFixtures: [{ id: 'fx-1' }],
      universes: [{ id: 'universe-1' }],
    } as any);
    expect(payload.tracks[0].items[0].audioFileBase64).toBe('ZZZZ');
    expect(payload.format).toBe('lightmaestro/show');
    expect(payload.scenes).toHaveLength(1);
    expect(payload.chasers).toHaveLength(1);
    expect(payload.effects).toHaveLength(1);
    expect(payload.patchedFixtures).toHaveLength(1);
    expect(payload.universes).toHaveLength(1);
  });

  it('retrouve un audio via last-audio et refuse un export incomplet en mode strict', async () => {
    const show = {
      id: 'show-audio-fallback',
      name: 'Show audio',
      duration: 30000,
      tracks: [{
        id: 'ta', name: 'Audio', type: 'audio', muted: false,
        items: [{ id: 'ia', startTime: 0, duration: 30000, resourceId: 'preset-a', fadeIn: 0, fadeOut: 0, name: 'Song A' }],
      }],
    };
    (globalThis as any).window = {
      lightMaestro: {
        lastAudio: {
          load: async () => ({ 'Song A': { base64: 'LASTAUDIO', fileName: 'a.mp3', ts: 'now' } }),
        },
      },
    };
    const payload = await buildShowFilePayload({ show, strictAudio: true } as any);
    expect(payload.tracks[0].items[0].audioFileBase64).toBe('LASTAUDIO');

    (globalThis as any).window.lightMaestro.lastAudio.load = async () => ({});
    lastAudioInvalidate(); // la mémo de session garde l'état précédent sinon
    await expect(buildShowFilePayload({ show, strictAudio: true } as any))
      .rejects.toThrow('Export annulé : audio introuvable');
    delete (globalThis as any).window;
  });

  it('contrôle aussi l’audio historique au niveau du show', async () => {
    const show = {
      id: 'show-global-audio', name: 'Show global', duration: 1000,
      audioFileName: 'global.mp3', audioRef: 'audio-global-manquant', tracks: [],
    };
    (globalThis as any).window = {
      lightMaestro: {
        storage: { get: async () => null },
        lastAudio: { load: async () => ({}) },
      },
    };
    await expect(buildShowFilePayload({ show, strictAudio: true } as any))
      .rejects.toThrow('audio du show');

    const nonStrict = await buildShowFilePayload({ show } as any);
    expect(nonStrict.audioRef).toBe('audio-global-manquant');

    (globalThis as any).window.lightMaestro.lastAudio.load = async () => ({
      'Show global': { base64: 'SHOWAUDIO', fileName: 'global.mp3', ts: 'now' },
    });
    lastAudioInvalidate(); // re-mock IPC : la mémo doit relire le nouvel état
    const resolved = await buildShowFilePayload({ show, strictAudio: true } as any);
    expect(resolved.audioFileBase64).toBe('SHOWAUDIO');
    expect(resolved.audioRef).toBeUndefined();
    delete (globalThis as any).window;
  });

  it('résout les presets par resourceId et conserve l’audio valide de l’item', async () => {
    const preset = {
      id: 'p1', name: 'Mon preset', audioFileName: 'chanson.mp3', audioRef: 'audio-abc',
    };
    const show = {
      id: 'show-resource-id', name: 'Show', duration: 1000,
      tracks: [{
        id: 'ta', name: 'Audio', type: 'audio', muted: false,
        items: [{ id: 'i1', startTime: 0, duration: 1000, resourceId: 'p1', fadeIn: 0, fadeOut: 0, name: 'chanson.mp3' }],
      }],
    };
    (globalThis as any).window = {
      lightMaestro: {
        storage: { get: async (key: string) => key === 'audio-abc' ? { audioFileBase64: 'REFABC' } : null },
        lastAudio: { load: async () => ({}) },
      },
    };
    const payload = await buildShowFilePayload({ show, songPresets: [preset], strictAudio: true } as any);
    expect(payload.tracks[0].items[0].audioFileBase64).toBe('REFABC');

    const withOwnAudio = {
      ...show,
      tracks: [{
        ...show.tracks[0],
        items: [{ ...show.tracks[0].items[0], audioFileBase64: 'ITEMWINS' }],
      }],
    };
    const ownPayload = await buildShowFilePayload({ show: withOwnAudio, songPresets: [preset], strictAudio: true } as any);
    expect(ownPayload.tracks[0].items[0].audioFileBase64).toBe('ITEMWINS');

    const presetWithoutRef = { id: 'p2', name: 'Preset B', audioFileName: 'b.wav' };
    const showB = {
      ...show,
      tracks: [{
        ...show.tracks[0],
        items: [{ ...show.tracks[0].items[0], resourceId: 'p2', name: 'b.wav' }],
      }],
    };
    (globalThis as any).window.lightMaestro.storage.get = async () => null;
    (globalThis as any).window.lightMaestro.lastAudio.load = async () => ({
      'Preset B': { base64: 'LASTB', fileName: 'b.wav', ts: 'now' },
    });
    lastAudioInvalidate(); // re-mock IPC : la mémo doit relire le nouvel état
    const payloadB = await buildShowFilePayload({ show: showB, songPresets: [presetWithoutRef], strictAudio: true } as any);
    expect(payloadB.tracks[0].items[0].audioFileBase64).toBe('LASTB');
    delete (globalThis as any).window;
  });
});
