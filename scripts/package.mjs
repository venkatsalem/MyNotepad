import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { packager } from '@electron/packager';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

/**
 * Builds app.icns from app.png if it is missing or older than app.png. An .icns file may embed PNG
 * data directly; the entry type depends on the image size.
 */
function ensureIcns() {
  const icnsPath = path.join(rootDir, 'app.icns');
  const pngPath = path.join(rootDir, 'app.png');
  if (!fs.existsSync(pngPath)) return fs.existsSync(icnsPath) ? icnsPath : null;
  // Regenerate when app.png has changed since the .icns was built.
  if (fs.existsSync(icnsPath) && fs.statSync(icnsPath).mtimeMs >= fs.statSync(pngPath).mtimeMs) {
    return icnsPath;
  }
  const png = fs.readFileSync(pngPath);
  const width = png.readUInt32BE(16);
  const types = { 16: 'icp4', 32: 'icp5', 64: 'icp6', 128: 'ic07', 256: 'ic08', 512: 'ic09', 1024: 'ic10' };
  const type = types[width];
  if (!type) return null;
  const entryHeader = Buffer.alloc(8);
  entryHeader.write(type, 0, 'ascii');
  entryHeader.writeUInt32BE(8 + png.length, 4);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write('icns', 0, 'ascii');
  fileHeader.writeUInt32BE(8 + 8 + png.length, 4);
  fs.writeFileSync(icnsPath, Buffer.concat([fileHeader, entryHeader, png]));
  console.log('Generated', icnsPath);
  return icnsPath;
}

/**
 * Optional macOS signing/notarization, enabled only when the environment
 * provides credentials:
 *   MACOS_SIGN_IDENTITY         e.g. "Developer ID Application: Name (TEAMID)"
 *   APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID   (for notarization)
 */
function macSigningOptions() {
  const opts = {};
  if (process.env.MACOS_SIGN_IDENTITY) {
    opts.osxSign = { identity: process.env.MACOS_SIGN_IDENTITY };
    if (
      process.env.APPLE_ID &&
      process.env.APPLE_APP_SPECIFIC_PASSWORD &&
      process.env.APPLE_TEAM_ID
    ) {
      opts.osxNotarize = {
        appleId: process.env.APPLE_ID,
        appleIdPassword: process.env.APPLE_APP_SPECIFIC_PASSWORD,
        teamId: process.env.APPLE_TEAM_ID
      };
    }
  }
  return opts;
}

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
    if (process.platform !== 'darwin') {
      console.warn(
        'Warning: macOS apps should be packaged on a Mac. Cross-packaging from ' +
          'another OS cannot sign the app and may break framework symlinks.'
      );
    }
    const icnsPath = ensureIcns();
    if (icnsPath) {
      options.icon = icnsPath;
    }
    Object.assign(options, macSigningOptions());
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
  } else {
    const pngPath = path.join(rootDir, 'app.png');
    if (fs.existsSync(pngPath)) {
      options.icon = pngPath;
    }
  }

  const appPaths = await packager(options);
  console.log('Packaged app to:', appPaths.join(', '));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
