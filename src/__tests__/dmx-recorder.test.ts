import { afterEach, describe, expect, it } from 'vitest';
import { assertGoldenFrames, dmxRecorder } from '../engine/dmx-recorder';
import { dmxBridge } from '../utils/dmx-bridge';

describe('DMX recorder et frames dorées', () => {
  afterEach(() => {
    dmxRecorder.stop();
    dmxBridge.release('recorder-test', 0);
    dmxBridge.release('recorder-test', 1);
  });

  it('capture le buffer arbitré final et ignore les doublons', () => {
    dmxBridge.registerSource('recorder-test', 'ltp', 50);
    dmxRecorder.start('test');
    dmxBridge.write('recorder-test', 0, { 1: 255 });
    dmxBridge.write('recorder-test', 0, { 1: 255 });
    dmxBridge.write('recorder-test', 0, { 1: 254 });
    dmxBridge.write('recorder-test', 1, { 1: 100 });
    const recording = dmxRecorder.stop();

    expect(recording.frames).toHaveLength(3);
    expect(recording.frames.map((frame) => frame.universe)).toEqual([0, 0, 1]);
    expect(recording.frames[0].channels[1]).toBe(255);
    expect(recording.frames[1].channels[1]).toBe(254);
    expect(recording.frames[2].channels[1]).toBe(100);
  });

  it('accepte une séquence conforme et remonte la première divergence', () => {
    dmxRecorder.start('golden');
    dmxBridge.write('recorder-test', 0, { 1: 255 });
    dmxBridge.write('recorder-test', 0, { 1: 0 });
    const recording = dmxRecorder.stop();
    const golden = [
      { sequence: 0, universe: 0, channels: { 1: 255 } },
      { sequence: 1, universe: 0, channels: { 1: 0 } },
    ];
    expect(() => assertGoldenFrames(recording, golden)).not.toThrow();
    expect(() => assertGoldenFrames(recording, [
      golden[0],
      { sequence: 1, universe: 0, channels: { 1: 1 } },
    ])).toThrow(/channel 1: expected 1, got 0/);
    expect(() => assertGoldenFrames(recording, golden.slice(0, 1))).toThrow(/frame count/);
  });
});
