import React, { useMemo, useState } from 'react';
import { X } from 'lucide-react';

export type QuickLibraryKind =
  | 'scene' | 'efx' | 'color' | 'strobe' | 'dimmer'
  | 'chaser' | 'show' | 'matrix' | 'blackout' | 'banks';

const TABS: Array<{ id: QuickLibraryKind; label: string }> = [
  { id: 'scene', label: 'Scènes' },
  { id: 'efx', label: 'EFX' },
  { id: 'color', label: 'Couleur' },
  { id: 'strobe', label: 'Strobe' },
  { id: 'dimmer', label: 'Dimmer' },
  { id: 'chaser', label: 'Chasers' },
  { id: 'show', label: 'Shows' },
  { id: 'matrix', label: 'Matrices' },
  { id: 'blackout', label: 'Blackout' },
  { id: 'banks', label: 'Banques' },
];

const PALETTE = ['#ff0000', '#ff6600', '#ffcc00', '#00ff00', '#00ffff', '#0066ff', '#9900ff', '#ff00ff', '#ffffff'];

export const QuickResourceLibrary: React.FC<{
  scenes: any[];
  effects: any[];
  chasers: any[];
  shows: any[];
  matrices: any[];
  onPick: (kind: QuickLibraryKind, resource?: any) => void;
  onClose: () => void;
}> = ({ scenes, effects, chasers, shows, matrices, onPick, onClose }) => {
  const [tab, setTab] = useState<QuickLibraryKind>('scene');
  const [search, setSearch] = useState('');
  const resources = useMemo(() => {
    if (tab === 'scene') return scenes;
    if (tab === 'efx') return effects;
    if (tab === 'chaser') return chasers;
    if (tab === 'show') return shows;
    if (tab === 'matrix') return matrices;
    return [];
  }, [tab, scenes, effects, chasers, shows, matrices]);
  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return resources;
    return resources.filter((resource) => String(resource.name ?? '').toLowerCase().includes(query));
  }, [resources, search]);

  return (
    <div className="absolute right-3 top-14 z-40 w-[360px] max-w-[calc(100%-24px)] rounded-lg border border-violet-500/30 bg-[#141421] shadow-2xl">
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-gray-700/60">
        <div>
          <div className="text-xs font-semibold text-violet-200">Bibliothèque Show Auto</div>
          <div className="text-[9px] text-gray-500">Insérer les ressources existantes dans les pistes réelles</div>
        </div>
        <button onClick={onClose} className="p-1 rounded text-gray-500 hover:text-white" title="Fermer">
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="flex flex-wrap gap-1 px-2 py-2 border-b border-gray-800/70">
        {TABS.map((item) => (
          <button
            key={item.id}
            onClick={() => setTab(item.id)}
            className={`px-1.5 py-0.5 rounded text-[9px] ${tab === item.id ? 'bg-violet-600/30 text-violet-200' : 'bg-gray-800/60 text-gray-400 hover:text-gray-200'}`}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="p-2">
        {['scene', 'efx', 'chaser', 'show', 'matrix'].includes(tab) && (
          <>
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Filtrer les ressources…"
              className="w-full mb-2 px-2 py-1 rounded bg-gray-800/70 border border-gray-700 text-[10px] text-gray-300 outline-none"
            />
            <div className="max-h-64 overflow-y-auto space-y-1">
              {filtered.map((resource) => (
                <button
                  key={resource.id}
                  onClick={() => onPick(tab, resource)}
                  className="w-full text-left px-2 py-1.5 rounded bg-violet-600/10 border border-violet-500/20 text-[10px] text-violet-200 hover:bg-violet-600/25 truncate"
                  title={resource.name}
                >
                  {resource.name}
                </button>
              ))}
              {filtered.length === 0 && <div className="px-2 py-3 text-[10px] text-gray-600">Aucune ressource dans cet onglet.</div>}
            </div>
          </>
        )}
        {tab === 'color' && (
          <div className="flex flex-wrap gap-2">
            {PALETTE.map((hex) => (
              <button
                key={hex}
                onClick={() => onPick('color', hex)}
                className="w-8 h-8 rounded border border-gray-600 hover:scale-110 transition-transform"
                style={{ backgroundColor: hex }}
                title={`Ajouter un bloc ${hex}`}
              />
            ))}
          </div>
        )}
        {tab === 'strobe' && (
          <button onClick={() => onPick('strobe')} className="w-full px-2 py-2 rounded bg-rose-600/15 border border-rose-500/30 text-rose-200 text-[10px] hover:bg-rose-600/25">
            Ajouter un bloc strobe avec la vitesse courante
          </button>
        )}
        {tab === 'dimmer' && (
          <div className="grid grid-cols-4 gap-1">
            {[25, 50, 75, 100].map((value) => (
              <button key={value} onClick={() => onPick('dimmer', value)} className="px-2 py-2 rounded bg-amber-600/15 border border-amber-500/30 text-amber-200 text-[10px] hover:bg-amber-600/25">
                {value} %
              </button>
            ))}
          </div>
        )}
        {tab === 'blackout' && (
          <button onClick={() => onPick('blackout')} className="w-full px-2 py-2 rounded bg-gray-800 border border-gray-600 text-gray-200 text-[10px] hover:bg-gray-700">
            Configurer un blackout et ses fixtures
          </button>
        )}
        {tab === 'banks' && (
          <button onClick={() => onPick('banks')} className="w-full px-2 py-2 rounded bg-violet-600/20 border border-violet-500/30 text-violet-200 text-[10px] hover:bg-violet-600/30">
            Ouvrir les banques 4×32 et les boucles Auto
          </button>
        )}
      </div>
    </div>
  );
}
