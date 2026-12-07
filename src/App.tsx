import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Editor from '@monaco-editor/react';
import type * as monaco from 'monaco-editor';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  FilePlus,
  FolderOpen,
  Info,
  Map as MapIcon,
  Minus,
  Monitor,
  Moon,
  Pencil,
  Plus,
  Redo2,
  RefreshCw,
  Replace,
  Save,
  SaveAll,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  Undo2,
  WrapText,
  X
} from 'lucide-react';
import { FileDetailsModal, encodingLabel } from './FileDetailsModal';
import { VaultModal } from './VaultModal';
import {
  AVAILABLE_LANGUAGES,
  detectLanguageFromPath
} from '../shared/languages';
import {
  EditorTab,
  LineEnding,
  LoadedFilePayload,
  TabAlignment,
  ThemePreference,
  UiStyle
} from '../shared/types';

const PLATFORM: string =
  typeof window !== 'undefined' && window.myNotepad?.platform
    ? window.myNotepad.platform
    : typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)
      ? 'darwin'
      : 'win32';

const IS_MAC = PLATFORM === 'darwin';
const IS_WINDOWS = PLATFORM === 'win32';
const DEFAULT_EOL: LineEnding = IS_WINDOWS ? 'CRLF' : 'LF';
const MOD_LABEL = IS_MAC ? '⌘' : 'Ctrl+';
const SHIFT_MOD_LABEL = IS_MAC ? '⇧⌘' : 'Ctrl+Shift+';
const ALT_LABEL = IS_MAC ? '⌥' : 'Alt+';
const REVEAL_LABEL = IS_MAC
  ? 'Reveal in Finder'
  : IS_WINDOWS
    ? 'Reveal in Explorer'
    : 'Show in File Manager';

