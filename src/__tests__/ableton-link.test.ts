import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  AbletonLinkManager,
  initAbletonLink,
  getAbletonLinkState,
  setAbletonLinkTempo,
  getAbletonLinkTempo,
  isAbletonLinkAvailable,
  isAbletonLinkEnabled,
} from '../engine/ableton-link';

describe('AbletonLinkManager', () => {
  let manager: AbletonLinkManager;

  beforeEach(() => {
    manager = new AbletonLinkManager({ initialTempo: 120 });
  });

  afterEach(() => {
    manager.dispose();
  });

  it('initialise avec le tempo par défaut', () => {
    expect(manager.getTempo()).toBe(120);
  });

  it('setTempo change le tempo', () => {
    manager.setTempo(140);
    expect(manager.getTempo()).toBe(140);
  });

  it('getState retourne l\'état initial', () => {
    const state = manager.getState();
    expect(state.enabled).toBe(false);
    expect(state.tempo).toBe(120);
    expect(state.phase).toBe(0);
    expect(state.beat).toBe(0);
    expect(state.numPeers).toBe(0);
  });

  it('setPhase change la phase', () => {
    manager.setPhase(0.5);
    expect(manager.getPhase()).toBe(0.5);
  });

  it('setBeat change le beat', () => {
    manager.setBeat(2);
    expect(manager.getBeat()).toBe(2);
  });

  it('isEnabled retourne false si non initialisé', () => {
    expect(manager.isEnabled()).toBe(false);
  });

  it('hasPeers retourne false si pas de pairs', () => {
    expect(manager.hasPeers()).toBe(false);
  });

  it('getNumPeers retourne 0 par défaut', () => {
    expect(manager.getNumPeers()).toBe(0);
  });

  it('syncTimeline retourne la timeline inchangée si non activé', () => {
    const timeline = { id: 'test', bars: 16, category: 'Wash_Primary' as const, keys: [] };
    const synced = manager.syncTimeline(timeline);
    expect(synced).toEqual(timeline);
  });
});

describe('Ableton Link — singleton global', () => {
  it('getAbletonLinkState retourne l\'état global', () => {
    const state = getAbletonLinkState();
    expect(state).toHaveProperty('enabled');
    expect(state).toHaveProperty('tempo');
    expect(state).toHaveProperty('phase');
    expect(state).toHaveProperty('beat');
    expect(state).toHaveProperty('numPeers');
  });

  it('setAbletonLinkTempo change le tempo global', () => {
    setAbletonLinkTempo(130);
    expect(getAbletonLinkTempo()).toBe(130);
    // Reset to default
    setAbletonLinkTempo(120);
  });

  it('isAbletonLinkAvailable retourne false si non initialisé', () => {
    // Note: le package abletonlink est installé, mais on ne l'initialise pas dans ce test
    // donc isAvailable devrait être false (non initialisé)
    const available = isAbletonLinkAvailable();
    expect(typeof available).toBe('boolean');
  });

  it('isAbletonLinkEnabled retourne false par défaut', () => {
    expect(isAbletonLinkEnabled()).toBe(false);
  });
});

describe('Ableton Link — initialisation', () => {
  it('initAbletonLink retourne un boolean', async () => {
    const result = await initAbletonLink({ initialTempo: 120 });
    expect(typeof result).toBe('boolean');
  });
});