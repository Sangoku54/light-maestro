/**
 * Parse fixture channel table from pasted text.
 * Supports multiple formats:
 * - Pipe-separated: `1 | Pan | 0-255 | 540°`
 * - Tab/space-separated: `1  Pan  0-255  540°`
 * - CSV: `1,Pan,0-255,540°`
 * - Simple lines: `1 Pan 0-255 540°`
 */
export interface ParsedChannel {
  number: number;
  name: string;
  type: string; // DMX type: Pan, Tilt, Intensity, Color, Shutter, Strobe, Speed, Effect, Reset, etc.
  defaultValue?: number;
  min?: number;
  max?: number;
  capabilities?: Array<{ min: number; max: number; name: string; color?: string }>;
}

export interface TextImportResult {
  channels: ParsedChannel[];
  warnings: string[];
  detectedModeName?: string;
}

/**
 * Auto-detect channel type from name/keywords
 */
function detectChannelType(name: string, rawMinMax?: string): { type: string; capabilities?: Array<{ min: number; max: number; name: string; color?: string }> } {
  const lower = name.toLowerCase();
  
  // Pan / Tilt
  if (lower.includes('pan') && !lower.includes('fine') && !lower.includes('speed') && !lower.includes('macro')) {
    const match = rawMinMax?.match(/(\d+)\s*[°\-]\s*(\d+)/) || rawMinMax?.match(/(\d+)\s*°/);
    const maxDeg = match ? parseInt(match[1] || match[2] || '540') : 540;
    return { type: 'Pan', capabilities: [{ min: 0, max: 255, name: `${maxDeg}°` }] };
  }
  if (lower.includes('pan') && lower.includes('fine')) {
    return { type: 'Pan', capabilities: [{ min: 0, max: 255, name: 'Fine' }] };
  }
  if (lower.includes('tilt') && !lower.includes('fine') && !lower.includes('speed') && !lower.includes('macro')) {
    const match = rawMinMax?.match(/(\d+)\s*[°\-]\s*(\d+)/) || rawMinMax?.match(/(\d+)\s*°/);
    const maxDeg = match ? parseInt(match[1] || match[2] || '270') : 270;
    return { type: 'Tilt', capabilities: [{ min: 0, max: 255, name: `${maxDeg}°` }] };
  }
  if (lower.includes('tilt') && lower.includes('fine')) {
    return { type: 'Tilt', capabilities: [{ min: 0, max: 255, name: 'Fine' }] };
  }
  
  // Dimmer / Intensity
  if (lower.includes('dimmer') || lower.includes('intensity') || (lower === 'master' && !lower.includes('macro'))) {
    return { type: 'Intensity', capabilities: [{ min: 0, max: 255, name: '0-100%' }] };
  }
  
  // Strobe / Shutter
  if (lower.includes('strobe') || lower.includes('shutter') || lower.includes('flash')) {
    return { 
      type: 'Shutter', 
      capabilities: [
        { min: 0, max: 3, name: 'Open' },
        { min: 4, max: 255, name: 'Strobe Slow→Fast' }
      ] 
    };
  }
  
  // Color channels (R, G, B, W, RGB, RGBA, Amber, UV, White)
  if (/^r$|^red$|^rouge$/.test(lower)) return { type: 'Color' };
  if (/^g$|^green$|^vert$/.test(lower)) return { type: 'Color' };
  if (/^b$|^blue$|^bleu$/.test(lower)) return { type: 'Color' };
  if (/^w$|^white$|^blanc$/.test(lower)) return { type: 'Color' };
  if (/^a$|^amber$|^ambre$/.test(lower)) return { type: 'Color' };
  if (/^uv$|^ultraviolet$/.test(lower)) return { type: 'Color' };
  if (lower.includes('rgb') || lower.includes('colour') || lower.includes('color') || lower.includes('shade')) {
    return { type: 'Color' };
  }
  
  // Speed
  if (lower.includes('speed') || lower.includes('vitesse')) {
    return { type: 'Speed' };
  }
  
  // Effect / Macro
  if (lower.includes('effect') || lower.includes('macro') || lower.includes('program') || lower.includes('auto')) {
    return { type: 'Effect' };
  }
  
  // Reset
  if (lower.includes('reset') || lower.includes('reboot') || lower.includes('init')) {
    return { 
      type: 'Reset', 
      capabilities: [
        { min: 0, max: 240, name: 'No Function' },
        { min: 241, max: 255, name: 'Reset' }
      ] 
    };
  }
  
  // Fine channels (generic)
  if (lower.includes('fine')) {
    return { type: 'Pan' }; // default to Pan for fine
  }
  
  // Default
  return { type: 'Intensity' };
}

/**
 * Parse min/max from range string like "0-255" or "0 - 255"
 */
function parseRange(rangeStr: string): { min?: number; max?: number } {
  const cleaned = rangeStr.replace(/\s+/g, '');
  const match = cleaned.match(/(\d+)[\-–](\d+)/);
  if (match) return { min: parseInt(match[1]), max: parseInt(match[2]) };
  
  // Single number
  const single = cleaned.match(/(\d+)/);
  if (single) return { min: parseInt(single[1]), max: parseInt(single[1]) };
  
  return {};
}

/**
 * Parse capabilities from remarks/range string
 */
