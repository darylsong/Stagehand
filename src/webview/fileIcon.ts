import manifest from 'material-icon-theme/dist/material-icons.json';

type Table = Record<string, string>;
const light = manifest.light as unknown as Record<string, Table | undefined>;
const lookup = (kind: string, key: string, isLight: boolean): string | undefined =>
  (isLight ? light[kind]?.[key] : undefined) ?? (manifest as unknown as Record<string, Table>)[kind]![key];

/** Material Icon Theme's icon for a file, resolved as VS Code does: file name, then the longest compound extension. */
// ponytail: no languageIds fallback. Every common extension is already in fileExtensions; add it if a real file shows the generic icon.
export function fileIcon(name: string, isLight: boolean): string {
  const lower = name.toLowerCase();
  const byName = lookup('fileNames', lower, isLight);
  if (byName) return byName;
  const parts = lower.replace(/^\./, '').split('.').slice(1); // a leading dot doesn't start an extension: '.gitignore' has none
  for (let i = 0; i < parts.length; i++) {
    const icon = lookup('fileExtensions', parts.slice(i).join('.'), isLight);
    if (icon) return icon;
  }
  return manifest.file;
}

/** The icon for a folder row, by the last segment of a merged `a/b/c` name. */
export function folderIcon(name: string, expanded: boolean, isLight: boolean): string {
  const key = name.split('/').at(-1)!.toLowerCase();
  return lookup(expanded ? 'folderNamesExpanded' : 'folderNames', key, isLight) ?? (expanded ? manifest.folderExpanded : manifest.folder);
}
