import React, { useMemo, useState, useCallback } from 'react';
import { X, ChevronRight, Loader2, Palette, Zap, Grid, Layers } from 'lucide-react';

export type QuickLibraryKind =
  | 'scene' | 'efx' | 'color' | 'strobe' | 'dimmer'
  | 'chaser' | 'show' | 'matrix' | 'blackout' | 'banks' | 'bank-loop';

export interface BankLoop {
  slot: number;
  label: string;
  swatch?: string;
}

const TABS: Array<{ id: QuickLibraryKind; label: string; icon: React.ReactNode }> = [
  { id: 'scene', label: 'Scènes', icon: <Layers className="w-3.5 h-3.5" /> },
  { id: 'efx', label: 'EFX', icon: <Zap className="w-3.5 h-3.5" /> },
  { id: 'color', label: 'Couleur', icon: <Palette className="w-3.5 h-3.5" /> },
  { id: 'strobe', label: 'Strobe', icon: <Zap className="w-3.5 h-3.5" /> },
  { id: 'dimmer', label: 'Dimmer', icon: <Palette className="w-3.5 h-3.5" /> },
  { id: 'chaser', label: 'Chasers', icon: <Layers className="w-3.5 h-3.5" /> },
  { id: 'show', label: 'Shows', icon: <Layers className="w-3.5 h-3.5" /> },
  { id: 'matrix', label: 'Matrices', icon: <Grid className="w-3.5 h-3.5" /> },
  { id: 'blackout', label: 'Blackout', icon: <Zap className="w-3.5 h-3.5" /> },
  { id: 'banks', label: 'Banques', icon: <Grid className="w-3.5 h-3.5" /> },
];

const BANK_THEMES = [
  { id: 'couleurs', label: 'Couleurs', hint: 'Look plein : toutes les fixtures dans une même couleur', icon: <Palette className="w-4 h-4" /> },
  { id: 'effets', label: 'Effets', hint: 'Mouvements, strobe, intensité, gobo, prisme, beam, laser', icon: <Zap className="w-4 h-4" /> },
  { id: 'matrice', label: 'Matrice RGB', hint: 'Motifs spatiaux calculés sur la grille des fixtures', icon: <Grid className="w-4 h-4" /> },
  { id: 'mix', label: 'Mix', hint: 'Compilation : couleur + mouvement (+ strobe / respiration)', icon: <Layers className="w-4 h-4" /> },
];

const PALETTE = ['#ff0000', '#ff6600', '#ffcc00', '#00ff00', '#00ffff', '#0066ff', '#9900ff', '#ff00ff', '#ffffff'];

