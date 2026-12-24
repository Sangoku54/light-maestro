import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * Liste d'entités (scènes, chasers, effets, shows, matrices, banques, audio…)
 * avec champ de recherche par nom.
 *
 * Utilisé dans les modales/menus d'ajout de bloc des pistes additionnelles
 * (QuickShow + ShowManager) : avec ~100 scènes, dépiler la liste complète
 * est interminable — le champ apparaît au-dessus de la liste, autofocus,
 * et filtre en direct (insensible à la casse, sous-chaîne du nom).
 *
 * - Le champ n'apparaît que si la liste fait ≥ `minItems` éléments
 *   (évite de polluer les listes de 3 items).
 * - Les en-têtes de groupe (ex. packs de bankloop) ne s'affichent que
 *   sans recherche active : filtrer par-dessus casserait les groupes.
 * - L'état de recherche est interne au composant : il se réinitialise à
 *   chaque ouverture de la modale (composant monté conditionnellement).
 */
export interface SearchableEntityListProps<T extends { id: string; name: string }> {
  items: T[];
  /** Choix d'une entité (la liste se ferme dans le caller via le handler) */
  onPick: (item: T) => void;
  /** Contenu d'une ligne (icône, suffixe…). Défaut : nom tronqué. */
  renderRow?: (item: T) => React.ReactNode;
  /** Texte indexé par la recherche (défaut : item.name). */
  matchText?: (item: T) => string;
  /** En-tête de groupe optionnel (ex. themeLabel bankloop). */
  groupLabel?: (item: T) => string | undefined;
  /** Classe du bouton de chaque ligne (défaut : style menu compact). */
  rowClass?: string;
  /** Classe du conteneur scrollable de la liste (défaut : max-h-56). */
  listClass?: string;
  /** Classe de l'en-tête de groupe (défaut : style bankloop). */
  groupClass?: string;
  /** Le champ apparaît si items.length ≥ minItems. Défaut 8. */
  minItems?: number;
  /** Placeholder du champ (défaut : t('common.searchByName')). */
  placeholder?: string;
}

const DEFAULT_ROW_CLASS =
  'w-full text-left px-3 py-1.5 text-xs text-gray-300 hover:bg-gray-700/30 flex items-center gap-2 transition-colors';
const DEFAULT_GROUP_CLASS =
  'px-3 pt-2 pb-1 text-[10px] font-bold text-amber-400/80 uppercase tracking-wider border-t border-gray-700/40';

export function SearchableEntityList<T extends { id: string; name: string }>(
  props: SearchableEntityListProps<T>,
) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const q = query.trim().toLowerCase();

  const showSearch = props.items.length >= (props.minItems ?? 8) || q.length > 0;

  // Autofocus quand le champ apparaît : le clic droit ouvre le menu →
  // taper immédiatement, sans cliquer sur le champ.
  useEffect(() => {
    if (showSearch) inputRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filtered = useMemo(() => {
    if (!q) return props.items;
    return props.items.filter((it) =>
      ((props.matchText ? props.matchText(it) : it.name) as string)
        .toLowerCase()
        .includes(q),
    );
  }, [props.items, q, props.matchText]);

  const groupOf = (i: number) =>
    props.groupLabel ? props.groupLabel(props.items[i]) : undefined;

  return (
    <>
      {showSearch && (
        <div className="px-3 py-1.5 border-b border-gray-800/70">
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={props.placeholder ?? t('common.searchByName')}
            className="w-full px-2 py-1.5 bg-gray-800/70 border border-gray-700 rounded text-xs text-gray-200 placeholder-gray-500 focus:border-cyan-600/60 outline-none"
          />
        </div>
      )}
      {filtered.length === 0 ? (
        <div className="px-3 py-2 text-[10px] text-gray-600">{t('common.noResults')}</div>
      ) : (
        <div className={props.listClass ?? 'max-h-56 overflow-y-auto'}>
          {filtered.map((item, idx) => {
            // En-tête de groupe uniquement à la PREMIÈRE ligne du groupe
            // (et jamais en mode filtrage : les groupes seraient fragmentés).
            const grp = q ? undefined : groupOf(idx);
            const showGrp = grp !== undefined && grp !== (idx > 0 ? groupOf(idx - 1) : undefined);
            return (
              <React.Fragment key={item.id}>
                {showGrp && (
                  <div className={props.groupClass ?? DEFAULT_GROUP_CLASS}>{grp}</div>
                )}
                <button
                  onClick={() => props.onPick(item)}
                  title={item.name}
                  className={props.rowClass ?? DEFAULT_ROW_CLASS}
                >
                  {props.renderRow ? props.renderRow(item) : <span className="truncate">{item.name}</span>}
                </button>
              </React.Fragment>
            );
          })}
        </div>
      )}
    </>
  );
}
