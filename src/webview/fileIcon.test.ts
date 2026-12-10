import { describe, expect, it } from 'vitest';
import { fileIcon } from './fileIcon';

describe('fileIcon', () => {
  it.each([
    ['a.ts', 'file-code'],
    ['A.TS', 'file-code'],
    ['x.json', 'json'],
    ['README.md', 'markdown'],
    ['logo.PNG', 'file-media'],
    ['a.tar.gz', 'file-zip'],
    ['doc.pdf', 'file-pdf'],
    ['.gitignore', 'file'],
    ['Makefile', 'file'],
  ])('%s → %s', (name, icon) => expect(fileIcon(name, false)).toBe(icon));

  it('binary wins over the extension', () => {
    for (const name of ['a.ts', 'logo.png', 'Makefile']) expect(fileIcon(name, true)).toBe('file-binary');
  });
});
