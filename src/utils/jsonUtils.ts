

/**
 * Strips // and /* *\/ comments but ONLY outside JSON string literals, so
 * values like "https://x" or "//div" survive intact.
 */
const stripJsonComments = (input: string): string => {
    let result = '';
    let inString = false;
    let i = 0;
    while (i < input.length) {
        const char = input[i];
        const next = input[i + 1];
        if (inString) {
            result += char;
            if (char === '\\') {
                // Keep the escape sequence verbatim (skip the escaped char).
                result += next ?? '';
                i += 2;
                continue;
            }
            if (char === '"') inString = false;
            i++;
            continue;
        }
        if (char === '"') {
            inString = true;
            result += char;
            i++;
            continue;
        }
        if (char === '/' && next === '*') {
            const end = input.indexOf('*/', i + 2);
            i = end === -1 ? input.length : end + 2;
            continue;
        }
        if (char === '/' && next === '/') {
            const end = input.indexOf('\n', i + 2);
            i = end === -1 ? input.length : end + 1;
            continue;
        }
        result += char;
        i++;
    }
    return result;
};

/**
 * Apply a repair regex ONLY outside JSON string literals. Several repair
 * passes used to run over the whole text and corrupted string VALUES —
 * `{"note":"RSI: +2 divergence"}` lost its plus, `{"reason":"if price
 * falls,}"}` lost its comma. Mirrors stripJsonComments' string-aware walk.
 */
const repairOutsideStrings = (input: string, fn: (segment: string) => string): string => {
    let result = '';
    let i = 0;
    while (i < input.length) {
        if (input[i] === '"') {
            // Copy the string literal verbatim (respecting escapes).
            let j = i + 1;
            while (j < input.length) {
                if (input[j] === '\\') { j += 2; continue; }
                if (input[j] === '"') { j++; break; }
                j++;
            }
            result += input.slice(i, j);
            i = j;
            continue;
        }
        const nextQuote = input.indexOf('"', i);
        const end = nextQuote === -1 ? input.length : nextQuote;
        result += fn(input.slice(i, end));
        i = end;
    }
    return result;
};

