export const LIMIT = 50;
export const MAX_TITLE_LENGTH = 300;
export const BATCH_SIZE = 4;
export const UNAVAILABLE = new Set(['auth', 'quota', 'input']);

export function parseTitles(text) {
  return [...new Set(text.split(/\r\n|\r|\n/).map(title => title.trim()).filter(Boolean))];
}
