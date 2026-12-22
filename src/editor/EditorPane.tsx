import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState
} from 'react';
import type * as monaco from 'monaco-editor';
import { monaco as M, scheduleRemeasureFonts } from './monacoEnv';
import { publishEditorStatus, resetEditorStatus } from './editorStatus';

export interface EditorPaneHandle {
  getEditor: () => monaco.editor.IStandaloneCodeEditor | null;
  getModel: (tabId: string) => monaco.editor.ITextModel | null;
  hasModel: (tabId: string) => boolean;
  getValue: (tabId: string) => string | null;
  getValueLength: (tabId: string) => number | null;
  setValue: (tabId: string, text: string) => void;
  disposeModel: (tabId: string) => void;
  remeasureFonts: () => void;
}

export interface EditorPaneProps {
  activeTabId: string | null;
  loaded: boolean;
  language: string;
  theme: string;
  options: monaco.editor.IStandaloneEditorConstructionOptions;
  readInitialText: (tabId: string) => string | null;
  onModelCreated: (tabId: string) => void;
  onModelDisposed: (tabId: string, text: string) => void;
  onContentChanged: (tabId: string) => void;
  onReady: () => void;
  onFindRequest: (withReplace: boolean) => void;
  onNavigateMatch: (delta: number) => void;
}

/** Above this size the editor switches to a cheaper rendering profile. */
const LARGE_FILE_THRESHOLD = 2 * 1024 * 1024;

const LARGE_FILE_OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions = {
  wordWrap: 'off',
  minimap: { enabled: false },
  bracketPairColorization: { enabled: false },
  folding: false,
  occurrencesHighlight: 'off',
  selectionHighlight: false,
  renderWhitespace: 'none',
  stickyScroll: { enabled: false },
  maxTokenizationLineLength: 1000,
  scrollBeyondLastLine: false,
  guides: { indentation: false, bracketPairs: false }
};

function modelUri(tabId: string): monaco.Uri {
  return M.Uri.parse(`inmemory://mynotepad/${encodeURIComponent(tabId)}`);
}

const KNOWN_LANGUAGE_IDS = new Set(M.languages.getLanguages().map((l) => l.id));

/** Sessions can carry language ids from older builds; never hand Monaco an
 * unregistered id (it would log and tokenize nothing). */
function resolveLanguage(language: string | null | undefined): string {
  return language && KNOWN_LANGUAGE_IDS.has(language) ? language : 'plaintext';
}

