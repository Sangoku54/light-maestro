/**
 * showmanager-audio-real-data — RÉJOUAGE de la chaîne audio de ShowManager
 * sur les DONNÉES RÉELLES de la machine (userData + autosave + last-audio).
 *
 * Contexte : le bug « l'audio du ShowManager ne joue pas » a résisté à deux
 * fixes parce qu'on raisonner en aveugle. Ce test exécute le VRAI code de
 * résolution (`resolveAudioUrl` + `resolveAudioUrlWithFallback` +
 * `audioUrlToBytes`) contre les VRAIS items de l'autosave et les VRAIS blobs
 * userData, et prouve que chaque item résout une URL audible de bout en
 * bout — ou échoue en nommant l'item fautif.
 *
 * S'auto-skip si le userData n'existe pas (CI, autre machine).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { resolveAudioUrl, resolveAudioUrlWithFallback } from '../utils/project-audio';
import { audioUrlToBytes } from '../utils/audio-cache';

const USER_DATA = process.env.APPDATA
  ? path.join(process.env.APPDATA, 'light-maestro')
  : null;
const HAS_DATA = !!USER_DATA && fs.existsSync(path.join(USER_DATA, 'autosave.json'));

function sniff(bytes: Uint8Array): string {
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return 'RIFF/WAV';
  if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return 'MP3 (ID3)';
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'MP3 (frame sync)';
  if (bytes.length >= 4 && bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return 'FLAC';
  if (bytes.length >= 12 && bytes[0] === 0x66 && bytes[1] === 0x74 && bytes[2] === 0x79 && bytes[3] === 0x70) return 'M4A/AAC';
  return `inconnu (magic ${Buffer.from(bytes.subarray(0, 8)).toString('hex')})`;
}

/** Durée d'un WAV RIFF par scan des chunks (fmt.bytesPerSec + data.length). */
function riffDuration(bytes: Uint8Array): number | null {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 12; // RIFF + size + WAVE
  let bytesPerSec = 0;
  let dataLen = 0;
  while (off + 8 <= bytes.length) {
    const tag = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
    const len = dv.getUint32(off + 4, true);
    if (tag === 'fmt ') bytesPerSec = dv.getUint32(off + 8 + 12, true);
    if (tag === 'data') dataLen = len;
    if (tag !== 'fmt ' && tag !== 'data' && off + 8 + len > bytes.length) break; // chunk corrompu
    off += 8 + len + (len & 1); // padding pair RIFF
  }
  return bytesPerSec > 0 ? dataLen / bytesPerSec : null;
}

interface AudioItem {
  show: string;
  item: any;
}

function collectAudioItems(): AudioItem[] {
  const raw = JSON.parse(fs.readFileSync(path.join(USER_DATA!, 'autosave.json'), 'utf-8'));
  const shows: any[] = raw.showStore?.shows ?? [];
  const out: AudioItem[] = [];
  for (const s of shows) {
    for (const t of s.tracks ?? []) {
      if (t.type !== 'audio') continue;
      for (const it of t.items ?? []) out.push({ show: s.name, item: it });
    }
  }
  return out;
}

