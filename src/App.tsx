import React, {
  lazy,
  Suspense,
  type ComponentType,
  type RefAttributes,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import type * as monaco from 'monaco-editor';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Eye,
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
import { detectLanguageFromPath } from '../shared/languages';
import type {
  LoadedFilePayload,
  LineEnding,
  SessionLoadPayload,
  SessionTabMeta,
  TabAlignment,
  TabState,
  ThemePreference,
  UiStyle
} from '../shared/types';
import { StatusBar } from './StatusBar';
import { TitleBar } from './TitleBar';
import {
  type EditorPaneHandle,
  type EditorPaneProps
} from './editor/EditorPane';
import type { MarkdownPreviewMode } from './MarkdownPreview';

type EditorPaneComponent = ComponentType<
  EditorPaneProps & RefAttributes<EditorPaneHandle>
>;

const MarkdownPreview = lazy(() =>
  import('./MarkdownPreview').then((module) => ({ default: module.MarkdownPreview }))
);
const VaultModal = lazy(() =>
  import('./VaultModal').then((module) => ({ default: module.VaultModal }))
);
const FileDetailsModal = lazy(() =>
  import('./FileDetailsModal').then((module) => ({ default: module.FileDetailsModal }))
);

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

const MAX_FIND_DECORATIONS = 2000;
const FIND_LIMIT = 10000;
const DRAFT_SAVE_DELAY_MS = 1000;
const MEDIUM_DRAFT_THRESHOLD = 256 * 1024;
const MEDIUM_DRAFT_SAVE_DELAY_MS = 2500;
const LARGE_DRAFT_THRESHOLD = 2 * 1024 * 1024;
const LARGE_DRAFT_SAVE_DELAY_MS = 4000;

function draftSaveDelayMs(length: number): number {
  if (length >= LARGE_DRAFT_THRESHOLD) return LARGE_DRAFT_SAVE_DELAY_MS;
  if (length >= MEDIUM_DRAFT_THRESHOLD) return MEDIUM_DRAFT_SAVE_DELAY_MS;
  return DRAFT_SAVE_DELAY_MS;
}

function makeTabId(): string {
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Fast 64-bit-ish content fingerprint without keeping a second text copy. */
function hashText(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) ^ (h2 >>> 13);
  }
  return `${text.length}:${h1 >>> 0}:${h2 >>> 0}`;
}

