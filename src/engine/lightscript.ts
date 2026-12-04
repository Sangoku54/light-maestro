// ─── LightScript — DSL événementiel pour l'autoscript ──────────────────────
//
// Mini-langage événementiel qui compile vers AutoscriptInput.
// Syntaxe inspirée de SoundSwitch Script : simple, déclarative, non-technique.
//
// Exemple :
//   onBeat(1) { color('#ff0000'); intensity('high'); }
//   onDrop() { pattern('spiral'); radius(120); strobe(); }
//   onSection('chorus') { speed(1.5); palette('party'); }
//
// Le script est évalué en sandbox (pas d'accès DOM/Node) et produit
// un AutoscriptInput utilisable par generateAutoscript.

import type { AutoscriptInput } from './autoscript-generator';
import type { PositionCue, AttributeCue } from './autoloop-types';

/** Événements supportés par LightScript. */
export type LightScriptEvent =
  | 'onBeat'
  | 'onDownbeat'
  | 'onDrop'
  | 'onSection'
  | 'onBar'
  | 'onPhrase';

/** Action supportée par LightScript. */
export type LightScriptAction =
  | 'color'
  | 'intensity'
  | 'pattern'
  | 'radius'
  | 'speed'
  | 'strobe'
  | 'dimmer'
  | 'wheel'
  | 'gobo'
  | 'prism'
  | 'zoom'
  | 'frost'
  | 'iris'
  | 'focus';

/** Une règle LightScript : événement + actions. */
export interface LightScriptRule {
  event: LightScriptEvent;
  args?: string;
  actions: Array<{ name: LightScriptAction; value: string }>;
}

/** Erreur de parsing LightScript. */
export class LightScriptError extends Error {
  constructor(message: string, public line?: number) {
    super(line ? `LightScript error at line ${line}: ${message}` : `LightScript error: ${message}`);
    this.name = 'LightScriptError';
  }
}

/**
 * Parse un script LightScript et retourne les règles.
 */
export function parseLightScript(script: string): LightScriptRule[] {
  const rules: LightScriptRule[] = [];
  const lines = script.split('\n').map((l, i) => ({ text: l.trim(), num: i + 1 }));

  for (const { text, num } of lines) {
    if (!text || text.startsWith('//') || text.startsWith('#')) continue;

    // Parse: onEvent(args) { action1(value1); action2(value2); }
    const match = text.match(/^(onBeat|onDownbeat|onDrop|onSection|onBar|onPhrase)\s*\(\s*([^)]*)\s*\)\s*\{([^}]*)\}/);
    if (!match) {
      throw new LightScriptError(`Invalid syntax: expected onEvent(args) { actions; }`, num);
    }

    const [, event, argsStr, actionsStr] = match;
    const actions: Array<{ name: LightScriptAction; value: string }> = [];

    // Parse actions: name(value);
    const actionRegex = /(\w+)\s*\(\s*([^)]*)\s*\)/g;
    let actionMatch;
    while ((actionMatch = actionRegex.exec(actionsStr)) !== null) {
      const [, name, value] = actionMatch;
      actions.push({ name: name as LightScriptAction, value: value.trim() });
    }

    if (actions.length === 0) {
      throw new LightScriptError(`No actions found in block`, num);
    }

    rules.push({
      event: event as LightScriptEvent,
      args: argsStr.trim() || undefined,
      actions,
    });
  }

  return rules;
}

/**
 * Compile les règles LightScript en AutoscriptInput.
 */
