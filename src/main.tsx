import React from 'react';
import ReactDOM from 'react-dom/client';
import './fonts.css';
import './styles.css';
import { App } from './App';
import { createTauriNotepadApi } from './lib/tauriNotepadApi';

// The API is constructed synchronously (no IPC round-trip before first paint),
// and the Monaco editor bundle is loaded lazily by the editor pane.
window.myNotepad = createTauriNotepadApi();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
