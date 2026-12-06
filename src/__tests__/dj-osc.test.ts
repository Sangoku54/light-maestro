import { describe, expect, it } from 'vitest';
import { OscParseError, type OscArg } from '../../electron/osc/osc-parser';
import {
  DEFAULT_DJ_HOST,
  DEFAULT_DJ_LISTEN,
  DEFAULT_DJ_OSC_MAPPING,
  DEFAULT_DJ_PORT,
  createDjBridgeState,
  decodeDjOscPacket,
  mapDjOscMessage,
  reduceDjState,
  resolveDjConfig,
  selectDjMasterDeck,
} from '../../electron/dj/manager';

function oscString(value: string): Buffer {
  const body = Buffer.from(value, 'utf8');
  const terminated = Buffer.concat([body, Buffer.from([0])]);
  const padded = Buffer.alloc(Math.ceil(terminated.length / 4) * 4);
  terminated.copy(padded);
  return padded;
}

function oscMessage(address: string, args: OscArg[] = []): Buffer {
  const parts: Buffer[] = [oscString(address)];
  if (args.length > 0) {
    parts.push(oscString(`,${args.map((arg) => arg.type).join('')}`));
    for (const arg of args) {
      if (arg.type === 'i') {
        const value = Buffer.alloc(4);
        value.writeInt32BE(arg.value);
        parts.push(value);
      } else if (arg.type === 'f') {
        const value = Buffer.alloc(4);
        value.writeFloatBE(arg.value);
        parts.push(value);
      } else if (arg.type === 's') {
        parts.push(oscString(arg.value));
      }
      // T/F ne transportent aucun octet. Les blobs ne sont pas utiles ici.
    }
  }
  return Buffer.concat(parts);
}

function oscBundle(elements: Buffer[]): Buffer {
  const parts: Buffer[] = [Buffer.from('#bundle\0'), Buffer.alloc(8)];
  for (const element of elements) {
    const size = Buffer.alloc(4);
    size.writeInt32BE(element.length);
    parts.push(size, element);
  }
  return Buffer.concat(parts);
}

describe('VirtualDJ OSC — parsing et mapping par défaut', () => {
  it('décode le transport, le tempo, la phase et la position du deck', () => {
    const updates = decodeDjOscPacket(oscBundle([
      oscMessage('/deck/2/play', [{ type: 'T', value: true }]),
      oscMessage('/deck/2/bpm', [{ type: 'f', value: 127.5 }]),
      oscMessage('/deck/2/phase', [{ type: 'f', value: 0.25 }]),
      oscMessage('/deck/2/beat', [{ type: 'f', value: 42.5 }]),
    ]));

    expect(updates.map((update) => [update.deck, update.field])).toEqual([
      [2, 'play'], [2, 'bpm'], [2, 'phase'], [2, 'beatPosition'],
    ]);
    expect(updates[0].value).toBe(true);
    expect(updates[1].value).toBeCloseTo(127.5);
    expect(updates[2].value).toBeCloseTo(0.25);
    expect(updates[3].value).toBeCloseTo(42.5);
  });

  it('décode le temps, la durée, le titre UTF-8 et le trackId', () => {
    const updates = decodeDjOscPacket(oscBundle([
      oscMessage('/deck/1/time', [{ type: 'f', value: 31.25 }]),
      oscMessage('/deck/1/duration', [{ type: 'i', value: 212 }]),
      oscMessage('/deck/1/title', [{ type: 's', value: 'Côte à Côte — été' }]),
      oscMessage('/deck/1/track', [{ type: 's', value: 'track-abc' }]),
    ]));

    expect(updates).toEqual([
      { deck: 1, field: 'elapsed', value: 31.25 },
      { deck: 1, field: 'duration', value: 212 },
      { deck: 1, field: 'title', value: 'Côte à Côte — été' },
      { deck: 1, field: 'trackId', value: 'track-abc' },
    ]);
  });

  it('accepte /play sans argument comme activation et F comme arrêt', () => {
    expect(decodeDjOscPacket(oscMessage('/deck/1/play'))).toEqual([
      { deck: 1, field: 'play', value: true },
    ]);
    expect(decodeDjOscPacket(oscMessage('/deck/1/play', [{ type: 'F', value: false }]))).toEqual([
      { deck: 1, field: 'play', value: false },
    ]);
  });

  it('ignore les adresses inconnues, decks invalides et valeurs hors domaine', () => {
    expect(decodeDjOscPacket(oscMessage('/other/1/bpm', [{ type: 'f', value: 120 }]))).toEqual([]);
    expect(decodeDjOscPacket(oscMessage('/deck/0/bpm', [{ type: 'f', value: 120 }]))).toEqual([]);
    expect(decodeDjOscPacket(oscMessage('/deck/65/bpm', [{ type: 'f', value: 120 }]))).toEqual([]);
    expect(decodeDjOscPacket(oscMessage('/deck/1/bpm', [{ type: 'f', value: 0 }]))).toEqual([]);
    expect(decodeDjOscPacket(oscMessage('/deck/1/phase', [{ type: 'f', value: 1.2 }]))).toEqual([]);
    expect(decodeDjOscPacket(oscMessage('/deck/1/time', [{ type: 'f', value: -1 }]))).toEqual([]);
  });

  it('rejette un datagramme malformé sans retourner de mise à jour partielle', () => {
    expect(() => decodeDjOscPacket(Buffer.from([0x2f, 0]))).toThrow(OscParseError);
  });
});

