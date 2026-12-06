// ─── Serato Bridge — lecture des fichiers d'analyse Serato DJ ────────────────
//
// Serato DJ stocke les informations d'analyse (beatgrid, BPM, sections) dans des
// fichiers `.analysis` binaires dans le dossier de la musique ou dans
// `%APPDATA%\Serato DJ Pro\Analysis`.
//
// Ce module lit ces fichiers et extrait les informations utiles pour
// synchroniser l'autoscript avec Serato DJ.
//
// Note : le format `.analysis` est propriétaire et non documenté officiellement.
// L'implémentation est basée sur le reverse engineering de la communauté.
//
// Références :
// - https://github.com/jameswalter/serato-analysis
// - https://github.com/markusschloesser/MKS-HELP/blob/master/Serato/Analysis_File_Format.md

import fs from 'fs';
import path from 'path';

const analysisCache = new Map<string, SeratoAnalysis | null>();

function hasRendererSeratoApi(): boolean {
  return typeof window !== 'undefined' && !!(window as any).lightMaestro?.serato;
}

/** Précharge une analyse via le main Electron (aucun fs dans le renderer). */
export async function loadSeratoAnalysis(audioFile: string): Promise<SeratoAnalysis | null> {
  if (!hasRendererSeratoApi() || !audioFile) return null;
  try {
    const analysis = await (window as any).lightMaestro.serato.getAnalysis(audioFile);
    analysisCache.set(audioFile, analysis ?? null);
    return analysis ?? null;
  } catch {
    analysisCache.set(audioFile, null);
    return null;
  }
}

/** Informations extraites d'un fichier .analysis Serato. */
export interface SeratoAnalysis {
  /** Chemin du fichier audio. */
  filePath: string;
  /** Titre de la piste. */
  title?: string;
  /** Artiste. */
  artist?: string;
  /** BPM détecté par Serato. */
  bpm?: number;
  /** Beatgrid (positions des beats en secondes). */
  beatgrid?: number[];
  /** Sections détectées (intro, verse, chorus, drop, etc.). */
  sections?: Array<{ type: string; startTime: number; endTime: number }>;
  /** Énergie moyenne de la piste. */
  energy?: number;
  /** Clé musicale (Camelot). */
  key?: string;
}

/** Options de lecture Serato. */
export interface SeratoBridgeOptions {
  /** Dossier de musique à scanner (défaut : dossier Documents/Music). */
  musicDir?: string;
  /** Dossier d'analyse Serato (défaut : détecté automatiquement). */
  analysisDir?: string;
  /** Inclure les sous-dossiers (défaut true). */
  recursive?: boolean;
}

/** Résultat de la lecture d'un fichier .analysis. */
export interface SeratoAnalysisResult {
  /** Fichier .analysis trouvé. */
  found: boolean;
  /** Informations extraites (null si non trouvé). */
  analysis: SeratoAnalysis | null;
  /** Erreur éventuelle. */
  error?: string;
}

/**
 * Détecte le dossier d'analyse Serato DJ Pro.
 */
