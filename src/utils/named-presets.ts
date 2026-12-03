/** Remplace toutes les anciennes versions d'un preset portant ce nom, puis
 * ajoute la nouvelle version. Un nom reste donc UNIQUE dans presets.json. */
export function upsertNamedPreset<T extends { name: string }>(list: readonly T[], preset: T): T[] {
  return [...list.filter((entry) => entry.name !== preset.name), preset];
}
