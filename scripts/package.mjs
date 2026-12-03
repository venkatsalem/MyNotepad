import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { packager } from '@electron/packager';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function getArg(name) {
  const prefix = `--${name}=`;
  const match = process.argv.slice(2).find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : null;
}

async function main() {
  const platform = getArg('platform') || process.platform;
  const arch = getArg('arch') || process.arch;

  const options = {
    dir: rootDir,
    name: 'MyNotepad',
    platform,
    arch,
    out: path.join(rootDir, 'release'),
    overwrite: true,
    prune: false,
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
      /^\/.*\.bat$/,
      /^\/.*\.reg$/,
      /^\/\.gitignore$/
    ]
  };

  if (platform === 'win32') {
    const icoPath = path.join(rootDir, 'app.ico');
    if (fs.existsSync(icoPath)) {
      options.icon = icoPath;
    }
    options.win32metadata = {
      CompanyName: 'MyNotepad',
      FileDescription: 'MyNotepad — Modern Multi-Tab Editor',
      ProductName: 'MyNotepad',
      InternalName: 'MyNotepad',
      OriginalFilename: 'MyNotepad.exe'
    };
  } else if (platform === 'darwin') {
    const icnsPath = path.join(rootDir, 'app.icns');
    if (fs.existsSync(icnsPath)) {
      options.icon = icnsPath;
    }
    options.appBundleId = 'com.venkat.mynotepad';
    options.appCategoryType = 'public.app-category.developer-tools';
    options.extendInfo = {
      CFBundleDocumentTypes: [
        {
          CFBundleTypeName: 'Text Document',
          CFBundleTypeRole: 'Editor',
          LSHandlerRank: 'Alternate',
          LSItemContentTypes: [
            'public.plain-text',
            'public.text',
            'public.source-code',
            'public.json',
            'public.xml',
            'public.yaml',
            'net.daringfireball.markdown'
          ]
        }
      ]
    };
  }

  const appPaths = await packager(options);
  console.log('Packaged app to:', appPaths.join(', '));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