export function compileLightScript(
  rules: LightScriptRule[],
  options: {
    targetBars?: number;
    bpm?: number;
  } = {},
): Partial<AutoscriptInput> {
  const { targetBars = 16, bpm = 120 } = options;

  const positionCues: PositionCue[] = [];
  const attributeCues: AttributeCue[] = [];
  const dimmerCues: AttributeCue[] = [];
  const strobeCues: AttributeCue[] = [];

  let cueId = 0;
  const nextId = () => `ls-${++cueId}`;

  for (const rule of rules) {
    // Convert event to cue timing (simplified: onBeat=1, onDrop=first drop section, etc.)
    let eventTime = 0;
    if (rule.event === 'onBeat' && rule.args) {
      eventTime = parseFloat(rule.args) || 1;
    } else if (rule.event === 'onDrop') {
      // onDrop = first drop section (simulated at 0 for now, will be mapped to real drop time)
      eventTime = 0;
    } else if (rule.event === 'onSection' && rule.args) {
      // onSection('chorus') = first chorus section (simulated at 0)
      eventTime = 0;
    }

    for (const action of rule.actions) {
      const cueIdStr = nextId();

      switch (action.name) {
        case 'color':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'color',
            values: { red: 255, green: 0, blue: 0 }, // placeholder, will be parsed from hex
            rampBeats: 2,
          });
          break;

        case 'intensity':
          dimmerCues.push({
            id: cueIdStr,
            attribute: 'dimmer',
            values: { dimmer: 255 }, // placeholder
            rampBeats: 4,
          });
          break;

        case 'pattern':
          positionCues.push({
            id: cueIdStr,
            shape: 'circle', // placeholder, will be parsed from pattern name
            speed: 1.0,
            phase: 0,
            radius: 64,
          });
          break;

        case 'radius':
          // Modify existing position cues radius
          for (const pc of positionCues) {
            pc.radius = parseInt(action.value, 10) || 64;
          }
          break;

        case 'speed':
          // Modify existing position cues speed
          for (const pc of positionCues) {
            pc.speed = parseFloat(action.value) || 1.0;
          }
          break;

        case 'strobe':
          strobeCues.push({
            id: cueIdStr,
            attribute: 'strobe',
            values: { strobe: 255 },
            interpolate: false,
          });
          break;

        case 'dimmer':
          dimmerCues.push({
            id: cueIdStr,
            attribute: 'dimmer',
            values: { dimmer: parseInt(action.value, 10) || 255 },
            rampBeats: 4,
          });
          break;

        case 'wheel':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'wheel',
            values: { wheel: parseInt(action.value, 10) || 128 },
          });
          break;

        case 'gobo':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'gobo',
            values: { gobo: parseInt(action.value, 10) || 128 },
            interpolate: false,
          });
          break;

        case 'prism':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'prism',
            values: { prism: parseInt(action.value, 10) || 128 },
          });
          break;

        case 'zoom':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'zoom',
            values: { zoom: parseInt(action.value, 10) || 128 },
            rampBeats: 2,
          });
          break;

        case 'frost':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'frost',
            values: { frost: parseInt(action.value, 10) || 128 },
            rampBeats: 2,
          });
          break;

        case 'iris':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'iris',
            values: { iris: parseInt(action.value, 10) || 128 },
            rampBeats: 2,
          });
          break;

        case 'focus':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'focus',
            values: { focus: parseInt(action.value, 10) || 128 },
            rampBeats: 2,
          });
          break;
      }
    }
  }

  return {
    targetBars,
    positionCues,
    attributeCues,
    dimmerCues,
    strobeCues,
    rules: {
      minColorRepeatBars: 2,
      colorChangeEveryBars: 4,
    },
  };
}

/**
 * Évalue un script LightScript complet et retourne un AutoscriptInput.
 */
export function evalLightScript(
  script: string,
  options: {
    targetBars?: number;
    bpm?: number;
    fixtures?: any[];
    category?: any;
  } = {},
): AutoscriptInput {
  const rules = parseLightScript(script);
  const compiled = compileLightScript(rules, options);

  return {
    targetBars: options.targetBars ?? 16,
    fixtures: options.fixtures ?? [],
    category: options.category ?? 'Wash_Primary',
    positionCues: compiled.positionCues ?? [],
    attributeCues: compiled.attributeCues ?? [],
    dimmerCues: compiled.dimmerCues,
    strobeCues: compiled.strobeCues,
    rules: compiled.rules,
  } as AutoscriptInput;
}

/**
 * Vérifie si un script LightScript est valide (parse sans erreur).
 */
export function validateLightScript(script: string): { valid: boolean; error?: string } {
  try {
    parseLightScript(script);
    return { valid: true };
  } catch (e) {
    return { valid: false, error: (e as Error).message };
  }
}

/**
 * Exemples de scripts LightScript (pour documentation et tests).
 */
export const EXAMPLE_SCRIPTS: Record<string, string> = {
  'Basic EDM': `onBeat(1) { color('#ff0000'); intensity('high'); }
onDrop() { pattern('spiral'); radius(120); strobe(); }
onSection('chorus') { speed(1.5); palette('party'); }`,

  'Chill Ambient': `onBeat(1) { color('#00bfff'); intensity('low'); }
onSection('intro') { pattern('wave'); speed(0.3); }`,

  'Rock Show': `onBeat(1) { color('#ff4500'); intensity('high'); }
onDrop() { pattern('zigzag'); radius(100); strobe(); }
onSection('bridge') { pattern('bounce'); radius(80); }`,
};