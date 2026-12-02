/**
 * Lot 3 — synchronisation Ableton Link (rekordbox / Engine DJ / Serato).
 *
 * Couvre :
 *  1. le parsing du protocole du helper (lignes JSON) ;
 *  2. l'extrapolation de phase (l'échantillon arrive en retard : on avance la
 *     phase du temps écoulé, sinon le rig glisse sur le beat) ;
 *  3. l'AUTORITÉ de Link : sans pair sur le réseau, Link n'impose RIEN
 *     (le tempo manuel et la sync MIDI Clock doivent survivre) ;
 *  4. la bascule de source (Link > MIDI) quand un logiciel DJ est détecté ;
 *  5. le re-verrouillage des chasers quand le transport démarre.
 *
 * Tout est virtuel : aucun DMX réel (envois capturés), aucun logiciel DJ,
 * aucun helper lancé.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const sent: Array<{ channels: Record<number, number>; source: string }> = [];

vi.mock('../utils/dmx-helpers', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    sendChannelsToHardwareAndStore: vi.fn(
      async (channels: Record<number, number>, _fixtures: any, _universes: any, source: string) => {
        sent.push({ channels: { ...channels }, source });
      },
    ),
  };
});

import {
  useClockStore,
  resetMasterClock,
  masterClockTotalBeats,
  clockFromMidiClock,
  enableLink,
} from '../stores/clockStore';
import { useShowStore } from '../stores/showStore';
import { applyLinkState } from '../hooks/link-trigger';
import { parseLinkState } from '@electron/link/manager';
import { extrapolateLinkPhase, linkHasAuthority } from '../engine/link-sync';
import { midiPlayChaser, __chaserEngineState, midiRelockRunningChasers } from '../engine/midi-actions';

const closeTo = (a: number, b: number, eps = 0.02) => Math.abs(a - b) <= eps;

/** État Link type (ce que publie le helper). */
function linkState(over: Partial<{
  bpm: number;
  phase: number;
  beat: number;
  barPhase: number;
  playing: boolean;
  peers: number;
  timestamp: number;
}> = {}) {
  return {
    bpm: 128,
    phase: 0,
    beat: 0,
    barPhase: 0,
    playing: true,
    peers: 1,
    timestamp: Date.now(),
    ...over,
  };
}

beforeEach(() => {
  sent.length = 0;
  resetMasterClock();
  useClockStore.setState({
    bpm: 120,
    baseBpm: 120,
    source: 'manual',
    isPlaying: true,
    externalRunning: false,
    phase: 0,
    beat: 0,
    bar: 0,
    totalBeats: 0,
    linkEnabled: false,
    linkAvailable: false,
    linkActive: false,
    linkPeers: 0,
    tempoMultiplier: 1,
  });
  useShowStore.setState({
    scenes: [{ id: 'sc-1', name: 'Rouge', channels: { 1: 255 }, fadeIn: 0, fadeOut: 0, duration: 0 }],
    chasers: [
      {
        id: 'ch-1',
        name: 'Chaser',
        steps: [
          { sceneId: 'sc-1', fadeIn: 500, hold: 1000, fadeOut: 500 },
          { sceneId: 'sc-1', fadeIn: 500, hold: 1000, fadeOut: 500 },
        ],
        direction: 'forward',
      },
    ],
    patchedFixtures: [],
    universes: [],
  } as any);
});

// ─── 1. Protocole du helper ────────────────────────────────────────────────

