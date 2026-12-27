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

export const sanitizeJSONString = (str: string): string => {
  if (typeof str !== 'string') return '';
  // Remove control characters (except newline, tab, carriage return) but preserve Unicode
  // eslint-disable-next-line no-control-regex -- intentional control-char stripping
  return str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
};

/** Removes HTML and control characters and keeps the markdown. */
export const sanitizeAIResponseLight = (text: string): string => {
  if (!text) return '';
  if (typeof text !== 'string') {
    try {
      text = JSON.stringify(text, null, 2);
    } catch {
      return String(text);
    }
  }
  let cleaned = text;
  // Strip control characters (except newline/tab/CR)
  // eslint-disable-next-line no-control-regex -- intentional control-char stripping
  cleaned = cleaned.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  // Every chat answer goes through this.
  cleaned = stripHtmlTags(cleaned);
  return cleaned;
};

/** Cleans a price that a model wrote, such as "94500 (call)". */
export const cleanPriceField = (val: unknown): string => {
  if (!val) return '';
  let str = String(val);

  str = str.replace(/\([^)]*\)/g, '');

  // Keeps the price: "[94500]" becomes "94500".
  str = str.replace(/[\x5b\x5d]/g, '');

  // Words about options, which don't belong to a crypto price.
  const jargon = ['straddle', 'strangle', 'spread', 'condor', 'iron', 'call', 'put', 'option', 'breakeven', 'credit', 'debit', 'halves', 'profit'];
  const regex = new RegExp(`\\b(${jargon.join('|')})\\b`, 'gi');
  str = str.replace(regex, '');

  str = str.replace(/\s+/g, ' ').trim();
  // A minus at the start stays.
  str = str.replace(/^[;,\x5b\s]+|[;,\x5b\x5d\-\s]+$/g, '');

  return sanitizeJSONString(str);
};
