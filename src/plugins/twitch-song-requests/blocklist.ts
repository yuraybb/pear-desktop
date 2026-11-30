/**
 * Blocklists are stored in the config as newline-separated strings: config
 * deep-merging concatenates arrays, so arrays cannot be used here.
 */
const DIACRITICS_PATTERN = /[\u0300-\u036f]/g;
const SEPARATOR_PATTERN = /[^\p{L}\p{N}]+/gu;
const LINE_PATTERN = /[\r\n]+/;
const IMPORT_SEPARATOR_PATTERN = /[\r\n,;]+/;

const normalise = (value: string): string =>
  value
    .normalize('NFKD')
    .replace(DIACRITICS_PATTERN, '')
    .toLowerCase()
    .replace(SEPARATOR_PATTERN, ' ')
    .trim();

export const parseBlocklist = (value: string): string[] => {
  const seen = new Set<string>();
  const entries: string[] = [];

  for (const line of value.split(LINE_PATTERN)) {
    const entry = line.trim();
    const key = normalise(entry);

    if (!key || seen.has(key)) continue;

    seen.add(key);
    entries.push(entry);
  }

  return entries;
};

/** Imported files may separate entries with commas, semicolons or newlines. */
export const parseImportedList = (text: string): string[] =>
  parseBlocklist(text.split(IMPORT_SEPARATOR_PATTERN).join('\n'));

export const serializeBlocklist = (entries: string[]): string =>
  parseBlocklist(entries.join('\n')).join('\n');

export const mergeBlocklists = (current: string, additions: string[]): string =>
  serializeBlocklist([...parseBlocklist(current), ...additions]);

/**
 * Whole-phrase, case-insensitive match. `Queen` matches `Queen` and
 * `Queen (Remastered)`, but not `Queens of the Stone Age`.
 */
export const findBlockedEntry = (
  value: string | undefined,
  entries: string[],
): string | undefined => {
  if (!value) return undefined;

  const haystack = ` ${normalise(value)} `;

  return entries.find((entry) => {
    const needle = normalise(entry);
    return needle.length > 0 && haystack.includes(` ${needle} `);
  });
};
