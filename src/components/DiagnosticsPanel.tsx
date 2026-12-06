import React, { useEffect, useMemo, useState } from 'react';
import { Activity, Download, Play, Square, X } from 'lucide-react';
import { useAppStore } from '../stores/appStore';
import { useShowStore } from '../stores/showStore';
import { loadFixtureDefinitions, type DmxFixtureDefinition } from '../hooks/dmx-cues';
import { dmxBridge } from '../utils/dmx-bridge';
import { syncClock, type SyncClockState } from '../engine/sync-clock';
import { dmxRecorder, downloadDmxRecording, type DmxRecording } from '../engine/dmx-recorder';
import { fixtureChannelValues, fixtureDiagnosticIssues, fixtureUniverseIndex } from '../engine/diagnostics';
import { djBridge } from '../engine/dj-bridge';
import type { DjBridgeState } from '@electron/dj/manager';

export const DiagnosticsPanel: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const fixtures = useShowStore((state) => state.patchedFixtures);
  const universes = useShowStore((state) => state.universes);
  const dryRun = useAppStore((state) => state.dmxDryRun);
  const channelData = useAppStore((state) => state.dmx.channelData);
  const [selectedId, setSelectedId] = useState(fixtures[0]?.id ?? '');
  const [definition, setDefinition] = useState<DmxFixtureDefinition | undefined>();
  const [clock, setClock] = useState<SyncClockState>(syncClock.getState());
  const [outputRunning, setOutputRunning] = useState(false);
  const [lastPush, setLastPush] = useState<{ universe: number; timestamp: number } | null>(null);
  const [recording, setRecording] = useState(dmxRecorder.isRecording());
  const [lastRecording, setLastRecording] = useState<DmxRecording | null>(null);
  const [frameCount, setFrameCount] = useState(0);
  const [dj, setDj] = useState<DjBridgeState | null>(djBridge.getState());
  const [djHost, setDjHost] = useState('127.0.0.1');
  const [djPort, setDjPort] = useState(9000);
  const [djListen, setDjListen] = useState(9001);
  const [djError, setDjError] = useState('');

  const fixture = fixtures.find((candidate) => candidate.id === selectedId) ?? fixtures[0];
  const universeIndex = fixture ? fixtureUniverseIndex(fixture, universes) : -1;

  useEffect(() => {
    if (!fixture) { setDefinition(undefined); return; }
    let alive = true;
    void loadFixtureDefinitions([fixture.fixtureDefId]).then((defs) => {
      if (alive) setDefinition(defs.get(fixture.fixtureDefId));
    }).catch(() => { if (alive) setDefinition(undefined); });
    return () => { alive = false; };
  }, [fixture?.fixtureDefId]);

  useEffect(() => {
    let lastUpdate = 0;
    return syncClock.subscribe((state) => {
      const now = performance.now();
      if (now - lastUpdate > 100) {
        lastUpdate = now;
        setClock(state);
      }
    });
  }, []);

  useEffect(() => {
    const api = (window as any).lightMaestro?.dmx;
    if (!api?.isRunning) return;
    void api.isRunning().then((running: boolean) => setOutputRunning(!!running)).catch(() => setOutputRunning(false));
    const unsubscribe = dmxBridge.onPush((universe) => setLastPush({ universe, timestamp: Date.now() }));
    return () => { unsubscribe(); };
  }, []);

  useEffect(() => {
    if (!recording) return;
    const timer = window.setInterval(() => setFrameCount(dmxRecorder.frameCount()), 250);
    return () => window.clearInterval(timer);
  }, [recording]);

  useEffect(() => djBridge.subscribe((state) => {
    setDj(state);
    setDjHost(state.config.host);
    setDjPort(state.config.port);
    setDjListen(state.config.listen);
    setDjError(state.lastError ?? '');
  }), []);

  const values = useMemo(() => fixture ? fixtureChannelValues(fixture, channelData as any, universeIndex) : {}, [fixture, channelData, universeIndex]);
  const issues = fixture ? fixtureDiagnosticIssues({ fixture, definition, universes, dryRun, outputRunning }) : [];
  const mode = definition?.modes?.[fixture?.modeIndex ?? -1];

  return (
    <div className="fixed inset-0 z-[90] bg-black/70 flex items-center justify-center p-4" onClick={onClose}>
      <div className="w-full max-w-4xl max-h-[90vh] overflow-auto bg-[#111118] border border-gray-700 rounded-xl shadow-2xl" onClick={(event) => event.stopPropagation()}>
        <div className="sticky top-0 bg-[#111118] border-b border-gray-700 px-4 py-3 flex items-center justify-between">
          <div className="flex items-center gap-2"><Activity size={16} className="text-purple-300" /><h2 className="text-sm font-semibold text-white">Diagnostic live</h2></div>
          <button className="text-gray-400 hover:text-white" onClick={onClose} title="Fermer"><X size={16} /></button>
        </div>

        <div className="p-4 grid md:grid-cols-2 gap-4">
          <section className="bg-black/30 rounded-lg p-3 border border-gray-800">
            <label className="text-[10px] uppercase text-gray-500">Fixture</label>
            <select value={fixture?.id ?? ''} onChange={(event) => setSelectedId(event.target.value)} className="w-full mt-1 px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-gray-200">
              {fixtures.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
            {fixture ? (
              <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                <dt className="text-gray-500">Définition</dt><dd className="text-gray-200">{definition ? `${definition.manufacturer} ${definition.model}` : 'Non résolue'}</dd>
                <dt className="text-gray-500">Mode</dt><dd className="text-gray-200">{mode?.name ?? fixture.modeName}</dd>
                <dt className="text-gray-500">Adresse</dt><dd className="text-gray-200">{fixture.startAddress}–{fixture.startAddress + fixture.channelCount - 1}</dd>
                <dt className="text-gray-500">Univers</dt><dd className="text-gray-200">{fixture.universeId} ({universeIndex})</dd>
                <dt className="text-gray-500">Tier</dt><dd className="text-gray-200">{fixture.tier}</dd>
                <dt className="text-gray-500">État</dt><dd className={fixture.enabled === false ? 'text-red-300' : 'text-green-300'}>{fixture.enabled === false ? 'Désactivée' : 'Active'}</dd>
              </dl>
            ) : <p className="text-xs text-gray-500 mt-2">Aucune fixture patchée.</p>}
            <div className="mt-3 space-y-1">
              {issues.length === 0
                ? <p className="text-[11px] text-green-300">Aucune anomalie détectée sur cette fixture.</p>
                : issues.map((issue) => <p key={issue} className="text-[11px] text-amber-300">⚠ {issue}</p>)}
            </div>
          </section>

          <section className="bg-black/30 rounded-lg p-3 border border-gray-800">
            <h3 className="text-xs font-semibold text-gray-200 mb-2">Horloge et sortie</h3>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
              <dt className="text-gray-500">Source</dt><dd className="text-gray-200">{clock.source}</dd>
              <dt className="text-gray-500">BPM</dt><dd className="text-gray-200">{clock.bpm.toFixed(2)}</dd>
              <dt className="text-gray-500">Dérive</dt><dd className={Math.abs(clock.driftMs) > 50 ? 'text-amber-300' : 'text-green-300'}>{clock.driftMs.toFixed(1)} ms</dd>
              <dt className="text-gray-500">Offset</dt><dd className="text-gray-200">{clock.offsetMs.toFixed(1)} ms</dd>
              <dt className="text-gray-500">Sortie matérielle</dt><dd className={dryRun ? 'text-amber-300' : 'text-green-300'}>{dryRun ? 'DRY RUN' : (outputRunning ? 'Active' : 'Arrêtée')}</dd>
              <dt className="text-gray-500">Dernière trame</dt><dd className="text-gray-200">{lastPush ? `U${lastPush.universe} · ${new Date(lastPush.timestamp).toLocaleTimeString()}` : 'Aucune'}</dd>
            </dl>
            <div className="mt-4 flex flex-wrap gap-2">
              {!recording ? (
                <button className="px-3 py-1.5 rounded bg-purple-600/30 text-purple-200 text-[11px] flex items-center gap-1" onClick={() => { dmxRecorder.start(`fixture-${fixture?.name ?? 'show'}`); setRecording(true); setLastRecording(null); }}>
                  <Play size={12} /> Enregistrer
                </button>
              ) : (
                <button className="px-3 py-1.5 rounded bg-red-600/30 text-red-200 text-[11px] flex items-center gap-1" onClick={() => { const result = dmxRecorder.stop(); setLastRecording(result); setRecording(false); }}>
                  <Square size={12} /> Arrêter ({frameCount})
                </button>
              )}
              <button disabled={!lastRecording && dmxRecorder.frameCount() === 0} className="px-3 py-1.5 rounded bg-gray-700 text-gray-200 text-[11px] flex items-center gap-1 disabled:opacity-40" onClick={() => downloadDmxRecording(lastRecording ?? dmxRecorder.current())}>
                <Download size={12} /> Exporter JSON
              </button>
            </div>
          </section>
        </div>

        <section className="mx-4 mb-4 bg-black/30 rounded-lg p-3 border border-gray-800">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-xs font-semibold text-gray-200">VirtualDJ Bridge</h3>
            <button className={`px-2 py-1 rounded text-[10px] ${dj?.config.enabled ? 'bg-green-700/30 text-green-200' : 'bg-gray-700 text-gray-300'}`} onClick={() => {
              if (!dj) return;
              void djBridge.configure({ enabled: !dj.config.enabled }).catch((error) => setDjError(String(error)));
            }}>
              {dj?.config.enabled ? 'Activé' : 'Désactivé'}
            </button>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-[11px]">
            <label className="text-gray-500">Hôte<input value={djHost} onChange={(event) => setDjHost(event.target.value)} className="mt-1 w-full px-2 py-1 bg-gray-800 border border-gray-700 rounded text-gray-200" /></label>
            <label className="text-gray-500">Port DJ<input type="number" value={djPort} onChange={(event) => setDjPort(Number(event.target.value))} className="mt-1 w-full px-2 py-1 bg-gray-800 border border-gray-700 rounded text-gray-200" /></label>
            <label className="text-gray-500">Port écoute<input type="number" value={djListen} onChange={(event) => setDjListen(Number(event.target.value))} className="mt-1 w-full px-2 py-1 bg-gray-800 border border-gray-700 rounded text-gray-200" /></label>
            <label className="text-gray-500">Deck maître<select value={dj?.masterDeck ?? 1} onChange={(event) => { void djBridge.selectMasterDeck(Number(event.target.value)).catch((error) => setDjError(String(error))); }} className="mt-1 w-full px-2 py-1 bg-gray-800 border border-gray-700 rounded text-gray-200">
              {[1, 2, 3, 4].map((deck) => <option key={deck} value={deck}>Deck {deck}</option>)}
            </select></label>
          </div>
          <div className="mt-2 flex items-center gap-2">
            <button className="px-3 py-1.5 rounded bg-purple-600/30 text-purple-200 text-[11px]" onClick={() => {
              void djBridge.configure({ host: djHost, port: djPort, listen: djListen, enabled: true }).catch((error) => setDjError(String(error)));
            }}>Appliquer</button>
            <span className={`text-[11px] ${dj?.connected ? 'text-green-300' : 'text-gray-400'}`}>{dj?.connected ? 'Connecté' : 'En attente de messages OSC'}</span>
            {dj?.master.title && <span className="text-[11px] text-gray-300 truncate">· {dj.master.title} · {dj.master.bpm.toFixed(2)} BPM · {dj.master.elapsed.toFixed(1)} s</span>}
          </div>
          {djError && <p className="mt-2 text-[11px] text-amber-300">⚠ {djError}</p>}
        </section>

        <section className="mx-4 mb-4 bg-black/30 rounded-lg p-3 border border-gray-800">
          <h3 className="text-xs font-semibold text-gray-200 mb-2">Canaux de la fixture</h3>
          {fixture && mode ? (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-1 text-[11px]">
              {mode.channels.map((channel, offset) => {
                const address = fixture.startAddress + offset;
                return <div key={`${channel.name}-${offset}`} className="flex justify-between bg-black/30 rounded px-2 py-1">
                  <span className="text-gray-400">{address} · {channel.name}</span>
                  <span className="text-purple-200 font-mono">{values[address] ?? 0}</span>
                </div>;
              })}
            </div>
          ) : <p className="text-[11px] text-gray-500">Aucun mode de fixture résolu.</p>}
        </section>
      </div>
    </div>
  );
};
