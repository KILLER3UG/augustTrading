/** Removes comments, but not inside a quoted text such as "https://x". */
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

/** Applies a repair everywhere except inside quoted text. */
const repairOutsideStrings = (input: string, fn: (segment: string) => string): string => {
    let result = '';
    let i = 0;
    while (i < input.length) {
        if (input[i] === '"') {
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

    let cleanedString = stripJsonComments(jsonString.trim());

    // A backslash that starts no valid escape.
    cleanedString = cleanedString.replace(/\\([^"\\/bfnrtu])/g, '\\\\$1');

    // `\u` without four hex digits, as in `\user`.
    cleanedString = cleanedString.replace(/\\u(?![0-9a-fA-F]{4})/g, '\\\\u');

    // JSON allows no plus before a number.
    cleanedString = repairOutsideStrings(cleanedString, (segment) => segment.replace(/:\s*\+(\d)/g, ': $1'));

    let repaired = '';
    let inString = false;
    for (let i = 0; i < cleanedString.length; i++) {
        const char = cleanedString[i];
        const prevChar = i > 0 ? cleanedString[i - 1] : null;

        if (char === '"' && prevChar !== '\\') {
            if (inString) {
                // A quote that really ends the text is followed by a comma, a bracket or a colon.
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
                    // A quote inside the text that should have been escaped.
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

    const markdownMatch = text.match(/```json\s*([\s\S]*?)\s*```/);
    if (markdownMatch && markdownMatch[1]) {
        try {
            return robustJsonParse(markdownMatch[1]);
        } catch {
            console.warn("Found markdown JSON block, but it failed to parse. Falling back to deep scan.", { blockLength: markdownMatch[1].length });
        }
    }

    // Tries each opening bracket until one gives valid JSON. Brackets inside quoted text don't count.

    let startIndex = -1;
    let nesting = 0;
    let startChar = '';
    let inString = false;

    for (let i = 0; i < text.length; i++) {
        const char = text[i];

        if (inString) {
            // After an even number of backslashes the quote is a real one.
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
            if (char === '{' || char === '[') {
                startIndex = i;
                startChar = char;
                nesting = 1;
            }
        } else {
            if (char === startChar) {
                nesting++;
            } else if ((startChar === '{' && char === '}') || (startChar === '[' && char === ']')) {
                nesting--;
                if (nesting === 0) {
                    const candidate = text.substring(startIndex, i + 1);
                    try {
                        return robustJsonParse(candidate);
                    } catch {
                        // Goes on after the opening bracket of the block that failed.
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

    // The last tagged block goes first.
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

    // Then the last code block.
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

    // Then the last complete object.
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
                    // Try the next closing bracket.
                }
                break;
            }
        }
        idx = text.lastIndexOf('}', idx - 1);
    }

    // Then an object that was cut off at the token limit.
    try {
        const repaired = repairTruncatedJson(text);
        if (repaired) return robustJsonParse(repaired);
    } catch (e) {
        console.warn("Truncated-JSON repair failed:", e);
    }

    // For a list, or when nothing else worked.
    return extractAndParseJson(text);
};

/** Closes an object that was cut off: tries short endings of `}` and `]` until it can be read. Null when none fits. */
const repairTruncatedJson = (text: string): string | null => {
    if (!text || typeof text !== 'string') return null;

    // From the first bracket on. The last one often opens a small inner object, which would be taken for the whole
    // plan.
    const roots: number[] = [];
    let idx = text.indexOf('{');
    while (idx !== -1 && roots.length < 4) {
        roots.push(idx);
        idx = text.indexOf('{', idx + 1);
    }
    if (roots.length === 0) return null;

    // Shortest first.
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
        try {
            const parsed = robustJsonParse(candidate);
            if (parsed && typeof parsed === 'object') return candidate;
        } catch {
            // It needs an ending.
        }
        for (const closure of closures) {
            const repaired = `${candidate}${closure}`;
            try {
                const parsed = robustJsonParse(repaired);
                if (parsed && typeof parsed === 'object') return repaired;
            } catch {
                // Try the next ending.
            }
        }
    }
    return null;
};
