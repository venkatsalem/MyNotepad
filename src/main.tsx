import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource/google-sans/latin-400.css';
import '@fontsource/google-sans/latin-500.css';
import '@fontsource/google-sans/latin-600.css';
import '@fontsource/google-sans/latin-700.css';
import '@fontsource/jetbrains-mono/latin-200.css';
import '@fontsource/jetbrains-mono/latin-200-italic.css';
import '@fontsource/jetbrains-mono/latin-300.css';
import '@fontsource/jetbrains-mono/latin-300-italic.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '@fontsource/jetbrains-mono/latin-400-italic.css';
import '@fontsource/jetbrains-mono/latin-500.css';
import '@fontsource/jetbrains-mono/latin-500-italic.css';
import '@fontsource/jetbrains-mono/latin-700.css';
import '@fontsource/jetbrains-mono/latin-700-italic.css';
import './monacoSetup';
import './styles.css';
import { App } from './App';
import { createTauriNotepadApi } from './lib/tauriNotepadApi';

async function preloadFonts(): Promise<void> {
  if (!('fonts' in document)) return;
  const loads = [
    document.fonts.load('200 14px "JetBrains Mono"'),
    document.fonts.load('300 14px "JetBrains Mono"'),
    document.fonts.load('400 14px "JetBrains Mono"'),
    document.fonts.load('500 14px "JetBrains Mono"'),
    document.fonts.load('700 14px "JetBrains Mono"'),
    document.fonts.load('italic 400 14px "JetBrains Mono"'),
    document.fonts.load('italic 700 14px "JetBrains Mono"'),
    document.fonts.load('400 13px "Google Sans"')
  ];
  await Promise.race([
    Promise.allSettled(loads).then(() => document.fonts.ready),
    new Promise((resolve) => setTimeout(resolve, 300))
  ]);
}

async function bootstrap(): Promise<void> {
  const [api] = await Promise.all([
    createTauriNotepadApi(),
    preloadFonts().catch(() => {}),
  ]);
  window.myNotepad = api;
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}

void bootstrap();
