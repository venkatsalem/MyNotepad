# Contributing to MyNotepad

Thanks for your interest in contributing to MyNotepad!

## Local Setup

1. Fork and clone the repository:
   ```bash
   git clone https://github.com/venkatsalem/MyNotepad.git
   cd MyNotepad
   npm install
   ```
2. Start the development build:
   ```bash
   npm run dev
   ```
3. Before opening a pull request, verify TypeScript checks and the production bundle succeed:
   ```bash
   npm run build
   ```

## Guidelines

- Keep the UI clean, responsive, and minimalist.
- Avoid duplicating logic across `electron/`, `shared/`, and `src/`.
- Open an issue first for larger changes so we can align on design before implementation.
