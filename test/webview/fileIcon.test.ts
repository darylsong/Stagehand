import { describe, expect, it } from 'vitest';
import manifest from 'material-icon-theme/dist/material-icons.json';
import { fileIcon, folderIcon } from '../../src/webview/fileIcon';

describe('fileIcon', () => {
  it.each([
    ['graph.ts', 'typescript'],
    ['GRAPH.TS', 'typescript'],
    ['graph.test.ts', 'test-ts'],
    ['main.spec.ts', 'test-ts'],
    ['a.d.ts', 'typescript-def'],
    ['index.html', 'html'],
    ['package.json', 'nodejs'],
    ['.gitignore', 'git'],
    ['logo.PNG', 'image'],
    ['noext', manifest.file],
    ['x.unknownext', manifest.file],
  ])('%s → %s', (name, icon) => expect(fileIcon(name, false)).toBe(icon));

  it('uses the light variant only in a light theme', () => {
    const [ext, icon] = Object.entries(manifest.light.fileExtensions)[0]!;
    expect(fileIcon(`x.${ext}`, true)).toBe(icon);
    expect(fileIcon(`x.${ext}`, false)).not.toBe(icon);
  });
});

describe('folderIcon', () => {
  it.each([
    ['src', false, 'folder-src'],
    ['src', true, 'folder-src-open'],
    ['a/b/test', true, 'folder-test-open'],
    ['Core', false, 'folder-core'],
    ['webview', false, 'folder'],
    ['webview', true, manifest.folderExpanded],
  ] as const)('%s expanded=%s → %s', (name, expanded, icon) => expect(folderIcon(name, expanded, false)).toBe(icon));
});