export const EditorPane = forwardRef<EditorPaneHandle, EditorPaneProps>(
  function EditorPane(props, ref) {
    const hostRef = useRef<HTMLDivElement | null>(null);
    const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
    const modelsRef = useRef(new Map<string, monaco.editor.ITextModel>());
    const viewStatesRef = useRef(
      new Map<string, monaco.editor.ICodeEditorViewState | null>()
    );
    const suppressRef = useRef(false);
    const currentTabRef = useRef<string | null>(null);
    const publishRafRef = useRef(0);
    const largeOverrideRef = useRef(new Set<string>());
    const [ready, setReady] = useState(false);
    const [largeActive, setLargeActive] = useState(false);

    // Keep the latest props available to long-lived listeners/effects without
    // re-subscribing (and without making the props unstable for React.memo).
    const callbacksRef = useRef(props);
    callbacksRef.current = props;
    const optionsRef = useRef(props.options);
    optionsRef.current = props.options;
    const themeRef = useRef(props.theme);
    themeRef.current = props.theme;

    const modelIsLarge = (
      model: monaco.editor.ITextModel | null
    ): boolean => Boolean(model && model.getValueLength() > LARGE_FILE_THRESHOLD);

    const publishNow = () => {
      const ed = editorRef.current;
      const model = ed?.getModel() ?? null;
      if (!ed || !model) {
        resetEditorStatus();
        return;
      }
      const pos = ed.getPosition();
      const sel = ed.getSelection();
      const selected =
        sel && !sel.isEmpty()
          ? model.getOffsetAt(sel.getEndPosition()) - model.getOffsetAt(sel.getStartPosition())
          : 0;
      publishEditorStatus({
        line: pos?.lineNumber ?? 1,
        column: pos?.column ?? 1,
        selected,
        lines: model.getLineCount(),
        chars: model.getValueLength()
      });
    };

    const schedulePublish = () => {
      if (publishRafRef.current) return;
      publishRafRef.current = window.requestAnimationFrame(() => {
        publishRafRef.current = 0;
        publishNow();
      });
    };

    const applyOptions = () => {
      const ed = editorRef.current;
      if (!ed) return;
      const id = currentTabRef.current;
      const model = ed.getModel();
      const large = Boolean(
        id && model && modelIsLarge(model) && !largeOverrideRef.current.has(id)
      );
      ed.updateOptions(
        large ? { ...optionsRef.current, ...LARGE_FILE_OPTIONS } : optionsRef.current
      );
      setLargeActive(large);
    };

    const ensureModel = (
      tabId: string,
      language: string
    ): monaco.editor.ITextModel | null => {
      const existing = modelsRef.current.get(tabId) ?? M.editor.getModel(modelUri(tabId));
      if (existing) {
        modelsRef.current.set(tabId, existing);
        return existing;
      }
      const text = callbacksRef.current.readInitialText(tabId);
      // A model is only created once the text is available; until then the
      // editor stays empty and the "loading" overlay is shown by the app.
      if (text === null) return null;
      const model = M.editor.createModel(
        text,
        resolveLanguage(language),
        modelUri(tabId)
      );
      modelsRef.current.set(tabId, model);
      callbacksRef.current.onModelCreated(tabId);
      return model;
    };

    useEffect(() => {
      const host = hostRef.current;
      if (!host) return;

      const editor = M.editor.create(host, {
        ...optionsRef.current,
        model: null,
        theme: themeRef.current
      });
      editorRef.current = editor;
      setReady(true);

      editor.addCommand(M.KeyMod.CtrlCmd | M.KeyCode.KeyF, () => {
        callbacksRef.current.onFindRequest(false);
      });
      if (typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)) {
        editor.addCommand(M.KeyMod.CtrlCmd | M.KeyMod.Alt | M.KeyCode.KeyF, () => {
          callbacksRef.current.onFindRequest(true);
        });
      } else {
        editor.addCommand(M.KeyMod.CtrlCmd | M.KeyCode.KeyH, () => {
          callbacksRef.current.onFindRequest(true);
        });
      }
      editor.addCommand(M.KeyCode.F3, () => {
        callbacksRef.current.onNavigateMatch(1);
      });
      editor.addCommand(M.KeyMod.Shift | M.KeyCode.F3, () => {
        callbacksRef.current.onNavigateMatch(-1);
      });

      const contentSub = editor.onDidChangeModelContent(() => {
        if (suppressRef.current) return;
        const tabId = currentTabRef.current;
        if (!tabId) return;
        schedulePublish();
        callbacksRef.current.onContentChanged(tabId);
      });
      const cursorSub = editor.onDidChangeCursorSelection(() => schedulePublish());

      const resizeObserver = new ResizeObserver(() => editor.layout());
      resizeObserver.observe(host);

      scheduleRemeasureFonts();
      callbacksRef.current.onReady();
      publishNow();

      return () => {
        resizeObserver.disconnect();
        contentSub.dispose();
        cursorSub.dispose();
        if (publishRafRef.current) {
          window.cancelAnimationFrame(publishRafRef.current);
          publishRafRef.current = 0;
        }
        editor.dispose();
        editorRef.current = null;
        for (const [tabId, model] of modelsRef.current) {
          // Keep the text recoverable if the pane is torn down and mounted
          // again (React StrictMode in development, future remounts).
          callbacksRef.current.onModelDisposed(tabId, model.getValue());
          model.dispose();
        }
        modelsRef.current.clear();
        viewStatesRef.current.clear();
        currentTabRef.current = null;
        resetEditorStatus();
        setReady(false);
      };
      // The editor instance lives for the whole window; models are swapped.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Swap models when the active tab changes (or finishes lazy loading).
    useEffect(() => {
      if (!ready) return;
      const editor = editorRef.current;
      if (!editor) return;

      const previousId = currentTabRef.current;
      if (previousId && previousId !== props.activeTabId) {
        const viewState = editor.saveViewState();
        if (viewState) viewStatesRef.current.set(previousId, viewState);
      }

      suppressRef.current = true;
      try {
        if (!props.activeTabId || !props.loaded) {
          if (editor.getModel()) editor.setModel(null);
        } else {
          const model = ensureModel(props.activeTabId, props.language);
          if (model) {
            if (editor.getModel() !== model) editor.setModel(model);
            const language = resolveLanguage(props.language);
            if (model.getLanguageId() !== language) {
              M.editor.setModelLanguage(model, language);
            }
            if (editor.getModel() === model) {
              const viewState = viewStatesRef.current.get(props.activeTabId);
              if (viewState) editor.restoreViewState(viewState);
            }
          } else if (editor.getModel()) {
            // Text is not available yet: don't leave the previous document
            // visible under a different tab.
            editor.setModel(null);
          }
        }
      } finally {
        suppressRef.current = false;
      }

      currentTabRef.current = props.activeTabId;
      applyOptions();
      schedulePublish();
      if (props.activeTabId && props.loaded) editor.focus();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready, props.activeTabId, props.loaded]);

    // Language changes on the active tab.
    useEffect(() => {
      if (!ready || !props.activeTabId || !props.language) return;
      const model = modelsRef.current.get(props.activeTabId);
      const language = resolveLanguage(props.language);
      if (model && model.getLanguageId() !== language) {
        M.editor.setModelLanguage(model, language);
        schedulePublish();
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready, props.activeTabId, props.language]);

    // Theme switch is global to Monaco.
    useEffect(() => {
      if (!ready) return;
      M.editor.setTheme(props.theme);
    }, [ready, props.theme]);

    // User settings changes (skip initial mount: M.editor.create already got options).
    const optionsMountedRef = useRef(false);
    useEffect(() => {
      if (!optionsMountedRef.current) {
        optionsMountedRef.current = true;
        return;
      }
      applyOptions();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [props.options]);

    useImperativeHandle(
      ref,
      () => ({
        getEditor: () => editorRef.current,
        getModel: (tabId) => modelsRef.current.get(tabId) ?? null,
        hasModel: (tabId) => modelsRef.current.has(tabId),
        getValue: (tabId) => {
          const model = modelsRef.current.get(tabId);
          return model ? model.getValue() : null;
        },
        getValueLength: (tabId) => {
          const model = modelsRef.current.get(tabId);
          return model ? model.getValueLength() : null;
        },
        setValue: (tabId, text) => {
          const model = modelsRef.current.get(tabId);
          if (!model) return;
          if (model.getValue() === text) return;
          const editor = editorRef.current;
          const isActive = Boolean(
            editor && currentTabRef.current === tabId && editor.getModel() === model
          );
          const viewState = isActive && editor ? editor.saveViewState() : null;
          suppressRef.current = true;
          try {
            model.setValue(text);
          } finally {
            suppressRef.current = false;
          }
          if (isActive && editor && viewState) editor.restoreViewState(viewState);
          if (isActive) {
            applyOptions();
            schedulePublish();
          }
        },
        disposeModel: (tabId) => {
          const model = modelsRef.current.get(tabId);
          viewStatesRef.current.delete(tabId);
          largeOverrideRef.current.delete(tabId);
          if (!model) return;
          const editor = editorRef.current;
          if (editor && editor.getModel() === model) {
            suppressRef.current = true;
            try {
              editor.setModel(null);
            } finally {
              suppressRef.current = false;
            }
            currentTabRef.current = null;
          }
          modelsRef.current.delete(tabId);
          model.dispose();
        },
        remeasureFonts: () => scheduleRemeasureFonts()
      }),
      []
    );

    return (
      <div className="editor-pane" ref={hostRef}>
        {largeActive && props.activeTabId && (
          <div className="large-file-badge">
            <span>Large file mode</span>
            <button
              type="button"
              onClick={() => {
                const id = props.activeTabId;
                if (!id) return;
                largeOverrideRef.current.add(id);
                applyOptions();
              }}
            >
              Enable full features
            </button>
          </div>
        )}
      </div>
    );
  }
);
