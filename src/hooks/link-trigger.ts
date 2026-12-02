/**
 * Hook Ableton Link — applique l'état Link à l'horloge maître.
 *
 * Monté UNE SEULE FOIS au niveau racine (App.tsx), comme useMidiTriggers.
 *
 * Chaîne complète :
 *   logiciel DJ (rekordbox / Engine DJ / Serato / Live)
 *     → session Link (UDP multicast)
 *       → helper link-helper.exe (GPL-3.0, programme SÉPARÉ)
 *         → socket TCP 127.0.0.1 (lignes JSON ~50 Hz)
 *           → main (electron/link/manager.ts) → IPC `link:state`
 *             → CE hook → horloge maître (tempo + PHASE)
 *
 * Règles (alignées sur le moteur, pas sur une intention) :
 *  - Link n'a autorité que s'il y a au moins un pair sur le réseau ;
 *  - sinon on ne touche NI au tempo NI à la source (le MIDI Clock continue
 *    de fonctionner, le tempo manuel n'est pas écrasé) ;
 *  - quand le transport démarre, les chasers déjà en cours sont re-verrouillés
 *    sur la nouvelle source (comme pour le MIDI clock).
 */

import { useEffect } from 'react';
import { useClockStore, applyExternalClock } from '../stores/clockStore';
import { midiRelockRunningChasers } from '../engine/midi-actions';
import { extrapolateLinkPhase, linkHasAuthority } from '../engine/link-sync';

/**
 * Applique un état Link à l'horloge maître.
 *
 * Exportée pour être testable SANS React (vitest tourne sous node).
 */
export function applyLinkState(st: any, nowMs: number = Date.now()): void {
  if (!st) return;
  const s = useClockStore.getState();
  if (!s.linkEnabled) return; // Link désactivé par l'utilisateur

  const peers = Number(st.peers) || 0;

  // ── Aucun logiciel DJ détecté : Link n'a aucune autorité ──────────────────
  if (!linkHasAuthority(peers)) {
    const wasLink = s.source === 'link';
    useClockStore.setState({
      linkActive: false,
      linkPeers: 0,
      ...(wasLink ? { externalRunning: false, source: 'manual' as const } : {}),
    });
    return;
  }

  // ── Un logiciel DJ est là : Link devient la source ────────────────────────
  const running = st.playing === true;
  const phase = extrapolateLinkPhase(
    {
      bpm: Number(st.bpm),
      phase: Number(st.phase),
      playing: running,
      peers,
      timestamp: Number(st.timestamp),
    },
    nowMs,
  );
  applyExternalClock(Number(st.bpm), 'link', running, phase);
  useClockStore.setState({ linkActive: true, linkPeers: peers });
}

export function useLinkTrigger(): void {
  useEffect(() => {
    const api = (window as any)?.lightMaestro?.link;
    if (!api?.onState) {
      console.debug('[link-trigger] API link indisponible (preload absent) — Link non branché');
      return;
    }

    let wasRunning = false;

    const offState = api.onState((st: any) => {
      applyLinkState(st);
      const after = useClockStore.getState();

      // Le transport démarre : les chasers en cours passent sur le moteur
      // VERROUILLÉ (ils étaient sur leurs timers indépendants → dérive).
      const running = after.source === 'link' && after.externalRunning;
      if (running && !wasRunning) {
        midiRelockRunningChasers();
      }
      wasRunning = running;
    });

    const offStatus = api.onStatus?.((status: any) => {
      if (status?.connected === false) {
        const s = useClockStore.getState();
        useClockStore.setState({
          linkActive: false,
          linkPeers: 0,
          ...(s.source === 'link' ? { externalRunning: false, source: 'manual' as const } : {}),
        });
        wasRunning = false;
      }
    });

    return () => {
      try {
        offState?.();
      } catch {
        /* best effort */
      }
      try {
        offStatus?.();
      } catch {
        /* best effort */
      }
    };
  }, []);
}
