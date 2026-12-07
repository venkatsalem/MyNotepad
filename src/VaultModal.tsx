import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Plus,
  Search,
  ShieldCheck,
  Shuffle,
  Trash2,
  X
} from 'lucide-react';
import type { VaultEntry, VaultEntryInput, VaultResult } from '../shared/types';

type Screen = 'loading' | 'create' | 'unlock' | 'open' | 'changeMaster';

const LOCK_REASON: Record<string, string> = {
  idle: 'The vault locked itself after a period without activity.',
  minimized: 'The vault locked when the window was minimized.',
  system: 'The vault locked when the computer was locked or went to sleep.'
};

const EMPTY: VaultEntryInput = { title: '', password: '', notes: '' };

function generatePassword(length = 20): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*-_=+?';
  // Rejection sampling keeps every character equally likely.
  const limit = 256 - (256 % chars.length);
  let out = '';
  const buf = new Uint8Array(64);
  while (out.length < length) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < limit && out.length < length) out += chars[b % chars.length];
    }
  }
  return out;
}

interface VaultModalProps {
  onClose: () => void;
}

export const VaultModal: React.FC<VaultModalProps> = ({ onClose }) => {
  const vault = window.myNotepad.vault;
  const [screen, setScreen] = useState<Screen>('loading');
  const [autoLockMinutes, setAutoLockMinutes] = useState(5);
  const [entries, setEntries] = useState<VaultEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Master-password forms
  const [pw1, setPw1] = useState('');
  const [pw2, setPw2] = useState('');
  const [pwCurrent, setPwCurrent] = useState('');

  // Entry list + editor
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null); // null + editing = new entry
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<VaultEntryInput>(EMPTY);
  const [showPassword, setShowPassword] = useState(false);
  const [copied, setCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const clearSecrets = useCallback(() => {
    setEntries([]);
    setForm(EMPTY);
    setSelectedId(null);
    setEditing(false);
    setShowPassword(false);
    setConfirmDelete(false);
    setPw1('');
    setPw2('');
    setPwCurrent('');
  }, []);

  useEffect(() => {
    let cancelled = false;
    void vault.status().then(async (s) => {
      if (cancelled) return;
      setAutoLockMinutes(s.autoLockMinutes);
      if (!s.exists) return setScreen('create');
      if (!s.unlocked) return setScreen('unlock');
      const r = await vault.list();
      if (cancelled) return;
      if (r.ok) {
        setEntries(r.entries);
        setScreen('open');
      } else setScreen('unlock');
    });
    return () => {
      cancelled = true;
    };
  }, [vault]);

  // Locked by the main process (idle, minimize, sleep): drop everything.
  useEffect(
    () =>
      vault.onLocked((reason) => {
        clearSecrets();
        setError(null);
        setNotice(LOCK_REASON[reason] ?? null);
        setScreen('unlock');
      }),
    [vault, clearSecrets]
  );

  // Activity inside the vault keeps it from auto-locking (throttled).
  const lastTouch = useRef(0);
  const onActivity = () => {
    const now = Date.now();
    if (now - lastTouch.current > 15_000) {
      lastTouch.current = now;
      vault.touch();
    }
  };

  const selected = useMemo(
    () => entries.find((e) => e.id === selectedId) ?? null,
    [entries, selectedId]
  );
  const dirty =
    editing &&
    (selected
      ? form.title !== selected.title || form.password !== selected.password || form.notes !== selected.notes
      : form.title !== '' || form.password !== '' || form.notes !== '');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) => e.title.toLowerCase().includes(q) || e.notes.toLowerCase().includes(q)
    );
  }, [entries, query]);

  const run = async (op: () => Promise<VaultResult>): Promise<VaultEntry[] | null> => {
    setBusy(true);
    setError(null);
    try {
      const r = await op();
      if (!r.ok) {
        setError(r.error);
        return null;
      }
      setEntries(r.entries);
      return r.entries;
    } finally {
      setBusy(false);
    }
  };

  const confirmDiscard = () => !dirty || window.confirm('Discard unsaved changes to this entry?');

  const selectEntry = (e: VaultEntry) => {
    if (e.id === selectedId && editing) return;
    if (!confirmDiscard()) return;
    setSelectedId(e.id);
    setForm({ title: e.title, password: e.password, notes: e.notes });
    setEditing(true);
    setShowPassword(false);
    setConfirmDelete(false);
    setError(null);
  };

  const newEntry = () => {
    if (!confirmDiscard()) return;
    setSelectedId(null);
    setForm(EMPTY);
    setEditing(true);
    setShowPassword(false);
    setConfirmDelete(false);
    setError(null);
  };

  const saveEntry = async () => {
    if (!form.title.trim()) {
      setError('A title is required.');
      return;
    }
    if (selected) {
      await run(() => vault.update(selected.id, form));
    } else {
      const before = new Set(entries.map((e) => e.id));
      const after = await run(() => vault.add(form));
      const created = after?.find((e) => !before.has(e.id));
      if (created) setSelectedId(created.id);
    }
  };

  const deleteEntry = async () => {
    if (!selected) return;
    const after = await run(() => vault.remove(selected.id));
    if (after) {
      setSelectedId(null);
      setEditing(false);
      setForm(EMPTY);
      setConfirmDelete(false);
    }
  };

  const lockNow = async () => {
    if (dirty && !window.confirm('Lock and discard unsaved changes to this entry?')) return;
    await vault.lock();
    clearSecrets();
    setNotice(null);
    setError(null);
    setScreen('unlock');
  };

  const close = () => {
    if (!confirmDiscard()) return;
    clearSecrets();
    onClose();
  };

  const submitCreate = async () => {
    if (pw1.length < 6) return setError('Use at least 6 characters.');
    if (pw1 !== pw2) return setError('The two passwords do not match.');
    const r = await run(() => vault.create(pw1));
    if (r) {
      setPw1('');
      setPw2('');
      setScreen('open');
    }
  };

  const submitUnlock = async () => {
    const r = await run(() => vault.unlock(pw1));
    setPw1('');
    if (r) {
      setNotice(null);
      setScreen('open');
    }
  };

  const submitChangeMaster = async () => {
    if (pw1.length < 6) return setError('Use at least 6 characters.');
    if (pw1 !== pw2) return setError('The two new passwords do not match.');
    const r = await run(() => vault.changeMaster(pwCurrent, pw1));
    if (r) {
      setPw1('');
      setPw2('');
      setPwCurrent('');
      setNotice('Master password changed.');
      setScreen('open');
    }
  };

  const copyPassword = () => {
    if (!form.password) return;
    void vault.copySecret(form.password);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (confirmDelete) setConfirmDelete(false);
        else close();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && screen === 'open' && editing) {
        e.preventDefault();
        e.stopPropagation();
        void saveEntry();
      }
    };
    // Capture phase so Ctrl+S saves the entry instead of the editor tab.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  });

  const forgotWarning = (
    <div className="vault-warning">
      There is no recovery: if you forget the master password, the entries in this vault cannot be
      opened by anyone, including you.
    </div>
  );

  const masterForm = (
    mode: 'create' | 'unlock' | 'changeMaster',
    onSubmit: () => void
  ) => (
    <form
      className="vault-master"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) onSubmit();
      }}
    >
      {mode === 'create' && (
        <div className="modal-body">
          Choose a master password for your vault. Entries are encrypted on this computer only and are
          never sent anywhere.
        </div>
      )}
      {mode === 'unlock' && <div className="modal-body">Enter your master password to unlock the vault.</div>}
      {mode === 'changeMaster' && (
        <label className="vault-label">
          Current master password
          <input
            className="vault-input"
            type="password"
            autoFocus
            value={pwCurrent}
            onChange={(e) => setPwCurrent(e.target.value)}
          />
        </label>
      )}
      <label className="vault-label">
        {mode === 'unlock' ? 'Master password' : mode === 'create' ? 'Master password' : 'New master password'}
        <input
          className="vault-input"
          type="password"
          autoFocus={mode !== 'changeMaster'}
          value={pw1}
          onChange={(e) => setPw1(e.target.value)}
        />
      </label>
      {mode !== 'unlock' && (
        <label className="vault-label">
          Repeat it
          <input className="vault-input" type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
        </label>
      )}
      {mode !== 'unlock' && forgotWarning}
      {notice && <div className="vault-notice">{notice}</div>}
      {error && <div className="vault-error">{error}</div>}
      <div className="modal-actions">
        {mode === 'changeMaster' && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              setPw1('');
              setPw2('');
              setPwCurrent('');
              setError(null);
              setScreen('open');
            }}
          >
            Cancel
          </button>
        )}
        <button type="submit" className="btn btn-primary" disabled={busy || !pw1}>
          {busy
            ? mode === 'unlock'
              ? 'Unlocking…'
              : 'Working…'
            : mode === 'create'
              ? 'Create vault'
              : mode === 'unlock'
                ? 'Unlock'
                : 'Change password'}
        </button>
      </div>
    </form>
  );

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        className={`modal-card vault-modal ${screen === 'open' ? 'vault-modal-open' : ''}`}
        onKeyDown={onActivity}
        onMouseDown={onActivity}
        onMouseMove={onActivity}
      >
        <div className="modal-title vault-title">
          <ShieldCheck size={16} />
          <span>
            {screen === 'create'
              ? 'Set up your password vault'
              : screen === 'changeMaster'
                ? 'Change master password'
                : 'Password vault'}
          </span>
          <div className="vault-title-actions">
            {screen === 'open' && (
              <>
                <button
                  className="tool-btn"
                  title="Change master password"
                  onClick={() => {
                    if (!confirmDiscard()) return;
                    setEditing(false);
                    setError(null);
                    setNotice(null);
                    setScreen('changeMaster');
                  }}
                >
                  <KeyRound size={14} />
                </button>
                <button className="btn vault-lock-btn" title="Lock the vault now" onClick={() => void lockNow()}>
                  <Lock size={13} /> Lock
                </button>
              </>
            )}
            <button className="tool-btn" title="Close (Esc)" onClick={close}>
              <X size={14} />
            </button>
          </div>
        </div>

        {screen === 'loading' && <div className="modal-body">Loading…</div>}
        {screen === 'create' && masterForm('create', () => void submitCreate())}
        {screen === 'unlock' && masterForm('unlock', () => void submitUnlock())}
        {screen === 'changeMaster' && masterForm('changeMaster', () => void submitChangeMaster())}

        {screen === 'open' && (
          <div className="vault-layout">
            <div className="vault-sidebar">
              <div className="vault-search">
                <Search size={13} />
                <input
                  placeholder="Search"
                  value={query}
                  autoFocus
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
              <div className="vault-list">
                {filtered.length === 0 && (
                  <div className="vault-empty">{entries.length === 0 ? 'No entries yet.' : 'No matches.'}</div>
                )}
                {filtered.map((e) => (
                  <button
                    key={e.id}
                    className={`vault-list-item ${e.id === selectedId && editing ? 'active' : ''}`}
                    onClick={() => selectEntry(e)}
                    title={e.title}
                  >
                    {e.title}
                  </button>
                ))}
              </div>
              <button className="btn" onClick={newEntry}>
                <Plus size={13} /> New entry
              </button>
            </div>

            <div className="vault-editor">
              {!editing ? (
                <div className="vault-empty vault-editor-empty">
                  {notice ?? 'Select an entry, or create a new one.'}
                  <div className="vault-hint">
                    Locks after {autoLockMinutes} minutes without activity, and when the window is minimized.
                  </div>
                </div>
              ) : (
                <form
                  className="vault-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveEntry();
                  }}
                >
                  <label className="vault-label">
                    Title
                    <input
                      className="vault-input"
                      value={form.title}
                      autoFocus={!selected}
                      onChange={(e) => setForm({ ...form, title: e.target.value })}
                    />
                  </label>
                  <label className="vault-label">
                    Password
                    <div className="vault-password-row">
                      <input
                        className="vault-input vault-mono"
                        type={showPassword ? 'text' : 'password'}
                        value={form.password}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(e) => setForm({ ...form, password: e.target.value })}
                      />
                      <button
                        type="button"
                        className="tool-btn"
                        title={showPassword ? 'Hide password' : 'Show password'}
                        onClick={() => setShowPassword((v) => !v)}
                      >
                        {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                      </button>
                      <button
                        type="button"
                        className="tool-btn"
                        title="Copy password (clipboard clears after 30 seconds)"
                        disabled={!form.password}
                        onClick={copyPassword}
                      >
                        <Copy size={14} />
                      </button>
                      <button
                        type="button"
                        className="tool-btn"
                        title="Generate a random password"
                        onClick={() => {
                          setForm({ ...form, password: generatePassword() });
                          setShowPassword(true);
                        }}
                      >
                        <Shuffle size={14} />
                      </button>
                    </div>
                    {copied && <span className="vault-hint">Copied. The clipboard clears in 30 seconds.</span>}
                  </label>
                  <label className="vault-label vault-notes-label">
                    Notes
                    <textarea
                      className="vault-input vault-notes"
                      value={form.notes}
                      onChange={(e) => setForm({ ...form, notes: e.target.value })}
                    />
                  </label>
                  {error && <div className="vault-error">{error}</div>}
                  <div className="modal-actions">
                    {selected &&
                      (confirmDelete ? (
                        <>
                          <span className="vault-confirm-text">Delete “{selected.title}”?</span>
                          <button type="button" className="btn" onClick={() => setConfirmDelete(false)}>
                            Keep
                          </button>
                          <button type="button" className="btn btn-danger" onClick={() => void deleteEntry()}>
                            <Trash2 size={13} /> Delete
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-danger vault-delete"
                          onClick={() => setConfirmDelete(true)}
                        >
                          <Trash2 size={13} /> Delete
                        </button>
                      ))}
                    <button type="submit" className="btn btn-primary" disabled={busy || !dirty}>
                      {selected ? 'Save' : 'Add entry'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