describe.skipIf(!HAS_DATA)('ShowManager — chaîne audio sur les données réelles (userData local)', () => {
  const items = collectAudioItems();
  const refItems = items.filter((x) => x.item.audioRef);

  // Précondition DONNÉES (pas produit) : si le projet courant de l'utilisateur
  // ne contient aucun item audio, ce test n'a pas de matière — on le saute
  // plutôt que d'échouer (le show courant peut être un test sans audio).
  it.skipIf(refItems.length === 0)(`chaque item avec audioRef résout une URL et ses octets sont audibles (${refItems.length} items)`, async () => {
    // Le VRAI storage.get du main : lecture du fichier userData/<key>.json.
    const get = async (key: string) => {
      const p = path.join(USER_DATA!, `${key}.json`);
      if (!fs.existsSync(p)) return null;
      try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return null; }
    };

    const softNotes: string[] = [];
    for (const { show, item } of refItems) {
      const url = await resolveAudioUrl({ audioRef: item.audioRef }, get);
      expect(url, `${show}/${item.name} (ref ${item.audioRef})`).toBeTruthy();
      const bytes = await audioUrlToBytes(url);
      expect(bytes, `${show}/${item.name} : octets absents`).toBeTruthy();
      const kind = sniff(new Uint8Array(bytes!));
      expect(kind.startsWith('inconnu'), `${show}/${item.name} : contenu non audio (${kind}, ${bytes!.byteLength} o)`).toBe(false);
      // ContrÔle doux (non bloquant) : durée réelle vs durée de l'item.
      // L'item peut pré-dater le correctif de durée → on note, on ne casse pas.
      if (kind === 'RIFF/WAV') {
        const realSec = riffDuration(new Uint8Array(bytes!));
        if (realSec && Math.abs(item.duration / 1000 - realSec) > 1) {
          softNotes.push(`${show}/${item.name} : item ${Math.round(item.duration / 1000)} s, fichier ${Math.round(realSec)} s (le correctif de durée l'alignera au prochain décodage)`);
        }
      }
    }
    if (softNotes.length) console.log('[real-data] notes de durée :\n  ' + softNotes.join('\n  '));
  });

  it('blob MANQUANT (projet portable) : le registre last-audio réel rattrape les items qui y sont', async () => {
    // Simulation d'une machine SANS blob userData (projet portable) : la
    // résolution doit retomber sur le registre last-audio (clé = nom de
    // l'audio). Le registre est DYNAMIQUE : les entrées > 30 Mo (plafond
    // MAX_REGISTRY_B64 — le blob userData est la source primaire) sont purgées
    // à chaque `lastAudioRemember` — c'est exactement ce qui est arrivé au
    // WAV 167 Mo de cette machine (le blob userData le couvre toujours,
    // vérifié au test 1). On teste donc les items RÉELLEMENT portés par le
    // registre, et le mécanisme de repli avec une entrée de synthèse.
    const lastAudio = JSON.parse(
      fs.readFileSync(path.join(USER_DATA!, 'last-audio.json'), 'utf-8'),
    );
    const regKeys = new Set(Object.keys(lastAudio));
    const covered = items.filter((x) => regKeys.has(x.item.name));
    const oldWindow = (globalThis as any).window;
    (globalThis as any).window = {
      lightMaestro: { storage: { get: async () => null } }, // blob simulé MANQUANT
    };
    try {
      if (covered.length > 0) {
        for (const { show, item } of covered) {
          const url = await resolveAudioUrlWithFallback(
            { ...item, audioFileBase64: undefined },
            { siblings: [], lastAudio, name: item.name },
          );
          expect(url, `last-audio devrait porter « ${item.name} »`).toBeTruthy();
          const bytes = await audioUrlToBytes(url);
          expect(bytes, `octets du secours last-audio (${item.name})`).toBeTruthy();
          const kind = sniff(new Uint8Array(bytes!));
          expect(kind.startsWith('inconnu'), `contenu last-audio illisible (${kind})`).toBe(false);
          console.log(`[real-data] secours last-audio OK : ${show}/${item.name} → ${kind}, ${(bytes!.byteLength / 1e6).toFixed(0)} Mo`);
        }
      } else {
        // Registre vidé des items de l'autosave (purgés par le plafond) :
        // on vérifie le MÉCANISME de repli avec une entrée de synthèse —
        // `resolveAudioUrlWithFallback` doit retourner exactement le b64 du
        // registre, et `audioUrlToBytes` le décoder (atob en procès).
        const syntheticB64 = Buffer.from('RIFF\x24\x00\x00\x00WAVE').toString('base64');
        const syntheticReg = { 'synth-item.wav': { base64: syntheticB64, fileName: 'synth-item.wav', ts: 'now' } };
        const url = await resolveAudioUrlWithFallback(
          { audioRef: 'audio-absent', name: 'synth-item.wav' },
          { siblings: [], lastAudio: syntheticReg, name: 'synth-item.wav' },
        );
        expect(url, 'le repli doit retourner le base64 du registre').toBe(syntheticB64);
        const bytes = await audioUrlToBytes(url);
        expect(bytes, 'octets de synthèse').toBeTruthy();
        expect(String.fromCharCode(...new Uint8Array(bytes!).subarray(0, 4))).toBe('RIFF');
        console.log('[real-data] registre purgé du blob WAV (plafond 30 Mo) — repli testé sur entrée de synthèse : OK');
      }
    } finally {
      if (oldWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = oldWindow;
    }
  });
});