function parseCapabilities(name: string, type: string, rawRemarks: string): Array<{ min: number; max: number; name: string; color?: string }> | undefined {
  // For types that have standard capabilities
  if (type === 'Pan' || type === 'Tilt') {
    const degMatch = rawRemarks.match(/(\d+)\s*°/);
    const deg = degMatch ? parseInt(degMatch[1]) : (type === 'Pan' ? 540 : 270);
    return [{ min: 0, max: 255, name: `${deg}°` }];
  }
  if (type === 'Shutter' || type === 'Strobe') {
    return [
      { min: 0, max: 3, name: 'Open' },
      { min: 4, max: 255, name: 'Strobe Slow→Fast' }
    ];
  }
  if (type === 'Reset') {
    return [
      { min: 0, max: 240, name: 'No Function' },
      { min: 241, max: 255, name: 'Reset' }
    ];
  }
  if (type === 'Intensity') {
    return [{ min: 0, max: 255, name: '0-100%' }];
  }
  if (type === 'Effect' && rawRemarks.includes('Effect')) {
    // Try to parse effect ranges like "Effect 1" at 116-122
    const effects: Array<{ min: number; max: number; name: string }> = [];
    const effectMatches = [...rawRemarks.matchAll(/Effect\s*(\d+)\s*[-–]\s*(\d+)/g)];
    if (effectMatches.length > 0) {
      for (const m of effectMatches) {
        effects.push({ min: parseInt(m[1]), max: parseInt(m[2]), name: `Effect ${m[1]}` });
      }
      return effects;
    }
    // Color shades
    const shadeMatches = [...rawRemarks.matchAll(/(R|G|B|W|RG|RB|RW|GB|GW|BW|RGB|RGW|RBW|BGW|RGBW)\s*[-–]\s*(\d+)/g)];
    if (shadeMatches.length > 0) {
      for (const m of shadeMatches) {
        effects.push({ min: parseInt(m[1]), max: parseInt(m[2]), name: `Shade ${m[1]}` });
      }
      return effects;
    }
    return [{ min: 0, max: 255, name: 'Effect' }];
  }
  return undefined;
}

/**
 * Main parser function
 */
export function parseFixtureText(text: string): TextImportResult {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  const channels: ParsedChannel[] = [];
  const warnings: string[] = [];
  let detectedModeName: string | undefined;
  
  // Detect mode name from text
  const modeMatch = text.match(/(\d+)\s*(ch|channel|canal)/i);
  if (modeMatch) detectedModeName = `${modeMatch[1]}CH`;
  
  for (const line of lines) {
    // Skip header lines
    if (/^channel|^canal|^num|^function|^fonction|^numeric|^remarks|^remarque/i.test(line)) continue;
    if (/^[-|=]{3,}/.test(line)) continue; // separator lines
    
    // Try to parse channel number
    let numMatch = line.match(/^(\d+)\s*[\|\t,;]\s*/);
    if (!numMatch) numMatch = line.match(/^(\d+)\s+/);
    if (!numMatch) {
      // Maybe it's a header or non-channel line
      if (line.length > 20 && !/^\d/.test(line)) {
        warnings.push(`Ligne ignorée (pas de numéro de canal): ${line.slice(0, 50)}`);
      }
      continue;
    }
    
    const number = parseInt(numMatch[1]);
    let rest = line.slice(numMatch[0].length);
    
    // Split remaining by common delimiters
    let parts: string[] = [];
    if (rest.includes('|')) {
      parts = rest.split('|').map(p => p.trim());
    } else if (rest.includes('\t')) {
      parts = rest.split('\t').map(p => p.trim());
    } else if (rest.includes(';')) {
      parts = rest.split(';').map(p => p.trim());
    } else if (rest.includes(',')) {
      parts = rest.split(',').map(p => p.trim());
    } else {
      // Space-separated - split on multiple spaces
      parts = rest.split(/\s{2,}/).map(p => p.trim());
      if (parts.length <= 1) {
        parts = rest.split(/\s+/).map(p => p.trim());
      }
    }
    
    if (parts.length < 2) {
      warnings.push(`Canal ${number}: pas assez de colonnes (${parts.length})`);
      continue;
    }
    
    const name = parts[0] || `Channel ${number}`;
    const rangeStr = parts[1] || '0-255';
    const remarks = parts.slice(2).join(' ') || '';
    
    const { min, max } = parseRange(rangeStr);
    const detected = detectChannelType(name, rangeStr + ' ' + remarks);
    const caps = parseCapabilities(name, detected.type, remarks + ' ' + rangeStr);
    
    channels.push({
      number,
      name,
      type: detected.type,
      defaultValue: min !== undefined ? min : 0,
      min: min !== undefined ? min : 0,
      max: max !== undefined ? max : 255,
      capabilities: caps,
    });
  }
  
  return { channels, warnings, detectedModeName };
}

/**
 * Convert parsed channels to EditorMode format for the fixture editor
 */
export function parsedChannelsToEditorMode(parsed: TextImportResult, modeName = 'Imported'): { name: string; channels: any[] } {
  return {
    name: modeName,
    channels: parsed.channels.map(ch => ({
      name: ch.name,
      type: ch.type,
      defaultValue: ch.defaultValue ?? 0,
      capabilities: ch.capabilities?.map(c => ({
        min: c.min,
        max: c.max,
        name: c.name,
        color: c.color,
      })),
    })),
  };
}