function makeTabId(): string {
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

type FontFamilyPreset =
  | 'auto'
  | 'jetbrains'
  | 'sfmono'
  | 'menlo'
  | 'monaco'
  | 'consolas'
  | 'cascadia'
  | 'courier'
  | 'lucida';

const FONT_FAMILY_OPTIONS: Array<{
  id: FontFamilyPreset;
  label: string;
  css: string | null;
}> = IS_MAC
  ? [
      { id: 'auto', label: 'Style Default (JetBrains Mono / Menlo)', css: null },
      {
        id: 'jetbrains',
        label: 'JetBrains Mono (Bundled)',
        css: "'JetBrains Mono', Menlo, Monaco, 'Courier New', monospace"
      },
      {
        id: 'sfmono',
        label: 'SF Mono',
        css: "'SF Mono', Menlo, Monaco, monospace"
      },
      {
        id: 'menlo',
        label: 'Menlo',
        css: "Menlo, Monaco, 'Courier New', monospace"
      },
      {
        id: 'monaco',
        label: 'Monaco',
        css: "Monaco, Menlo, 'Courier New', monospace"
      },
      {
        id: 'courier',
        label: 'Courier New',
        css: "'Courier New', Courier, monospace"
      }
    ]
  : [
      { id: 'auto', label: 'Style Default (JetBrains Mono / Consolas)', css: null },
      {
        id: 'jetbrains',
        label: 'JetBrains Mono (Bundled)',
        css: "'JetBrains Mono', Consolas, 'Courier New', monospace"
      },
      {
        id: 'consolas',
        label: 'Consolas',
        css: "Consolas, 'Courier New', monospace"
      },
      {
        id: 'cascadia',
        label: 'Cascadia Mono',
        css: "'Cascadia Mono', Consolas, monospace"
      },
      {
        id: 'courier',
        label: 'Courier New',
        css: "'Courier New', Courier, monospace"
      },
      {
        id: 'lucida',
        label: 'Lucida Console',
        css: "'Lucida Console', Consolas, monospace"
      }
    ];

const BUNDLED_FONT_FAMILIES = new Set(['jetbrains mono']);

const WORD_SEPARATORS = '`~!@#$%^&*()-=+[{]}\\|;:\'",.<>/?';

type FontWeightOption = '200' | '300' | '400' | '500';

const FONT_WEIGHT_OPTIONS: Array<{ id: FontWeightOption; label: string }> = [
  { id: '200', label: 'Extra Light' },
  { id: '300', label: 'Light' },
  { id: '400', label: 'Regular' },
  { id: '500', label: 'Medium' }
];

function isLikelyMonospaceFont(fontCss: string): boolean {
  return /(?:mono|code|consolas|console|courier|menlo|monaco|inconsolata|cousine|recursive|sono|vt323|silkscreen|fixed|terminal)/i.test(
    fontCss
  );
}

function nextUntitledTitle(existingTabs: EditorTab[]): string {
  let n = 1;
  const used = new Set(existingTabs.map((t) => t.title));
  while (used.has(`Untitled-${n}`)) n++;
  return `Untitled-${n}`;
}

interface DiskSnapshot {
  filePath: string;
  mtimeMs: number;
  size: number;
  diskContent: string;
  eol: LineEnding;
  dismissedSignature?: string;
}

type DiskChangePrompt =
  | {
      kind: 'modified';
      tabId: string;
      signature: string;
      diskLoaded: LoadedFilePayload;
    }
  | {
      kind: 'manual-confirm';
      tabId: string;
      diskLoaded: LoadedFilePayload;
    }
  | {
      kind: 'missing';
      tabId: string;
    };

export const App: React.FC = () => {
  const [themePref, setThemePref] = useState<ThemePreference>(() => {
    const saved = localStorage.getItem('mynotepad.theme');
    return saved === 'light' || saved === 'dark' || saved === 'system'
      ? saved
      : 'dark';
  });
  const [uiStyle, setUiStyle] = useState<UiStyle>(() => {
    const saved = localStorage.getItem('mynotepad.uiStyle');
    return saved === 'classic' || saved === 'modern' ? saved : 'modern';
  });
  const [tabAlign, setTabAlign] = useState<TabAlignment>(() => {
    const saved = localStorage.getItem('mynotepad.tabAlign');
    return saved === 'left' || saved === 'center' || saved === 'right'
      ? saved
      : 'left';
  });
  const [fontFamilyPref, setFontFamilyPref] = useState<string>(() => {
    const saved = localStorage.getItem('mynotepad.fontFamily');
    if (!saved) return 'auto';
    if (FONT_FAMILY_OPTIONS.some((f) => f.id === saved)) return saved;
    if (saved.startsWith('google:') && saved.length > 'google:'.length) {
      return saved;
    }
    return 'auto';
  });
  const [installedGoogleFonts, setInstalledGoogleFonts] = useState<string[]>([]);
  const [systemDark, setSystemDark] = useState(() =>
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );
  const [wordWrap, setWordWrap] = useState<boolean>(
    () => localStorage.getItem('mynotepad.wordWrap') !== 'false'
  );
  const [showMinimap, setShowMinimap] = useState<boolean>(
    () => localStorage.getItem('mynotepad.minimap') === 'true'
  );
  const [fontSize, setFontSize] = useState<number>(() => {
    const n = Number(localStorage.getItem('mynotepad.fontSize'));
    return Number.isFinite(n) && n >= 10 && n <= 32 ? n : 14;
  });
  const [textScaleFactor, setTextScaleFactor] = useState<number>(1);
  const effectiveEditorFontSize = Math.round(fontSize * textScaleFactor);
  const [fontWeightPref, setFontWeightPref] = useState<FontWeightOption>(() => {
    const saved = localStorage.getItem('mynotepad.fontWeight');
    return FONT_WEIGHT_OPTIONS.some((w) => w.id === saved)
      ? (saved as FontWeightOption)
      : '400';
  });

  const [tabs, setTabs] = useState<EditorTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>('');
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const [detailsTab, setDetailsTab] = useState<EditorTab | null>(null);

  const [cursorPos, setCursorPos] = useState({ line: 1, column: 1, selected: 0 });
  const [isDragOver, setIsDragOver] = useState(false);
  const [tabMenu, setTabMenu] = useState<{
    x: number;
    y: number;
    tab: EditorTab;
  } | null>(null);
  const [closePromptTab, setClosePromptTab] = useState<EditorTab | null>(null);
  const [diskPromptQueue, setDiskPromptQueue] = useState<DiskChangePrompt[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [showVault, setShowVault] = useState(false);
  const [draggedTabId, setDraggedTabId] = useState<string | null>(null);
  const [dragOverInfo, setDragOverInfo] = useState<{
    tabId: string;
    position: 'before' | 'after';
  } | null>(null);
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const [findOpen, setFindOpen] = useState(false);
  const [showReplace, setShowReplace] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [findError, setFindError] = useState(false);
  const [matchCount, setMatchCount] = useState(0);
  const [currentMatchIdx, setCurrentMatchIdx] = useState(-1);

  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<typeof monaco | null>(null);
  const tabsRef = useRef<EditorTab[]>(tabs);
  const activeTabIdRef = useRef<string>(activeTabId);
  const draggedTabIdRef = useRef<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const matchesRef = useRef<monaco.editor.FindMatch[]>([]);
  const findDecorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const currentMatchIdxRef = useRef<number>(-1);
  currentMatchIdxRef.current = currentMatchIdx;
  const diskSnapshotRef = useRef<Map<string, DiskSnapshot>>(new Map());
  const suppressModelChangeRef = useRef(false);
  const isCheckingDiskRef = useRef(false);
  const recheckDiskQueuedRef = useRef(false);

  tabsRef.current = tabs;
  activeTabIdRef.current = activeTabId;

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const resolvedTheme: 'light' | 'dark' =
    themePref === 'system' ? (systemDark ? 'dark' : 'light') : themePref;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', resolvedTheme);
    localStorage.setItem('mynotepad.theme', themePref);
    void window.myNotepad.setThemeSource(themePref);
  }, [resolvedTheme, themePref]);

  useEffect(() => {
    document.documentElement.setAttribute('data-style', uiStyle);
    localStorage.setItem('mynotepad.uiStyle', uiStyle);
    requestAnimationFrame(() => {
      monacoRef.current?.editor.remeasureFonts();
    });
  }, [uiStyle]);

  useEffect(() => {
    document.documentElement.setAttribute('data-tab-align', tabAlign);
    localStorage.setItem('mynotepad.tabAlign', tabAlign);
  }, [tabAlign]);

  useEffect(() => {
    localStorage.setItem('mynotepad.wordWrap', String(wordWrap));
  }, [wordWrap]);

  useEffect(() => {
    localStorage.setItem('mynotepad.minimap', String(showMinimap));
  }, [showMinimap]);

  const availableMachineGoogleFonts = useMemo(
    () =>
      installedGoogleFonts.filter(
        (name) => !BUNDLED_FONT_FAMILIES.has(name.toLowerCase())
      ),
    [installedGoogleFonts]
  );

  useEffect(() => {
    let active = true;
    void window.myNotepad
      .getInstalledGoogleFonts()
      .then((fonts) => {
        if (!active) return;
        setInstalledGoogleFonts(fonts);
        setFontFamilyPref((prev) => {
          if (!prev.startsWith('google:')) return prev;
          const requested = prev.slice('google:'.length).toLowerCase();
          return fonts.some((f) => f.toLowerCase() === requested) ? prev : 'auto';
        });
      })
      .catch(() => {
        // ignore if font query fails
      });
    return () => {
      active = false;
    };
  }, []);

  const resolvedFontFamily = useMemo(() => {
    const fallback = IS_MAC
      ? "Menlo, Monaco, 'Courier New', monospace"
      : "Consolas, 'Courier New', monospace";
    if (fontFamilyPref.startsWith('google:')) {
      const name = fontFamilyPref.slice('google:'.length).replace(/['"]/g, '');
      if (name) {
        return `'${name}', ${fallback}`;
      }
    }
    const chosen = FONT_FAMILY_OPTIONS.find((f) => f.id === fontFamilyPref);
    if (chosen?.css) return chosen.css;
    if (uiStyle === 'classic') {
      return IS_MAC
        ? "Menlo, Monaco, 'JetBrains Mono', monospace"
        : "Consolas, 'Courier New', 'JetBrains Mono', monospace";
    }
    return `'JetBrains Mono', ${fallback}`;
  }, [fontFamilyPref, uiStyle]);

  useEffect(() => {
    localStorage.setItem('mynotepad.fontFamily', fontFamilyPref);
    const runRemeasure = () => monacoRef.current?.editor.remeasureFonts();
    requestAnimationFrame(runRemeasure);
    if ('fonts' in document) {
      void document.fonts.ready.then(runRemeasure);
    }
  }, [fontFamilyPref, resolvedFontFamily]);

  useEffect(() => {
    let active = true;
    void window.myNotepad
      .getTextScaleFactor()
      .then((scale) => {
        if (active && Number.isFinite(scale) && scale > 0) {
          setTextScaleFactor(scale);
        }
      })
      .catch(() => {});
    const unsubscribe = window.myNotepad.onTextScaleFactorChanged((scale) => {
      if (Number.isFinite(scale) && scale > 0) {
        setTextScaleFactor(scale);
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    document.documentElement.style.setProperty('--text-scale', String(textScaleFactor));
  }, [textScaleFactor]);

  useEffect(() => {
    localStorage.setItem('mynotepad.fontSize', String(fontSize));
  }, [fontSize]);

  useEffect(() => {
    monacoRef.current?.editor.remeasureFonts();
  }, [effectiveEditorFontSize]);

  useEffect(() => {
    localStorage.setItem('mynotepad.fontWeight', fontWeightPref);
    const runRemeasure = () => monacoRef.current?.editor.remeasureFonts();
    requestAnimationFrame(runRemeasure);
    if ('fonts' in document) {
      const primary = resolvedFontFamily.split(',')[0]?.trim() || 'monospace';
      void document.fonts
        .load(`${fontWeightPref} ${effectiveEditorFontSize}px ${primary}`)
        .catch(() => {})
        .finally(runRemeasure);
    }
  }, [fontWeightPref, effectiveEditorFontSize, resolvedFontFamily]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId]
  );

  // Sync window title with active document
  useEffect(() => {
    if (!activeTab) {
      void window.myNotepad.setTitle('MyNotepad');
      return;
    }
    const prefix = activeTab.dirty ? '● ' : '';
    const suffix = activeTab.filePath ? ` (${activeTab.filePath})` : '';
    void window.myNotepad.setTitle(`${prefix}${activeTab.title}${suffix} — MyNotepad`);
  }, [activeTab?.id, activeTab?.title, activeTab?.filePath, activeTab?.dirty]);

  const recordDiskSnapshot = useCallback(
    (
      tabId: string,
      info: {
        filePath: string;
        content: string;
        eol: LineEnding;
        mtimeMs?: number;
        size?: number;
      }
    ) => {
      diskSnapshotRef.current.set(tabId, {
        filePath: info.filePath,
        mtimeMs: info.mtimeMs ?? 0,
        size: info.size ?? 0,
        diskContent: info.content,
        eol: info.eol
      });
    },
    []
  );

  // Open loaded file payload(s) into tabs, deduplicating by filePath
  const openLoadedFiles = useCallback(
    (files: LoadedFilePayload[]) => {
      if (files.length === 0) return;
      setTabs((prev) => {
        const next = [...prev];
        let targetId = activeTabIdRef.current;

        for (const file of files) {
          const existing = next.find(
            (t) =>
              t.filePath &&
              (IS_WINDOWS
                ? t.filePath.toLowerCase() === file.filePath.toLowerCase()
                : t.filePath === file.filePath)
          );
          if (existing) {
            targetId = existing.id;
            continue;
          }
          // Replace single clean empty Untitled tab on file open for neatness
          if (
            next.length === 1 &&
            !next[0].filePath &&
            !next[0].dirty &&
            next[0].content === ''
          ) {
            const oldId = next[0].id;
            disposeMonacoModel(oldId);
            diskSnapshotRef.current.delete(oldId);
            const tab: EditorTab = {
              id: makeTabId(),
              title: file.title,
              filePath: file.filePath,
              content: file.content,
              language: file.language,
              eol: file.eol,
              encoding: file.encoding,
              dirty: false
            };
            recordDiskSnapshot(tab.id, file);
            next[0] = tab;
            targetId = tab.id;
          } else {
            const tab: EditorTab = {
              id: makeTabId(),
              title: file.title,
              filePath: file.filePath,
              content: file.content,
              language: file.language,
              eol: file.eol,
              encoding: file.encoding,
              dirty: false
            };
            recordDiskSnapshot(tab.id, file);
            next.push(tab);
            targetId = tab.id;
          }
        }

        if (targetId) setActiveTabId(targetId);
        return next;
      });
    },
    [recordDiskSnapshot]
  );

  const disposeMonacoModel = (tabId: string) => {
    const m = monacoRef.current;
    if (!m) return;
    const model = m.editor
      .getModels()
      .find((mod) => mod.uri.path.endsWith(`/${tabId}`) || mod.uri.toString() === tabId);
    if (model) model.dispose();
  };

  const applyReloadedFileToTab = useCallback(
    (tabId: string, loaded: LoadedFilePayload) => {
      const m = monacoRef.current;
      const ed = editorRef.current;
      if (m) {
        const model = m.editor
          .getModels()
          .find(
            (mod) =>
              mod.uri.path.endsWith(`/${tabId}`) || mod.uri.toString() === tabId
          );
        if (model) {
          const isCurrentActive =
            activeTabIdRef.current === tabId && ed?.getModel() === model;
          const viewState = isCurrentActive ? ed.saveViewState() : null;
          suppressModelChangeRef.current = true;
          try {
            if (model.getValue() !== loaded.content) {
              model.setValue(loaded.content);
            }
            m.editor.setModelLanguage(model, loaded.language);
          } finally {
            suppressModelChangeRef.current = false;
          }
          if (isCurrentActive && viewState) {
            ed.restoreViewState(viewState);
          }
        }
      }

      recordDiskSnapshot(tabId, loaded);
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                title: loaded.title,
                filePath: loaded.filePath,
                content: loaded.content,
                language: loaded.language,
                eol: loaded.eol,
                encoding: loaded.encoding,
                dirty: false
              }
            : t
        )
      );

      if (activeTabIdRef.current === tabId && ed) {
        requestAnimationFrame(() => {
          const pos = ed.getPosition();
          const sel = ed.getSelection();
          const model = ed.getModel();
          const selected =
            sel && model ? model.getValueInRange(sel).length : 0;
          setCursorPos({
            line: pos?.lineNumber ?? 1,
            column: pos?.column ?? 1,
            selected
          });
        });
      }
    },
    [recordDiskSnapshot]
  );

  const enqueueDiskPrompt = useCallback((prompt: DiskChangePrompt) => {
    setDiskPromptQueue((prev) => {
      const idx = prev.findIndex((p) => p.tabId === prompt.tabId);
      if (idx === -1) return [...prev, prompt];
      const next = [...prev];
      next[idx] = prompt;
      return next;
    });
  }, []);

  const checkFilesOnDisk = useCallback(
    async (targetPaths?: string[]) => {
      if (isCheckingDiskRef.current) {
        recheckDiskQueuedRef.current = true;
        return;
      }
      isCheckingDiskRef.current = true;
      try {
        const currentTabs = tabsRef.current.filter((t) => Boolean(t.filePath));
        const filterSet = targetPaths
          ? new Set(
              targetPaths.map((p) => (IS_WINDOWS ? p.toLowerCase() : p))
            )
          : null;
        const candidateTabs = filterSet
          ? currentTabs.filter(
              (t) =>
                t.filePath &&
                filterSet.has(
                  IS_WINDOWS ? t.filePath.toLowerCase() : t.filePath
                )
            )
          : currentTabs;

        if (candidateTabs.length === 0) return;

        const stats = await window.myNotepad.statFiles(
          candidateTabs.map((t) => t.filePath!)
        );
        const statByPath = new Map(
          stats.map((s) => [
            IS_WINDOWS ? s.filePath.toLowerCase() : s.filePath,
            s
          ])
        );

        for (const tab of candidateTabs) {
          if (!tab.filePath) continue;
          const key = IS_WINDOWS ? tab.filePath.toLowerCase() : tab.filePath;
          const st = statByPath.get(key);
          if (!st) continue;
          const snap = diskSnapshotRef.current.get(tab.id);

          if (!st.exists) {
            if (snap?.dismissedSignature === 'missing') continue;
            enqueueDiskPrompt({ kind: 'missing', tabId: tab.id });
            continue;
          }

          if (
            snap &&
            snap.mtimeMs === st.mtimeMs &&
            snap.size === st.size
          ) {
            continue;
          }

          try {
            const loaded = await window.myNotepad.readFile(tab.filePath);
            const curSnap = diskSnapshotRef.current.get(tab.id);
            if (
              curSnap &&
              loaded.content === curSnap.diskContent &&
              loaded.eol === curSnap.eol
            ) {
              curSnap.mtimeMs = loaded.mtimeMs ?? st.mtimeMs;
              curSnap.size = loaded.size ?? st.size;
              continue;
            }
            if (
              !tab.dirty &&
              loaded.content === tab.content &&
              loaded.eol === tab.eol
            ) {
              recordDiskSnapshot(tab.id, loaded);
              continue;
            }

            const signature = `${loaded.mtimeMs ?? st.mtimeMs}:${loaded.size ?? st.size}:${loaded.content.length}`;
            if (curSnap?.dismissedSignature === signature) continue;

            enqueueDiskPrompt({
              kind: 'modified',
              tabId: tab.id,
              signature,
              diskLoaded: loaded
            });
          } catch {
            // unreadable right now; skip
          }
        }
      } finally {
        isCheckingDiskRef.current = false;
        if (recheckDiskQueuedRef.current) {
          recheckDiskQueuedRef.current = false;
          void checkFilesOnDisk();
        }
      }
    },
    [enqueueDiskPrompt, recordDiskSnapshot]
  );

  const reloadTabFromDisk = useCallback(
    async (tab: EditorTab) => {
      if (!tab.filePath) return;
      try {
        const loaded = await window.myNotepad.readFile(tab.filePath);
        if (tab.dirty) {
          enqueueDiskPrompt({
            kind: 'manual-confirm',
            tabId: tab.id,
            diskLoaded: loaded
          });
          return;
        }
        applyReloadedFileToTab(tab.id, loaded);
        setDiskPromptQueue((prev) => prev.filter((p) => p.tabId !== tab.id));
      } catch {
        enqueueDiskPrompt({ kind: 'missing', tabId: tab.id });
      }
    },
    [applyReloadedFileToTab, enqueueDiskPrompt]
  );

  // Initial load: restore session + open any files passed via CLI / right-click
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const session = await window.myNotepad.loadSession();
      if (cancelled) return;

      let restoredTabs = session.tabs;
      let nextActiveId = session.activeTabId;

      if (restoredTabs.length === 0) {
        const fresh: EditorTab = {
          id: makeTabId(),
          title: 'Untitled-1',
          filePath: null,
          content: '',
          language: 'plaintext',
          eol: DEFAULT_EOL,
          dirty: false
        };
        restoredTabs = [fresh];
        nextActiveId = fresh.id;
      }

      const fileTabs = restoredTabs.filter((t) => Boolean(t.filePath));
      if (fileTabs.length > 0) {
        try {
          const stats = await window.myNotepad.statFiles(
            fileTabs.map((t) => t.filePath!)
          );
          const statByPath = new Map(
            stats.map((s) => [
              IS_WINDOWS ? s.filePath.toLowerCase() : s.filePath,
              s
            ])
          );
          for (const t of fileTabs) {
            if (!t.filePath) continue;
            const st = statByPath.get(
              IS_WINDOWS ? t.filePath.toLowerCase() : t.filePath
            );
            if (!t.dirty && st?.exists) {
              recordDiskSnapshot(t.id, {
                filePath: t.filePath,
                content: t.content,
                eol: t.eol,
                mtimeMs: st.mtimeMs,
                size: st.size
              });
            } else if (t.dirty && st?.exists) {
              try {
                const diskFile = await window.myNotepad.readFile(t.filePath);
                recordDiskSnapshot(t.id, diskFile);
              } catch {
                // ignore unreadable baseline
              }
            }
          }
        } catch {
          // non-fatal
        }
      }
      if (cancelled) return;

      setTabs(restoredTabs);
      setActiveTabId(nextActiveId || restoredTabs[0].id);
      setSessionLoaded(true);

      // Only now: this call also tells the main process the renderer is ready
      // for shell-opened files, which must not race the restore above.
      const initialFiles = await window.myNotepad.getInitialFiles();
      if (cancelled) return;
      if (initialFiles.length > 0) {
        openLoadedFiles(initialFiles);
      }
    })();

    const unsub = window.myNotepad.onOpenFileFromShell((file) => {
      openLoadedFiles([file]);
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [openLoadedFiles, recordDiskSnapshot]);

  const watchedPathsKey = useMemo(() => {
    const paths = Array.from(
      new Set(tabs.map((t) => t.filePath).filter((p): p is string => Boolean(p)))
    ).sort();
    return JSON.stringify(paths);
  }, [tabs]);

  useEffect(() => {
    if (!sessionLoaded) return;
    const paths = JSON.parse(watchedPathsKey) as string[];
    void window.myNotepad.setWatchedPaths(paths);
  }, [watchedPathsKey, sessionLoaded]);

  useEffect(() => {
    if (!sessionLoaded) return;
    const unsubWatch = window.myNotepad.onDiskFilesChanged((changedPaths) => {
      void checkFilesOnDisk(changedPaths);
    });
    const unsubWinFocus = window.myNotepad.onWindowFocused(() => {
      void checkFilesOnDisk();
    });
    const onFocus = () => {
      void checkFilesOnDisk();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      unsubWatch();
      unsubWinFocus();
      window.removeEventListener('focus', onFocus);
    };
  }, [sessionLoaded, checkFilesOnDisk]);

  const activeDiskPrompt = diskPromptQueue[0] ?? null;

  const dismissActiveDiskPrompt = useCallback(() => {
    const prompt = diskPromptQueue[0];
    if (!prompt) return;
    if (prompt.kind === 'modified') {
      const existingSnap = diskSnapshotRef.current.get(prompt.tabId);
      diskSnapshotRef.current.set(prompt.tabId, {
        filePath: existingSnap?.filePath ?? prompt.diskLoaded.filePath,
        mtimeMs: existingSnap?.mtimeMs ?? prompt.diskLoaded.mtimeMs ?? 0,
        size: existingSnap?.size ?? prompt.diskLoaded.size ?? 0,
        diskContent: existingSnap?.diskContent ?? prompt.diskLoaded.content,
        eol: existingSnap?.eol ?? prompt.diskLoaded.eol,
        dismissedSignature: prompt.signature
      });
      setTabs((prev) =>
        prev.map((t) => (t.id === prompt.tabId ? { ...t, dirty: true } : t))
      );
    } else if (prompt.kind === 'missing') {
      const existingSnap = diskSnapshotRef.current.get(prompt.tabId);
      if (existingSnap) {
        existingSnap.dismissedSignature = 'missing';
      }
      setTabs((prev) =>
        prev.map((t) => (t.id === prompt.tabId ? { ...t, dirty: true } : t))
      );
    }
    setDiskPromptQueue((prev) => prev.slice(1));
  }, [diskPromptQueue]);

  useEffect(() => {
    if (!activeDiskPrompt) return;
    const exists = tabsRef.current.some((t) => t.id === activeDiskPrompt.tabId);
    if (!exists) {
      setDiskPromptQueue((prev) => prev.slice(1));
      return;
    }
    setActiveTabId(activeDiskPrompt.tabId);
  }, [activeDiskPrompt?.tabId, activeDiskPrompt?.kind, tabs.length]);

  // Flush the latest edits when the window closes or reloads: the debounced
  // save below may not have run for the last keystrokes.
  const sessionLoadedRef = useRef(false);
  sessionLoadedRef.current = sessionLoaded;
  useEffect(() => {
    const onBeforeUnload = () => {
      if (!sessionLoadedRef.current) return;
      try {
        window.myNotepad.saveSessionSync({
          activeTabId: activeTabIdRef.current,
          tabs: tabsRef.current
        });
      } catch {
        // never block closing
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Persist session + drafts on changes (debounced)
  useEffect(() => {
    if (!sessionLoaded) return;
    const timer = setTimeout(() => {
      void window.myNotepad.saveSession({
        activeTabId,
        tabs
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [tabs, activeTabId, sessionLoaded]);

  // Close context menus / dialogs on outside click / Esc
  useEffect(() => {
    if (!tabMenu && !closePromptTab && !showSettings && !activeDiskPrompt) return;
    const onClick = () => setTabMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setTabMenu(null);
        setClosePromptTab(null);
        setShowSettings(false);
        if (activeDiskPrompt) dismissActiveDiskPrompt();
      }
    };
    window.addEventListener('click', onClick);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', onClick);
      window.removeEventListener('keydown', onKey);
    };
  }, [tabMenu, closePromptTab, showSettings, activeDiskPrompt, dismissActiveDiskPrompt]);

  const handleNewTab = useCallback(() => {
    setTabs((prev) => {
      const fresh: EditorTab = {
        id: makeTabId(),
        title: nextUntitledTitle(prev),
        filePath: null,
        content: '',
        language: 'plaintext',
        eol: DEFAULT_EOL,
        dirty: false
      };
      setActiveTabId(fresh.id);
      return [...prev, fresh];
    });
  }, []);

  const handleOpenFiles = useCallback(async () => {
    const files = await window.myNotepad.openFilesDialog();
    openLoadedFiles(files);
  }, [openLoadedFiles]);

  const saveTab = useCallback(
    async (tab: EditorTab, forceSaveAs = false): Promise<boolean> => {
      // Edits typed while the save was in flight keep the tab dirty.
      const markSaved = (
        t: EditorTab,
        changes: Partial<EditorTab>
      ): EditorTab =>
        t.content === tab.content && t.eol === tab.eol
          ? { ...t, ...changes, dirty: false }
          : { ...t, ...changes };

      try {
        if (tab.filePath && !forceSaveAs) {
          const res = await window.myNotepad.writeFile(
            tab.filePath,
            tab.content,
            tab.eol,
            tab.encoding
          );
          recordDiskSnapshot(tab.id, {
            filePath: res.filePath,
            content: tab.content,
            eol: tab.eol,
            mtimeMs: res.mtimeMs,
            size: res.size
          });
          setDiskPromptQueue((prev) => prev.filter((p) => p.tabId !== tab.id));
          setTabs((prev) =>
            prev.map((t) =>
              t.id === tab.id
                ? markSaved(t, {
                    title: res.title,
                    language: res.language,
                    encoding: res.encoding
                  })
                : t
            )
          );
          return true;
        }

        const saved = await window.myNotepad.saveFileDialog(
          tab.title,
          tab.content,
          tab.eol,
          tab.encoding
        );
        if (!saved) return false;

        recordDiskSnapshot(tab.id, {
          filePath: saved.filePath,
          content: tab.content,
          eol: tab.eol,
          mtimeMs: saved.mtimeMs,
          size: saved.size
        });
        setDiskPromptQueue((prev) => prev.filter((p) => p.tabId !== tab.id));
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tab.id
              ? markSaved(t, {
                  filePath: saved.filePath,
                  title: saved.title,
                  language: saved.language,
                  encoding: saved.encoding
                })
              : t
          )
        );
        return true;
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        // ipcRenderer.invoke wraps main-process errors in a long prefix.
        const message = raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
        window.alert(`Could not save "${tab.title}".\n\n${message}`);
        return false;
      }
    },
    [recordDiskSnapshot]
  );

  const forceCloseTab = useCallback((tabId: string) => {
    disposeMonacoModel(tabId);
    diskSnapshotRef.current.delete(tabId);
    setDiskPromptQueue((prev) => prev.filter((p) => p.tabId !== tabId));
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      const remaining = prev.filter((t) => t.id !== tabId);
      if (remaining.length === 0) {
        const fresh: EditorTab = {
          id: makeTabId(),
          title: 'Untitled-1',
          filePath: null,
          content: '',
          language: 'plaintext',
          eol: DEFAULT_EOL,
          dirty: false
        };
        setActiveTabId(fresh.id);
        return [fresh];
      }
      if (activeTabIdRef.current === tabId) {
        const nextTab = remaining[Math.min(idx, remaining.length - 1)];
        setActiveTabId(nextTab.id);
      }
      return remaining;
    });
  }, []);

  const requestCloseTab = useCallback(
    (tab: EditorTab) => {
      if (tab.dirty && (tab.filePath !== null || tab.content.length > 0)) {
        setClosePromptTab(tab);
        return;
      }
      forceCloseTab(tab.id);
    },
    [forceCloseTab]
  );

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = IS_MAC ? e.metaKey : e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && e.altKey && e.code === 'KeyF') {
        e.preventDefault();
        openFindBarRef.current(true);
      } else if (mod && !e.altKey && key === 'f') {
        e.preventDefault();
        openFindBarRef.current(false);
      } else if (e.ctrlKey && !e.metaKey && key === 'h') {
        e.preventDefault();
        openFindBarRef.current(true);
      } else if (e.key === 'F3') {
        e.preventDefault();
        navigateMatchRef.current(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape' && findOpen) {
        e.preventDefault();
        setFindOpen(false);
        findDecorationsRef.current?.clear();
        editorRef.current?.focus();
      } else if (mod && key === 'n') {
        e.preventDefault();
        handleNewTab();
      } else if (mod && key === 'o') {
        e.preventDefault();
        void handleOpenFiles();
      } else if (mod && e.shiftKey && key === 's') {
        e.preventDefault();
        const cur = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
        if (cur) void saveTab(cur, true);
      } else if (mod && key === 's') {
        e.preventDefault();
        const cur = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
        if (cur) void saveTab(cur, false);
      } else if (mod && !e.shiftKey && key === 'w') {
        e.preventDefault();
        const cur = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
        if (cur) requestCloseTab(cur);
      } else if (e.ctrlKey && e.key === 'Tab') {
        e.preventDefault();
        const list = tabsRef.current;
        if (list.length < 2) return;
        const idx = list.findIndex((t) => t.id === activeTabIdRef.current);
        const dir = e.shiftKey ? -1 : 1;
        const next = list[(idx + dir + list.length) % list.length];
        setActiveTabId(next.id);
      } else if (e.key === 'F5' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const cur = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
        if (cur?.filePath) void reloadTabFromDisk(cur);
      } else if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.key === 'Enter') {
        e.preventDefault();
        const cur = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
        if (cur) setDetailsTab(cur);
      } else if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyZ') {
        e.preventDefault();
        setWordWrap((v) => !v);
      } else if (mod && e.shiftKey && !e.altKey && e.code === 'KeyY') {
        e.preventDefault();
        setShowVault(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    handleNewTab,
    handleOpenFiles,
    saveTab,
    requestCloseTab,
    reloadTabFromDisk,
    findOpen
  ]);

  // Update cursor/selection stats whenever switching active tab
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed) return;
    const pos = ed.getPosition();
    const sel = ed.getSelection();
    const model = ed.getModel();
    const selectedLen =
      sel && model ? model.getValueInRange(sel).length : 0;
    setCursorPos({
      line: pos?.lineNumber ?? 1,
      column: pos?.column ?? 1,
      selected: selectedLen
    });
    ed.focus();
  }, [activeTabId]);

  const clearTabDrag = useCallback(() => {
    draggedTabIdRef.current = null;
    setDraggedTabId(null);
    setDragOverInfo(null);
  }, []);

  useEffect(() => {
    if (!renamingTabId) return;
    const input = renameInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [renamingTabId]);

  const startRenameTab = useCallback((tab: EditorTab) => {
    if (tab.filePath) return;
    setTabMenu(null);
    setActiveTabId(tab.id);
    setRenameDraft(tab.title);
    setRenamingTabId(tab.id);
  }, []);

  const commitRenameTab = useCallback(() => {
    if (!renamingTabId) return;
    const targetId = renamingTabId;
    const nextTitle = renameDraft.trim();
    setRenamingTabId(null);
    if (!nextTitle) return;

    setTabs((prev) =>
      prev.map((t) => {
        if (t.id !== targetId || t.filePath) return t;
        const detectedLang = detectLanguageFromPath(nextTitle);
        return {
          ...t,
          title: nextTitle,
          language: detectedLang !== 'plaintext' ? detectedLang : t.language
        };
      })
    );
  }, [renamingTabId, renameDraft]);

  const cancelRenameTab = useCallback(() => {
    setRenamingTabId(null);
  }, []);

  const reorderTabs = useCallback(
    (sourceId: string, targetId: string, position: 'before' | 'after') => {
      if (sourceId === targetId) return;
      setTabs((prev) => {
        const fromIdx = prev.findIndex((t) => t.id === sourceId);
        const toIdx = prev.findIndex((t) => t.id === targetId);
        if (fromIdx === -1 || toIdx === -1) return prev;
        const next = [...prev];
        const [moved] = next.splice(fromIdx, 1);
        let insertIdx = toIdx > fromIdx ? toIdx - 1 : toIdx;
        if (position === 'after') insertIdx += 1;
        insertIdx = Math.max(0, Math.min(insertIdx, next.length));
        next.splice(insertIdx, 0, moved);
        return next;
      });
    },
    []
  );

  const applyFindHighlights = useCallback(
    (matches: monaco.editor.FindMatch[], activeIdx: number) => {
      const ed = editorRef.current;
      const m = monacoRef.current;
      if (!ed || !m) return;
      findDecorationsRef.current?.clear();
      if (matches.length === 0) {
        findDecorationsRef.current = null;
        return;
      }
      findDecorationsRef.current = ed.createDecorationsCollection(
        matches.map((match, idx) => ({
          range: match.range,
          options: {
            className:
              idx === activeIdx ? 'find-current-highlight' : 'find-match-highlight',
            overviewRuler: {
              color: idx === activeIdx ? '#ff9632' : '#e6b80088',
              position: m.editor.OverviewRulerLane.Center
            }
          }
        }))
      );
    },
    []
  );

  const openFindBar = useCallback((withReplace: boolean) => {
    const ed = editorRef.current;
    const model = ed?.getModel();
    const sel = ed?.getSelection();
    if (model && sel && !sel.isEmpty()) {
      const selected = model.getValueInRange(sel);
      if (selected && !selected.includes('\n') && selected.length <= 200) {
        setFindQuery(selected);
      }
    }
    setShowReplace(withReplace);
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, []);

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    findDecorationsRef.current?.clear();
    findDecorationsRef.current = null;
    matchesRef.current = [];
    setMatchCount(0);
    setCurrentMatchIdx(-1);
    editorRef.current?.focus();
  }, []);

  const navigateMatch = useCallback(
    (delta: number) => {
      const ed = editorRef.current;
      if (!ed) return;
      if (!findOpen) {
        openFindBar(false);
        return;
      }
      const list = matchesRef.current;
      if (list.length === 0) return;
      const cur = currentMatchIdxRef.current;
      const base = cur >= 0 ? cur : delta > 0 ? -1 : 0;
      const nextIdx = (base + delta + list.length) % list.length;
      const match = list[nextIdx];
      setCurrentMatchIdx(nextIdx);
      applyFindHighlights(list, nextIdx);
      ed.setSelection(match.range);
      ed.revealRangeInCenterIfOutsideViewport(match.range);
    },
    [findOpen, openFindBar, applyFindHighlights]
  );

  const replaceCurrent = useCallback(() => {
    const ed = editorRef.current;
    const list = matchesRef.current;
    if (!ed || list.length === 0) return;
    const idx =
      currentMatchIdxRef.current >= 0 && currentMatchIdxRef.current < list.length
        ? currentMatchIdxRef.current
        : 0;
    const match = list[idx];
    ed.pushUndoStop();
    ed.executeEdits('mynotepad-replace', [
      { range: match.range, text: replaceText }
    ]);
    ed.pushUndoStop();
    requestAnimationFrame(() => {
      const updated = matchesRef.current;
      if (updated.length > 0) {
        const nextIdx = idx % updated.length;
        setCurrentMatchIdx(nextIdx);
        applyFindHighlights(updated, nextIdx);
        ed.setSelection(updated[nextIdx].range);
        ed.revealRangeInCenterIfOutsideViewport(updated[nextIdx].range);
      }
    });
  }, [replaceText, applyFindHighlights]);

  const replaceAll = useCallback(() => {
    const ed = editorRef.current;
    const list = matchesRef.current;
    if (!ed || list.length === 0) return;
    ed.pushUndoStop();
    ed.executeEdits(
      'mynotepad-replace-all',
      list.map((match) => ({ range: match.range, text: replaceText }))
    );
    ed.pushUndoStop();
  }, [replaceText]);

  const openFindBarRef = useRef(openFindBar);
  openFindBarRef.current = openFindBar;
  const navigateMatchRef = useRef(navigateMatch);
  navigateMatchRef.current = navigateMatch;

  useEffect(() => {
    const ed = editorRef.current;
    const model = ed?.getModel();
    if (!findOpen || !findQuery || !ed || !model) {
      findDecorationsRef.current?.clear();
      findDecorationsRef.current = null;
      matchesRef.current = [];
      setMatchCount(0);
      setCurrentMatchIdx(-1);
      setFindError(false);
      return;
    }

    if (useRegex) {
      try {
        new RegExp(findQuery);
      } catch {
        findDecorationsRef.current?.clear();
        findDecorationsRef.current = null;
        matchesRef.current = [];
        setMatchCount(0);
        setCurrentMatchIdx(-1);
        setFindError(true);
        return;
      }
    }

    setFindError(false);
    const matches = model.findMatches(
      findQuery,
      false,
      useRegex,
      matchCase,
      wholeWord ? WORD_SEPARATORS : null,
      true
    );
    matchesRef.current = matches;
    setMatchCount(matches.length);

    if (matches.length === 0) {
      findDecorationsRef.current?.clear();
      findDecorationsRef.current = null;
      setCurrentMatchIdx(-1);
      return;
    }

    const pos = ed.getPosition();
    let activeIdx = 0;
    if (pos) {
      const foundIdx = matches.findIndex(
        (m) =>
          m.range.startLineNumber > pos.lineNumber ||
          (m.range.startLineNumber === pos.lineNumber &&
            m.range.startColumn >= pos.column)
      );
      activeIdx = foundIdx >= 0 ? foundIdx : 0;
    }

    setCurrentMatchIdx(activeIdx);
    applyFindHighlights(matches, activeIdx);
  }, [
    findOpen,
    findQuery,
    matchCase,
    wholeWord,
    useRegex,
    activeTabId,
    activeTab?.content,
    applyFindHighlights
  ]);

  const lineCount = activeTab ? activeTab.content.split(/\r?\n/).length : 1;
  const charCount = activeTab ? activeTab.content.length : 0;

  return (
    <div
      className="app-shell"
      onDragOver={(e) => {
        if (draggedTabIdRef.current || !e.dataTransfer.types.includes('Files')) {
          return;
        }
        e.preventDefault();
        setIsDragOver(true);
      }}
      onDragLeave={() => setIsDragOver(false)}
      onDrop={(e) => {
        if (draggedTabIdRef.current) {
          clearTabDrag();
          return;
        }
        e.preventDefault();
        setIsDragOver(false);
        const files = Array.from(e.dataTransfer.files);
        if (files.length === 0) return;
        void Promise.all(
          files.map(async (f) => {
            let p = '';
            try {
              p = window.myNotepad.getPathForFile(f);
            } catch {
              p = (f as File & { path?: string }).path ?? '';
            }
            if (!p) return null;
            try {
              return await window.myNotepad.readFile(p);
            } catch (err) {
              const raw = err instanceof Error ? err.message : String(err);
              return {
                failed: `${f.name}: ${raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`
              };
            }
          })
        ).then((results) => {
          const failed = results
            .filter((x): x is { failed: string } => x !== null && 'failed' in x)
            .map((x) => x.failed);
          openLoadedFiles(
            results.filter(
              (x): x is LoadedFilePayload => x !== null && !('failed' in x)
            )
          );
          if (failed.length > 0) {
            window.alert(`Could not open:\n\n${failed.join('\n')}`);
          }
        });
      }}
    >
      {/* Top Toolbar */}
      <div className="toolbar">
        <div className="toolbar-group">
          <button
            className="tool-btn"
            onClick={handleNewTab}
            title={`New Tab (${MOD_LABEL}N)`}
          >
            <FilePlus size={14} /> New
          </button>
          <button
            className="tool-btn"
            onClick={() => void handleOpenFiles()}
            title={`Open File(s) (${MOD_LABEL}O)`}
          >
            <FolderOpen size={14} /> Open
          </button>
          <button
            className={`tool-btn ${activeTab?.dirty ? 'primary-dirty' : ''}`}
            disabled={!activeTab}
            onClick={() => activeTab && void saveTab(activeTab, false)}
            title={`Save (${MOD_LABEL}S)`}
          >
            <Save size={14} /> Save
          </button>
          <button
            className="tool-btn"
            disabled={!activeTab}
            onClick={() => activeTab && void saveTab(activeTab, true)}
            title={`Save As... (${SHIFT_MOD_LABEL}S)`}
          >
            <SaveAll size={14} /> Save As
          </button>
          <button
            className="tool-btn"
            disabled={!activeTab?.filePath}
            onClick={() => activeTab && void reloadTabFromDisk(activeTab)}
            title={
              activeTab?.filePath
                ? 'Reload from Disk (F5)'
                : 'Save file to disk before reloading'
            }
          >
            <RefreshCw size={14} /> Reload
          </button>

          <div className="toolbar-divider" />

          <button
            className="tool-btn"
            onClick={() => editorRef.current?.trigger('toolbar', 'undo', null)}
            title={`Undo (${MOD_LABEL}Z)`}
          >
            <Undo2 size={14} />
          </button>
          <button
            className="tool-btn"
            onClick={() => editorRef.current?.trigger('toolbar', 'redo', null)}
            title={IS_MAC ? 'Redo (⇧⌘Z)' : 'Redo (Ctrl+Y)'}
          >
            <Redo2 size={14} />
          </button>

          <div className="toolbar-divider" />

          <button
            className={`tool-btn ${findOpen && !showReplace ? 'active' : ''}`}
            onClick={() => openFindBar(false)}
            title={`Find (${MOD_LABEL}F)`}
          >
            <Search size={14} /> Find
          </button>
          <button
            className={`tool-btn ${findOpen && showReplace ? 'active' : ''}`}
            onClick={() => openFindBar(true)}
            title={IS_MAC ? 'Replace (⌥⌘F)' : 'Replace (Ctrl+H)'}
          >
            <Replace size={14} /> Replace
          </button>
        </div>

        <div className="toolbar-group">
          <button
            className={`tool-btn ${wordWrap ? 'active' : ''}`}
            onClick={() => setWordWrap((v) => !v)}
            title={`Toggle Word Wrap (${ALT_LABEL}Z)`}
          >
            <WrapText size={14} /> Wrap
          </button>
          <button
            className={`tool-btn ${showMinimap ? 'active' : ''}`}
            onClick={() => setShowMinimap((v) => !v)}
            title="Toggle Minimap"
          >
            <MapIcon size={14} />
          </button>

          <div className="toolbar-divider" />

          <button
            className="tool-btn"
            onClick={() => setFontSize((s) => Math.max(10, s - 1))}
            title="Decrease Font Size"
          >
            <Minus size={13} />
          </button>
          <span
            style={{
              fontSize: Math.round(11.5 * textScaleFactor),
              color: 'var(--text-secondary)',
              minWidth: 28,
              textAlign: 'center'
            }}
          >
            {fontSize}px
          </span>
          <button
            className="tool-btn"
            onClick={() => setFontSize((s) => Math.min(32, s + 1))}
            title="Increase Font Size"
          >
            <Plus size={13} />
          </button>

          <div className="toolbar-divider" />

          <button
            className={`tool-btn ${showVault ? 'active' : ''}`}
            onClick={() => setShowVault(true)}
            title={`Password Vault (${SHIFT_MOD_LABEL}Y)`}
            aria-label="Password Vault"
          >
            <ShieldCheck size={15} />
          </button>

          <button
            className={`tool-btn ${showSettings ? 'active' : ''}`}
            onClick={() => setShowSettings(true)}
            title="Settings (Theme & Style)"
            aria-label="Settings"
          >
            <Settings size={15} />
          </button>
        </div>
      </div>

      {/* Tab Strip */}
      <div
        className="tab-bar"
        onDoubleClick={(e) => {
          if (e.target === e.currentTarget) handleNewTab();
        }}
      >
        <div
          className="tab-scroll"
          onDragOver={(e) => {
            if (!draggedTabIdRef.current) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
          }}
          onDrop={(e) => {
            if (!draggedTabIdRef.current) return;
            e.preventDefault();
            e.stopPropagation();
            const sourceId = draggedTabIdRef.current;
            const last = tabs[tabs.length - 1];
            if (last && last.id !== sourceId) {
              reorderTabs(sourceId, last.id, 'after');
            }
            clearTabDrag();
          }}
        >
          {tabs.map((tab) => {
            const isActive = tab.id === activeTab?.id;
            const isDragging = tab.id === draggedTabId;
            const isRenaming = tab.id === renamingTabId;
            const dropClass =
              dragOverInfo?.tabId === tab.id
                ? dragOverInfo.position === 'before'
                  ? 'drop-before'
                  : 'drop-after'
                : '';
            return (
              <div
                key={tab.id}
                draggable={!isRenaming}
                className={`tab-item ${isActive ? 'active' : ''} ${isDragging ? 'dragging' : ''} ${dropClass}`}
                title={tab.filePath ?? tab.title}
                onClick={() => setActiveTabId(tab.id)}
                onDragStart={(e) => {
                  e.stopPropagation();
                  draggedTabIdRef.current = tab.id;
                  setDraggedTabId(tab.id);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', tab.id);
                }}
                onDragOver={(e) => {
                  if (!draggedTabIdRef.current || draggedTabIdRef.current === tab.id) {
                    return;
                  }
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = 'move';
                  const rect = e.currentTarget.getBoundingClientRect();
                  const position =
                    e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                  setDragOverInfo((prev) =>
                    prev?.tabId === tab.id && prev.position === position
                      ? prev
                      : { tabId: tab.id, position }
                  );
                }}
                onDrop={(e) => {
                  if (!draggedTabIdRef.current) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const sourceId = draggedTabIdRef.current;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const position =
                    e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                  reorderTabs(sourceId, tab.id, position);
                  clearTabDrag();
                }}
                onDragEnd={clearTabDrag}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    requestCloseTab(tab);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setTabMenu({
                    x: Math.min(e.clientX, window.innerWidth - 200),
                    y: Math.min(e.clientY, window.innerHeight - 220),
                    tab
                  });
                }}
              >
                {tab.dirty && <span className="dirty-dot" title="Unsaved changes" />}
                {isRenaming ? (
                  <input
                    ref={renameInputRef}
                    type="text"
                    className="tab-rename-input"
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onMouseDown={(e) => e.stopPropagation()}
                    onBlur={commitRenameTab}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitRenameTab();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        cancelRenameTab();
                      }
                    }}
                  />
                ) : (
                  <span className="tab-title">{tab.title}</span>
                )}
                <button
                  type="button"
                  className="tab-close-btn"
                  title={`Close Tab (${MOD_LABEL}W)`}
                  onClick={(e) => {
                    e.stopPropagation();
                    requestCloseTab(tab);
                  }}
                >
                  <X size={14} strokeWidth={2.5} />
                </button>
              </div>
            );
          })}
        </div>
        <button
          type="button"
          className="new-tab-btn"
          title={`New Tab (${MOD_LABEL}N)`}
          onClick={handleNewTab}
        >
          <Plus size={15} />
        </button>

        {findOpen && (
          <div
            className="find-bar-overlay"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="find-icon-btn"
              title={showReplace ? 'Hide Replace' : 'Show Replace'}
              onClick={() => setShowReplace((v) => !v)}
            >
              {showReplace ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>

            <div className={`find-input-wrap ${findError ? 'has-error' : ''}`}>
              <input
                ref={findInputRef}
                type="text"
                className="find-input"
                placeholder="Find..."
                value={findQuery}
                onChange={(e) => setFindQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    navigateMatch(e.shiftKey ? -1 : 1);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    closeFindBar();
                  }
                }}
              />
              <span className="find-count">
                {findError
                  ? 'Invalid'
                  : findQuery
                    ? matchCount > 0
                      ? `${currentMatchIdx + 1}/${matchCount}`
                      : '0/0'
                    : ''}
              </span>
            </div>

            <button
              type="button"
              className={`find-toggle-btn ${matchCase ? 'active' : ''}`}
              title="Match Case"
              onClick={() => setMatchCase((v) => !v)}
            >
              Aa
            </button>
            <button
              type="button"
              className={`find-toggle-btn ${wholeWord ? 'active' : ''}`}
              title="Match Whole Word"
              onClick={() => setWholeWord((v) => !v)}
            >
              ab
            </button>
            <button
              type="button"
              className={`find-toggle-btn ${useRegex ? 'active' : ''}`}
              title="Use Regular Expression"
              onClick={() => setUseRegex((v) => !v)}
            >
              .*
            </button>

            <button
              type="button"
              className="find-icon-btn"
              disabled={matchCount === 0}
              title="Previous Match (Shift+F3)"
              onClick={() => navigateMatch(-1)}
            >
              <ChevronUp size={14} />
            </button>
            <button
              type="button"
              className="find-icon-btn"
              disabled={matchCount === 0}
              title="Next Match (F3 / Enter)"
              onClick={() => navigateMatch(1)}
            >
              <ChevronDown size={14} />
            </button>

            {showReplace && (
              <>
                <div className="find-sep" />
                <input
                  type="text"
                  className="find-input find-replace-input"
                  placeholder="Replace..."
                  value={replaceText}
                  onChange={(e) => setReplaceText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      replaceCurrent();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      closeFindBar();
                    }
                  }}
                />
                <button
                  type="button"
                  className="find-action-btn"
                  disabled={matchCount === 0}
                  title="Replace Current"
                  onClick={replaceCurrent}
                >
                  Replace
                </button>
                <button
                  type="button"
                  className="find-action-btn"
                  disabled={matchCount === 0}
                  title="Replace All"
                  onClick={replaceAll}
                >
                  All
                </button>
              </>
            )}

            <button
              type="button"
              className="find-icon-btn"
              title="Close (Esc)"
              onClick={closeFindBar}
            >
              <X size={14} />
            </button>
          </div>
        )}
      </div>

      {/* Monaco Editor */}
      <div className="editor-container">
        {activeTab && (
          <Editor
            height="100%"
            path={activeTab.id}
            defaultValue={activeTab.content}
            language={activeTab.language}
            theme={resolvedTheme === 'dark' ? 'mynotepad-dark' : 'vs'}
            beforeMount={(m) => {
              m.editor.defineTheme('mynotepad-dark', {
                base: 'vs-dark',
                inherit: true,
                rules: [],
                colors: {
                  'editor.background': '#0d1117',
                  'editor.foreground': '#e6edf3',
                  'editorLineNumber.foreground': '#64748b',
                  'editorLineNumber.activeForeground': '#e6edf3',
                  'editor.lineHighlightBackground': '#141923',
                  'editor.selectionBackground': '#0ea5e940',
                  'editorCursor.foreground': '#38bdf8'
                }
              });
            }}
            options={{
              fontFamily: resolvedFontFamily,
              fontSize: effectiveEditorFontSize,
              fontWeight: fontWeightPref,
              fontLigatures: false,
              // Monaco's default translate3d layer hinting puts the text on its own
              // GPU layer, which makes Chromium drop ClearType (LCD) antialiasing
              // and fall back to blurry grayscale text, especially on Windows.
              disableLayerHinting: true,
              disableMonospaceOptimizations: !isLikelyMonospaceFont(resolvedFontFamily),
              cursorWidth: uiStyle === 'classic' ? 3 : 2,
              lineNumbersMinChars: uiStyle === 'classic' ? 5 : 4,
              scrollbar: {
                verticalScrollbarSize: uiStyle === 'classic' ? 20 : 16,
                horizontalScrollbarSize: uiStyle === 'classic' ? 20 : 16
              },
              wordWrap: wordWrap ? 'on' : 'off',
              minimap: { enabled: showMinimap },
              automaticLayout: true,
              scrollBeyondLastLine: false,
              smoothScrolling: uiStyle !== 'classic',
              renderWhitespace: 'selection',
              bracketPairColorization: { enabled: true },
              padding: { top: 8, bottom: 8 },
              tabSize: 2
            }}
            onMount={(editor, m) => {
              editorRef.current = editor;
              monacoRef.current = m;
              editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyF, () => {
                openFindBarRef.current(false);
              });
              if (IS_MAC) {
                editor.addCommand(
                  m.KeyMod.CtrlCmd | m.KeyMod.Alt | m.KeyCode.KeyF,
                  () => {
                    openFindBarRef.current(true);
                  }
                );
              } else {
                editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyH, () => {
                  openFindBarRef.current(true);
                });
              }
              editor.addCommand(m.KeyCode.F3, () => {
                navigateMatchRef.current(1);
              });
              editor.addCommand(m.KeyMod.Shift | m.KeyCode.F3, () => {
                navigateMatchRef.current(-1);
              });
              if ('fonts' in document) {
                void document.fonts.ready.then(() => {
                  m.editor.remeasureFonts();
                });
              }
              requestAnimationFrame(() => {
                m.editor.remeasureFonts();
              });
              editor.onDidChangeCursorPosition((ev) => {
                const sel = editor.getSelection();
                const model = editor.getModel();
                const selected =
                  sel && model ? model.getValueInRange(sel).length : 0;
                setCursorPos({
                  line: ev.position.lineNumber,
                  column: ev.position.column,
                  selected
                });
              });
              editor.onDidChangeCursorSelection(() => {
                const pos = editor.getPosition();
                const sel = editor.getSelection();
                const model = editor.getModel();
                const selected =
                  sel && model ? model.getValueInRange(sel).length : 0;
                setCursorPos({
                  line: pos?.lineNumber ?? 1,
                  column: pos?.column ?? 1,
                  selected
                });
              });
              editor.focus();
            }}
            onChange={(value) => {
              if (suppressModelChangeRef.current) return;
              const nextVal = value ?? '';
              setTabs((prev) =>
                prev.map((t) =>
                  t.id === activeTab.id
                    ? { ...t, content: nextVal, dirty: true }
                    : t
                )
              );
            }}
          />
        )}

        {isDragOver && (
          <div className="drop-overlay">Drop file(s) here to open in MyNotepad</div>
        )}
      </div>

      {/* Status Bar */}
      <div className="status-bar">
        <div className="status-group">
          <span>
            Ln {cursorPos.line}, Col {cursorPos.column}
            {cursorPos.selected > 0 ? ` (${cursorPos.selected} selected)` : ''}
          </span>
          <span>·</span>
          <span>
            {lineCount.toLocaleString()} lines, {charCount.toLocaleString()} chars
          </span>
          {activeTab?.filePath && (
            <>
              <span>·</span>
              <span className="status-path" title={activeTab.filePath}>
                {activeTab.filePath}
              </span>
            </>
          )}
        </div>

        <div className="status-group">
          {activeTab && (
            <>
              <button
                type="button"
                className="status-pill-btn"
                title="Click to toggle line ending (CRLF / LF)"
                onClick={() => {
                  const nextEol = activeTab.eol === 'CRLF' ? 'LF' : 'CRLF';
                  setTabs((prev) =>
                    prev.map((t) =>
                      t.id === activeTab.id
                        ? { ...t, eol: nextEol, dirty: true }
                        : t
                    )
                  );
                }}
              >
                {activeTab.eol}
              </button>
              <span title="File encoding. Files are saved back in the encoding they were opened with.">
                {encodingLabel(activeTab.encoding)}
              </span>
              <button
                type="button"
                className="status-pill-btn"
                title={`File details (${ALT_LABEL}Enter)`}
                onClick={() => setDetailsTab(activeTab)}
              >
                <Info size={12} />
              </button>
              <select
                className="status-select"
                value={activeTab.language}
                title="Syntax Language"
                onChange={(e) => {
                  const lang = e.target.value;
                  setTabs((prev) =>
                    prev.map((t) =>
                      t.id === activeTab.id ? { ...t, language: lang } : t
                    )
                  );
                }}
              >
                {!AVAILABLE_LANGUAGES.some((l) => l.id === activeTab.language) && (
                  <option value={activeTab.language}>{activeTab.language}</option>
                )}
                {AVAILABLE_LANGUAGES.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.label}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>
      </div>

      {showVault && <VaultModal onClose={() => setShowVault(false)} />}

      {detailsTab && (
        <FileDetailsModal
          tab={tabs.find((t) => t.id === detailsTab.id) ?? detailsTab}
          revealLabel={REVEAL_LABEL}
          onReveal={(p) => void window.myNotepad.revealInExplorer(p)}
          onClose={() => setDetailsTab(null)}
        />
      )}

      {/* Tab Right-Click Context Menu */}
      {tabMenu && (
        <div
          className="context-menu"
          style={{ left: tabMenu.x, top: tabMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            className="context-menu-item"
            disabled={Boolean(tabMenu.tab.filePath)}
            title={
              tabMenu.tab.filePath
                ? 'Saved file tabs use their filename on disk'
                : 'Rename this unsaved tab'
            }
            onClick={() => startRenameTab(tabMenu.tab)}
          >
            <Pencil size={13} /> Rename Tab
          </button>
          <button
            className="context-menu-item"
            onClick={() => {
              const t = tabMenu.tab;
              setTabMenu(null);
              void saveTab(t, false);
            }}
          >
            <Save size={13} /> Save
          </button>
          <button
            className="context-menu-item"
            disabled={!tabMenu.tab.filePath}
            onClick={() => {
              const t = tabMenu.tab;
              setTabMenu(null);
              void reloadTabFromDisk(t);
            }}
          >
            <RefreshCw size={13} /> Reload from Disk
          </button>
          <button
            className="context-menu-item"
            onClick={() => {
              const t = tabMenu.tab;
              setTabMenu(null);
              requestCloseTab(t);
            }}
          >
            <X size={13} /> Close
          </button>
          <button
            className="context-menu-item"
            disabled={tabs.length <= 1}
            onClick={() => {
              const keep = tabMenu.tab;
              setTabMenu(null);
              for (const t of tabs) {
                if (t.id !== keep.id && !t.dirty) {
                  disposeMonacoModel(t.id);
                  diskSnapshotRef.current.delete(t.id);
                }
              }
              setTabs((prev) =>
                prev.filter((t) => t.id === keep.id || t.dirty)
              );
              setActiveTabId(keep.id);
            }}
          >
            Close Other Clean Tabs
          </button>
          <div className="context-menu-divider" />
          <button
            className="context-menu-item"
            disabled={!tabMenu.tab.filePath}
            onClick={() => {
              if (tabMenu.tab.filePath) {
                void navigator.clipboard.writeText(tabMenu.tab.filePath);
              }
              setTabMenu(null);
            }}
          >
            <Copy size={13} /> Copy Full Path
          </button>
          <button
            className="context-menu-item"
            disabled={!tabMenu.tab.filePath}
            onClick={() => {
              if (tabMenu.tab.filePath) {
                void window.myNotepad.revealInExplorer(tabMenu.tab.filePath);
              }
              setTabMenu(null);
            }}
          >
            <FolderOpen size={13} /> {REVEAL_LABEL}
          </button>
          <button
            className="context-menu-item"
            onClick={() => {
              setDetailsTab(tabMenu.tab);
              setTabMenu(null);
            }}
          >
            <Info size={13} /> File Details...
          </button>
        </div>
      )}

      {/* External Disk Change / Manual Reload Prompt */}
      {activeDiskPrompt && (() => {
        const promptTab = tabs.find((t) => t.id === activeDiskPrompt.tabId);
        if (!promptTab) return null;

        const confirmReload = async () => {
          const fallback =
            activeDiskPrompt.kind === 'missing'
              ? null
              : activeDiskPrompt.diskLoaded;
          setDiskPromptQueue((prev) => prev.slice(1));
          if (!promptTab.filePath) return;
          try {
            const latest = await window.myNotepad.readFile(promptTab.filePath);
            applyReloadedFileToTab(promptTab.id, latest);
          } catch {
            if (fallback) {
              applyReloadedFileToTab(promptTab.id, fallback);
            }
          }
        };

        return (
          <div className="modal-backdrop" onClick={dismissActiveDiskPrompt}>
            <div className="modal-card" onClick={(e) => e.stopPropagation()}>
              <div className="modal-title">
                {activeDiskPrompt.kind === 'missing'
                  ? `File missing: "${promptTab.title}"`
                  : activeDiskPrompt.kind === 'manual-confirm'
                    ? `Reload "${promptTab.title}" from disk?`
                    : `Reload "${promptTab.title}"?`}
              </div>
              <div className="modal-body">
                {activeDiskPrompt.kind === 'missing' ? (
                  <>
                    <strong>{promptTab.filePath}</strong> was moved or deleted
                    outside MyNotepad. Do you want to keep it open in the
                    editor?
                  </>
                ) : activeDiskPrompt.kind === 'manual-confirm' ? (
                  <>
                    You have unsaved changes in{' '}
                    <strong>{promptTab.title}</strong>. Reloading from disk will
                    discard your edits.
                  </>
                ) : (
                  <>
                    <strong>{promptTab.filePath}</strong> has been modified by
                    another program.
                    {promptTab.dirty
                      ? ' You also have unsaved changes in the editor that will be lost if you reload.'
                      : ' Do you want to reload it from disk?'}
                  </>
                )}
              </div>
              <div className="modal-actions">
                {activeDiskPrompt.kind === 'missing' ? (
                  <>
                    <button
                      className="btn btn-danger"
                      onClick={() => {
                        setDiskPromptQueue((prev) => prev.slice(1));
                        forceCloseTab(promptTab.id);
                      }}
                    >
                      Close Tab
                    </button>
                    <button
                      className="btn btn-primary"
                      onClick={dismissActiveDiskPrompt}
                    >
                      Keep in Editor
                    </button>
                  </>
                ) : (
                  <>
                    <button className="btn" onClick={dismissActiveDiskPrompt}>
                      {activeDiskPrompt.kind === 'manual-confirm'
                        ? 'Cancel'
                        : 'Keep Editor Version'}
                    </button>
                    <button
                      className={`btn ${promptTab.dirty ? 'btn-danger' : 'btn-primary'}`}
                      onClick={() => void confirmReload()}
                    >
                      {activeDiskPrompt.kind === 'manual-confirm'
                        ? 'Reload & Discard Changes'
                        : 'Reload from Disk'}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Confirm Close Dirty Tab */}
      {closePromptTab && (
        <div
          className="modal-backdrop"
          onClick={() => setClosePromptTab(null)}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">
              Save changes to &ldquo;{closePromptTab.title}&rdquo;?
            </div>
            <div className="modal-body">
              {closePromptTab.filePath
                ? 'Your edits have not been written to disk yet.'
                : 'This unsaved tab has text that will be discarded if closed.'}
            </div>
            <div className="modal-actions">
              <button
                className="btn"
                onClick={() => setClosePromptTab(null)}
              >
                Cancel
              </button>
              <button
                className="btn btn-danger"
                onClick={() => {
                  const id = closePromptTab.id;
                  setClosePromptTab(null);
                  forceCloseTab(id);
                }}
              >
                Don&apos;t Save
              </button>
              <button
                className="btn btn-primary"
                onClick={() => {
                  const tab = closePromptTab;
                  setClosePromptTab(null);
                  void saveTab(tab, false).then((ok) => {
                    if (ok) forceCloseTab(tab.id);
                  });
                }}
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Settings Modal */}
      {showSettings && (
        <div
          className="modal-backdrop"
          onClick={() => setShowSettings(false)}
        >
          <div
            className="modal-card settings-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="settings-header">
              <div className="modal-title">Settings</div>
              <button
                type="button"
                className="tab-close-btn"
                onClick={() => setShowSettings(false)}
                title="Close Settings"
              >
                <X size={15} />
              </button>
            </div>

            <div className="setting-section">
              <div className="setting-label">Theme</div>
              <div className="segmented-group">
                <button
                  type="button"
                  className={`segmented-btn ${themePref === 'system' ? 'active' : ''}`}
                  onClick={() => setThemePref('system')}
                >
                  <Monitor size={14} /> System
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${themePref === 'light' ? 'active' : ''}`}
                  onClick={() => setThemePref('light')}
                >
                  <Sun size={14} /> Light
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${themePref === 'dark' ? 'active' : ''}`}
                  onClick={() => setThemePref('dark')}
                >
                  <Moon size={14} /> Dark
                </button>
              </div>
            </div>

            <div className="setting-section">
              <div className="setting-label">Look &amp; Feel</div>
              <div className="style-choice-grid">
                <button
                  type="button"
                  className={`style-choice-card ${uiStyle === 'modern' ? 'active' : ''}`}
                  onClick={() => setUiStyle('modern')}
                >
                  <span className="style-choice-title">Modern</span>
                  <span className="style-choice-desc">
                    Slim flat toolbar, soft rounded controls, JetBrains Mono &amp; sleek scrollbars
                  </span>
                </button>
                <button
                  type="button"
                  className={`style-choice-card ${uiStyle === 'classic' ? 'active' : ''}`}
                  onClick={() => setUiStyle('classic')}
                >
                  <span className="style-choice-title">Classic (Thick)</span>
                  <span className="style-choice-desc">
                    Chunky beveled toolbar, framed Notepad++ tabs, Consolas &amp; wide scrollbars
                  </span>
                </button>
              </div>
            </div>

            <div className="setting-section">
              <div className="setting-label">Tab Alignment</div>
              <div className="segmented-group">
                <button
                  type="button"
                  className={`segmented-btn ${tabAlign === 'left' ? 'active' : ''}`}
                  onClick={() => setTabAlign('left')}
                >
                  <AlignLeft size={14} /> Left
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${tabAlign === 'center' ? 'active' : ''}`}
                  onClick={() => setTabAlign('center')}
                >
                  <AlignCenter size={14} /> Middle
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${tabAlign === 'right' ? 'active' : ''}`}
                  onClick={() => setTabAlign('right')}
                >
                  <AlignRight size={14} /> Right
                </button>
              </div>
            </div>

            <div className="setting-section">
              <div className="setting-label">Editor Font</div>
              <select
                className="setting-select"
                value={fontFamilyPref}
                onChange={(e) => setFontFamilyPref(e.target.value)}
              >
                {FONT_FAMILY_OPTIONS.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.label}
                  </option>
                ))}
                {availableMachineGoogleFonts.length > 0 && (
                  <optgroup label="Google Fonts (Installed on Machine)">
                    {availableMachineGoogleFonts.map((fontName) => (
                      <option key={fontName} value={`google:${fontName}`}>
                        {fontName}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </div>

            <div className="setting-section">
              <div className="setting-label">Font Weight</div>
              <div className="segmented-group cols-4">
                {FONT_WEIGHT_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`segmented-btn ${fontWeightPref === opt.id ? 'active' : ''}`}
                    onClick={() => setFontWeightPref(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setShowSettings(false)}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
