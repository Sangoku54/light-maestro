import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

/**
 * Le backend Link officiel vit dans le main Electron. Le package Node
 * `abletonlink` ne doit jamais être initialisé par le renderer (`process`
 * n'existe pas dans ce contexte et provoquait une erreur au montage Autoloop).
 */
describe('Ableton Link — isolation du renderer', () => {
  it('useAutoloopEngine lit clockStore sans initialiser le package Node', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'src/hooks/use-autoloop-engine.ts'), 'utf8');
    expect(source).not.toContain('initAbletonLink');
    expect(source).not.toContain("from '../engine/ableton-link'");
    expect(source).toContain('masterBpm > 0 ? masterBpm : bpm');
  });

  it('le baril autoloop ne réexporte pas l’ancien backend Node', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'src/engine/autoloop-index.ts'), 'utf8');
    expect(source).not.toContain("export * from './ableton-link'");
  });
});
