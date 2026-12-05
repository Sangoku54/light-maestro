import { describe, it, expect } from 'vitest';
import {
  parseLightScript,
  compileLightScript,
  evalLightScript,
  validateLightScript,
} from '../engine/lightscript';
import { lightScriptToAutoloopTimelines } from '../engine/autoscript-bridge';
import { generateAutoscript } from '../engine/autoloop-index';
import { toAutoloopFixtures } from '../engine/autoloop-runtime';
import type { PatchedFixture } from '../stores/showStore';
import type { DmxFixtureDefinition, DmxFixtureChannel } from '../hooks/dmx-cues';

const ch = (name: string, type: DmxFixtureChannel['type'], offset: number): DmxFixtureChannel => ({
  name,
  type,
  offset,
});

function def(id: string, channels: DmxFixtureChannel[]): DmxFixtureDefinition {
  return { id, manufacturer: 'Test', model: id, modes: [{ name: 'm', channels }] };
}

function pf(partial: Partial<PatchedFixture> & { id: string; fixtureDefId: string }): PatchedFixture {
  return {
    manufacturer: 'Test',
    model: partial.fixtureDefId,
    fixtureType: 'moving_head',
    modeIndex: 0,
    modeName: 'm',
    universeId: 'u1',
    startAddress: 1,
    channelCount: 6,
    name: partial.id,
    tier: 'primary',
    ...partial,
  };
}

const mover = def('mover-rgb', [
  ch('Pan', 'Pan', 0),
  ch('Tilt', 'Tilt', 1),
  ch('Dimmer', 'Intensity', 2),
  ch('Red', 'Colour', 3),
  ch('Green', 'Colour', 4),
  ch('Blue', 'Colour', 5),
]);

const wash = def('wash-rgb', [
  ch('Dimmer', 'Intensity', 0),
  ch('Red', 'Colour', 1),
  ch('Green', 'Colour', 2),
  ch('Blue', 'Colour', 3),
]);

function defsOf(...defs: DmxFixtureDefinition[]): Map<string, DmxFixtureDefinition> {
  return new Map(defs.map((d) => [d.id, d]));
}

const universes = [{ id: 'u1' }];

function makeFixtures() {
  return toAutoloopFixtures(
    [
      pf({ id: 'm1', fixtureDefId: 'mover-rgb', startAddress: 1 }),
      pf({ id: 'w1', fixtureDefId: 'wash-rgb', fixtureType: 'wash', startAddress: 9, tier: 'secondary' }),
    ],
    defsOf(mover, wash),
    universes,
  );
}

describe('LightScript — Parser', () => {
  it('parse onBeat avec actions color et intensity', () => {
    const rules = parseLightScript("onBeat(1) { color('#ff0000'); intensity('high'); }");
    expect(rules).toHaveLength(1);
    expect(rules[0].event).toBe('onBeat');
    expect(rules[0].args).toBe('1');
    expect(rules[0].actions).toHaveLength(2);
    expect(rules[0].actions[0].name).toBe('color');
    expect(rules[0].actions[1].name).toBe('intensity');
  });

  it('parse onDrop avec pattern, radius, strobe', () => {
    const rules = parseLightScript("onDrop() { pattern('spiral'); radius(120); strobe(); }");
    expect(rules).toHaveLength(1);
    expect(rules[0].event).toBe('onDrop');
    expect(rules[0].actions).toHaveLength(3);
    expect(rules[0].actions[0].name).toBe('pattern');
    expect(rules[0].actions[1].name).toBe('radius');
    expect(rules[0].actions[2].name).toBe('strobe');
  });

  it('parse onSection avec speed et palette', () => {
    const rules = parseLightScript("onSection('chorus') { speed(1.5); palette('party'); }");
    expect(rules).toHaveLength(1);
    expect(rules[0].event).toBe('onSection');
    expect(rules[0].args).toBe("'chorus'");
    expect(rules[0].actions).toHaveLength(2);
    expect(rules[0].actions[0].name).toBe('speed');
    expect(rules[0].actions[1].name).toBe('palette');
  });

  it('parse plusieurs règles', () => {
    const script = `onBeat(1) { color('#ff0000'); }
onDrop() { pattern('spiral'); radius(120); }
onSection('chorus') { speed(1.5); }`;
    const rules = parseLightScript(script);
    expect(rules).toHaveLength(3);
  });

  it('ignore les commentaires et lignes vides', () => {
    const script = `// Commentaire
onBeat(1) { color('#ff0000'); }

# Autre commentaire
onDrop() { pattern('spiral'); }`;
    const rules = parseLightScript(script);
    expect(rules).toHaveLength(2);
  });

  it('lève une erreur sur syntaxe invalide', () => {
    expect(() => parseLightScript("invalid syntax")).toThrow();
  });

  it('lève une erreur si pas d\'actions', () => {
    expect(() => parseLightScript("onBeat(1) {}")).toThrow();
  });
});

describe('LightScript — Validation', () => {
  it('valide un script correct', () => {
    const result = validateLightScript("onBeat(1) { color('#ff0000'); }");
    expect(result.valid).toBe(true);
  });

  it('invalide un script incorrect', () => {
    const result = validateLightScript("invalid syntax");
    expect(result.valid).toBe(false);
    expect(result.error).toBeDefined();
  });
});

