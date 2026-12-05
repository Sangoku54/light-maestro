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
import type { PositionCue, AttributeCue, MovementShape } from './autoloop-types';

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
  | 'focus'
  | 'palette';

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

function actionText(value: string): string {
  const trimmed = value.trim();
  return trimmed.replace(/^(['"])(.*)\1$/, '$2');
}

function actionNumber(value: string, fallback: number, min = 0, max = 255): number {
  const parsed = Number(actionText(value));
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

function colorValues(value: string): Record<string, number> {
  const text = actionText(value).toLowerCase();
  const named: Record<string, string> = {
    red: '#ff0000', green: '#00ff00', blue: '#0000ff', white: '#ffffff',
    amber: '#ffbf00', yellow: '#ffff00', cyan: '#00ffff', magenta: '#ff00ff',
    purple: '#8000ff', orange: '#ff8000',
  };
  let hex = named[text] ?? text;
  if (/^#[0-9a-f]{3}$/.test(hex)) hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  if (!/^#[0-9a-f]{6}$/.test(hex)) return { red: 255, green: 255, blue: 255 };
  return {
    red: parseInt(hex.slice(1, 3), 16),
    green: parseInt(hex.slice(3, 5), 16),
    blue: parseInt(hex.slice(5, 7), 16),
  };
}

function intensityValue(value: string): number {
  const levels: Record<string, number> = {
    'very-low': 30, low: 90, medium: 160, high: 220, 'very-high': 255,
  };
  return levels[actionText(value).toLowerCase()] ?? actionNumber(value, 160);
}

function movementShape(value: string): MovementShape {
  const pattern = actionText(value);
  if (pattern === 'figure8') return 'figure_eight';
  const supported: ReadonlySet<string> = new Set<MovementShape>([
    'circle', 'figure_eight', 'square', 'zigzag', 'sweep', 'wave', 'bounce',
    'pulse', 'static', 'spiral', 'heartbeat', 'randomWalk', 'panOnly',
    'tiltOnly', 'diamond', 'intro', 'verse', 'chorus', 'bridge', 'drop', 'outro',
  ]);
  return supported.has(pattern) ? pattern as MovementShape : 'circle';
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
            values: colorValues(action.value),
            rampBeats: 2,
          });
          break;

        case 'palette': {
          const palettes: Record<string, string[]> = {
            party: ['#ff00ff', '#00ffff', '#ffff00'],
            edm: ['#0000ff', '#ff00ff', '#00ffff'],
            warm: ['#ff0000', '#ff8000', '#ffbf00'],
            cool: ['#0000ff', '#00bfff', '#00ffff'],
            rgb: ['#ff0000', '#00ff00', '#0000ff'],
          };
          const colors = palettes[actionText(action.value).toLowerCase()] ?? palettes.rgb;
          colors.forEach((hex, index) => attributeCues.push({
            id: `${cueIdStr}-palette-${index}`,
            attribute: 'color', values: colorValues(hex), rampBeats: 2, interpolate: true,
          }));
          break;
        }

        case 'intensity':
          dimmerCues.push({
            id: cueIdStr,
            attribute: 'dimmer',
            values: { dimmer: intensityValue(action.value), intensity: intensityValue(action.value) },
            rampBeats: 4,
          });
          break;

        case 'pattern':
          positionCues.push({
            id: cueIdStr,
            shape: movementShape(action.value),
            speed: 1.0,
            phase: 0,
            radius: 64,
          });
          break;

        case 'radius':
          // Modify existing position cues radius
          for (const pc of positionCues) {
            pc.radius = actionNumber(action.value, 64, 0, 128);
          }
          break;

        case 'speed':
          // Modify existing position cues speed
          for (const pc of positionCues) {
            pc.speed = actionNumber(action.value, 1.0, 0.01, 8);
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
            values: { dimmer: actionNumber(action.value, 255) },
            rampBeats: 4,
          });
          break;

        case 'wheel':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'wheel',
            values: { wheel: actionNumber(action.value, 128) },
          });
          break;

        case 'gobo':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'gobo',
            values: { gobo: actionNumber(action.value, 128) },
            interpolate: false,
          });
          break;

        case 'prism':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'prism',
            values: { prism: actionNumber(action.value, 128) },
          });
          break;

        case 'zoom':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'zoom',
            values: { zoom: actionNumber(action.value, 128) },
            rampBeats: 2,
          });
          break;

        case 'frost':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'frost',
            values: { frost: actionNumber(action.value, 128) },
            rampBeats: 2,
          });
          break;

        case 'iris':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'iris',
            values: { iris: actionNumber(action.value, 128) },
            rampBeats: 2,
          });
          break;

        case 'focus':
          attributeCues.push({
            id: cueIdStr,
            attribute: 'focus',
            values: { focus: actionNumber(action.value, 128) },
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