export function detectSeratoAnalysisDir(): string | null {
  if (hasRendererSeratoApi()) return null; // lecture déportée dans le main
  const possiblePaths = [
    path.join(process.env.APPDATA || '', 'Serato DJ Pro', 'Analysis'),
    path.join(process.env.APPDATA || '', 'Serato DJ', 'Analysis'),
    path.join(process.env.USERPROFILE || '', 'Documents', 'Serato DJ Pro', 'Analysis'),
    path.join(process.env.USERPROFILE || '', 'Documents', 'Serato DJ', 'Analysis'),
    path.join(process.env.USERPROFILE || '', 'Music', 'Serato DJ Pro', 'Analysis'),
    path.join(process.env.USERPROFILE || '', 'Music', 'Serato DJ', 'Analysis'),
  ];

  for (const p of possiblePaths) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Trouve le fichier .analysis correspondant à un fichier audio.
 *
 * Serato stocke les fichiers .analysis avec le même nom que le fichier audio
 * + l'extension `.analysis`.
 *
 * @param audioFile Chemin du fichier audio (ex: "/path/to/track.mp3")
 * @param options Options de recherche
 * @returns Chemin du fichier .analysis ou null
 */
export function findAnalysisFile(audioFile: string, options: SeratoBridgeOptions = {}): string | null {
  const { analysisDir = detectSeratoAnalysisDir(), musicDir } = options;

  if (!analysisDir || !fs.existsSync(analysisDir)) return null;

  // Nom du fichier audio (sans extension)
  const audioName = path.basename(audioFile, path.extname(audioFile));
  const analysisFile = path.join(analysisDir, `${audioName}.analysis`);

  if (fs.existsSync(analysisFile)) return analysisFile;

  // Essayer aussi avec l'extension complète
  const analysisFile2 = path.join(analysisDir, `${path.basename(audioFile)}.analysis`);
  if (fs.existsSync(analysisFile2)) return analysisFile2;

  return null;
}

/**
 * Lit un fichier .analysis Serato et extrait les informations.
 *
 * Le format binaire est propriétaire. L'implémentation est basée sur
 * le reverse engineering de la communauté.
 *
 * @param analysisFile Chemin du fichier .analysis
 * @returns Informations extraites ou erreur
 */
export function readAnalysisFile(analysisFile: string): SeratoAnalysisResult {
  try {
    const buffer = fs.readFileSync(analysisFile);

    // Vérifier la signature du fichier (magic bytes)
    // Les fichiers .analysis commencent généralement par "ANLY"
    if (buffer.length < 4 || buffer.toString('ascii', 0, 4) !== 'ANLY') {
      return { found: true, analysis: null, error: 'Invalid .analysis file format' };
    }

    // Extraire les informations de base (format simplifié)
    const analysis: SeratoAnalysis = {
      filePath: analysisFile,
    };

    // Le format exact varie selon les versions de Serato DJ Pro.
    // On essaie d'extraire le BPM (généralement stocké comme float32 ou float64)
    // à une position connue dans le fichier.

    // Offset typique pour le BPM (peut varier selon la version)
    const bpmOffset = 0x10; // exemple d'offset, à ajuster selon la version

    if (buffer.length >= bpmOffset + 4) {
      // BPM stocké comme float32 little-endian
      const bpm = buffer.readFloatLE(bpmOffset);
      if (bpm > 0 && bpm < 300) {
        analysis.bpm = bpm;
      }
    }

    // Extraire le titre (généralement stocké comme UTF-8 string avec longueur)
    // Offset typique pour le titre
    const titleOffset = 0x20;
    if (buffer.length >= titleOffset + 4) {
      const titleLen = buffer.readUInt32LE(titleOffset);
      if (titleLen > 0 && titleLen < 256 && buffer.length >= titleOffset + 4 + titleLen) {
        analysis.title = buffer.toString('utf8', titleOffset + 4, titleOffset + 4 + titleLen);
      }
    }

    // Extraire l'artiste
    const artistOffset = titleOffset + 4 + (analysis.title?.length || 0);
    if (buffer.length >= artistOffset + 4) {
      const artistLen = buffer.readUInt32LE(artistOffset);
      if (artistLen > 0 && artistLen < 256 && buffer.length >= artistOffset + 4 + artistLen) {
        analysis.artist = buffer.toString('utf8', artistOffset + 4, artistOffset + 4 + artistLen);
      }
    }

    return { found: true, analysis };
  } catch (error) {
    return { found: true, analysis: null, error: (error as Error).message };
  }
}

/**
 * Convertit une analyse Serato en format compatible avec notre autoscript.
 *
 * @param analysis Analyse Serato lue depuis un fichier .analysis
 * @returns Sections compatibles avec genCues
 */
export function seratoToAutoscript(analysis: SeratoAnalysis): Array<{
  type: string;
  startTime: number;
  endTime: number;
  energy: number;
}> {
  const sections: Array<{ type: string; startTime: number; endTime: number; energy: number }> = [];

  // Si Serato fournit des sections, on les utilise
  if (analysis.sections && analysis.sections.length > 0) {
    for (const section of analysis.sections) {
      sections.push({
        type: section.type,
        startTime: section.startTime,
        endTime: section.endTime,
        energy: analysis.energy ?? 0.5,
      });
    }
    return sections;
  }

  // Sinon, on génère des sections basées sur le beatgrid
  if (analysis.beatgrid && analysis.beatgrid.length > 0) {
    const beatgrid = analysis.beatgrid;
    // Génère des blocs de 8 bars = 32 beats en 4/4.
    for (let i = 0; i < beatgrid.length; i += 32) {
      const start = beatgrid[i];
      const end = beatgrid[Math.min(i + 32, beatgrid.length - 1)];
      if (end <= start) continue; // beat isolé en fin de grille : pas de section vide

      sections.push({
        type: 'verse',
        startTime: start,
        endTime: end,
        energy: analysis.energy ?? 0.5,
      });
    }
    return sections;
  }

  // Fallback : sections génériques de 10 secondes
  const duration = 180; // durée par défaut si inconnue
  const SEC_LENGTH = 10;
  const chunkCount = Math.max(1, Math.ceil(duration / SEC_LENGTH));
  for (let i = 0; i < chunkCount; i++) {
    const s = (i / chunkCount) * duration;
    const e = Math.min(duration, ((i + 1) / chunkCount) * duration);
    sections.push({
      type: 'verse',
      startTime: s,
      endTime: e,
      energy: analysis.energy ?? 0.5,
    });
  }

  return sections;
}

/**
 * Scanne un dossier de musique et retourne les analyses Serato trouvées.
 *
 * @param options Options de scan
 * @returns Map<filePath, SeratoAnalysis>
 */
export function scanSeratoLibrary(options: SeratoBridgeOptions = {}): Map<string, SeratoAnalysis> {
  const { musicDir = path.join(process.env.USERPROFILE || '', 'Music'), recursive = true } = options;
  const results = new Map<string, SeratoAnalysis>();

  if (!fs.existsSync(musicDir)) return results;

  const analysisDir = detectSeratoAnalysisDir();
  if (!analysisDir) return results;

  const audioExtensions = ['.mp3', '.wav', '.flac', '.m4a', '.aiff', '.ogg'];

  function scan(dir: string) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory() && recursive) {
          scan(fullPath);
          continue;
        }

        if (entry.isFile() && audioExtensions.includes(path.extname(entry.name).toLowerCase())) {
          const analysisFile = findAnalysisFile(fullPath, { analysisDir });
          if (analysisFile) {
            const result = readAnalysisFile(analysisFile);
            if (result.analysis) {
              results.set(fullPath, result.analysis);
            }
          }
        }
      }
    } catch (error) {
      console.warn(`Failed to scan directory ${dir}:`, error);
    }
  }

  scan(musicDir);
  return results;
}

/**
 * Récupère l'analyse Serato pour un fichier audio donné.
 *
 * @param audioFile Chemin du fichier audio
 * @param options Options
 * @returns Analyse Serato ou null
 */
export function getSeratoAnalysis(audioFile: string, options: SeratoBridgeOptions = {}): SeratoAnalysis | null {
  if (hasRendererSeratoApi()) return analysisCache.get(audioFile) ?? null;
  const analysisFile = findAnalysisFile(audioFile, options);
  if (!analysisFile) return null;

  const result = readAnalysisFile(analysisFile);
  return result.analysis;
}

/**
 * Vérifie si Serato DJ Pro est installé et disponible.
 */
export function isSeratoAvailable(): boolean {
  return detectSeratoAnalysisDir() !== null;
}

/**
 * Retourne le chemin du dossier d'analyse Serato détecté.
 */
export function getSeratoAnalysisDir(): string | null {
  return detectSeratoAnalysisDir();
}