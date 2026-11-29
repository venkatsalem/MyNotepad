/// <reference types="vite/client" />
import type { MyNotepadApi } from '../electron/preload';

declare global {
  interface Window {
    myNotepad: MyNotepadApi;
  }
}

export {};
