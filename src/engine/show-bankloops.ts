/**
 * show-bankloops.ts — Slots de banques pré-programmées pour les pistes
 * `bankloop` du Show Manager.
 *
 * Matrice COMPLÈTE : 6 packs thématiques (Défaut, EDM, Hip-Hop, Worship,
 * Rock, Disco) × 4 banques (Couleurs, Effets, Matrice RGB, Mix) × 32 slots
 * = 768 slots — les mêmes timelines que la page AutoLoops / l'autoscript
 * (`getThemedBanks(packId)`, cache par signature de patch ET par pack).
 *
 * resourceId d'un item : `bank:<packId>:<banque>:<slot>`.
 * Les items créés avant les packs (`bank:<banque>:<slot>`) restent valides :
 * ils pointent le pack 'default' (alias enregistré dans la map).
 *
 * Le cache est synchrone après le premier build d'un pack : les hôtes qui ne
 * peuvent pas attendre (tick Show Track de l'autoscript) lisent
 * `getShowBankLoopsSync()` et déclenchent le build en fire-and-forget.
 */

import { getThemedBanks } from './bank-loop-player';
import { BANKS, PER_BANK } from './autoloop-banks';
import { BANK_THEMES, THEME_PACKS } from './autoloop-themes';
import type { AutoloopTimeline } from './autoloop-types';

export const DEFAULT_BANK_PACK = 'default';

/** resourceId d'un item `bankloop` : pack + banque (0-3) + slot (0-31). */
export function bankSlotResourceId(packId: string, bank: number, slot: number): string {
  return `bank:${packId}:${bank}:${slot}`;
}

/** resourceId historique (avant les packs) : `bank:<banque>:<slot>` = pack Défaut. */
export function legacyBankSlotResourceId(bank: number, slot: number): string {
  return `bank:${bank}:${slot}`;
}

/** Décode un resourceId d'item bankloop (formes pack et historique). */
export function parseBankSlotResourceId(resourceId: string): { packId: string; bank: number; slot: number } | null {
  const parts = String(resourceId || '').split(':');
  if (parts[0] !== 'bank') return null;
  if (parts.length === 3) {
    const bank = Number(parts[1]);
    const slot = Number(parts[2]);
    if (!Number.isInteger(bank) || !Number.isInteger(slot)) return null;
    return { packId: DEFAULT_BANK_PACK, bank, slot };
  }
  if (parts.length === 4) {
    const bank = Number(parts[2]);
    const slot = Number(parts[3]);
    if (!Number.isInteger(bank) || !Number.isInteger(slot)) return null;
    return { packId: parts[1] || DEFAULT_BANK_PACK, bank, slot };
  }
  return null;
}

export interface BankSlotInfo {
  resourceId: string;
  packId: string;
  packLabel: string;
  bank: number;
  slot: number;
  /** Libellé complet affiché dans le sélecteur (« Couleurs 5 · Bleu »). */
  label: string;
  themeLabel: string;
  /** Durée proposée du bloc (ms) : bars × 4 temps à 120 BPM (min 2 s). */
  duration: number;
}

export interface ShowBankLoops {
  map: Map<string, AutoloopTimeline>;
  slots: BankSlotInfo[];
}

/** Cache par pack (un pack construit n'est pas jeté par le build d'un autre). */
const packCaches = new Map<string, ShowBankLoops>();

/** Fusionne les maps de tous les packs construits (pour computeShowFrame). */
function mergedMap(): Map<string, AutoloopTimeline> {
  const map = new Map<string, AutoloopTimeline>();
  for (const data of packCaches.values()) {
    for (const [id, tl] of data.map) map.set(id, tl);
  }
  return map;
}

/**
 * Construit (ou reconstruit si le patch a changé) les 128 slots d'UN pack.
 * Retourne null si aucune fixture n'est patchée.
 */
export async function ensureShowBankLoops(packId: string = DEFAULT_BANK_PACK): Promise<ShowBankLoops | null> {
  const banks = await getThemedBanks(packId);
  if (!banks) return null;
  const map = new Map<string, AutoloopTimeline>();
  const slots: BankSlotInfo[] = [];
  const packLabel = THEME_PACKS.find((p) => p.id === packId)?.label ?? packId;
  for (let b = 0; b < BANKS; b++) {
    for (let s = 0; s < PER_BANK; s++) {
      const tl = banks.get(b, s);
      if (!tl) continue;
      const resourceId = bankSlotResourceId(packId, b, s);
      map.set(resourceId, tl);
      // Alias historique du pack Défaut : les items `bank:<b>:<s>` créés
      // avant l'arrivée des packs continuent de jouer le même slot.
      if (packId === DEFAULT_BANK_PACK) map.set(legacyBankSlotResourceId(b, s), tl);
      const themeLabel = BANK_THEMES[b]?.label ?? `Banque ${b + 1}`;
      slots.push({
        resourceId,
        packId,
        packLabel,
        bank: b,
        slot: s,
        label: `${themeLabel} ${s + 1} · ${tl.label ?? tl.id}`,
        themeLabel,
        duration: Math.max(2000, Math.round((tl.bars || 8) * 4 * 500)),
      });
    }
  }
  const data: ShowBankLoops = { map, slots };
  packCaches.set(packId, data);
  return data;
}

/**
 * Garantit que tous les packs référencés par les resourceIds d'items sont
 * construits, puis retourne la map fusionnée (prête pour ctx.bankLoops).
 */
export async function ensureShowBankLoopsForItems(resourceIds: string[]): Promise<Map<string, AutoloopTimeline> | null> {
  const packIds = new Set<string>();
  for (const id of resourceIds) {
    const parsed = parseBankSlotResourceId(id);
    if (parsed) packIds.add(parsed.packId);
  }
  if (packIds.size === 0) return mergedMap();
  for (const packId of packIds) {
    if (!packCaches.has(packId)) await ensureShowBankLoops(packId);
  }
  return mergedMap();
}

/** Vue fusionnée synchrone (null tant qu'aucun pack n'a été construit). */
export function getShowBankLoopsSync(): ShowBankLoops | null {
  if (packCaches.size === 0) return null;
  const slots: BankSlotInfo[] = [];
  for (const data of packCaches.values()) slots.push(...data.slots);
  return { map: mergedMap(), slots };
}
