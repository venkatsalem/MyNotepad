/**
 * Local-only password vault: one encrypted file under userData.
 *
 * Crypto: scrypt (random 16-byte salt) derives a 256-bit key from the master
 * password; the whole vault (JSON) is sealed with AES-256-GCM under a fresh
 * random 12-byte IV on every save. The file header (format, version, KDF
 * params, salt) is bound as GCM additional data, so tampering with it fails
 * authentication too. A wrong master password fails the GCM tag check.
 *
 * Only the main process ever sees the key. It is kept in memory while the
 * vault is unlocked and zeroed on lock; the master password itself is never
 * stored. Nothing here logs entry contents or passwords.
 */
import { BrowserWindow, clipboard, ipcMain, IpcMainInvokeEvent, powerMonitor } from 'electron';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { VaultEntry, VaultEntryInput, VaultResult, VaultStatus } from '../shared/types';

const FORMAT = 'mynotepad-vault';
const VERSION = 1;
const KEY_LEN = 32;
// scrypt N=2^17, r=8, p=1: ~128 MiB and a few hundred ms per attempt, which is
// what makes guessing the master password from a stolen file expensive.
const DEFAULT_KDF = { name: 'scrypt' as const, N: 1 << 17, r: 8, p: 1 };
const AUTO_LOCK_MINUTES = 5;
const CLIPBOARD_CLEAR_MS = 30_000;
const MIN_MASTER_LENGTH = 8;

interface KdfParams {
  name: 'scrypt';
  N: number;
  r: number;
  p: number;
}

interface VaultFile {
  format: string;
  version: number;
  kdf: KdfParams;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

interface VaultPlain {
  entries: VaultEntry[];
}

interface Unlocked {
  key: Buffer;
  salt: Buffer;
  kdf: KdfParams;
  entries: VaultEntry[];
}

export interface VaultDeps {
  getWindow: () => BrowserWindow | null;
  writeFileAtomic: (filePath: string, content: string) => void;
  userDataDir: string;
}

let deps: VaultDeps | null = null;
let state: Unlocked | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let clipboardTimer: NodeJS.Timeout | null = null;
let clipboardSecret: string | null = null;
// Serialises vault operations so two saves never interleave.
let queue: Promise<unknown> = Promise.resolve();

function vaultPath(): string {
  if (!deps) throw new Error('Vault not initialised');
  return path.join(deps.userDataDir, 'vault.mnvault');
}

function deriveKey(password: string, salt: Buffer, kdf: KdfParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password.normalize('NFC'),
      salt,
      KEY_LEN,
      { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * kdf.N * kdf.r + 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key))
    );
  });
}

/** Header fields in a fixed order, authenticated as GCM additional data. */
function headerAad(kdf: KdfParams, salt: string): Buffer {
  return Buffer.from(
    JSON.stringify({ format: FORMAT, version: VERSION, kdf: { name: kdf.name, N: kdf.N, r: kdf.r, p: kdf.p }, salt }),
    'utf8'
  );
}

function seal(plain: VaultPlain, key: Buffer, salt: Buffer, kdf: KdfParams): VaultFile {
  const saltB64 = salt.toString('base64');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(headerAad(kdf, saltB64));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(plain), 'utf8'), cipher.final()]);
  return {
    format: FORMAT,
    version: VERSION,
    kdf,
    salt: saltB64,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64')
  };
}

function readVaultFile(): VaultFile {
  let parsed: VaultFile;
  try {
    parsed = JSON.parse(fs.readFileSync(vaultPath(), 'utf8')) as VaultFile;
  } catch {
    throw new UserError('The vault file could not be read.');
  }
  const k = parsed?.kdf;
  // Bounds stop a tampered file from making scrypt eat all memory or CPU.
  const valid =
    parsed?.format === FORMAT &&
    parsed.version === VERSION &&
    k?.name === 'scrypt' &&
    Number.isInteger(k.N) && k.N >= 1 << 14 && k.N <= 1 << 20 && (k.N & (k.N - 1)) === 0 &&
    Number.isInteger(k.r) && k.r >= 1 && k.r <= 16 &&
    Number.isInteger(k.p) && k.p >= 1 && k.p <= 4 &&
    typeof parsed.salt === 'string' &&
    typeof parsed.iv === 'string' &&
    typeof parsed.tag === 'string' &&
    typeof parsed.ciphertext === 'string';
  if (!valid) throw new UserError('The vault file is not in a format this version understands.');
  return parsed;
}

