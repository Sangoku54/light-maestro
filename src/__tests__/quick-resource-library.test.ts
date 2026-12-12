import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

const COMPONENT = path.join(process.cwd(), 'src/components/QuickResourceLibrary.tsx');
const QUICK_SHOW = path.join(process.cwd(), 'src/views/QuickShowView.tsx');

const componentSource = fs.readFileSync(COMPONENT, 'utf8');
const quickShowSource = fs.readFileSync(QUICK_SHOW, 'utf8');

const ALL_KINDS = ['scene', 'efx', 'color', 'strobe', 'dimmer', 'chaser', 'show', 'matrix', 'blackout', 'banks'];

/**
 * Bibliothèque Show Auto : intégration des scènes, effets, dimmers et
 * programmes préenregistrés dans les pistes AutoScript / Show Auto.
 *
 * Ces tests verrouillent trois régressions réelles :
 *  1. la copie « inline » du composant (qui introduisait un bug de hooks
 *     React et cassait le type `QuickLibraryKind`) ;
 *  2. les hacks `_forceInclude` Motivés par un faux diagnostic de
 *     tree-shaking (Vite minifie les symboles : chercher le nom du
 *     composant dans le bundle ne prouve rien) ;
 *  3. un `return null` conditionnel placé AVANT les hooks, qui fait
 *     exploser React (« Rendered more hooks than during the previous
 *     render ») dès la première ouverture de la bibliothèque.
 */
