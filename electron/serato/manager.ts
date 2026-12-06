import fs from 'fs';
import path from 'path';

export interface SeratoAnalysisResult {
  filePath: string;
  title?: string;
  artist?: string;
  bpm?: number;
}

export function detectAnalysisDir(): string | null {
  const candidates = [
    path.join(process.env.APPDATA || '', 'Serato DJ Pro', 'Analysis'),
    path.join(process.env.APPDATA || '', 'Serato DJ', 'Analysis'),
    path.join(process.env.USERPROFILE || '', 'Documents', 'Serato DJ Pro', 'Analysis'),
    path.join(process.env.USERPROFILE || '', 'Documents', 'Serato DJ', 'Analysis'),
    path.join(process.env.USERPROFILE || '', 'Music', 'Serato DJ Pro', 'Analysis'),
    path.join(process.env.USERPROFILE || '', 'Music', 'Serato DJ', 'Analysis'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

export function findAnalysisFile(audioFile: string): string | null {
  const analysisDir = detectAnalysisDir();
  if (!analysisDir) return null;
  const audioName = path.basename(audioFile, path.extname(audioFile));
  const candidates = [
    path.join(analysisDir, `${audioName}.analysis`),
    path.join(analysisDir, `${path.basename(audioFile)}.analysis`),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

export function getSeratoAnalysis(audioFile: string): SeratoAnalysisResult | null {
  const analysisFile = findAnalysisFile(audioFile);
  if (!analysisFile) return null;
  try {
    const buffer = fs.readFileSync(analysisFile);
    if (buffer.length < 4 || buffer.toString('ascii', 0, 4) !== 'ANLY') return null;
    const analysis: SeratoAnalysisResult = { filePath: audioFile };
    if (buffer.length >= 0x14) {
      const bpm = buffer.readFloatLE(0x10);
      if (bpm > 0 && bpm < 300) analysis.bpm = bpm;
    }
    if (buffer.length >= 0x24) {
      const titleLen = buffer.readUInt32LE(0x20);
      if (titleLen > 0 && titleLen < 256 && buffer.length >= 0x24 + titleLen) {
        analysis.title = buffer.toString('utf8', 0x24, 0x24 + titleLen);
      }
      const artistOffset = 0x24 + titleLen;
      if (buffer.length >= artistOffset + 4) {
        const artistLen = buffer.readUInt32LE(artistOffset);
        if (artistLen > 0 && artistLen < 256 && buffer.length >= artistOffset + 4 + artistLen) {
          analysis.artist = buffer.toString('utf8', artistOffset + 4, artistOffset + 4 + artistLen);
        }
      }
    }
    return analysis;
  } catch {
    return null;
  }
}

export function isSeratoAvailable(): boolean {
  return detectAnalysisDir() !== null;
}