async function open(file: VaultFile, password: string): Promise<Unlocked> {
  const salt = Buffer.from(file.salt, 'base64');
  const kdf: KdfParams = { name: 'scrypt', N: file.kdf.N, r: file.kdf.r, p: file.kdf.p };
  const key = await deriveKey(password, salt, kdf);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'base64'));
    decipher.setAAD(headerAad(kdf, file.salt));
    decipher.setAuthTag(Buffer.from(file.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(file.ciphertext, 'base64')),
      decipher.final()
    ]);
    const data = JSON.parse(plain.toString('utf8')) as VaultPlain;
    plain.fill(0);
    return { key, salt, kdf, entries: Array.isArray(data.entries) ? data.entries : [] };
  } catch {
    key.fill(0);
    throw new UserError('Wrong master password (or the vault file is damaged).');
  }
}

function persist(s: Unlocked): void {
  deps!.writeFileAtomic(vaultPath(), JSON.stringify(seal({ entries: s.entries }, s.key, s.salt, s.kdf)));
}

class UserError extends Error {}

function sorted(entries: VaultEntry[]): VaultEntry[] {
  return [...entries].sort((a, b) =>
    a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })
  );
}

function cleanInput(input: VaultEntryInput): VaultEntryInput {
  const title = String(input?.title ?? '').trim();
  if (!title) throw new UserError('A title is required.');
  return {
    title: title.slice(0, 500),
    password: String(input?.password ?? '').slice(0, 10_000),
    notes: String(input?.notes ?? '').slice(0, 100_000)
  };
}

function checkMaster(pw: unknown): string {
  const s = typeof pw === 'string' ? pw : '';
  if (s.length < MIN_MASTER_LENGTH) {
    throw new UserError(`The master password must be at least ${MIN_MASTER_LENGTH} characters.`);
  }
  return s;
}

function requireUnlocked(): Unlocked {
  if (!state) throw new UserError('The vault is locked.');
  return state;
}

function resetIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = state ? setTimeout(() => lockVault('idle'), AUTO_LOCK_MINUTES * 60_000) : null;
}

function clearCopiedSecret(): void {
  if (clipboardTimer) clearTimeout(clipboardTimer);
  clipboardTimer = null;
  // Only clear if the clipboard still holds what we put there.
  if (clipboardSecret !== null && clipboard.readText() === clipboardSecret) clipboard.clear();
  clipboardSecret = null;
}

export function lockVault(reason: 'user' | 'idle' | 'minimized' | 'system'): void {
  const wasUnlocked = state !== null;
  if (state) {
    state.key.fill(0);
    state = null;
  }
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  clearCopiedSecret();
  const win = deps?.getWindow();
  if (wasUnlocked && win && !win.isDestroyed()) win.webContents.send('vault:locked', reason);
}

/**
 * Runs one vault operation: only for the app's own window, serialised, with
 * user-facing errors returned as { ok: false } and anything else reduced to a
 * generic message (never echoing data).
 */
function handle<A extends unknown[]>(
  channel: string,
  fn: (...args: A) => Promise<VaultEntry[]> | VaultEntry[]
): void {
  ipcMain.handle(channel, (e: IpcMainInvokeEvent, ...args: unknown[]): Promise<VaultResult> => {
    if (e.sender !== deps?.getWindow()?.webContents) {
      return Promise.resolve({ ok: false, error: 'Not allowed.' });
    }
    const run = queue.then(async (): Promise<VaultResult> => {
      try {
        const entries = await fn(...(args as A));
        resetIdleTimer();
        return { ok: true, entries: sorted(entries) };
      } catch (err) {
        if (err instanceof UserError) return { ok: false, error: err.message };
        console.error(`[vault] ${channel} failed: ${(err as NodeJS.ErrnoException)?.code ?? 'error'}`);
        return { ok: false, error: 'The vault operation failed.' };
      }
    });
    queue = run.catch(() => undefined);
    return run;
  });
}