describe('QuickResourceLibrary — intégration Show Auto', () => {
  it('QuickShowView importe la bibliothèque depuis le fichier canonique', () => {
    expect(quickShowSource).toContain(
      "import { QuickResourceLibrary, type QuickLibraryKind } from '../components/QuickResourceLibrary';",
    );
    // Aucune copie locale du composant dans la vue.
    expect(quickShowSource).not.toMatch(/const\s+QuickResourceLibrary\s*[:=]/);
    expect(quickShowSource).not.toContain('Inline QuickResourceLibrary');
  });

  it('aucun hack de contournement du tree-shaking dans QuickShowView', () => {
    expect(quickShowSource).not.toContain('_forceInclude');
    expect(quickShowSource).not.toMatch(/Math\.random\(\)\s*<\s*0/);
  });

  it('le composant canonique appelle tous ses hooks avant tout return conditionnel', () => {
    const earlyReturn = componentSource.indexOf('if (!isOpen) return null;');
    expect(earlyReturn).toBeGreaterThan(-1);

    const hookCalls = [...componentSource.matchAll(/\b(useState|useMemo|useEffect|useCallback|useRef)\s*\(/g)];
    expect(hookCalls.length).toBeGreaterThan(0);

    const lastHook = Math.max(...hookCalls.map((m) => m.index!));
    // Un return conditionnel avant le dernier hook changerait l'ordre des
    // hooks entre deux rendus → crash React à l'ouverture.
    expect(earlyReturn).toBeGreaterThan(lastHook);
  });

  it('expose les 10 types de ressources attendus', () => {
    const union = componentSource.match(/export type QuickLibraryKind\s*=([\s\S]*?);/);
    expect(union).not.toBeNull();
    for (const kind of ALL_KINDS) {
      expect(union![1]).toContain(`'${kind}'`);
    }
    // Exactement 10 : pas de ressource orpheline dans l'union.
    const declared = [...union![1].matchAll(/'(\w+)'/g)].map((m) => m[1]);
    expect(declared.sort()).toEqual([...ALL_KINDS].sort());
  });

  it('propose un onglet pour chaque type de ressource', () => {
    const tabs = componentSource.match(/const TABS[^=]*=\s*\[([\s\S]*?)\];/);
    expect(tabs).not.toBeNull();
    const tabIds = [...tabs![1].matchAll(/id:\s*'(\w+)'/g)].map((m) => m[1]);
    expect(tabIds.sort()).toEqual([...ALL_KINDS].sort());
  });

  it('handleLibraryPick traite les 9 types de ressource (hors banks, géré par la bibliothèque)', () => {
    const handler = quickShowSource.match(
      /const handleLibraryPick = useCallback\(([\s\S]*?)\n  \}, \[ensureLibraryTrack/,
    );
    expect(handler).not.toBeNull();
    const handledKinds = ALL_KINDS.filter(k => k !== 'banks');
    for (const kind of handledKinds) {
      expect(handler![1]).toContain(`kind === '${kind}'`);
    }
    // 'banks' n'est plus traité ici : l'onglet Banques appelle onPick('scene', scene)
    expect(handler![1]).not.toContain("kind === 'banks'");
  });

  it('la bibliothèque affiche les banques (6 styles × 4 banques × 32 slots + scènes user)', () => {
    const comp = fs.readFileSync(COMPONENT, 'utf8');
    // L'onglet banks doit rendre les styles d'ambiance (Theme Packs)
    expect(comp).toContain("tab === 'banks'");
    expect(comp).toContain('themePacks');
    expect(comp).toContain("onPick('bank-loop'");
    // Pas de bouton "Ouvrir les banques 4×32" (ancien)
    expect(comp).not.toContain('Ouvrir les banques 4');
    // Nouveau: génère les boucles via callback generateBankLoops
    expect(comp).toContain('generateBankLoops');
    expect(comp).toContain('bankLoops');
    expect(comp).toContain('loadingBank');
    expect(comp).toContain("onPick('bank-loop'");
    // Affiche le label et le swatch du loop
    expect(comp).toContain('loop.label');
    expect(comp).toContain('loop.swatch');
    // Affiche les scènes user en bas
    expect(comp).toContain('userBanksData');
    expect(comp).toContain("onPick('scene', scene)");
  });

  it('rend la bibliothèque dans le JSX avec l’état isOpen', () => {
    expect(quickShowSource).toContain('<QuickResourceLibrary');
    expect(quickShowSource).toContain('isOpen={libraryOpen}');
    // Le bouton de la barre d'outils doit exister et piloter l'état.
    expect(quickShowSource).toContain('setLibraryOpen((value) => !value)');
  });

  it('les ressources proviennent bien des stores Show Auto / RGB Matrix', () => {
    expect(quickShowSource).toContain('useShowStore(s => s.scenes)');
    expect(quickShowSource).toContain('useShowStore(s => s.chasers)');
    expect(quickShowSource).toContain('useShowStore(s => s.shows)');
    expect(quickShowSource).toContain('useShowStore(s => s.effects)');
    expect(quickShowSource).toContain('useRgbMatrixStore(s => s.matrices)');
  });

  it('la création de piste et l’insertion partagent le même identifiant', () => {
    // ensureLibraryTrack doit retourner l'id créé, sinon l'entrée est perdue
    // (la piste n'existe pas encore dans le state au moment de l'insertion).
    const ensure = quickShowSource.match(/const ensureLibraryTrack = useCallback\(([\s\S]*?)\n  \}, \[sceneTracks/);
    expect(ensure).not.toBeNull();
    expect(ensure![1]).toMatch(/const id = `library-\$\{kind\}-/);
    expect(ensure![1]).toContain('return id;');

    // Les insertions doivent passer par des updaters fonctionnels pour que
    // l'entrée atterrisse dans la piste créée dans le même batch.
    for (const fn of [
      'handleInsertSceneToTrack',
      'handleInsertEfxToTrack',
      'handleInsertColorToTrack',
      'handleInsertStrobeToTrack',
      'handleInsertDimmerToTrack',
      'handleInsertChaserToTrack',
      'handleInsertShowToTrack',
      'handleInsertMatrixToTrack',
    ]) {
      const body = quickShowSource.match(new RegExp(`const ${fn} = useCallback\\(([\\s\\S]*?)\\n  \\}, \\[`));
      expect(body, fn).not.toBeNull();
      expect(body![1], fn).toMatch(/set\w+Tracks\(prev =>/);
    }
  });
});