describe('LightScript — Compilation', () => {
  it('compile onBeat avec color en attributeCue', () => {
    const rules = parseLightScript("onBeat(1) { color('#ff0000'); }");
    const compiled = compileLightScript(rules);
    expect(compiled.attributeCues).toBeDefined();
    expect(compiled.attributeCues!.length).toBeGreaterThan(0);
  });

  it('compile onDrop avec pattern en positionCue', () => {
    const rules = parseLightScript("onDrop() { pattern('spiral'); radius(120); }");
    const compiled = compileLightScript(rules);
    expect(compiled.positionCues).toBeDefined();
    expect(compiled.positionCues!.length).toBeGreaterThan(0);
    expect(compiled.positionCues![0].radius).toBe(120);
  });

  it('compile onBeat avec intensity en dimmerCue', () => {
    const rules = parseLightScript("onBeat(1) { intensity('high'); }");
    const compiled = compileLightScript(rules);
    expect(compiled.dimmerCues).toBeDefined();
    expect(compiled.dimmerCues!.length).toBeGreaterThan(0);
  });

  it('compile onDrop avec strobe en strobeCue', () => {
    const rules = parseLightScript("onDrop() { strobe(); }");
    const compiled = compileLightScript(rules);
    expect(compiled.strobeCues).toBeDefined();
    expect(compiled.strobeCues!.length).toBeGreaterThan(0);
  });

  it('modifie radius et speed sur les positionCues existantes', () => {
    const rules = parseLightScript("onDrop() { pattern('spiral'); radius(120); speed(1.5); }");
    const compiled = compileLightScript(rules);
    expect(compiled.positionCues![0].radius).toBe(120);
    expect(compiled.positionCues![0].speed).toBe(1.5);
  });

  it('compile les vraies valeurs couleur, intensité et pattern', () => {
    const compiled = compileLightScript(parseLightScript(
      "onBeat(1) { color('#12a0ff'); intensity('low'); pattern('zigzag'); }",
    ));
    expect(compiled.attributeCues![0].values).toEqual({ red: 0x12, green: 0xa0, blue: 0xff });
    expect(compiled.dimmerCues![0].values.dimmer).toBe(90);
    expect(compiled.positionCues![0].shape).toBe('zigzag');
  });

  it('préserve les valeurs numériques zéro', () => {
    const compiled = compileLightScript(parseLightScript(
      'onBeat(1) { pattern(\'panOnly\'); radius(0); dimmer(0); wheel(0); }',
    ));
    expect(compiled.dimmerCues![0].values.dimmer).toBe(0);
    expect(compiled.attributeCues![0].values.wheel).toBe(0);
    expect(compiled.positionCues![0].radius).toBe(0);
  });

  it('compile une palette en plusieurs vraies couleurs', () => {
    const compiled = compileLightScript(parseLightScript("onSection('chorus') { palette('party'); }"));
    expect(compiled.attributeCues).toHaveLength(3);
    expect(compiled.attributeCues![0].values).toEqual({ red: 255, green: 0, blue: 255 });
    expect(compiled.attributeCues![1].values).toEqual({ red: 0, green: 255, blue: 255 });
  });
});

describe('LightScript — Évaluation complète', () => {
  it('produit un AutoscriptInput valide', () => {
    const input = evalLightScript("onBeat(1) { color('#ff0000'); intensity('high'); }");
    expect(input.targetBars).toBe(16);
    expect(input.positionCues).toBeDefined();
    expect(input.attributeCues).toBeDefined();
    expect(input.dimmerCues).toBeDefined();
    expect(input.rules).toBeDefined();
  });

  it('utilise les options targetBars et bpm', () => {
    const input = evalLightScript("onBeat(1) { color('#ff0000'); }", { targetBars: 32, bpm: 140 });
    expect(input.targetBars).toBe(32);
  });
});

describe('LightScript — Intégration autoscript-bridge', () => {
  it('génère des timelines à partir d\'un script', () => {
    const patchedFixtures = [
      pf({ id: 'm1', fixtureDefId: 'mover-rgb', startAddress: 1 }),
      pf({ id: 'w1', fixtureDefId: 'wash-rgb', fixtureType: 'wash', startAddress: 9, tier: 'secondary' }),
    ];
    const fixtureDefs = defsOf(mover, wash);

    const timelines = lightScriptToAutoloopTimelines(
      "onBeat(1) { color('#ff0000'); intensity('high'); }",
      patchedFixtures,
      fixtureDefs,
      universes,
      16,
      120,
    );

    expect(timelines.size).toBeGreaterThan(0);
    for (const timeline of timelines.values()) {
      expect(timeline.keys.length).toBeGreaterThan(0);
      expect(timeline.bars).toBe(16);
    }
  });

  it('lève une erreur sur script invalide', () => {
    const patchedFixtures = [
      pf({ id: 'm1', fixtureDefId: 'mover-rgb', startAddress: 1 }),
    ];
    const fixtureDefs = defsOf(mover);

    expect(() => lightScriptToAutoloopTimelines(
      "invalid syntax",
      patchedFixtures,
      fixtureDefs,
      universes,
    )).toThrow();
  });
});