describe('Helper Link — parsing du protocole', () => {
  it('parse une ligne JSON valide', () => {
    const st = parseLinkState(
      '{"bpm":128.0,"phase":0.25,"beat":42.75,"barPhase":0.5,"playing":true,"peers":2,"timestamp":1763900000000}',
    );
    expect(st).not.toBeNull();
    expect(st!.bpm).toBe(128);
    expect(st!.phase).toBe(0.25);
    expect(st!.beat).toBeCloseTo(42.75, 6);
    expect(st!.barPhase).toBeCloseTo(0.5, 6);
    expect(st!.playing).toBe(true);
    expect(st!.peers).toBe(2);
    expect(st!.timestamp).toBe(1763900000000);
  });

  it('rejette une ligne illisible ou incomplète', () => {
    expect(parseLinkState('pas du json')).toBeNull();
    expect(parseLinkState('{"phase":0.5}')).toBeNull(); // pas de bpm
    expect(parseLinkState('{"bpm":0,"phase":0.5}')).toBeNull(); // tempo nul
    expect(parseLinkState('{"bpm":128,"phase":"x"}')).toBeNull(); // phase invalide
  });
});

// ─── 2. Extrapolation de phase ──────────────────────────────────────────────

describe('Link — extrapolation de phase', () => {
  it('avance la phase du temps écoulé depuis l’échantillon', () => {
    // 120 BPM → 1 temps = 500 ms ; 250 ms = ½ temps.
    const p = extrapolateLinkPhase(
      { bpm: 120, phase: 0.25, playing: true, peers: 1, timestamp: 1000 },
      1250,
    );
    expect(p).toBeCloseTo(0.75, 6);
  });

  it('un temps entier laisse la phase dans la noire inchangée', () => {
    // La phase est la position DANS le temps : après 1 temps complet on
    // retrouve le même point (c'est la mesure entière qui doit être lue
    // séparément via beat/barPhase).
    const p = extrapolateLinkPhase(
      { bpm: 120, phase: 0.25, playing: true, peers: 1, timestamp: 1000 },
      1500,
    );
    expect(p).toBeCloseTo(0.25, 6);
  });

  it('avance proportionnellement au tempo', () => {
    // 128 BPM → 1 temps = 468,75 ms ; 234,375 ms = ½ temps.
    const p = extrapolateLinkPhase(
      { bpm: 128, phase: 0, playing: true, peers: 1, timestamp: 0 },
      234.375,
    );
    expect(p).toBeCloseTo(0.5, 6);
  });

  it('ne bouge pas quand le transport est arrêté', () => {
    const p = extrapolateLinkPhase(
      { bpm: 120, phase: 0.25, playing: false, peers: 1, timestamp: 1000 },
      1500,
    );
    expect(p).toBeCloseTo(0.25, 6);
  });

  it('ne recule jamais (échantillon daté dans le futur)', () => {
    const p = extrapolateLinkPhase(
      { bpm: 120, phase: 0.25, playing: true, peers: 1, timestamp: 2000 },
      1000,
    );
    expect(p).toBeCloseTo(0.25, 6);
  });
});

// ─── 3. Autorité de Link ────────────────────────────────────────────────────

describe('Link — autorité sur le tempo', () => {
  it('n’a pas d’autorité sans pair sur le réseau', () => {
    expect(linkHasAuthority(0)).toBe(false);
    expect(linkHasAuthority(1)).toBe(true);
  });

  it('sans pair : le tempo manuel ET la source MIDI survivent', () => {
    // Source MIDI active…
    clockFromMidiClock(100, true, 0);
    expect(useClockStore.getState().source).toBe('midi');
    expect(useClockStore.getState().bpm).toBe(100);

    // …on active Link…
    useClockStore.setState({ linkEnabled: true, linkAvailable: true });
    // …mais aucun logiciel DJ n'est détecté : RIEN ne doit changer.
    applyLinkState(linkState({ peers: 0, bpm: 128 }), Date.now());

    const s = useClockStore.getState();
    expect(s.source).toBe('midi');
    expect(s.bpm).toBe(100);
    expect(s.externalRunning).toBe(true);
    expect(s.linkActive).toBe(false);
    expect(s.linkPeers).toBe(0);
  });

  it('Link désactivé : l’état reçu est ignoré', () => {
    useClockStore.setState({ linkEnabled: false });
    applyLinkState(linkState({ bpm: 128, peers: 1 }), Date.now());
    const s = useClockStore.getState();
    expect(s.source).toBe('manual');
    expect(s.bpm).toBe(120);
    expect(s.linkActive).toBe(false);
  });
});

