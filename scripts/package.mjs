import path from 'path';
import { fileURLToPath } from 'url';
import { packager } from '@electron/packager';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function main() {
  const appPaths = await packager({
    dir: rootDir,
    name: 'MyNotepad',
    platform: 'win32',
    arch: 'x64',
    out: path.join(rootDir, 'release'),
    overwrite: true,
    prune: false,
    icon: path.join(rootDir, 'app.ico'),
    win32metadata: {
      CompanyName: 'MyNotepad',
      FileDescription: 'MyNotepad — Modern Multi-Tab Editor',
      ProductName: 'MyNotepad',
      InternalName: 'MyNotepad',
      OriginalFilename: 'MyNotepad.exe'
    },
    ignore: [
      /^\/src($|\/)/,
      /^\/electron($|\/)/,
      /^\/shared($|\/)/,
      /^\/scripts($|\/)/,
      /^\/\.git($|\/)/,
      /^\/\.github($|\/)/,
      /^\/node_modules($|\/)/,
      /^\/release($|\/)/,
      /^\/tsconfig.*\.json$/,
      /^\/vite\.config\.ts$/,
      /^\/index\.html$/,
      /^\/.*\.md$/,
      /^\/\.gitignore$/
    ]
  });

  console.log('Packaged app to:', appPaths.join(', '));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