export const QuickResourceLibrary: React.FC<{
  scenes: any[];
  effects: any[];
  chasers: any[];
  shows: any[];
  matrices: any[];
  sceneFolders?: string[];
  themePacks?: readonly { id: string; label: string; hint: string; accent: string }[];
  /** Async function to generate 32 loops for a bank: (packId, bankId) => Promise<BankLoop[]> */
  generateBankLoops?: (packId: string, bankId: string) => Promise<BankLoop[]>;
  onPick: (kind: QuickLibraryKind, resource?: any) => void;
  onClose: () => void;
  isOpen: boolean;
}> = ({ 
  scenes, effects, chasers, shows, matrices, 
  sceneFolders = [], 
  themePacks = [],
  generateBankLoops,
  onPick, onClose, isOpen 
}) => {
  const [tab, setTab] = useState<QuickLibraryKind>('scene');
  const [search, setSearch] = useState('');
  const [selectedPack, setSelectedPack] = useState<string | null>(null);
  const [selectedBank, setSelectedBank] = useState<string | null>(null);
  const [bankLoops, setBankLoops] = useState<BankLoop[]>([]);
  const [loadingBank, setLoadingBank] = useState(false);
  
  // For banks tab: group scenes by folder (user scenes)
  const userBanksData = useMemo(() => {
    const folders = ['Sans dossier', ...sceneFolders];
    return folders.map(folder => {
      const folderScenes = scenes.filter(s => {
        const sceneFolder = s.folder || 'Sans dossier';
        return sceneFolder === folder;
      });
      return { folder, scenes: folderScenes };
    }).filter(g => g.scenes.length > 0);
  }, [scenes, sceneFolders]);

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

  if (!isOpen) return null;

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
            onClick={() => { setTab(item.id); setSelectedPack(null); setSelectedBank(null); }}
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
          <div className="max-h-64 overflow-y-auto">
            {/* Level 1: Theme Packs (6 styles d'ambiance) */}
            {!selectedPack && themePacks.length > 0 && (
              <div className="p-2 space-y-1">
                <div className="px-2 py-1 text-[9px] font-semibold text-violet-300 uppercase tracking-wider">
                  Styles d'ambiance ({themePacks.length})
                </div>
                {themePacks.map((pack) => (
                  <button
                    key={pack.id}
                    onClick={() => setSelectedPack(pack.id)}
                    className="w-full text-left px-2 py-2 rounded bg-violet-600/10 border border-violet-500/20 text-[10px] text-violet-200 hover:bg-violet-600/25 flex items-center justify-between"
                    title={pack.hint}
                  >
                    <span>{pack.label}</span>
                    <ChevronRight className="w-4 h-4 text-gray-500" />
                  </button>
                ))}
              </div>
            )}
            
            {/* Level 2: Banks within selected pack (4 banques) */}
            {selectedPack && !selectedBank && (
              <div className="p-2 space-y-1">
                <div className="flex items-center justify-between px-2 py-1">
                  <div className="px-2 py-1 text-[9px] font-semibold text-violet-300 uppercase tracking-wider">
                    {themePacks.find(p => p.id === selectedPack)?.label} — Banques (4)
                  </div>
                  <button onClick={() => setSelectedPack(null)} className="p-1 text-gray-500 hover:text-white text-[10px]">← Retour</button>
                </div>
                {BANK_THEMES.map((bank) => (
                  <button
                    key={bank.id}
                    onClick={async () => {
                      setSelectedBank(bank.id);
                      setBankLoops([]);
                      if (generateBankLoops) {
                        setLoadingBank(true);
                        try {
                          const loops = await generateBankLoops(selectedPack, bank.id);
                          setBankLoops(loops);
                        } catch (e) {
                          console.error('[QuickResourceLibrary] generateBankLoops failed', e);
                        } finally {
                          setLoadingBank(false);
                        }
                      }
                    }}
                    className="w-full text-left px-2 py-2 rounded bg-cyan-600/10 border border-cyan-500/20 text-[10px] text-cyan-200 hover:bg-cyan-600/25 flex items-center justify-between"
                    title={bank.hint}
                    disabled={loadingBank}
                  >
                    <span className="flex items-center gap-2">{bank.icon} {bank.label}</span>
                    <ChevronRight className="w-4 h-4 text-gray-500" />
                  </button>
                ))}
              </div>
            )}
            
            {/* Level 3: 32 loops in selected bank */}
            {selectedPack && selectedBank && (
              <div className="p-2 space-y-1">
                <div className="flex items-center justify-between px-2 py-1">
                  <div className="px-2 py-1 text-[9px] font-semibold text-violet-300 uppercase tracking-wider">
                    {themePacks.find(p => p.id === selectedPack)?.label} / {BANK_THEMES.find(b => b.id === selectedBank)?.label} (32)
                  </div>
                  <button onClick={() => { setSelectedBank(null); setBankLoops([]); }} className="p-1 text-gray-500 hover:text-white text-[10px]">← Retour</button>
                </div>
                <div className="space-y-0.5 px-1 max-h-48 overflow-y-auto">
                  {loadingBank ? (
                    <div className="flex items-center justify-center py-4">
                      <Loader2 className="w-5 h-5 text-emerald-400 animate-spin" />
                      <span className="ml-2 text-[10px] text-gray-500">Génération des 32 boucles…</span>
                    </div>
                  ) : bankLoops.length === 0 ? (
                    <div className="px-2 py-3 text-[10px] text-gray-600 text-center">Cliquez sur une banque pour générer les boucles</div>
                  ) : (
                    bankLoops.map((loop) => (
                      <button
                        key={loop.slot}
                        onClick={() => onPick('bank-loop', { packId: selectedPack, bankId: selectedBank, slot: loop.slot })}
                        className="w-full text-left px-2 py-1.5 rounded bg-emerald-600/10 border border-emerald-500/20 text-[10px] text-emerald-200 hover:bg-emerald-600/25 truncate flex items-center gap-2"
                        title={loop.label}
                      >
                        {loop.swatch && <span className="w-3 h-3 rounded border border-gray-600 flex-shrink-0" style={{ backgroundColor: loop.swatch }} />}
                        <span>{loop.label}</span>
                        <span className="ml-auto text-[9px] text-gray-500">Slot {loop.slot.toString().padStart(2, '0')}</span>
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
            
            {/* User scenes (folders) - at bottom */}
            {themePacks.length === 0 && userBanksData.length === 0 && (
              <div className="px-2 py-3 text-[10px] text-gray-600">Aucune scène dans les banques.</div>
            )}
            {themePacks.length === 0 && userBanksData.length > 0 && (
              <div className="p-2 space-y-1 border-t border-gray-800">
                <div className="px-2 py-1 text-[9px] font-semibold text-gray-400 uppercase tracking-wider">Vos scènes</div>
                {userBanksData.map((group) => (
                  <div key={group.folder} className="space-y-1">
                    <div className="px-2 py-1 text-[9px] font-semibold text-gray-400 border-b border-gray-700/50">
                      {group.folder} ({group.scenes.length})
                    </div>
                    <div className="space-y-0.5 px-1">
                      {group.scenes.map((scene) => (
                        <button
                          key={scene.id}
                          onClick={() => onPick('scene', scene)}
                          className="w-full text-left px-2 py-1.5 rounded bg-violet-600/10 border border-violet-500/20 text-[10px] text-violet-200 hover:bg-violet-600/25 truncate"
                          title={scene.name}
                        >
                          {scene.name}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
