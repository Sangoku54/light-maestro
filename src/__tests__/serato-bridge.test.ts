import { describe, it, expect } from 'vitest';
import {
  detectSeratoAnalysisDir,
  findAnalysisFile,
  readAnalysisFile,
  seratoToAutoscript,
  isSeratoAvailable,
  getSeratoAnalysisDir,
} from '../engine/serato-bridge';
import fs from 'fs';
import path from 'path';
import os from 'os';

describe('Serato Bridge — détection dossier', () => {
  it('detectSeratoAnalysisDir retourne null si pas de dossier', () => {
    const dir = detectSeratoAnalysisDir();
    // Sur une machine sans Serato DJ Pro installé, devrait être null
    expect(typeof dir === 'string' || dir === null).toBe(true);
  });

  it('getSeratoAnalysisDir retourne le chemin détecté', () => {
    const dir = getSeratoAnalysisDir();
    expect(typeof dir === 'string' || dir === null).toBe(true);
  });

  it('isSeratoAvailable retourne un boolean', () => {
    const available = isSeratoAvailable();
    expect(typeof available).toBe('boolean');
  });
});

describe('Serato Bridge — lecture fichier .analysis', () => {
  it('findAnalysisFile retourne null si pas de fichier', () => {
    const result = findAnalysisFile('/nonexistent/track.mp3');
    expect(result).toBeNull();
  });

  it('readAnalysisFile retourne une erreur si fichier invalide', () => {
    // Créer un fichier temporaire avec un contenu invalide
    const tmpFile = path.join(os.tmpdir(), 'test-invalid.analysis');
    fs.writeFileSync(tmpFile, 'INVALID');

    const result = readAnalysisFile(tmpFile);
    expect(result.found).toBe(true);
    expect(result.analysis).toBeNull();
    expect(result.error).toBeDefined();

    // Cleanup
    fs.unlinkSync(tmpFile);
  });

  it('readAnalysisFile retourne une erreur si signature invalide', () => {
    // Créer un fichier avec une signature invalide
    const tmpFile = path.join(os.tmpdir(), 'test-invalid-signature.analysis');
    const buffer = Buffer.alloc(100);
    buffer.write('XXXX', 0, 'ascii'); // signature invalide
    fs.writeFileSync(tmpFile, buffer);

    const result = readAnalysisFile(tmpFile);
    expect(result.found).toBe(true);
    expect(result.analysis).toBeNull();
    expect(result.error).toBe('Invalid .analysis file format');

    // Cleanup
    fs.unlinkSync(tmpFile);
  });
});

describe('Serato Bridge — conversion autoscript', () => {
  it('seratoToAutoscript retourne des sections génériques si pas de beatgrid', () => {
    const analysis = {
      filePath: '/path/to/track.mp3',
      title: 'Test Track',
      bpm: 120,
    };

    const sections = seratoToAutoscript(analysis);
    expect(sections.length).toBeGreaterThan(0);
    expect(sections[0].type).toBe('verse');
    expect(sections[0].energy).toBe(0.5);
  });

  it('seratoToAutoscript utilise les sections si fournies', () => {
    const analysis = {
      filePath: '/path/to/track.mp3',
      sections: [
        { type: 'intro', startTime: 0, endTime: 10 },
        { type: 'verse', startTime: 10, endTime: 30 },
        { type: 'chorus', startTime: 30, endTime: 50 },
        { type: 'drop', startTime: 50, endTime: 70 },
      ],
      energy: 0.8,
    };

    const sections = seratoToAutoscript(analysis);
    expect(sections).toHaveLength(4);
    expect(sections[0].type).toBe('intro');
    expect(sections[1].type).toBe('verse');
    expect(sections[2].type).toBe('chorus');
    expect(sections[3].type).toBe('drop');
    expect(sections[0].energy).toBe(0.8);
  });

  it('seratoToAutoscript génère des blocs de 8 bars à partir du beatgrid', () => {
    const analysis = {
      filePath: '/path/to/track.mp3',
      bpm: 120,
      beatgrid: [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20],
    };

    const sections = seratoToAutoscript(analysis);
    expect(sections.length).toBeGreaterThan(0);
    expect(sections[0].type).toBe('verse');
    expect(sections[0].energy).toBe(0.5);
  });

  it('8 bars = 32 beats en 4/4, pas 8 beats', () => {
    const sections = seratoToAutoscript({
      filePath: '/path/to/track.mp3', bpm: 120,
      beatgrid: Array.from({ length: 97 }, (_, index) => index * 0.5),
    });
    expect(sections.map((section) => [section.startTime, section.endTime])).toEqual([
      [0, 16], [16, 32], [32, 48],
    ]);

    const incomplete = seratoToAutoscript({
      filePath: '/path/to/track.mp3', bpm: 120,
      beatgrid: Array.from({ length: 65 }, (_, index) => index * 0.5),
    });
    expect(incomplete.map((section) => [section.startTime, section.endTime])).toEqual([
      [0, 16], [16, 32],
    ]);
  });
});