import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyEmissionFade,
  applyFinalBlackout,
  clampFramePanTilt,
} from '../engine/dmx-frame-safety';
import { clampTiltZoneDmx } from '../engine/dmx-movement';
import type { FixtureChannelAnalysis } from '../engine/fixture-analyzer';
import { useAppStore } from '../stores/appStore';
import { dmxBridge } from '../utils/dmx-bridge';
import { fixtureAnalysisCacheKey } from '../hooks/dmx-playback';

const fa = {
  fixture: { id: 'fx', startAddress: 1, channelCount: 6, universeId: 'u1' },
  panOffsets: [0], tiltOffsets: [1], panFineOffsets: [null], tiltFineOffsets: [null],
  panMaxDeg: 540, tiltMaxDeg: 180,
} as unknown as FixtureChannelAnalysis;

const positions = {
  fx: { x: 0, y: 0, mountMode: 'ground', zeroPan: 0, zeroTilt: 0 },
};

describe('sécurité finale des frames', () => {
  it('clamp les overrides après écriture et conserve les visées exemptées', () => {
    const channels = { 1: 128, 2: 0, 3: 255 };
    clampFramePanTilt(channels, [fa], positions);
    expect(channels[2]).toBe(Math.round(clampTiltZoneDmx(0, 180, 'ground', 0, 0)));
    expect(channels[2]).toBeGreaterThan(0);

    const exempt = { 1: 128, 2: 0 };
    clampFramePanTilt(exempt, [fa], positions, new Set(['fx']));
    expect(exempt[2]).toBe(0);
  });

  it('PAN unifié (16/12) — le clamp final applique la MÊME zone hang et ground', () => {
    // Depuis la unification du modèle pan (fix gobos unilatéraux), hanging et
    // ground partagent la zone pan ±90° (zeroPan 0, panMax 540 → [85;170]). Le
    // clamp FINAL ne traite plus hang différemment : pan 40 → 85 pour les deux.
    const hangingPositions = { fx: { x: 0.5, y: 0.5, mountMode: 'hanging', zeroPan: 0 } };
    const groundPositions = { fx: { x: 0.5, y: 0.5, mountMode: 'ground', zeroPan: 0 } };
    const chH = { 1: 40, 2: 0 };
    clampFramePanTilt(chH, [fa], hangingPositions);
    const chG = { 1: 40, 2: 0 };
    clampFramePanTilt(chG, [fa], groundPositions);
    expect(chH[1], 'pan hanging 40 → zone unifiée (≥85), identique au ground').toBe(chG[1]);
    expect(chH[1], 'pan 40 hors zone [85;170] → remonté à 85').toBe(85);
    // Pan DÉJÀ dans la zone (écrit par le tick via clampPanUnified) → inchangé :
    // le clamp final ne ré-aplatit pas le balayage autoscript valide.
    const chOk = { 1: 128, 2: 0 };
    clampFramePanTilt(chOk, [fa], hangingPositions);
    expect(chOk[1], 'pan 128 (dans la zone) doit rester 128').toBe(128);
    // Pan au-delà de la zone → borné à 170.
    const chHi = { 1: 200, 2: 0 };
    clampFramePanTilt(chHi, [fa], hangingPositions);
    expect(chHi[1], 'pan 200 → borné à la borne haute 170').toBe(170);
  });

  it('le fade ne déplace pas pan/tilt et le blackout final couvre tout', () => {
    const channels = { 1: 128, 2: 130, 3: 200, 4: 100, 5: 80, 6: 60 };
    applyEmissionFade(channels, [fa], 0.5);
    expect(channels[1]).toBe(128);
    expect(channels[2]).toBe(130);
    expect(channels[3]).toBe(100);
    expect(channels[4]).toBe(50);

    applyFinalBlackout(channels, [fa], new Set(['fx']));
    for (let address = 1; address <= 6; address++) expect(channels[address]).toBe(0);
  });
});

describe('cache d’analyse du patch', () => {
  it('change après re-patch adresse ou univers', () => {
    const fixture = {
      id: 'fx', fixtureDefId: 'def', manufacturer: 'Test', model: 'M', fixtureType: 'moving_head',
      modeIndex: 0, modeName: 'm', universeId: 'u1', startAddress: 1,
      channelCount: 3, name: 'FX', tier: 'primary',
    } as any;
    const defs = new Map([['def', {
      id: 'def', manufacturer: 'Test', model: 'M',
      modes: [{ name: 'm', channels: [{ name: 'Dimmer', type: 'Intensity', offset: 0 }] }],
    }]]) as any;
    const universes = [{ id: 'u1' }, { id: 'u2' }] as any;
    const keyOf = (value: any) => fixtureAnalysisCacheKey(
      [value], defs, universes,
      [{ fixture: value, universeIndex: value.universeId === 'u2' ? 1 : 0 }] as any,
    );
    const initial = keyOf(fixture);
    expect(keyOf({ ...fixture, startAddress: 100 })).not.toBe(initial);
    expect(keyOf({ ...fixture, universeId: 'u2' })).not.toBe(initial);
    expect(keyOf(fixture)).toBe(initial);
  });
});

describe('DRY RUN global', () => {
  afterEach(() => {
    useAppStore.getState().setDmxDryRun(false);
    dmxBridge.setDryRun(false);
    dmxBridge.release('test-dry', 0);
    delete (globalThis as any).lightMaestro;
    delete (globalThis as any).window;
    vi.restoreAllMocks();
  });

  it('un widget ne peut pas réactiver le flush matériel', () => {
    const setChannels = vi.fn().mockResolvedValue(undefined);
    (globalThis as any).window = { lightMaestro: { dmx: { setChannels } } };
    dmxBridge.registerSource('test-dry', 'ltp', 50);
    useAppStore.getState().setDmxDryRun(true);
    dmxBridge.write('test-dry', 0, { 1: 255 });
    expect(setChannels).not.toHaveBeenCalled();

    useAppStore.getState().setDmxDryRun(false);
    dmxBridge.write('test-dry', 0, { 1: 254 });
    expect(setChannels).toHaveBeenCalledTimes(1);
  });
});