export function registerVault(d: VaultDeps): void {
  deps = d;

  ipcMain.handle('vault:status', (): VaultStatus => ({
    exists: fs.existsSync(vaultPath()),
    unlocked: state !== null,
    autoLockMinutes: AUTO_LOCK_MINUTES
  }));

  handle('vault:create', async (password: unknown) => {
    const pw = checkMaster(password);
    if (fs.existsSync(vaultPath())) throw new UserError('A vault already exists.');
    const salt = crypto.randomBytes(16);
    const kdf = { ...DEFAULT_KDF };
    const key = await deriveKey(pw, salt, kdf);
    const s: Unlocked = { key, salt, kdf, entries: [] };
    persist(s);
    state = s;
    return s.entries;
  });

  handle('vault:unlock', async (password: unknown) => {
    if (state) {
      state.key.fill(0);
      state = null;
    }
    const s = await open(readVaultFile(), typeof password === 'string' ? password : '');
    state = s;
    return s.entries;
  });

  handle('vault:list', () => requireUnlocked().entries);

  handle('vault:add', (input: VaultEntryInput) => {
    const s = requireUnlocked();
    const now = Date.now();
    const entry: VaultEntry = { id: crypto.randomUUID(), ...cleanInput(input), createdMs: now, updatedMs: now };
    const next = { ...s, entries: [...s.entries, entry] };
    persist(next);
    s.entries = next.entries;
    return s.entries;
  });

  handle('vault:update', (id: unknown, input: VaultEntryInput) => {
    const s = requireUnlocked();
    const fields = cleanInput(input);
    if (!s.entries.some((x) => x.id === id)) throw new UserError('That entry no longer exists.');
    const entries = s.entries.map((x) => (x.id === id ? { ...x, ...fields, updatedMs: Date.now() } : x));
    persist({ ...s, entries });
    s.entries = entries;
    return s.entries;
  });

  handle('vault:delete', (id: unknown) => {
    const s = requireUnlocked();
    const entries = s.entries.filter((x) => x.id !== id);
    persist({ ...s, entries });
    s.entries = entries;
    return s.entries;
  });

  handle('vault:changeMaster', async (current: unknown, next: unknown) => {
    const s = requireUnlocked();
    const nextPw = checkMaster(next);
    // Re-verify the current password against the file before replacing the key.
    const check = await open(readVaultFile(), typeof current === 'string' ? current : '');
    check.key.fill(0);
    const salt = crypto.randomBytes(16);
    const kdf = { ...DEFAULT_KDF };
    const key = await deriveKey(nextPw, salt, kdf);
    const replaced: Unlocked = { key, salt, kdf, entries: s.entries };
    persist(replaced);
    s.key.fill(0);
    state = replaced;
    return replaced.entries;
  });

  ipcMain.handle('vault:lock', (e) => {
    if (e.sender === deps?.getWindow()?.webContents) lockVault('user');
  });

  // Renderer reports user activity in the vault view (throttled) so an open,
  // in-use vault does not lock under the user.
  ipcMain.on('vault:touch', (e) => {
    if (state && e.sender === deps?.getWindow()?.webContents) resetIdleTimer();
  });

  ipcMain.handle('vault:copySecret', (e, text: unknown) => {
    if (e.sender !== deps?.getWindow()?.webContents || typeof text !== 'string') return;
    clearCopiedSecret();
    clipboard.writeText(text);
    clipboardSecret = text;
    clipboardTimer = setTimeout(clearCopiedSecret, CLIPBOARD_CLEAR_MS);
  });

  powerMonitor.on('lock-screen', () => lockVault('system'));
  powerMonitor.on('suspend', () => lockVault('system'));
}

/** Lock when the window is minimised or closed. */
export function attachVaultToWindow(win: BrowserWindow): void {
  win.on('minimize', () => lockVault('minimized'));
  win.on('closed', () => lockVault('system'));
}
