/**
 * Matches only what looks like a tag. In "$entry < target$ … => …" a simpler pattern would remove everything between
 * the two signs.
 */
const HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9_.:-]*(?:\s[^>\n]*)?\/?>/g;

/** `<scr<script>ipt>` turns into a new tag after the first pass. */
const stripHtmlTags = (text: string): string => {
  let prev = '';
  let out = text;
  while (prev !== out) {
    prev = out;
    out = out.replace(HTML_TAG_RE, '');
  }
  return out;
};

export const sanitizeAIResponse = (text: string): string => {
  if (!text) return '';

  // Some models send an object instead of text.
  if (typeof text !== 'string') {
    try {
      text = JSON.stringify(text, null, 2);
    } catch {
      return String(text);
    }
  }

  let cleaned = text
    .replace(/^#+\s/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    // Not next to a digit or a space, so that "5 * 6" stays.
    .replace(/(?<!\d)\*(?!\s)(.+?)(?<!\s)\*(?!\d)/g, '$1')
    // Only around whole words, so that "BTCUSDT_4h" stays.
    .replace(/(?<!\w)_([^_\n]*)_(?!\w)/g, '$1')
    .replace(/^\s*[*-]\s/gm, '')
    .replace(/`/g, '');

  // Leftover asterisks, but not those in a calculation.
  cleaned = cleaned.replace(/(?<!\d)(?<!\s)\*(?!\s)(?!\d)/g, '');

  // React escapes HTML anyway. This protects other uses, such as copied text.
  cleaned = stripHtmlTags(cleaned);

  return cleaned;
};

/** Removes HTML and control characters and keeps the markdown. Every chat answer goes through this. */
export const sanitizeAIResponseLight = (text: string): string =>
  // Tabs and line breaks stay.
  // eslint-disable-next-line no-control-regex -- control characters are what this removes
  stripHtmlTags(text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ''));