function samePath(a: string, b: string): boolean {
  return IS_WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function toSessionMeta(tabs: TabState[]): SessionTabMeta[] {
  return tabs.map((t) => ({
    id: t.id,
    title: t.title,
    filePath: t.filePath,
    language: t.language,
    eol: t.eol,
    encoding: t.encoding,
    dirty: t.dirty
  }));
}

function freshUntitled(existing: TabState[], title?: string): TabState {
  return {
    id: makeTabId(),
    title: title ?? nextUntitledTitle(existing),
    filePath: null,
    language: 'plaintext',
    eol: DEFAULT_EOL,
    dirty: false,
    loaded: true,
    hasDraft: false
  };
}

function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

/**
 * One shared boot fetch. React StrictMode runs session effects twice in
 * development; sharing this promise prevents the second run from draining the
 * one-shot CLI file list or double-reading the session.
 */
let bootDataPromise:
  | Promise<{
      initialFiles: LoadedFilePayload[];
      session: SessionLoadPayload | null;
      textScaleFactor: number;
    }>
  | null = null;

function loadBootData() {
  if (!bootDataPromise) {
    bootDataPromise = Promise.all([
      window.myNotepad.getInitialFiles().catch(() => [] as LoadedFilePayload[]),
      window.myNotepad.loadSession().catch(() => null),
      window.myNotepad.getTextScaleFactor().catch(() => 1)
    ]).then(([initialFiles, session, rawScale]) => ({
      initialFiles,
      session,
      textScaleFactor: Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1
    }));
  }
  return bootDataPromise;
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

function nextUntitledTitle(existingTabs: TabState[]): string {
  let n = 1;
  const used = new Set(existingTabs.map((t) => t.title));
  while (used.has(`Untitled-${n}`)) n++;
  return `Untitled-${n}`;
}

interface DiskSnapshot {
  filePath: string;
  mtimeMs: number;
  size: number;
  /** Fingerprint of the disk text; null when the tab was restored lazily. */
  contentHash: string | null;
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
  const googleFontsLoadedRef = useRef(false);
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

  const [tabs, setTabs] = useState<TabState[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>('');
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const [EditorPaneComponent, setEditorPaneComponent] =
    useState<EditorPaneComponent | null>(null);
  const [editorReady, setEditorReady] = useState(false);
  const [detailsTab, setDetailsTab] = useState<{ tabId: string; text: string } | null>(
    null
  );

  const [isDragOver, setIsDragOver] = useState(false);
  const [tabMenu, setTabMenu] = useState<{
    x: number;
    y: number;
    tab: TabState;
  } | null>(null);
  const tabMenuRef = useRef<HTMLDivElement | null>(null);
  const [closePromptTab, setClosePromptTab] = useState<TabState | null>(null);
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
  const [findEpoch, setFindEpoch] = useState(0);
  const [previewModes, setPreviewModes] = useState<
    Record<string, 'split' | 'preview'>
  >({});
  const [previewText, setPreviewText] = useState('');

  const paneRef = useRef<EditorPaneHandle | null>(null);
  const tabsRef = useRef<TabState[]>(tabs);
  const activeTabIdRef = useRef<string>(activeTabId);
  const draggedTabIdRef = useRef<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const matchesRef = useRef<monaco.editor.FindMatch[]>([]);
  const allFindDecorationsRef =
    useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const currentFindDecorationRef =
    useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const currentMatchIdxRef = useRef<number>(-1);
  currentMatchIdxRef.current = currentMatchIdx;
  const diskSnapshotRef = useRef<Map<string, DiskSnapshot>>(new Map());
  const isCheckingDiskRef = useRef(false);
  const recheckDiskQueuedRef = useRef(false);
  const findOpenRef = useRef(false);
  findOpenRef.current = findOpen;
  const previewTimerRef = useRef<number | null>(null);
  const activePreviewModeRef = useRef<MarkdownPreviewMode>('off');

  // Document text lives in Monaco models. This map only holds text for tabs
  // that have not been materialized into a model yet.
  const pendingTextRef = useRef<Map<string, string>>(new Map());
  const dirtyTabIdsRef = useRef<Set<string>>(new Set());
  const draftTimersRef = useRef<Map<string, number>>(new Map());
  const hydrateInFlightRef = useRef<Set<string>>(new Set());

  tabsRef.current = tabs;
  activeTabIdRef.current = activeTabId;

  // Deliberately not React.lazy/Suspense: a Suspense fallback committed after
  // boot data arrives makes React hold the retry for about 300 ms (its fallback
  // throttle), which delayed the editor mounting.
  useEffect(() => {
    let cancelled = false;
    import('./editor/EditorPane')
      .then((module) => {
        if (!cancelled) setEditorPaneComponent(() => module.EditorPane);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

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
    paneRef.current?.remeasureFonts();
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

  // Installed-font discovery spawns registry/file work, so it only runs when
  // the Settings dialog is actually opened.
  useEffect(() => {
    if (!showSettings || googleFontsLoadedRef.current) return;
    googleFontsLoadedRef.current = true;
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
        googleFontsLoadedRef.current = false;
      });
    return () => {
      active = false;
    };
  }, [showSettings]);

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
    const runRemeasure = () => paneRef.current?.remeasureFonts();
    runRemeasure();
    if ('fonts' in document) {
      void document.fonts.ready.then(runRemeasure);
    }
  }, [fontFamilyPref, resolvedFontFamily]);

  useEffect(() => {
    const unsubscribe = window.myNotepad.onTextScaleFactorChanged((scale) => {
      if (Number.isFinite(scale) && scale > 0) {
        setTextScaleFactor(scale);
      }
    });
    return () => {
      unsubscribe();
    };
  }, []);

  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--text-scale', String(textScaleFactor));
  }, [textScaleFactor]);

  useEffect(() => {
    localStorage.setItem('mynotepad.fontSize', String(fontSize));
  }, [fontSize]);

  useEffect(() => {
    paneRef.current?.remeasureFonts();
  }, [effectiveEditorFontSize]);

  useEffect(() => {
    localStorage.setItem('mynotepad.fontWeight', fontWeightPref);
    const runRemeasure = () => paneRef.current?.remeasureFonts();
    runRemeasure();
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
  const isMarkdownTab = activeTab?.language === 'markdown';
  const activePreviewMode: MarkdownPreviewMode =
    isMarkdownTab && activeTab ? (previewModes[activeTab.id] ?? 'off') : 'off';
  activePreviewModeRef.current = activePreviewMode;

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

  /* ------------------------------------------------------------------ */
  /* Text access helpers                                                 */
  /* ------------------------------------------------------------------ */

  const getTabText = useCallback((tabId: string): string | null => {
    const fromModel = paneRef.current?.getValue(tabId);
    if (fromModel !== null && fromModel !== undefined) return fromModel;
    const pending = pendingTextRef.current.get(tabId);
    return pending !== undefined ? pending : null;
  }, []);

  const getTabTextLength = useCallback((tabId: string): number | null => {
    const fromModel = paneRef.current?.getValueLength(tabId);
    if (fromModel !== null && fromModel !== undefined) return fromModel;
    const pending = pendingTextRef.current.get(tabId);
    return pending !== undefined ? pending.length : null;
  }, []);

  const setTabText = useCallback((tabId: string, text: string) => {
    const pane = paneRef.current;
    if (pane?.hasModel(tabId)) {
      pane.setValue(tabId, text);
    } else {
      pendingTextRef.current.set(tabId, text);
    }
  }, []);

  const clearDraftTimer = useCallback((tabId: string) => {
    const timer = draftTimersRef.current.get(tabId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      draftTimersRef.current.delete(tabId);
    }
  }, []);

  const scheduleDraftSave = useCallback(
    (tabId: string) => {
      clearDraftTimer(tabId);
      const delay = draftSaveDelayMs(getTabTextLength(tabId) ?? 0);
      const handle = window.setTimeout(() => {
        draftTimersRef.current.delete(tabId);
        if (!dirtyTabIdsRef.current.has(tabId)) return;
        const text = getTabText(tabId);
        if (text === null) return;
        void window.myNotepad.saveDraft(tabId, text).catch(() => {});
      }, delay);
      draftTimersRef.current.set(tabId, handle);
    },
    [clearDraftTimer, getTabText, getTabTextLength]
  );

  const markTabDirty = useCallback(
    (tabId: string) => {
      scheduleDraftSave(tabId);
      if (dirtyTabIdsRef.current.has(tabId)) return;
      const exists = tabsRef.current.some((t) => t.id === tabId);
      if (!exists) return;
      dirtyTabIdsRef.current.add(tabId);
      setTabs((prev) =>
        prev.map((t) => (t.id === tabId ? { ...t, dirty: true } : t))
      );
    },
    [scheduleDraftSave]
  );

  const flushDirtyDrafts = useCallback(() => {
    for (const tabId of dirtyTabIdsRef.current) {
      const text = getTabText(tabId);
      if (text === null) continue;
      void window.myNotepad.saveDraft(tabId, text).catch(() => {});
    }
  }, [getTabText]);

  const recordDiskSnapshot = useCallback(
    (
      tabId: string,
      info: {
        filePath: string;
        content?: string | null;
        eol: LineEnding;
        mtimeMs?: number;
        size?: number;
      }
    ) => {
      diskSnapshotRef.current.set(tabId, {
        filePath: info.filePath,
        mtimeMs: info.mtimeMs ?? 0,
        size: info.size ?? 0,
        contentHash: info.content === undefined || info.content === null
          ? null
          : hashText(info.content),
        eol: info.eol
      });
    },
    []
  );

  const disposeTabResources = useCallback((tabId: string) => {
    paneRef.current?.disposeModel(tabId);
    pendingTextRef.current.delete(tabId);
    diskSnapshotRef.current.delete(tabId);
    dirtyTabIdsRef.current.delete(tabId);
    const timer = draftTimersRef.current.get(tabId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      draftTimersRef.current.delete(tabId);
    }
    setPreviewModes((prev) => {
      if (!(tabId in prev)) return prev;
      const next = { ...prev };
      delete next[tabId];
      return next;
    });
  }, []);

  const editorPaneOptions = useMemo<monaco.editor.IStandaloneEditorConstructionOptions>(
    () => ({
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
      scrollBeyondLastLine: false,
      smoothScrolling: uiStyle !== 'classic',
      renderWhitespace: 'selection',
      bracketPairColorization: { enabled: true },
      padding: { top: 8, bottom: 8 },
      tabSize: 2
    }),
    [
      resolvedFontFamily,
      effectiveEditorFontSize,
      fontWeightPref,
      uiStyle,
      wordWrap,
      showMinimap
    ]
  );

  /* ------------------------------------------------------------------ */
  /* Opening + lazy hydration                                            */
  /* ------------------------------------------------------------------ */

  const openLoadedFiles = useCallback(
    (files: LoadedFilePayload[]) => {
      if (files.length === 0) return;
      const next = [...tabsRef.current];
      let targetId = activeTabIdRef.current;

      for (const file of files) {
        const existing = next.find(
          (t) => t.filePath && samePath(t.filePath, file.filePath)
        );
        if (existing) {
          targetId = existing.id;
          // Never replace an unsaved draft with the on-disk version; the
          // hydrate effect will read the draft instead.
          if (!existing.loaded && !existing.dirty) {
            pendingTextRef.current.set(existing.id, file.content);
            recordDiskSnapshot(existing.id, file);
            const idx = next.findIndex((t) => t.id === existing.id);
            if (idx >= 0) {
              next[idx] = {
                ...existing,
                loaded: true,
                hasDraft: false,
                title: file.title,
                language: existing.language || file.language,
                eol: file.eol,
                encoding: file.encoding,
                mtimeMs: file.mtimeMs,
                size: file.size,
                loadError: undefined
              };
            }
          }
          continue;
        }

        const newTab: TabState = {
          id: makeTabId(),
          title: file.title,
          filePath: file.filePath,
          language: file.language,
          eol: file.eol,
          encoding: file.encoding,
          dirty: false,
          loaded: true,
          hasDraft: false,
          mtimeMs: file.mtimeMs,
          size: file.size
        };
        pendingTextRef.current.set(newTab.id, file.content);
        recordDiskSnapshot(newTab.id, file);

        // Replace a lone, clean, empty Untitled tab for neatness.
        if (
          next.length === 1 &&
          !next[0].filePath &&
          !next[0].dirty &&
          (getTabTextLength(next[0].id) ?? 0) === 0
        ) {
          disposeTabResources(next[0].id);
          next[0] = newTab;
        } else {
          next.push(newTab);
        }
        targetId = newTab.id;
      }

      tabsRef.current = next;
      setTabs(next);
      if (targetId) {
        activeTabIdRef.current = targetId;
        setActiveTabId(targetId);
      }
    },
    [disposeTabResources, getTabTextLength, recordDiskSnapshot]
  );

  const hydrateTab = useCallback(
    async (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || tab.loaded) return;
      if (!tab.hasDraft && !tab.filePath) {
        pendingTextRef.current.set(tabId, '');
        setTabs((prev) =>
          prev.map((t) => (t.id === tabId ? { ...t, loaded: true } : t))
        );
        return;
      }
      if (hydrateInFlightRef.current.has(tabId)) return;
      hydrateInFlightRef.current.add(tabId);
      try {
        let loaded: LoadedFilePayload;
        let fromDraft = false;
        if (tab.hasDraft) {
          try {
            const draftText = await window.myNotepad.readDraft(tabId);
            fromDraft = true;
            loaded = {
              filePath: tab.filePath ?? '',
              title: tab.title,
              content: draftText,
              language: tab.language,
              eol: tab.eol,
              encoding: tab.encoding ?? 'utf8',
              mtimeMs: tab.mtimeMs,
              size: tab.size
            };
          } catch (draftErr) {
            if (!tab.filePath) throw draftErr;
            loaded = await window.myNotepad.readFile(tab.filePath);
          }
        } else {
          loaded = await window.myNotepad.readFile(tab.filePath!);
        }

        pendingTextRef.current.set(tabId, loaded.content);
        // A draft is not the on-disk baseline; the boot pass already recorded
        // it so external-change detection stays accurate. If the draft was
        // missing and we fell back to disk, treat it as a clean disk load.
        if (!fromDraft && loaded.filePath) {
          recordDiskSnapshot(tabId, loaded);
        }
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  loaded: true,
                  hasDraft: false,
                  dirty: fromDraft ? t.dirty : t.filePath ? false : t.dirty,
                  title: loaded.title,
                  language: t.language || loaded.language,
                  eol: loaded.eol,
                  encoding: loaded.encoding,
                  mtimeMs: loaded.mtimeMs ?? t.mtimeMs,
                  size: loaded.size ?? t.size,
                  loadError: undefined
                }
              : t
          )
        );
      } catch (err) {
        const message = errorMessage(err);
        setTabs((prev) =>
          prev.map((t) => (t.id === tabId ? { ...t, loadError: message } : t))
        );
      } finally {
        hydrateInFlightRef.current.delete(tabId);
      }
    },
    [recordDiskSnapshot]
  );

  const applyReloadedFileToTab = useCallback(
    (tabId: string, loaded: LoadedFilePayload) => {
      setTabText(tabId, loaded.content);
      clearDraftTimer(tabId);
      dirtyTabIdsRef.current.delete(tabId);
      recordDiskSnapshot(tabId, loaded);
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                title: loaded.title,
                filePath: loaded.filePath,
                language: loaded.language,
                eol: loaded.eol,
                encoding: loaded.encoding,
                dirty: false,
                loaded: true,
                hasDraft: false,
                mtimeMs: loaded.mtimeMs,
                size: loaded.size
              }
            : t
        )
      );
      if (tabId === activeTabIdRef.current && activePreviewModeRef.current !== 'off') {
        setPreviewText(loaded.content);
      }
    },
    [clearDraftTimer, recordDiskSnapshot, setTabText]
  );

  /* ------------------------------------------------------------------ */
  /* Disk change detection                                               */
  /* ------------------------------------------------------------------ */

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
          ? new Set(targetPaths.map((p) => (IS_WINDOWS ? p.toLowerCase() : p)))
          : null;
        const candidateTabs = filterSet
          ? currentTabs.filter(
              (t) =>
                t.filePath &&
                filterSet.has(IS_WINDOWS ? t.filePath.toLowerCase() : t.filePath)
            )
          : currentTabs;

        if (candidateTabs.length === 0) return;

        const stats = await window.myNotepad.statFiles(
          candidateTabs.map((t) => t.filePath!)
        );
        const statByPath = new Map(
          stats.map((s) => [IS_WINDOWS ? s.filePath.toLowerCase() : s.filePath, s])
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

          if (snap && snap.mtimeMs === st.mtimeMs && snap.size === st.size) {
            continue;
          }

          try {
            const loaded = await window.myNotepad.readFile(tab.filePath);
            const curSnap = diskSnapshotRef.current.get(tab.id);
            const loadedHash = hashText(loaded.content);

            if (!tab.loaded) {
              // Lazy tab: never load text into Monaco just to check the disk.
              if (!tab.dirty) {
                diskSnapshotRef.current.set(tab.id, {
                  filePath: tab.filePath,
                  mtimeMs: loaded.mtimeMs ?? st.mtimeMs,
                  size: loaded.size ?? st.size,
                  contentHash: loadedHash,
                  eol: loaded.eol
                });
                continue;
              }
              // Dirty draft tab: compare the on-disk text with the draft.
              let draftText: string | null = null;
              try {
                draftText = await window.myNotepad.readDraft(tab.id);
              } catch {
                draftText = null;
              }
              if (
                draftText !== null &&
                draftText === loaded.content &&
                tab.eol === loaded.eol
              ) {
                diskSnapshotRef.current.set(tab.id, {
                  filePath: tab.filePath,
                  mtimeMs: loaded.mtimeMs ?? st.mtimeMs,
                  size: loaded.size ?? st.size,
                  contentHash: loadedHash,
                  eol: loaded.eol
                });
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
              continue;
            }

            if (
              curSnap &&
              curSnap.contentHash === loadedHash &&
              loaded.eol === curSnap.eol
            ) {
              curSnap.mtimeMs = loaded.mtimeMs ?? st.mtimeMs;
              curSnap.size = loaded.size ?? st.size;
              continue;
            }

            if (!tab.dirty) {
              const currentText = getTabText(tab.id);
              if (currentText !== null && loaded.content === currentText) {
                recordDiskSnapshot(tab.id, loaded);
                continue;
              }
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
    [enqueueDiskPrompt, getTabText, recordDiskSnapshot]
  );

  const reloadTabFromDisk = useCallback(
    async (tab: TabState) => {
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

  /* ------------------------------------------------------------------ */
  /* Boot: restore session metadata, then open shell files               */
  /* ------------------------------------------------------------------ */

  useEffect(() => {
    let cancelled = false;

    const unsub = window.myNotepad.onOpenFileFromShell((file) => {
      openLoadedFiles([file]);
    });

    void (async () => {
      // One shared fetch: signals renderer readiness, returns CLI files, and
      // restores session metadata without reading every open file.
      const {
        initialFiles,
        session,
        textScaleFactor: bootScale
      } = await loadBootData();
      if (cancelled) return;

      const restored: TabState[] = [];
      const dirtyBaselines: Array<{ tabId: string; filePath: string }> = [];

      for (const meta of session?.tabs ?? []) {
        const hasContent = meta.content !== undefined;
        if (hasContent) pendingTextRef.current.set(meta.id, meta.content!);
        restored.push({
          id: meta.id,
          title: meta.title,
          filePath: meta.filePath,
          language: meta.language === 'c' ? 'cpp' : meta.language,
          eol: meta.eol,
          encoding: meta.encoding,
          dirty: meta.dirty,
          loaded: hasContent,
          hasDraft: meta.hasDraft ?? false,
          mtimeMs: meta.mtimeMs,
          size: meta.size
        });
        if (!hasContent && meta.filePath) {
          diskSnapshotRef.current.set(meta.id, {
            filePath: meta.filePath,
            mtimeMs: meta.mtimeMs ?? 0,
            size: meta.size ?? 0,
            contentHash: null,
            eol: meta.eol
          });
        }
        if (meta.dirty && meta.filePath) {
          dirtyBaselines.push({ tabId: meta.id, filePath: meta.filePath });
        }
      }

      if (restored.length === 0) {
        const fresh = freshUntitled([], 'Untitled-1');
        pendingTextRef.current.set(fresh.id, '');
        restored.push(fresh);
      }

      tabsRef.current = restored;
      setTabs(restored);
      const sessionActive = session?.activeTabId ?? null;
      const nextActive =
        sessionActive && restored.some((t) => t.id === sessionActive)
          ? sessionActive
          : restored[0].id;
      setTextScaleFactor(bootScale);
      activeTabIdRef.current = nextActive;
      setActiveTabId(nextActive);
      setSessionLoaded(true);

      if (initialFiles.length > 0) openLoadedFiles(initialFiles);

      // Re-establish the on-disk baseline for dirty tabs slightly after initial
      // paint/hydration so it does not compete with the active tab.
      if (dirtyBaselines.length > 0) {
        window.setTimeout(() => {
          if (cancelled) return;
          void Promise.all(
            dirtyBaselines.map(async ({ tabId, filePath }) => {
              try {
                const loaded = await window.myNotepad.readFile(filePath);
                recordDiskSnapshot(tabId, loaded);
              } catch {
                // ignore unreadable baseline
              }
            })
          );
        }, 150);
      }
    })();

    return () => {
      cancelled = true;
      unsub();
    };
  }, [openLoadedFiles, recordDiskSnapshot]);

  // Hydrate the active tab on demand (first click of a restored tab).
  useEffect(() => {
    if (!sessionLoaded) return;
    const tab = tabs.find((t) => t.id === activeTabId);
    if (tab && !tab.loaded && !tab.loadError) {
      void hydrateTab(tab.id);
    }
  }, [sessionLoaded, activeTabId, tabs, hydrateTab]);

  const watchedPathsKey = useMemo(() => {
    const paths = Array.from(
      new Set(tabs.map((t) => t.filePath).filter((p): p is string => Boolean(p)))
    ).sort();
    return JSON.stringify(paths);
  }, [tabs]);

  useEffect(() => {
    if (!sessionLoaded) return;
    const paths = JSON.parse(watchedPathsKey) as string[];
    void window.myNotepad.setWatchedPaths(paths).catch(() => {});
  }, [watchedPathsKey, sessionLoaded]);

  useEffect(() => {
    if (!sessionLoaded) return;
    const unsubWatch = window.myNotepad.onDiskFilesChanged((changedPaths) => {
      void checkFilesOnDisk(changedPaths);
    });
    // A single focus source: the Tauri window event. The DOM `focus` listener
    // used to fire in addition and queue a duplicate disk sweep on every
    // Alt-Tab.
    const unsubWinFocus = window.myNotepad.onWindowFocused(() => {
      void checkFilesOnDisk();
    });
    return () => {
      unsubWatch();
      unsubWinFocus();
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
        contentHash:
          existingSnap?.contentHash ?? hashText(prompt.diskLoaded.content),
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

  /* ------------------------------------------------------------------ */
  /* Session persistence                                                 */
  /* ------------------------------------------------------------------ */

  const sessionLoadedRef = useRef(false);
  sessionLoadedRef.current = sessionLoaded;

  useEffect(() => {
    const flush = () => {
      if (!sessionLoadedRef.current) return;
      try {
        void window.myNotepad
          .saveSessionMeta({
            activeTabId: activeTabIdRef.current,
            tabs: toSessionMeta(tabsRef.current)
          })
          .catch(() => {});
        flushDirtyDrafts();
      } catch {
        // never block closing
      }
    };
    const onBeforeUnload = () => flush();
    const onBlur = () => flush();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [flushDirtyDrafts]);

  // Metadata-only session save: tiny JSON, never the document text.
  useEffect(() => {
    if (!sessionLoaded) return;
    const timer = setTimeout(() => {
      void window.myNotepad
        .saveSessionMeta({
          activeTabId,
          tabs: toSessionMeta(tabs)
        })
        .catch(() => {});
    }, 350);
    return () => clearTimeout(timer);
  }, [tabs, activeTabId, sessionLoaded]);

  /* ------------------------------------------------------------------ */
  /* Tab commands                                                        */
  /* ------------------------------------------------------------------ */

  const handleNewTab = useCallback(() => {
    const next = [...tabsRef.current, freshUntitled(tabsRef.current)];
    const created = next[next.length - 1];
    pendingTextRef.current.set(created.id, '');
    tabsRef.current = next;
    setTabs(next);
    activeTabIdRef.current = created.id;
    setActiveTabId(created.id);
  }, []);

  const handleOpenFiles = useCallback(async () => {
    try {
      const files = await window.myNotepad.openFilesDialog();
      openLoadedFiles(files);
    } catch (err) {
      window.alert(`Could not open file(s).\n\n${errorMessage(err)}`);
    }
  }, [openLoadedFiles]);

  const saveTab = useCallback(
    async (tab: TabState, forceSaveAs = false): Promise<boolean> => {
      let text = getTabText(tab.id);
      if (text === null) {
        await hydrateTab(tab.id);
        text = getTabText(tab.id);
      }
      if (text === null) {
        window.alert(`Could not read the contents of "${tab.title}".`);
        return false;
      }
      const savedText = text;
      const savedEol = tab.eol;

      const markSaved = (t: TabState, changes: Partial<TabState>): TabState => {
        const currentText = getTabText(t.id);
        return currentText === savedText && t.eol === savedEol
          ? { ...t, ...changes, dirty: false }
          : { ...t, ...changes };
      };

      const markCleanIfUnchanged = (tabId: string) => {
        const currentText = getTabText(tabId);
        if (currentText === savedText) {
          dirtyTabIdsRef.current.delete(tabId);
          clearDraftTimer(tabId);
        }
      };

      try {
        if (tab.filePath && !forceSaveAs) {
          const res = await window.myNotepad.writeFile(
            tab.filePath,
            savedText,
            tab.eol,
            tab.encoding
          );
          recordDiskSnapshot(tab.id, {
            filePath: res.filePath,
            content: savedText,
            eol: tab.eol,
            mtimeMs: res.mtimeMs,
            size: res.size
          });
          setDiskPromptQueue((prev) => prev.filter((p) => p.tabId !== tab.id));
          markCleanIfUnchanged(tab.id);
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
          savedText,
          tab.eol,
          tab.encoding
        );
        if (!saved) return false;

        recordDiskSnapshot(tab.id, {
          filePath: saved.filePath,
          content: savedText,
          eol: tab.eol,
          mtimeMs: saved.mtimeMs,
          size: saved.size
        });
        setDiskPromptQueue((prev) => prev.filter((p) => p.tabId !== tab.id));
        markCleanIfUnchanged(tab.id);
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
        window.alert(`Could not save "${tab.title}".\n\n${errorMessage(err)}`);
        return false;
      }
    },
    [clearDraftTimer, getTabText, hydrateTab, recordDiskSnapshot]
  );

  const forceCloseTab = useCallback(
    (tabId: string) => {
      disposeTabResources(tabId);
      setDiskPromptQueue((prev) => prev.filter((p) => p.tabId !== tabId));
      const current = tabsRef.current;
      const idx = current.findIndex((t) => t.id === tabId);
      let remaining = current.filter((t) => t.id !== tabId);
      if (remaining.length === 0) {
        const fresh = freshUntitled([], 'Untitled-1');
        pendingTextRef.current.set(fresh.id, '');
        remaining = [fresh];
        tabsRef.current = remaining;
        setTabs(remaining);
        activeTabIdRef.current = fresh.id;
        setActiveTabId(fresh.id);
        return;
      }
      if (activeTabIdRef.current === tabId) {
        const nextIndex = idx < 0 ? 0 : Math.min(idx, remaining.length - 1);
        const nextTab = remaining[nextIndex];
        activeTabIdRef.current = nextTab.id;
        setActiveTabId(nextTab.id);
      }
      tabsRef.current = remaining;
      setTabs(remaining);
    },
    [disposeTabResources]
  );

  const requestCloseTab = useCallback(
    (tab: TabState) => {
      if (
        tab.dirty &&
        (tab.filePath !== null ||
          Boolean(tab.hasDraft) ||
          (getTabTextLength(tab.id) ?? 0) > 0)
      ) {
        setClosePromptTab(tab);
        return;
      }
      forceCloseTab(tab.id);
    },
    [forceCloseTab, getTabTextLength]
  );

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

  const startRenameTab = useCallback((tab: TabState) => {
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
      const current = tabsRef.current;
      const fromIdx = current.findIndex((t) => t.id === sourceId);
      const toIdx = current.findIndex((t) => t.id === targetId);
      if (fromIdx === -1 || toIdx === -1) return;
      const next = [...current];
      const [moved] = next.splice(fromIdx, 1);
      let insertIdx = toIdx > fromIdx ? toIdx - 1 : toIdx;
      if (position === 'after') insertIdx += 1;
      insertIdx = Math.max(0, Math.min(insertIdx, next.length));
      next.splice(insertIdx, 0, moved);
      tabsRef.current = next;
      setTabs(next);
    },
    []
  );

  /* ------------------------------------------------------------------ */
  /* Find / Replace                                                      */
  /* ------------------------------------------------------------------ */

  const clearFindDecorations = useCallback(() => {
    allFindDecorationsRef.current?.clear();
    allFindDecorationsRef.current = null;
    currentFindDecorationRef.current?.clear();
    currentFindDecorationRef.current = null;
  }, []);

  const applyFindHighlights = useCallback(
    (matches: monaco.editor.FindMatch[], activeIdx: number) => {
      const ed = paneRef.current?.getEditor();
      if (!ed) return;
      allFindDecorationsRef.current?.clear();
      currentFindDecorationRef.current?.clear();
      allFindDecorationsRef.current = null;
      currentFindDecorationRef.current = null;
      if (matches.length === 0) return;

      // Cap decorations so a 1-character query in a huge file does not create
      // tens of thousands of DOM ranges; the count itself is still exact.
      const shown = matches.slice(0, MAX_FIND_DECORATIONS);
      allFindDecorationsRef.current = ed.createDecorationsCollection(
        shown.map((match) => ({
          range: match.range,
          options: {
            className: 'find-match-highlight',
            overviewRuler: {
              color: '#e6b80088',
              position: 2 as monaco.editor.OverviewRulerLane
            }
          }
        }))
      );
      if (activeIdx >= 0 && matches[activeIdx]) {
        currentFindDecorationRef.current = ed.createDecorationsCollection([
          {
            range: matches[activeIdx].range,
            options: {
              className: 'find-current-highlight',
              overviewRuler: {
                color: '#ff9632',
                position: 2 as monaco.editor.OverviewRulerLane
              }
            }
          }
        ]);
      }
    },
    []
  );

  const runFind = useCallback(() => {
    const ed = paneRef.current?.getEditor();
    const model = ed?.getModel() ?? null;
    if (!findOpen || !findQuery || !ed || !model) {
      clearFindDecorations();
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
        clearFindDecorations();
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
      true,
      FIND_LIMIT
    );
    matchesRef.current = matches;
    setMatchCount(matches.length);

    if (matches.length === 0) {
      clearFindDecorations();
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
    applyFindHighlights,
    clearFindDecorations,
    findOpen,
    findQuery,
    matchCase,
    useRegex,
    wholeWord
  ]);

  const runFindRef = useRef(runFind);
  runFindRef.current = runFind;

  const activeTabLoaded = activeTab?.loaded ?? false;

  useEffect(() => {
    if (!findOpen || !findQuery || !activeTabLoaded) {
      clearFindDecorations();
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
        clearFindDecorations();
        matchesRef.current = [];
        setMatchCount(0);
        setCurrentMatchIdx(-1);
        setFindError(true);
        return;
      }
    }
    const timer = window.setTimeout(() => runFindRef.current(), 120);
    return () => window.clearTimeout(timer);
  }, [
    findOpen,
    findQuery,
    matchCase,
    wholeWord,
    useRegex,
    activeTabId,
    activeTabLoaded,
    editorReady,
    findEpoch,
    clearFindDecorations
  ]);

  const openFindBar = useCallback((withReplace: boolean) => {
    const ed = paneRef.current?.getEditor();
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
    clearFindDecorations();
    matchesRef.current = [];
    setMatchCount(0);
    setCurrentMatchIdx(-1);
    paneRef.current?.getEditor()?.focus();
  }, [clearFindDecorations]);

  const navigateMatch = useCallback(
    (delta: number) => {
      const ed = paneRef.current?.getEditor();
      if (!ed) return;
      if (!findOpenRef.current) {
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
      const nextDeco = [
        {
          range: match.range,
          options: {
            className: 'find-current-highlight',
            overviewRuler: {
              color: '#ff9632',
              position: 2 as monaco.editor.OverviewRulerLane
            }
          }
        }
      ];
      if (currentFindDecorationRef.current) {
        currentFindDecorationRef.current.set(nextDeco);
      } else {
        currentFindDecorationRef.current = ed.createDecorationsCollection(nextDeco);
      }
      ed.setSelection(match.range);
      ed.revealRangeInCenterIfOutsideViewport(match.range);
    },
    [openFindBar]
  );

  const replaceCurrent = useCallback(() => {
    const ed = paneRef.current?.getEditor();
    const list = matchesRef.current;
    if (!ed || list.length === 0) return;
    const idx =
      currentMatchIdxRef.current >= 0 && currentMatchIdxRef.current < list.length
        ? currentMatchIdxRef.current
        : 0;
    const match = list[idx];
    ed.pushUndoStop();
    ed.executeEdits('mynotepad-replace', [{ range: match.range, text: replaceText }]);
    ed.pushUndoStop();
    requestAnimationFrame(() => runFindRef.current());
  }, [replaceText]);

  const replaceAll = useCallback(() => {
    const ed = paneRef.current?.getEditor();
    const list = matchesRef.current;
    if (!ed || list.length === 0) return;
    ed.pushUndoStop();
    ed.executeEdits(
      'mynotepad-replace-all',
      list.map((match) => ({ range: match.range, text: replaceText }))
    );
    ed.pushUndoStop();
    requestAnimationFrame(() => runFindRef.current());
  }, [replaceText]);

  /* ------------------------------------------------------------------ */
  /* Global keyboard shortcuts                                           */
  /* ------------------------------------------------------------------ */

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = IS_MAC ? e.metaKey : e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && e.altKey && e.code === 'KeyF') {
        e.preventDefault();
        openFindBar(true);
      } else if (mod && !e.altKey && key === 'f') {
        e.preventDefault();
        openFindBar(false);
      } else if (e.ctrlKey && !e.metaKey && key === 'h') {
        e.preventDefault();
        openFindBar(true);
      } else if (e.key === 'F3') {
        e.preventDefault();
        navigateMatch(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape' && findOpen) {
        e.preventDefault();
        closeFindBar();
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
      } else if (e.key === 'Tab' && e.ctrlKey) {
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
        if (cur) {
          setDetailsTab({ tabId: cur.id, text: getTabText(cur.id) ?? '' });
        }
      } else if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyZ') {
        e.preventDefault();
        setWordWrap((v) => !v);
      } else if (mod && e.shiftKey && !e.altKey && e.code === 'KeyY') {
        e.preventDefault();
        setShowVault(true);
      } else if (mod && e.shiftKey && !e.altKey && e.code === 'KeyV') {
        const cur = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
        if (cur?.language === 'markdown') {
          e.preventDefault();
          setTabPreviewMode(
            cur.id,
            activePreviewModeRef.current === 'off' ? 'split' : 'off'
          );
        }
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
    findOpen,
    openFindBar,
    closeFindBar,
    navigateMatch,
    getTabText
  ]);

  /* ------------------------------------------------------------------ */
  /* Close menus / dialogs on outside click / Esc                        */
  /* ------------------------------------------------------------------ */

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

  /* ------------------------------------------------------------------ */
  /* Editor callbacks                                                    */
  /* ------------------------------------------------------------------ */

  const readInitialText = useCallback(
    (tabId: string) => pendingTextRef.current.get(tabId) ?? null,
    []
  );

  const onModelCreated = useCallback((tabId: string) => {
    pendingTextRef.current.delete(tabId);
  }, []);

  const onModelDisposed = useCallback((tabId: string, text: string) => {
    if (tabsRef.current.some((t) => t.id === tabId)) {
      pendingTextRef.current.set(tabId, text);
    }
  }, []);

  const setTabPreviewMode = useCallback(
    (tabId: string, mode: MarkdownPreviewMode) => {
      setPreviewModes((prev) => {
        if (mode === 'off') {
          if (!(tabId in prev)) return prev;
          const next = { ...prev };
          delete next[tabId];
          return next;
        }
        if (prev[tabId] === mode) return prev;
        return { ...prev, [tabId]: mode };
      });
      if (mode === 'off') {
        window.requestAnimationFrame(() => paneRef.current?.getEditor()?.focus());
      }
    },
    []
  );

  // Sync rendered markdown text when preview opens, switches tabs, or finishes loading.
  const activeTabLoadedForPreview = activeTab?.loaded ?? false;
  useEffect(() => {
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    if (!activeTab?.id || !activeTabLoadedForPreview || activePreviewMode === 'off') {
      setPreviewText('');
      return;
    }
    setPreviewText(getTabText(activeTab.id) ?? '');
  }, [activeTab?.id, activeTabLoadedForPreview, activePreviewMode, getTabText]);

  useEffect(() => {
    return () => {
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
    };
  }, []);

  const onEditorContentChanged = useCallback(
    (tabId: string) => {
      markTabDirty(tabId);
      if (findOpenRef.current) setFindEpoch((v) => v + 1);
      if (tabId === activeTabIdRef.current && activePreviewModeRef.current !== 'off') {
        if (previewTimerRef.current !== null) {
          window.clearTimeout(previewTimerRef.current);
        }
        previewTimerRef.current = window.setTimeout(() => {
          previewTimerRef.current = null;
          setPreviewText(getTabText(tabId) ?? '');
        }, 120);
      }
    },
    [getTabText, markTabDirty]
  );

  const handleEditorReady = useCallback(() => setEditorReady(true), []);
  const handleFindRequest = useCallback(
    (withReplace: boolean) => openFindBar(withReplace),
    [openFindBar]
  );
  const handleNavigateMatch = useCallback(
    (delta: number) => navigateMatch(delta),
    [navigateMatch]
  );

  // Keep editor commands pointed at the latest callbacks.
  const findRequestRef = useRef(handleFindRequest);
  findRequestRef.current = handleFindRequest;
  const navigateMatchHandlerRef = useRef(handleNavigateMatch);
  navigateMatchHandlerRef.current = handleNavigateMatch;
  const stableFindRequest = useCallback(
    (withReplace: boolean) => findRequestRef.current(withReplace),
    []
  );
  const stableNavigateMatch = useCallback(
    (delta: number) => navigateMatchHandlerRef.current(delta),
    []
  );

  /* ------------------------------------------------------------------ */
  /* Status bar handlers                                                 */
  /* ------------------------------------------------------------------ */

  const handleToggleEol = useCallback(() => {
    const tabId = activeTabIdRef.current;
    const tab = tabsRef.current.find((t) => t.id === tabId);
    if (!tab) return;
    const nextEol: LineEnding = tab.eol === 'CRLF' ? 'LF' : 'CRLF';
    markTabDirty(tabId);
    setTabs((prev) =>
      prev.map((t) => (t.id === tabId ? { ...t, eol: nextEol, dirty: true } : t))
    );
  }, [markTabDirty]);

  const openDetailsForTab = useCallback(
    async (tab: TabState) => {
      let text = getTabText(tab.id);
      if (text === null) {
        await hydrateTab(tab.id);
        text = getTabText(tab.id);
      }
      setDetailsTab({ tabId: tab.id, text: text ?? '' });
    },
    [getTabText, hydrateTab]
  );

  const handleOpenDetails = useCallback(() => {
    const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
    if (tab) void openDetailsForTab(tab);
  }, [openDetailsForTab]);

  const handleChangeLanguage = useCallback((language: string) => {
    const tabId = activeTabIdRef.current;
    setTabs((prev) =>
      prev.map((t) => (t.id === tabId ? { ...t, language } : t))
    );
  }, []);

  useLayoutEffect(() => {
    const el = tabMenuRef.current;
    if (!tabMenu || !el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const clampedX = Math.max(
      pad,
      Math.min(tabMenu.x, window.innerWidth - rect.width - pad)
    );
    const clampedY = Math.max(
      pad,
      Math.min(tabMenu.y, window.innerHeight - rect.height - pad)
    );
    if (clampedX !== tabMenu.x || clampedY !== tabMenu.y) {
      setTabMenu((prev) =>
        prev ? { ...prev, x: clampedX, y: clampedY } : null
      );
    }
  }, [tabMenu]);

  const detailsMeta = detailsTab
    ? tabs.find((t) => t.id === detailsTab.tabId) ?? null
    : null;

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
              return { failed: `${f.name}: ${errorMessage(err)}` };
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
      {IS_WINDOWS && (
        <TitleBar
          title={activeTab?.title ?? 'MyNotepad'}
          filePath={activeTab?.filePath ?? null}
          dirty={Boolean(activeTab?.dirty)}
        />
      )}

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
            onClick={() => paneRef.current?.getEditor()?.trigger('toolbar', 'undo', null)}
            title={`Undo (${MOD_LABEL}Z)`}
          >
            <Undo2 size={14} />
          </button>
          <button
            className="tool-btn"
            onClick={() => paneRef.current?.getEditor()?.trigger('toolbar', 'redo', null)}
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
          {isMarkdownTab && activeTab && (
            <button
              className={`tool-btn ${activePreviewMode !== 'off' ? 'active' : ''}`}
              onClick={() =>
                setTabPreviewMode(
                  activeTab.id,
                  activePreviewMode === 'off' ? 'split' : 'off'
                )
              }
              title={`Toggle Markdown Preview (${SHIFT_MOD_LABEL}V)`}
            >
              <Eye size={14} /> Preview
            </button>
          )}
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
                    x: e.clientX,
                    y: e.clientY,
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
                      ? `${currentMatchIdx + 1}/${matchCount >= FIND_LIMIT ? `${FIND_LIMIT}+` : matchCount}`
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

      {/* Monaco Editor + Optional Markdown Preview */}
      <div className="editor-container">
        <div
          className={
            activePreviewMode === 'preview'
              ? 'editor-pane-host hidden'
              : 'editor-pane-host'
          }
        >
          {sessionLoaded && EditorPaneComponent && (
            <EditorPaneComponent
              ref={paneRef}
              activeTabId={activeTab?.id ?? null}
              loaded={activeTab?.loaded ?? false}
              language={activeTab?.language ?? 'plaintext'}
              theme={resolvedTheme === 'dark' ? 'mynotepad-dark' : 'vs'}
              options={editorPaneOptions}
              readInitialText={readInitialText}
              onModelCreated={onModelCreated}
              onModelDisposed={onModelDisposed}
              onContentChanged={onEditorContentChanged}
              onReady={handleEditorReady}
              onFindRequest={stableFindRequest}
              onNavigateMatch={stableNavigateMatch}
            />
          )}
          {!(sessionLoaded && EditorPaneComponent) &&
            !(activeTab && !activeTab.loaded && !activeTab.loadError) &&
            !activeTab?.loadError && (
              <div className="editor-placeholder">Loading editor…</div>
            )}

          {activeTab && !activeTab.loaded && !activeTab.loadError && (
            <div className="editor-placeholder">Loading {activeTab.title}…</div>
          )}
          {activeTab?.loadError && (
            <div className="editor-placeholder">
              Could not load {activeTab.title}: {activeTab.loadError}
            </div>
          )}
        </div>

        {isMarkdownTab &&
          activeTab &&
          activeTab.loaded &&
          activePreviewMode !== 'off' && (
            <Suspense fallback={null}>
              <MarkdownPreview
                text={previewText}
                title={activeTab.title}
                mode={activePreviewMode}
                onChangeMode={(mode) => setTabPreviewMode(activeTab.id, mode)}
              />
            </Suspense>
          )}

        {isDragOver && (
          <div className="drop-overlay">Drop file(s) here to open in MyNotepad</div>
        )}
      </div>

      <StatusBar
        activeTab={activeTab}
        altLabel={ALT_LABEL}
        onToggleEol={handleToggleEol}
        onOpenDetails={handleOpenDetails}
        onChangeLanguage={handleChangeLanguage}
      />

      <Suspense fallback={null}>
        {showVault && <VaultModal onClose={() => setShowVault(false)} />}

        {detailsTab && detailsMeta && (
          <FileDetailsModal
            tab={detailsMeta}
            text={detailsTab.text}
            revealLabel={REVEAL_LABEL}
            onReveal={(p) => void window.myNotepad.revealInExplorer(p)}
            onClose={() => setDetailsTab(null)}
          />
        )}
      </Suspense>

      {/* Tab Right-Click Context Menu */}
      {tabMenu && (
        <div
          ref={tabMenuRef}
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
                  disposeTabResources(t.id);
                }
              }
              const remaining = tabs.filter((t) => t.id === keep.id || t.dirty);
              tabsRef.current = remaining;
              setTabs(remaining);
              activeTabIdRef.current = keep.id;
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
              const t = tabMenu.tab;
              setTabMenu(null);
              void openDetailsForTab(t);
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
