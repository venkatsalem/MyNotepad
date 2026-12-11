import type { FileEncoding } from '../../shared/types';

export const ENCODING_LABEL: Record<FileEncoding, string> = {
  utf8: 'UTF-8',
  utf8bom: 'UTF-8 with BOM',
  utf16le: 'UTF-16 LE',
  utf16be: 'UTF-16 BE',
  windows1252: 'Windows-1252 (ANSI)'
};

export function encodingLabel(enc?: FileEncoding): string {
  return ENCODING_LABEL[enc ?? 'utf8'];
}
