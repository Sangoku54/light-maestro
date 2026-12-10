import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import * as THREE from 'three';
import { readDmxByteForRender } from '../utils/dmx-helpers';
import { beamDirectionWorld } from '../views/Stage3D';

const rad = (degrees: number) => (degrees * Math.PI) / 180;

describe('Stage3D — lecture fidèle du DMX et du faisceau monde', () => {
  it('distingue une adresse jamais écrite d’un byte DMX 0 réel', () => {
    const dense = new Uint8Array(512);
    expect(readDmxByteForRender(dense, {}, 1)).toBeNull();
    expect(readDmxByteForRender(dense, { 1: 0 }, 1)).toBe(0);
    expect(readDmxByteForRender(dense, undefined, 1)).toBe(0);
    dense[0] = 217;
    expect(readDmxByteForRender(dense, { 1: 217 }, 1)).toBe(217);
    expect(readDmxByteForRender(dense, undefined, 0)).toBeNull();
    expect(readDmxByteForRender(dense, undefined, 513)).toBeNull();
  });

  it('la direction inclut le heading du groupe, le pan du bras et le tilt de la tête', () => {
    const root = new THREE.Group();
    const arm = new THREE.Group();
    const head = new THREE.Group();
    const lens = new THREE.Group();
    root.add(arm);
    arm.add(head);
    head.add(lens);
    root.rotation.y = rad(260);
    arm.rotation.y = rad(20);
    head.rotation.x = rad(90);
    root.updateMatrixWorld(true);

    const direction = beamDirectionWorld(lens);
    // heading total = 280°, alpha = 90° : (-sin(280°), 0, -cos(280°)).
    expect(direction.x).toBeCloseTo(-Math.sin(rad(280)), 9);
    expect(direction.y).toBeCloseTo(0, 9);
    expect(direction.z).toBeCloseTo(-Math.cos(rad(280)), 9);

    // La forme fautive (-Z + quaternion local de la tête) pointait vers le haut
    // et ne dépendait ni du heading 260° ni du pan 20°.
    const wrong = new THREE.Vector3(0, 0, -1).applyQuaternion(head.quaternion);
    expect(direction.distanceTo(wrong)).toBeGreaterThan(1);
  });

  it('propage headingManual aux deux resolvers DMX de visée de scène', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'src/hooks/dmx-playback.ts'), 'utf8');
    const propagations = source.match(/headingManual: aimPos\.headingManual/g) ?? [];
    expect(propagations).toHaveLength(2);
  });
});
