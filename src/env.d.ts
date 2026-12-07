/// <reference types="vite/client" />
import type { MyNotepadApi } from "../shared/api";

declare global {
  interface Window {
    myNotepad: MyNotepadApi;
  }
}

export {};
