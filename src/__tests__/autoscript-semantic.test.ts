import { describe, expect, it } from 'vitest';
import { generateAutoscript } from '../engine/autoscript-generator';
import { AutoloopPlaybackEngine } from '../engine/autoloop-engine';
import type {
  AutoloopFixture,
  AutoloopTimeline,
  PositionCue,
} from '../engine/autoloop-types';

function mover(id = 'm1', address = 1): AutoloopFixture {
  return {
    id,
    category: 'Spot',
    universe: 0,
    address,
    channelMap: { pan: 0, tilt: 1, red: 2, green: 3, blue: 4, dimmer: 5 },
  };
}

function movement(shape: PositionCue['shape'], radius = 60): PositionCue {
  return { id: shape, shape, speed: Math.PI / 2, phase: 0, radius };
}

function keyAt(timeline: AutoloopTimeline, channel: number, beat: number) {
  const key = timeline.keys.find((candidate) =>
    candidate.channel === String(channel) && Math.abs(candidate.beat - beat) < 1e-9,
  );
  expect(key, `missing DMX key channel=${channel} beat=${beat}`).toBeDefined();
  return key!;
}

function valuesAt(timeline: AutoloopTimeline, beat: number): Record<number, number> {
  let frame: Record<number, number> = {};
  const engine = new AutoloopPlaybackEngine({ send: (channels) => { frame = channels; } }, 120);
  engine.load(timeline);
  engine.trigger();
  engine.onBarBeat(0, 0);
  engine.onBarBeat(Math.floor(beat / 4), beat % 4);
  return frame;
}

describe('autoscript — sémantique du mouvement réel', () => {
  it('circle : pan et tilt suivent les vraies projections cos/sin avec le rayon demandé', () => {
    const timeline = generateAutoscript({
      targetBars: 1,
      fixtures: [mover()],
      category: 'Spot',
      positionCues: [movement('circle')],
      attributeCues: [],
    });

    expect(keyAt(timeline, 1, 0).value).toBe(188); // 128 + 60
    expect(keyAt(timeline, 2, 0).value).toBe(128);
    expect(keyAt(timeline, 1, 1).value).toBe(128);
    expect(keyAt(timeline, 2, 1).value).toBe(188);
    expect(Math.min(...timeline.keys.filter((k) => k.channel === '1').map((k) => k.value))).toBe(68);
    expect(Math.max(...timeline.keys.filter((k) => k.channel === '1').map((k) => k.value))).toBe(188);
  });

  it('figure_eight : utilise sin(ω) / sin(2ω), pas l’ancienne approximation cercle', () => {
    const timeline = generateAutoscript({
      targetBars: 1,
      fixtures: [mover()],
      category: 'Spot',
      positionCues: [movement('figure_eight', 50)],
      attributeCues: [],
    });

    expect(keyAt(timeline, 1, 0).value).toBe(128);
    expect(keyAt(timeline, 2, 0).value).toBe(128);
    expect(keyAt(timeline, 1, 1).value).toBe(178);
    expect(keyAt(timeline, 2, 1).value).toBe(128);
    expect(keyAt(timeline, 2, 0.5).value).toBe(178); // tilt à fréquence double
    expect(Math.min(...timeline.keys.filter((k) => k.channel === '2').map((k) => k.value))).toBe(78);
    expect(Math.max(...timeline.keys.filter((k) => k.channel === '2').map((k) => k.value))).toBe(178);
  });
});

describe('autoscript — sémantique couleur et boucle', () => {
  it('écrit la couleur demandée sur CHAQUE segment RGB, pas seulement leurs canaux', () => {
    const fixture: AutoloopFixture = {
      id: 'bar', category: 'Wash_Primary', universe: 0, address: 10,
      channelMap: {
        red: 0, green: 1, blue: 2,
        red2: 3, green2: 4, blue2: 5,
        red3: 6, green3: 7, blue3: 8,
      },
    };
    const timeline = generateAutoscript({
      targetBars: 2,
      fixtures: [fixture],
      category: 'Wash_Primary',
      positionCues: [],
      attributeCues: [{
        id: 'red', attribute: 'color', interpolate: false,
        values: { red: 255, green: 0, blue: 0 },
      }],
    });

    const frame = valuesAt(timeline, 0);
    for (const address of [10, 13, 16]) expect(frame[address]).toBe(255);
    for (const address of [11, 12, 14, 15, 17, 18]) expect(frame[address]).toBe(0);
  });

  it('raccorde réellement la fin interpolée au premier état DMX de la boucle', () => {
    const timeline = generateAutoscript({
      targetBars: 1,
      fixtures: [mover()],
      category: 'Spot',
      positionCues: [movement('circle')],
      attributeCues: [],
    });
    const initial = valuesAt(timeline, 0);
    const beforeWrap = valuesAt(timeline, 3.999);

    expect(Object.keys(initial).length).toBeGreaterThan(0);
    for (const [address, value] of Object.entries(initial)) {
      expect(Math.abs((beforeWrap[Number(address)] ?? 0) - value), `channel ${address}`).toBeLessThanOrEqual(1);
    }
    expect(valuesAt(timeline, 4)).toEqual(initial);
  });
});

describe('autoscript — performance bornée', () => {
  it('128 bars × 24 movers reste dense mais borné, sans une key par beat et par fixture', () => {
    const fixtures = Array.from({ length: 24 }, (_, index) => mover(`m${index}`, 1 + index * 8));
    const startedAt = performance.now();
    const timeline = generateAutoscript({
      targetBars: 128,
      fixtures,
      category: 'Spot',
      positionCues: [movement('circle', 80)],
      attributeCues: [],
    });
    const elapsedMs = performance.now() - startedAt;

    // 128 samples/axe/fixture maximum + raccords : 24 × 2 × 129 = 6192.
    expect(timeline.keys.length).toBeLessThanOrEqual(6300);
    expect(timeline.keys.length).toBeLessThan(128 * 4 * 2 * fixtures.length);
    // Seuil volontairement large pour CI : détecte une explosion algorithmique,
    // sans transformer le test en benchmark dépendant de la machine.
    expect(elapsedMs).toBeLessThan(2000);
  });
});
