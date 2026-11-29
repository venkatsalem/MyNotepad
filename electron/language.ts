import { detectLanguageFromPath } from '../shared/languages';

export function detectLanguage(filePath: string): string {
  return detectLanguageFromPath(filePath);
}