// ─── 4. Bascule de source ───────────────────────────────────────────────────

describe('Link — bascule de source', () => {
  it('un pair détecté : Link devient la source, tempo + phase appliqués', () => {
    useClockStore.setState({ linkEnabled: true, linkAvailable: true });
    applyLinkState(linkState({ bpm: 128, phase: 0.5, peers: 1, playing: true }), Date.now());

    const s = useClockStore.getState();
    expect(s.source).toBe('link');
    expect(s.baseBpm).toBe(128);
    expect(s.bpm).toBe(128);
    expect(s.externalRunning).toBe(true);
    expect(s.linkActive).toBe(true);
    expect(s.linkPeers).toBe(1);
    // La phase locale est recalee sur la phase du DJ.
    expect(closeTo(masterClockTotalBeats() % 1, 0.5)).toBe(true);
  });

  it('Link actif : le MIDI clock ne prend plus la main', () => {
    useClockStore.setState({ linkEnabled: true, linkAvailable: true });
    applyLinkState(linkState({ bpm: 128, peers: 1, playing: true }), Date.now());
    clockFromMidiClock(100, true, 0);
    expect(useClockStore.getState().bpm).toBe(128);
    expect(useClockStore.getState().source).toBe('link');
  });

  it('le pair disparaît : retour au manuel, le verrouillage est levé', () => {
    useClockStore.setState({ linkEnabled: true, linkAvailable: true });
    applyLinkState(linkState({ bpm: 128, peers: 1, playing: true }), Date.now());
    expect(useClockStore.getState().source).toBe('link');

    applyLinkState(linkState({ bpm: 128, peers: 0, playing: false }), Date.now());
    const s = useClockStore.getState();
    expect(s.source).toBe('manual');
    expect(s.externalRunning).toBe(false);
    expect(s.linkActive).toBe(false);
    expect(s.linkPeers).toBe(0);
  });

  it('le multiplicateur de tempo s’applique au tempo Link', () => {
    useClockStore.setState({ linkEnabled: true, linkAvailable: true, tempoMultiplier: 0.5 });
    applyLinkState(linkState({ bpm: 128, peers: 1, playing: true }), Date.now());
    expect(useClockStore.getState().baseBpm).toBe(128);
    expect(useClockStore.getState().bpm).toBe(64);
  });
});

// ─── 5. Régression : le bouton Link ne doit pas casser la sync MIDI ─────────

describe('Link — régression MIDI Clock', () => {
  it('sans backend, activer Link ne touche à rien', () => {
    clockFromMidiClock(100, true, 0);
    enableLink(true); // aucun window.lightMaestro.link en test (node)
    const s = useClockStore.getState();
    expect(s.source).toBe('midi');
    expect(s.bpm).toBe(100);
    expect(s.linkEnabled).toBe(false);
    expect(s.linkAvailable).toBe(false);
  });
});

// ─── 6. Chasers : re-verrouillage sur le transport Link ─────────────────────

describe('Link — chasers', () => {
  it('un chaser lancé avant Link passe sur le moteur verrouillé', () => {
    // Chaser en mode libre (aucune horloge externe).
    midiPlayChaser('ch-1');
    expect(__chaserEngineState().free).toContain('ch-1');

    // Un logiciel DJ se connecte et joue : le chaser doit se re-verrouiller.
    useClockStore.setState({ linkEnabled: true, linkAvailable: true });
    applyLinkState(linkState({ bpm: 128, peers: 1, playing: true }), Date.now());
    // applyLinkState ne re-verrouille pas (c'est le hook qui le fait à la
    // transition) → on vérifie l'état après l'appel du hook simulé.
    midiRelockRunningChasers();

    const state = __chaserEngineState();
    expect(state.locked).toContain('ch-1');
    expect(state.free).not.toContain('ch-1');
  });
});
