/**
 * Widget « Play Show » (loadShow) — test d'intégration de l'activation.
 *
 * Régression du bug « le widget ne rejoue que l'audio » :
 *   1. le chargement d'un show NE DOIT PAS remplacer les univers live
 *      (port USB-DMX / Art-Net / sACN) — sinon le moteur DMX resynchronise
 *      sur un port inexistant et la sortie physique meurt (l'audio, Web
 *      Audio, continue de jouer) ;
 *   2. le show DOIT être joué avec ses pistes (scènes / chasers / EFX).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { vcPlaybackActivate, vcPlaybackReset } from '../engine/vc-playback-runtime';
import { usePerformStore } from '../stores/performStore';
import { useShowStore } from '../stores/showStore';

const showFile = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../LM/strobe.lmshow'), 'utf8'),
);

const liveUniverse = {
  id: 'universe-1', name: 'Universe 1', type: 'usb-dmx', channels: 512,
  serialPort: 'COM3', artnetIP: '', artnetSubnet: 0, artnetUniverse: 0,
  sacnUniverse: 1, sacnPriority: 100,
};

let win: any;

async function waitForShowPlayback(): Promise<void> {
  // L'activation importe dynamiquement les fixtures et les utilitaires. Une
  // attente fixe de 50 ms est flaky sur une machine chargée : attendre le
  // résultat réel, avec une borne anti-blocage.
  for (let i = 0; i < 200; i++) {
    if (win.__lm_perfPlayActive && win.__lm_perfPlayShow) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Le show n’a pas démarré dans le délai de 2 s');
}

beforeEach(() => {
  win = {
    __lm_perfPlayActive: undefined,
    __lm_perfStopPlayback: undefined,
    dispatchEvent: () => true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    lightMaestro: { storage: { get: async () => null } },
  };
  (globalThis as any).window = win;

  useShowStore.setState({
    universes: [liveUniverse] as any,
    patchedFixtures: [] as any,
    scenes: [] as any,
    chasers: [] as any,
    effects: [] as any,
    shows: [] as any,
  } as any);
  usePerformStore.setState({
    vcWidgets: [{
      id: 'w-show', type: 'button', x: 0, y: 0, width: 100, height: 48,
      pageIndex: 0,
      config: {
        actionType: 'loadShow',
        showName: showFile.name,
        showId: showFile.id,
        showData: showFile,
      },
    }] as any,
  } as any);
  vcPlaybackReset();
});

afterEach(() => {
  vcPlaybackReset();
  delete (globalThis as any).window;
});

describe('widget loadShow', () => {
  it('conserve le port de sortie live et joue les pistes du show', async () => {
    vcPlaybackActivate('w-show');
    // L'activation est asynchrone (imports dynamiques) → attendre le résultat.
    await waitForShowPlayback();

    const st = useShowStore.getState();
    // 1. Le port live n'est PAS hijacké par le show.
    expect(st.universes).toHaveLength(1);
    expect(st.universes[0].serialPort).toBe('COM3');

    // 2. Le contenu du show est restauré (scènes, chasers, patch).
    expect(st.scenes.length).toBe(showFile.scenes.length);
    expect(st.chasers.length).toBe(showFile.chasers.length);
    expect(st.patchedFixtures.length).toBe(showFile.patchedFixtures.length);

    // 3. La lecture est demandée avec les pistes du show.
    expect(win.__lm_perfPlayActive).toBe(true);
    expect(win.__lm_perfPlayShow).toBeTruthy();
    expect(win.__lm_perfPlayShow.tracks.length).toBe(showFile.tracks.length);
    expect(win.__lm_perfPlayShow.tracks[0].type).toBe('scene');
  });

  it('retombe sur le show du store quand showData a été strippé (projet sauvegardé)', async () => {
    // Cas réel : à la sauvegarde du projet, `showData` est retiré de la
    // config du widget (gros binaire) ; seuls showId/showName subsistent.
    const storeShow = {
      id: showFile.id,
      name: showFile.name,
      duration: showFile.duration,
      tracks: showFile.tracks,
    };
    useShowStore.setState({ shows: [storeShow] as any } as any);
    usePerformStore.setState({
      vcWidgets: [{
        id: 'w-show', type: 'button', x: 0, y: 0, width: 100, height: 48,
        pageIndex: 0,
        config: { actionType: 'loadShow', showName: showFile.name, showId: showFile.id },
      }] as any,
    } as any);

    vcPlaybackActivate('w-show');
    await waitForShowPlayback();

    expect(win.__lm_perfPlayShow).toBeTruthy();
    expect(win.__lm_perfPlayShow.tracks.length).toBe(showFile.tracks.length);
    // Le port live reste le sien.
    expect(useShowStore.getState().universes[0].serialPort).toBe('COM3');
  });
});
