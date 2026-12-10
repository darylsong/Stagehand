// ponytail: a flat extension table. Upgrade to a bundled icon set if users ask for per-language icons.
const icons: Record<string, string> = {};
const add = (icon: string, exts: string) => exts.split(' ').forEach((e) => (icons[e] = icon));
add('json', 'json');
add('markdown', 'md markdown');
add('file-media', 'png jpg jpeg gif svg webp ico bmp');
add('file-zip', 'zip tar gz tgz 7z rar');
add('file-pdf', 'pdf');
add('file-code', 'ts tsx js jsx mjs cjs cs fs vb py go rs java kt c h cpp hpp rb php swift sh ps1 css scss less html xml yaml yml toml vue svelte sql');

/** The codicon name for a file: by its last extension (case-insensitive); `.gitignore` has none. */
export function fileIcon(name: string, binary: boolean): string {
  if (binary) return 'file-binary';
  const dot = name.lastIndexOf('.');
  return (dot > 0 && icons[name.slice(dot + 1).toLowerCase()]) || 'file';
}
