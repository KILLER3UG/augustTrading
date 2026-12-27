import { DUCKDUCKGO_API_BASE, DUCKDUCKGO_HTML_BASE } from '../../../../config/exchangeEndpoints';
import { dataUnavailable, isDataUnavailable, neutralizeHarnessNotes } from '../../../../utils/harnessMarks';

/**
 * Searches the web with DuckDuckGo, which needs no key. Everything a page wrote goes through `neutralizeHarnessNotes`,
 * so that it can't pass for a message from August.
 */

const MAX_RELATED = 6;
const MAX_HEADLINES = 5;

interface Topic { Text?: string; FirstURL?: string }
interface InstantAnswer {
    AbstractText?: string;
    AbstractURL?: string;
    RelatedTopics?: Array<Topic | { Topics?: Topic[] }>;
}

const stripHtml = (html: string): string => html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

/** An address on one line. With a line break in it, the next line could pose as a message from August. */
export const safeResultUrl = (raw: string): string =>
    neutralizeHarnessNotes(String(raw ?? '').replace(/[\r\n]+/g, ' ').trim());

const failure = (source: string, error: unknown): string =>
    dataUnavailable(source, error instanceof Error ? error.message : String(error));

const topicLine = (topic: Topic): string =>
    `- ${neutralizeHarnessNotes(topic.Text ?? '')}${topic.FirstURL ? ` (${safeResultUrl(topic.FirstURL)})` : ''}`;

/** A summary and related topics, when DuckDuckGo has them for this query. */
async function instantAnswer(query: string, signal?: AbortSignal): Promise<string[]> {
    const lines: string[] = [];
    try {
        const url = `${DUCKDUCKGO_API_BASE}/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
        const res = await fetch(url, { signal, headers: { Accept: 'application/json' } });
        if (!res.ok) return [dataUnavailable('web_search:instant-answer', `HTTP ${res.status}`)];
        const data = await res.json() as InstantAnswer;
        if (data.AbstractText) {
            lines.push(`Summary: ${neutralizeHarnessNotes(data.AbstractText)}`);
            if (data.AbstractURL) lines.push(`Source: ${safeResultUrl(data.AbstractURL)}`);
        }
        const related: string[] = [];
        for (const item of data.RelatedTopics || []) {
            if ('Text' in item && item.Text) {
                related.push(topicLine(item));
            } else if ('Topics' in item && Array.isArray(item.Topics)) {
                related.push(...item.Topics.slice(0, 3).filter(topic => topic.Text).map(topicLine));
            }
            if (related.length >= MAX_RELATED) break;
        }
        if (related.length > 0) lines.push('Related:', ...related.slice(0, MAX_RELATED));
    } catch (e) {
        lines.push(failure('web_search:instant-answer', e));
    }
    return lines;
}

/** The first results of the normal search page. */
async function headlines(query: string, signal?: AbortSignal): Promise<string[]> {
    try {
        const res = await fetch(`${DUCKDUCKGO_HTML_BASE}/html/?q=${encodeURIComponent(query)}`, {
            signal,
            headers: { Accept: 'text/html', 'User-Agent': 'AugustDesk/1.0' },
        });
        if (!res.ok) return [dataUnavailable('web_search:headlines', `HTTP ${res.status}`)];
        const html = await res.text();
        const results: string[] = [];
        for (const [, href, rawTitle] of html.matchAll(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
            const title = stripHtml(rawTitle);
            if (title) results.push(`- ${neutralizeHarnessNotes(title)}${href ? ` | ${safeResultUrl(href)}` : ''}`);
            if (results.length >= MAX_HEADLINES) break;
        }
        return results.length > 0 ? ['Headlines:', ...results] : [];
    } catch (e) {
        return [failure('web_search:headlines', e)];
    }
}

export async function runWebSearch(query: string, signal?: AbortSignal): Promise<string> {
    const q = query.trim();
    if (!q) return 'web_search error: empty query';

    const found = await instantAnswer(q, signal);
    if (found.length < 2) found.push(...await headlines(q, signal));

    // Say that the search failed. "No results" would read as "there is no news".
    if (found.every(line => isDataUnavailable(line))) {
        return dataUnavailable('web_search', `no reachable results for "${q}"`);
    }
    return [`Query: ${q}`, ...found].join('\n');
}
