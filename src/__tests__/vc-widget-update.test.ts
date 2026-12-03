import { beforeEach, describe, expect, it } from 'vitest';
import {
  migrateVcWidgetConfig,
  usePerformStore,
} from '../stores/performStore';

const show = { id: 'show-1', name: 'Show importé', duration: 1000, tracks: [] };
const baseWidget = {
  id: 'w1', type: 'button', x: 20, y: 40, width: 120, height: 60, pageIndex: 0,
  config: { actionType: 'scene', label: 'Mon bouton', sceneId: 'scene-1' },
} as any;

describe('vcUpdateWidget — configuration de la modale', () => {
  beforeEach(() => {
    usePerformStore.setState({ vcWidgets: [baseWidget] } as any);
  });

  it('enregistre le show dans config et les dimensions au niveau du widget', () => {
    const current = usePerformStore.getState().vcWidgets[0];
    usePerformStore.getState().vcUpdateWidget('w1', {
      config: {
        ...current.config,
        actionType: 'loadShow',
        showId: show.id,
        showName: show.name,
        showData: show,
      },
      width: 240,
      height: 90,
    });

    const updated = usePerformStore.getState().vcWidgets[0] as any;
    expect(updated.width).toBe(240);
    expect(updated.height).toBe(90);
    expect(updated.config.actionType).toBe('loadShow');
    expect(updated.config.showData).toEqual(show);
    expect(updated.config.label).toBe('Mon bouton');
    expect(updated.config.config).toBeUndefined();
    expect(updated.config.width).toBeUndefined();
    expect(updated.config.height).toBeUndefined();
  });

  it('fusionne une config partielle sans effacer les autres réglages', () => {
    usePerformStore.getState().vcUpdateWidget('w1', {
      config: { actionType: 'loadShow', showData: show },
      x: 80,
      frameId: 'frame-2',
    });

    const updated = usePerformStore.getState().vcWidgets[0] as any;
    expect(updated.x).toBe(80);
    expect(updated.y).toBe(40);
    expect(updated.frameId).toBe('frame-2');
    expect(updated.config.sceneId).toBe('scene-1');
    expect(updated.config.showData).toEqual(show);
  });

  it('répare une configuration corrompue par l’ancien code', () => {
    const broken = {
      ...baseWidget,
      config: {
        actionType: 'scene',
        width: 240,
        height: 90,
        x: 77,
        y: 88,
        frameId: null,
        config: {
          actionType: 'loadShow',
          showId: show.id,
          showName: show.name,
          showData: show,
          label: 'Show',
        },
      },
    } as any;

    usePerformStore.getState().vcSetWidgets([broken]);
    const repaired = usePerformStore.getState().vcWidgets[0] as any;
    expect(repaired.width).toBe(240);
    expect(repaired.height).toBe(90);
    expect(repaired.x).toBe(77);
    expect(repaired.y).toBe(88);
    expect(repaired.config.actionType).toBe('loadShow');
    expect(repaired.config.showData).toEqual(show);
    expect(repaired.config.config).toBeUndefined();
    expect(repaired.config.width).toBeUndefined();
    expect(repaired.config.x).toBeUndefined();
    expect(migrateVcWidgetConfig(repaired)).toBe(repaired); // idempotent
  });
});
