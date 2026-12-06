import { describe, expect, it } from 'vitest';
import {
  AUTOSCRIPT_TIMELINE_VERSION,
  SONG_PRESET_SCHEMA_VERSION,
  shouldUseSerializedTimelines,
} from '../engine/song-preset-playback';

describe('migration versionnée des presets', () => {
  const timeline = { category: 'Spot', timeline: { id: 'old', bars: 16, category: 'Spot', keys: [] } };

  it('une timeline sans version est régénérée avec le moteur actuel', () => {
    expect(shouldUseSerializedTimelines({ autoloopTimelines: [timeline] })).toBe(false);
  });

  it('une timeline de version précédente est régénérée', () => {
    expect(shouldUseSerializedTimelines({
      autoloopTimelines: [timeline], timelineVersion: AUTOSCRIPT_TIMELINE_VERSION - 1,
    })).toBe(false);
  });

  it('seule la version courante réutilise le cache sérialisé', () => {
    expect(shouldUseSerializedTimelines({
      autoloopTimelines: [timeline], timelineVersion: AUTOSCRIPT_TIMELINE_VERSION,
    })).toBe(true);
  });

  it('un preset sans timeline reste sur la génération actuelle', () => {
    expect(shouldUseSerializedTimelines({
      schemaVersion: SONG_PRESET_SCHEMA_VERSION,
      timelineVersion: AUTOSCRIPT_TIMELINE_VERSION,
      autoloopTimelines: [],
    })).toBe(false);
  });
});
