import React from 'react';
import ReactDOM from 'react-dom/client';
import './fonts.css';
import './styles.css';
import { App } from './App';
import { createTauriNotepadApi } from './lib/tauriNotepadApi';

// The API is constructed synchronously (no IPC round-trip before first paint).
// Start fetching the Monaco editor chunk in parallel with React's first render;
// React.lazy() in App.tsx reuses the same module request.
window.myNotepad = createTauriNotepadApi();
void import('./editor/EditorPane').catch(() => {});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
