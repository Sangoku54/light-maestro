/**
 * Lecture défensive d'un fichier choisi pour un widget « Play Show ».
 *
 * Accepte un .lmshow (show à la racine) ou le manifeste d'un .lmproj contenant
 * EXACTEMENT un show. Les erreurs sont des codes stables, traduits par l'UI.
 */
export function parseWidgetShowDocument(content: string): any {
  const parsed = JSON.parse(content);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('SHOW_IMPORT_INVALID');
  }

  // Format .lmshow : le show et ses ressources sont à la racine.
  if (Array.isArray((parsed as any).tracks)) return parsed;

  // Format .lmproj (JSON pur ou manifeste déjà extrait par le main process).
  const project = (parsed as any).showStore;
  const shows = project?.shows;
  if (Array.isArray(shows)) {
    if (shows.length === 0) throw new Error('SHOW_IMPORT_EMPTY_PROJECT');
    if (shows.length > 1) throw new Error('SHOW_IMPORT_MULTIPLE_SHOWS');
    const show = shows[0];
    if (!show || !Array.isArray(show.tracks)) throw new Error('SHOW_IMPORT_INVALID');
    return {
      ...show,
      scenes: project.scenes ?? [],
      sceneFolders: project.sceneFolders ?? [],
      chasers: project.chasers ?? [],
      cueLists: project.cueLists ?? [],
      effects: project.effects ?? [],
      patchedFixtures: project.patchedFixtures ?? [],
      universes: project.universes ?? [],
      fixtureGroups: project.fixtureGroups ?? [],
      fixturePositions: project.fixturePositions ?? {},
      fixtureHeightUnit: project.fixtureHeightUnit ?? 'm',
      songPresets: project.songPresets,
      quickShow: (parsed as any).appStore?.quickShow,
      customFixtures: (parsed as any).customFixtures,
    };
  }

  throw new Error('SHOW_IMPORT_INVALID');
}