describe('VirtualDJ OSC — mapping configurable', () => {
  it('accepte les patrons {deck} et <n>', () => {
    const config = resolveDjConfig({
      mapping: {
        bpm: '/virtualdj/{deck}/tempo',
        phase: '/vdj/<n>/beat-phase',
      },
    });
    expect(decodeDjOscPacket(
      oscMessage('/virtualdj/3/tempo', [{ type: 's', value: '128.25' }]),
      config.mapping,
    )).toEqual([{ deck: 3, field: 'bpm', value: 128.25 }]);
    expect(decodeDjOscPacket(
      oscMessage('/vdj/4/beat-phase', [{ type: 'f', value: 0.75 }]),
      config.mapping,
    )[0]).toMatchObject({ deck: 4, field: 'phase' });
  });

  it('refuse une route sans placeholder de deck', () => {
    expect(() => resolveDjConfig({ mapping: { bpm: '/master/bpm' } })).toThrow(/Mapping OSC/);
  });

  it('lit les overrides VDJ_OSC_* et retombe sur les défauts si absents', () => {
    const overridden = resolveDjConfig({}, {
      VDJ_OSC_HOST: '192.168.1.20',
      VDJ_OSC_PORT: '9100',
      VDJ_OSC_LISTEN: '9101',
    });
    expect(overridden).toMatchObject({ host: '192.168.1.20', port: 9100, listen: 9101 });
    expect(overridden.mapping).toEqual(DEFAULT_DJ_OSC_MAPPING);

    const defaults = resolveDjConfig({}, {});
    expect(defaults).toMatchObject({
      host: DEFAULT_DJ_HOST,
      port: DEFAULT_DJ_PORT,
      listen: DEFAULT_DJ_LISTEN,
    });
  });
});

describe('VirtualDJ OSC — transitions deck/master pures', () => {
  it('met à jour le master sélectionné sans mélanger les autres decks', () => {
    const initial = createDjBridgeState(resolveDjConfig({}, {}), 1);
    const deck2 = reduceDjState(initial, { deck: 2, field: 'bpm', value: 128 }, 100);
    expect(deck2.master.bpm).toBe(0);
    expect(deck2.decks[2].bpm).toBe(128);
    expect(initial.decks[2]).toBeUndefined();

    const selected = selectDjMasterDeck(deck2, 2);
    expect(selected.masterDeck).toBe(2);
    expect(selected.master.bpm).toBe(128);

    const playing = reduceDjState(selected, { deck: 2, field: 'play', value: true }, 101);
    expect(playing.master.playing).toBe(true);
    expect(playing.master.updatedAt).toBe(101);
    expect(playing.decks[1].playing).toBe(false);
    expect(selected.master.playing).toBe(false);
  });

  it('revient au deck précédent avec son propre morceau et sa propre position', () => {
    let state = createDjBridgeState(resolveDjConfig({}, {}), 1);
    state = reduceDjState(state, { deck: 1, field: 'title', value: 'Deck un' }, 1);
    state = reduceDjState(state, { deck: 1, field: 'beatPosition', value: 16.5 }, 2);
    state = reduceDjState(state, { deck: 2, field: 'title', value: 'Deck deux' }, 3);
    state = reduceDjState(state, { deck: 2, field: 'elapsed', value: 44 }, 4);
    state = selectDjMasterDeck(state, 2);
    expect(state.master).toMatchObject({ title: 'Deck deux', elapsed: 44, beatPosition: 0 });

    state = selectDjMasterDeck(state, 1);
    expect(state.master).toMatchObject({ title: 'Deck un', elapsed: 0, beatPosition: 16.5 });
    expect(state.decks[2].title).toBe('Deck deux');
  });

  it('crée un deck vide lors de sa première sélection et valide son numéro', () => {
    const state = createDjBridgeState(resolveDjConfig({}, {}), 1);
    const selected = selectDjMasterDeck(state, 4);
    expect(selected.masterDeck).toBe(4);
    expect(selected.master).toMatchObject({ deck: 4, playing: false, bpm: 0 });
    expect(() => selectDjMasterDeck(state, 0)).toThrow(/Deck DJ invalide/);
  });

  it('conserve trackId, durée et phase lors des transitions suivantes', () => {
    let state = createDjBridgeState(resolveDjConfig({}, {}), 1);
    state = reduceDjState(state, { deck: 1, field: 'trackId', value: 'abc' }, 1);
    state = reduceDjState(state, { deck: 1, field: 'duration', value: 180 }, 2);
    state = reduceDjState(state, { deck: 1, field: 'phase', value: 0.5 }, 3);
    state = reduceDjState(state, { deck: 1, field: 'play', value: true }, 4);
    expect(state.master).toMatchObject({ trackId: 'abc', duration: 180, phase: 0.5, playing: true });
  });
});
