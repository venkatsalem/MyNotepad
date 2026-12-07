# MyNotepad

A minimalist, Notepad++-inspired multi-tab text and code editor built with **Electron**, **React**, **TypeScript**, and **Monaco Editor**.

## Features

- **Multi-Tab Workspace**
  - Independent Monaco editor model per tab (separate Undo/Redo history, cursor position, and scroll state).
  - Drag-and-drop tabs to reorder them; align the tab strip **Left** (default), **Middle**, or **Right** in Settings.
  - Right-click unsaved tabs to rename them inline (with automatic syntax detection if you include an extension like `.md` or `.json`), close other clean tabs, copy full path, or reveal files in Explorer.
  - Middle-click to close tabs; drag and drop files onto the window to open them.
- **Non-Intrusive Find & Replace**
  - Renders directly over the tab strip (`Ctrl+F` / `Ctrl+H`) so the editor viewport never shifts or covers document lines.
  - Supports **Match Case** (`Aa`), **Whole Word** (`ab`), **Regex** (`.*`), live match counts, overview ruler highlights, and undo-friendly **Replace** / **Replace All**.
- **Themes, Look & Feel, and Fonts**
  - Click the top-right gear icon to switch **Theme** (**System**, **Light**, **Dark**), **Look & Feel** (**Modern** slim UI vs **Classic (Thick)** Notepad++-style beveled controls and wide scrollbars), and **Editor Font**.
  - Ships with bundled `JetBrains Mono` (`@fontsource/jetbrains-mono`) plus system presets (`Consolas`, `Cascadia Mono`, `Courier New`, `Lucida Console`), and automatically shows supported **Google Fonts** installed on your machine (Windows, macOS or Linux).
- **Persistence & Windows Integration**
  - Automatically restores open files, unsaved drafts, tab order, window bounds, and preferences across launches (with first-run migration from legacy `%LOCALAPPDATA%\mynotepad\session.txt` drafts if present).
  - Single-instance lock opens files from Explorer directly as new tabs in the running window.
  - Files are saved back in the encoding they were opened with: UTF-8, UTF-8 with BOM, UTF-16 (LE/BE), or Windows-1252 (legacy ANSI), so Windows files such as regedit exports are never converted or corrupted. An ANSI file is saved as UTF-8 only if you type characters ANSI cannot hold. Binary files are refused instead of being opened as garbled text.
  - **File Details:** click the ⓘ in the status bar, press `Alt+Enter`, or right-click a tab → *File Details…* to see the full path, size, created/modified times, read-only state, encoding, line endings, language and line/word/character counts, each copyable. The status bar now shows the file's real encoding.
  - **Crisp text with Windows "Text size":** if you raise *Settings → Accessibility → Text size*, Windows makes the whole page render at a fractional scale (e.g. 110%) and text turns soft. MyNotepad cancels that scale and applies the same factor to its fonts in whole pixels, so text stays sharp and still follows your Text size preference. `Ctrl`/`⌘` + `=` / `-` / `0` zoom the window relative to that base.
  - **Password vault (local only):** the shield button in the toolbar or `Ctrl+Shift+Y` opens a small vault of entries with a title, a password and notes. The first time, you choose a master password; after that you unlock with it. See [Password vault](#password-vault) for how it is protected and its limits.

## Keyboard Shortcuts

| Action | Shortcut |
| --- | --- |
| New Tab | `Ctrl+N` |
| Open File(s) | `Ctrl+O` |
| Save / Save As | `Ctrl+S` / `Ctrl+Shift+S` |
| Reload from Disk | `F5` |
| Close Tab | `Ctrl+W` (or Middle-Click tab) |
| Switch Tabs | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| Find / Replace | `Ctrl+F` / `Ctrl+H` |
| Next / Previous Match | `F3` / `Shift+F3` |
| Toggle Word Wrap | `Alt+Z` |
| Password Vault | `Ctrl+Shift+Y` |
| Close Find Bar / Menu | `Esc` |

## Password vault

The vault is stored in one file, `vault.mnvault`, in MyNotepad's app-data folder (`%APPDATA%\mynotepad` on Windows, next to `session.json`). It never leaves your computer: there is no sync, cloud or network access.

- **Encryption:** a 256-bit key is derived from your master password with scrypt (N=2^17, r=8, p=1, random 16-byte salt), and the whole vault is encrypted with AES-256-GCM using a fresh random IV on every save. The file holds only the salt, KDF settings, IV, authentication tag and ciphertext. Your master password and the key are never written to disk. A wrong password fails the GCM authentication check, and nothing is decrypted.
- **Locking:** use the *Lock* button, or let it lock by itself after 5 minutes without activity in the vault, when the window is minimized, or when the computer locks or sleeps. A copied password is cleared from the clipboard after 30 seconds, if the clipboard still holds it.
- **No recovery:** if you forget the master password, nobody can open the vault, including you. Keep a backup of the password somewhere safe. You can change it from the key button while the vault is unlocked.
- **Limits, honestly:** this protects the file if someone copies it or reads your disk. It does not protect you from malware or anyone using your account *while the vault is unlocked*. Decrypted entries then live in the app's memory, and JavaScript strings cannot be reliably wiped. Windows Clipboard History (`Win+V`) or a clipboard-sync tool may also keep copies of anything you copy. A dedicated password manager offers stronger isolation, autofill and secure backup. Use this vault for convenience, not as the only home of critical secrets. Back up `vault.mnvault` yourself if you need a copy.

## Getting Started

### Prerequisites
- [Node.js](https://nodejs.org/) (v20+ recommended)

### Install & Run in Development

```bash
npm install
npm run dev
```

### Build & Run Production App

```bash
npm start
```

### Package App (Windows & macOS)

```bash
npm run package
```

Packages for your current OS and CPU architecture into `release/` (e.g. `release/MyNotepad-win32-x64/MyNotepad.exe` on Windows or `release/MyNotepad-darwin-arm64/MyNotepad.app` on Apple Silicon macOS). You can also run `npm run package:mac` or `npm run package:win`.

On macOS, build on a Mac. The app icon (`app.icns`) is generated from `app.png` automatically. The app is unsigned by default, so the first launch needs right-click → **Open**; to sign and notarize, set `MACOS_SIGN_IDENTITY` (and `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` for notarization) before packaging.

### Create Desktop & Start Menu Shortcuts (Windows)

```bash
npm run shortcut
```

Supports optional flags: `--desktop`, `--startmenu`, and `--build`.

### Windows Explorer Context Menu

Run [register.bat](register.bat) (or import [context-menu-install.reg](context-menu-install.reg)) to add **Edit with mynotepad** on files and **Open mynotepad here** on folder backgrounds. Run [unregister.bat](unregister.bat) (or import [context-menu-uninstall.reg](context-menu-uninstall.reg)) to remove them.

### GPU Acceleration (off by default)

MyNotepad turns off GPU acceleration to save memory: about 190 MB total instead of about 280 MB, measured on Windows. If scrolling large files feels sluggish on a high-resolution display, turn it back on by launching with `--enable-gpu` or setting the environment variable `MYNOTEPAD_ENABLE_GPU=1`.

## Tech Stack

- **Shell:** Electron
- **UI:** React, TypeScript, Vite, Lucide Icons
- **Editor Engine:** Monaco Editor (`@monaco-editor/react`, `monaco-editor`)

## Contributing

Contributions, bug reports, and feature ideas are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## License

Licensed under the [MIT License](LICENSE).