export const robustJsonParse = (jsonString: string): unknown => {
    if (!jsonString || typeof jsonString !== 'string') {
        throw new Error('Invalid input to robustJsonParse. Expected a non-empty string.');
    }

    // 1. Remove comments — STRING-AWARE: the old regex `\/\/.*` stripped
    // anything after `//` inside string values too, corrupting URLs
    // ("url": "https://x" → "https:").
    let cleanedString = stripJsonComments(jsonString.trim());

    // 2. Escape invalid backslashes (Fix for "Bad escaped character" errors)
    // Case A: Backslash not followed by valid escape char (excluding u for now)
    // Valid JSON escapes: " \ / b f n r t u
    cleanedString = cleanedString.replace(/\\([^"\\/bfnrtu])/g, '\\\\$1');

    // Case B: Backslash followed by u, but NOT followed by 4 hex digits (invalid unicode)
    // This fixes issues like \user or \unknown where \u is not a valid unicode start
    cleanedString = cleanedString.replace(/\\u(?![0-9a-fA-F]{4})/g, '\\\\u');

    // 3. Remove leading plus signs from numbers (e.g. : +2.38 -> : 2.38) which is invalid JSON
    //    STRING-AWARE: a value like "RSI: +2 divergence" must keep its plus.
    cleanedString = repairOutsideStrings(cleanedString, (segment) => segment.replace(/:\s*\+(\d)/g, ': $1'));

    let repaired = '';
    let inString = false;
    for (let i = 0; i < cleanedString.length; i++) {
        const char = cleanedString[i];
        const prevChar = i > 0 ? cleanedString[i - 1] : null;

        if (char === '"' && prevChar !== '\\') {
            if (inString) {
                // Look ahead to see if this looks like a real closing quote
                // A real closing quote is usually followed by , } ] or : (if it was a key)
                // But we must skip whitespace
                let nextMeaningfulChar = null;
                for (let j = i + 1; j < cleanedString.length; j++) {
                    if (!/\s/.test(cleanedString[j])) {
                        nextMeaningfulChar = cleanedString[j];
                        break;
                    }
                }

                if (nextMeaningfulChar === null || [',', '}', ']', ':'].includes(nextMeaningfulChar)) {
                    repaired += char;
                    inString = false;
                } else {
                    // It's a quote inside a string that wasn't escaped
                    repaired += '\\"';
                }
            } else {
                repaired += char;
                inString = true;
            }
        } else {
            repaired += char;
        }
    }
    cleanedString = repaired;

    // 4. Remove trailing commas in objects/arrays (common AI error)
    //    STRING-AWARE: "reason": "if price falls,}" must keep its comma.
    cleanedString = repairOutsideStrings(cleanedString, (segment) => segment.replace(/,(?=\s*[}\]])/g, ''));

    try {
        return JSON.parse(cleanedString);
    } catch (finalError) {
        console.error("All JSON parsing and repair attempts failed.", { inputLength: jsonString.length, repairedLength: cleanedString.length });
        throw new Error('Failed to parse JSON even after cleaning and repairs.', { cause: finalError });
    }
};

export const extractAndParseJson = (text: string): unknown => {
    if (!text || typeof text !== 'string') {
        throw new Error("Cannot extract JSON from invalid input.");
    }

    // Markdown check: explicitly bounded code blocks are safest
    const markdownMatch = text.match(/```json\s*([\s\S]*?)\s*```/);
    if (markdownMatch && markdownMatch[1]) {
        try {
            return robustJsonParse(markdownMatch[1]);
        } catch {
            console.warn("Found markdown JSON block, but it failed to parse. Falling back to deep scan.", { blockLength: markdownMatch[1].length });
        }
    }

    // Deep scan for the first valid JSON block
    // We iterate through the string to find opening brackets/braces and try to match them.
    // This allows us to skip over initial garbage text like "[System Error]" if it fails parsing.
    // String literals are tracked so braces/quote-like chars INSIDE strings
    // never count toward nesting (a valid object whose last string ends in
    // "}" used to fail the balance scan entirely).

    let startIndex = -1;
    let nesting = 0;
    let startChar = '';
    let inString = false;

    for (let i = 0; i < text.length; i++) {
        const char = text[i];

        if (inString) {
            // Count preceding backslashes: an even count means this quote is
            // unescaped and closes the string.
            if (char === '"') {
                let backslashes = 0;
                for (let j = i - 1; j >= 0 && text[j] === '\\'; j--) backslashes++;
                if (backslashes % 2 === 0) inString = false;
            }
            continue;
        }

        if (char === '"') {
            inString = true;
            continue;
        }

        if (startIndex === -1) {
            // Found a potential start
            if (char === '{' || char === '[') {
                startIndex = i;
                startChar = char;
                nesting = 1;
            }
        } else {
            // Check for nesting or closing
            if (char === startChar) {
                nesting++;
            } else if ((startChar === '{' && char === '}') || (startChar === '[' && char === ']')) {
                nesting--;
                if (nesting === 0) {
                    // Found a complete balanced block
                    const candidate = text.substring(startIndex, i + 1);
                    try {
                        return robustJsonParse(candidate);
                    } catch {
                        // Failed to parse this candidate (e.g. it was just a random bracket pair or error log)
                        // Reset and continue searching from the next character after the opening bracket
                        // We reset 'i' to startIndex to resume scan for nested or subsequent structures properly
                        i = startIndex;
                        startIndex = -1;
                        inString = false;
                    }
                }
            }
        }
    }

    console.error("Could not find any valid JSON structure in the response text.", { inputLength: text.length });
    throw new Error("No valid JSON found in the response.");
};

export const extractLastJson = (text: string): unknown => {
    if (!text || typeof text !== 'string') {
        throw new Error("Invalid input to extractLastJson.");
    }

    // 1. Prefer explicitly tagged blocks (closest to end)
    const tagRegex = /<JSON_PLAN>([\s\S]*?)<\/JSON_PLAN>/g;
    const tagMatches: RegExpExecArray[] = [];
    let tm;
    while ((tm = tagRegex.exec(text)) !== null) {
        tagMatches.push(tm);
    }

    if (tagMatches.length > 0) {
        try {
            return robustJsonParse(tagMatches[tagMatches.length - 1][1]);
        } catch (e) { console.warn("Failed to parse tagged block:", e); }
    }

    // 2. Prefer Markdown JSON blocks (closest to end)
    const mdRegex = /```json\s*([\s\S]*?)\s*```/g;
    const markdownMatches: RegExpExecArray[] = [];
    let mm;
    while ((mm = mdRegex.exec(text)) !== null) {
        markdownMatches.push(mm);
    }

    if (markdownMatches.length > 0) {
        try {
            return robustJsonParse(markdownMatches[markdownMatches.length - 1][1]);
        } catch (e) { console.warn("Failed to parse markdown block:", e); }
    }

    // 3. Scan backwards for the last balanced JSON object
    // Note: This logic targets objects primarily. 
    // If the output is purely an array and not markdown wrapped, step 4 will handle it.
    // String literals are tracked (same rationale as the forward scan).
    let idx = text.lastIndexOf('}');
    while (idx !== -1) {
        let balance = 0;
        let inString = false;
        for (let i = idx; i >= 0; i--) {
            const char = text[i];
            if (inString) {
                if (char === '"') {
                    let backslashes = 0;
                    for (let j = i - 1; j >= 0 && text[j] === '\\'; j--) backslashes++;
                    if (backslashes % 2 === 0) inString = false;
                }
                continue;
            }
            if (char === '"') {
                inString = true;
                continue;
            }
            if (char === '}') balance++;
            else if (char === '{') balance--;

            if (balance === 0) {
                try {
                    const candidate = text.substring(i, idx + 1);
                    return robustJsonParse(candidate);
                } catch {
                    // Parsing failed, ignore this block candidate
                }
                break; // Continue outer loop to find next closing brace
            }
        }
        idx = text.lastIndexOf('}', idx - 1);
    }

    // 3b. Truncated-JSON rescue: the moderator's output may have been cut at
    // the token limit mid-object — a repaired plan beats no plan. Bounded:
    // only the last '{', only closing braces appended, max 16 depth.
    try {
        const repaired = repairTruncatedJson(text);
        if (repaired) return robustJsonParse(repaired);
    } catch (e) {
        console.warn("Truncated-JSON repair failed:", e);
    }

    // 4. Fallback to forward scan if backwards scan failed (or if it was an array)
    return extractAndParseJson(text);
};

/**
 * Bounded repair for TRUNCATED JSON (output cut at the token limit). The cut
 * usually lands mid-object or mid-array, so a pure brace-append is not enough
 * — unclosed arrays need ']' too. Strategy: take each of the last few '{'
 * as a candidate root (outer object first in practice), and try appending
 * short closures over the alphabet '}' / ']' (length ≤ 6, shortest first)
 * until the object parses. Returns the repaired string or null. Only a last
 * resort — a repaired plan beats no plan.
 */
const repairTruncatedJson = (text: string): string | null => {
    if (!text || typeof text !== 'string') return null;

    // Candidate roots: opening braces from the FIRST '{' forward (bounded to
    // 4) — the outermost object is the plan; the LAST '{' is usually an inner
    // field that parses trivially and would shadow the real plan.
    const roots: number[] = [];
    let idx = text.indexOf('{');
    while (idx !== -1 && roots.length < 4) {
        roots.push(idx);
        idx = text.indexOf('{', idx + 1);
    }
    if (roots.length === 0) return null;

    // Closure candidates over '}' and ']', shortest first (length ≤ 6).
    const closures: string[] = [];
    for (let len = 1; len <= 6; len++) {
        for (let mask = 0; mask < 1 << len; mask++) {
            let s = '';
            for (let i = 0; i < len; i++) s += (mask & (1 << i)) ? ']' : '}';
            closures.push(s);
        }
    }

    for (const root of roots) {
        const candidate = text.slice(root).trim();
        if (candidate.length > 20000) continue;
        // The bare candidate first — already-valid JSON must stay untouched.
        try {
            const parsed = robustJsonParse(candidate);
            if (parsed && typeof parsed === 'object') return candidate;
        } catch { /* keep closing */ }
        for (const closure of closures) {
            const repaired = `${candidate}${closure}`;
            try {
                const parsed = robustJsonParse(repaired);
                if (parsed && typeof parsed === 'object') return repaired;
            } catch { /* try next closure */ }
        }
    }
    return null;
};
