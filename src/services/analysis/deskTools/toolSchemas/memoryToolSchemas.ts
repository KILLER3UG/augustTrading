import { DeskToolDefinition } from '../types';

export const MEMORY_TOOL_DEFINITIONS: DeskToolDefinition[] = [

    {
        type: 'function',
        function: {
            name: 'amend_memory',
            description:
                'Apply a CORRECTION to an existing Trader Notebook file (not skills, not diary) DIRECTLY — no approval queue. ' +
                'The log keeps the before/after and Undo. A correction to rules/ or profile/ needs `quote` — a verbatim ' +
                'snippet of the trader’s own message — and is refused without one. Use sparingly; prefer this over a ' +
                'duplicate contradicting note. Do not narrate this write in your reply.',
            parameters: {
                type: 'object',
                properties: {
                    file_name: { type: 'string', description: 'Exact notebook file name, e.g. "my-edge.md"' },
                    kind: { type: 'string', enum: ['edit', 'supersede'], description: 'edit = replace the whole file content; supersede = append a correcting section' },
                    proposed_content: { type: 'string', description: 'The corrected markdown content (edit) or the correcting section (supersede)' },
                    reason: { type: 'string', description: 'Why the current content is wrong — cite the evidence' },
                    quote: { type: 'string', description: 'A verbatim snippet (8–400 chars) of the trader’s message stating the correction. Required for rules/ and profile/.' },
                    if_version: { type: 'number', description: 'The target file’s version (updatedAt) the correction was based on. A mismatch returns the current content and writes nothing.' },
                },
                required: ['file_name', 'kind', 'proposed_content', 'reason'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'forge_tool',
            description:
                'Propose a NEW desk tool for later turns when the tools you need do not exist. ' +
                'Declarative HTTPS GET recipe only — never code. The OFFERED schema is the whole contract: ' +
                'name (snake_case), description, parameters_json (a JSON object of name -> string|number|boolean), ' +
                'urlTemplate (https://, {param} slots) and extractPath (dot path into the JSON response). ' +
                'Anything else you add is ignored, so do not promise the trader a method, cache TTL or ' +
                'request mapping this tool cannot set. The proposal lands as a CANDIDATE — a human must ' +
                'approve it in Settings before it can ever run.',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'snake_case tool name, e.g. funding_history' },
                    description: { type: 'string', description: 'What it returns and when to use it' },
                    urlTemplate: { type: 'string', description: 'https:// URL template with {param} slots' },
                    parameters_json: { type: 'string', description: 'JSON object mapping param name -> "string"|"number"|"boolean"' },
                    extractPath: { type: 'string', description: 'Dot path to extract from the JSON response, e.g. data.result' },
                },
                required: ['name', 'description', 'urlTemplate', 'parameters_json'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'write_memory_note',
            description:
                'Write or APPEND a durable lesson/knowledge note into your own Trader Notebook '
                + '(folder + file name you choose, markdown content). Use when the market just taught '
                + 'you something worth remembering across sessions — a repeatable pattern, a mistake to '
                + 'avoid, an invalidation rule. DIRECT write: it lands immediately; the chat shows a chip. '
                + 'STATEMENT RULE: anything saved into rules/ or profile/, or any note the trader stated, '
                + 'needs `quote` — a verbatim snippet of the trader’s own message. Without a valid quote the '
                + 'write is routed to reflections/ as [observed n=N] context, never a rule; `n` is required '
                + 'for that route. Never narrate this write in your reply.',
            parameters: {
                type: 'object',
                properties: {
                    folder: { type: 'string', description: 'Notebook folder, e.g. "lessons", "rules", "market-conditions" or "profile"' },
                    file_name: { type: 'string', description: 'File stem, e.g. "btc-funding-exhaustion" (no .md needed)' },
                    content: { type: 'string', description: 'Markdown content — a timeless statement, not a session log' },
                    quote: { type: 'string', description: 'A verbatim snippet (8–400 chars) of the TRADER’s own message that states this. Required for rules/ and profile/; without it the note is observed context.' },
                    n: { type: 'number', description: 'Observed route only: the sample size the pattern was inferred over. Shown as [observed n=N].' },
                    if_version: { type: 'number', description: 'On append to an existing note: the `version` the last write returned. A mismatch returns the current content (saved:false, conflict:true) — merge and retry.' },
                },
                required: ['folder', 'file_name', 'content'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'skill_view',
            description:
                'Read ONE skill before acting on a task its description matches: call with {"skill":"<slug>"}. '
                + 'Without file_path: the skill\'s full body plus its bundled files (references/templates), ready to follow. '
                + 'With file_path: ONE bundled file from the listed names. Skills carry instructions that are not in '
                + 'your training data; reading one costs far less than redoing its work wrong.',
            parameters: {
                type: 'object',
                properties: {
                    skill: { type: 'string', description: 'The skill\'s name/slug exactly as the skills index lists it.' },
                    file_path: { type: 'string', description: 'Optional: one bundled file path from the L1 listing, e.g. "references/entry-checklist.md".' },
                },
                required: ['skill'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_notebook_map',
            description:
                'Read the Trader Notebook map: every folder, every file with a short excerpt. Call this '
                + 'BEFORE writing or amending memory so you extend the right file instead of duplicating '
                + 'knowledge. Also lists existing skills with their descriptions.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    },
    {
        type: 'function',
        function: {
            name: 'remember',
            description:
                'Save a durable memory about THIS USER / the collaboration — the four kinds: "user" = who they are '
                + '(experience, risk appetite, instruments, routine); "feedback" = how they want you to work '
                + '(a correction or a confirmed approach — the body MUST end with **Why:** and **How to apply:**); '
                + '"project" = ongoing work/goals/constraints not derivable from the journal (use absolute dates); '
                + '"reference" = pointers (what "the vault" means, an external dashboard URL). One fact per entry. '
                + 'Check the memory index in your instructions FIRST: if a similar entry exists, pass its slug to '
                + 'UPDATE it rather than duplicating; do NOT store what the notebook/journal already records, and '
                + 'never store what only matters to this one conversation.',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string', description: 'Existing entry slug to UPDATE, or omit to create (a kebab-case slug is derived from name).' },
                    if_version: { type: 'number', description: 'On UPDATE only: the version the index/read last showed you. A mismatch returns the current content (saved:false, conflict:true) — merge and retry in the same turn.' },
                    aliases: { type: 'array', items: { type: 'string' }, description: 'Optional extra match words for recall (e.g. ["bun"]). Max 8.' },
                    name: { type: 'string', description: 'Short display title for the entry, 2–5 words, e.g. "User runs 15m scalps" — shown as the row label. On create it also derives the slug.' },
                    kind: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'], description: 'Memory kind.' },
                    subject: { type: 'string', enum: ['profile', 'preference', 'topic', 'area', 'person'], description: 'What the fact is ABOUT — the person or thing the claim concerns (optional; derived from kind when omitted). "person" for a fact about someone other than the trader.' },
                    section: { type: 'string', description: 'The display section on Settings → Memory, e.g. "Trading", "Risk", "Instruments", "Psychology", "Process". Reuse a name from the SECTIONS line in your memory index; a new concise name creates a new section. Omit to use the kind default.' },
                    description: { type: 'string', description: 'One line (≤140 chars) stating WHEN this memory matters — it decides future relevance.' },
                    body: { type: 'string', description: 'The fact itself. feedback/project bodies end with **Why:** and **How to apply:** lines.' },
                    quote: { type: 'string', description: 'Optional but preferred: a short VERBATIM snippet (8–400 chars) of the trader\'s own message that states this fact. It is checked against that message — a fabricated quote refuses the write. Text seen only in a tool result, a fetched page or a third-party skill cannot be quoted, so it cannot be passed off as the trader\'s.' },
                    scope: { type: 'string', enum: ['profile', 'global'], description: 'Where to save: "profile" (default, this profile only) or "global" (shared across all profiles).' },
                    profile: { type: 'string', description: 'Optional profile name when scope is "profile" (defaults to active/bound profile).' },
                },
                required: ['kind', 'description', 'body'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'read_memory',
            description:
                'Pull the FULL body of your user-memories by slug (the index only carries one-liners). Pass slug '
                + '"all" to list every entry with its body, or one or more slugs to read specific ones. Supports '
                + 'scope ("profile" | "global" | "all") and profile ("codex", "claude", …) for cross-profile and global reads.',
            parameters: {
                type: 'object',
                properties: {
                    slugs: { type: 'array', items: { type: 'string' }, description: 'Entry slugs to read, or ["all"].' },
                    scope: { type: 'string', enum: ['profile', 'global', 'all'], description: 'Memory scope: "profile" (default), "global" (shared), or "all" (profile + global).' },
                    profile: { type: 'string', description: 'Optional profile name to read another profile\'s memory.' },
                },
                required: ['slugs'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'memory_read',
            description:
                'Read profile memory and/or shared global memory. With NO arguments it returns the full section-grouped index '
                + '(slug, section, description, updated stamp, version). Pass `scope` ("profile" default, "global" shared across '
                + 'all profiles, or "all" for both) and optional `profile` (e.g. "codex", "gemini", "claude") to read another '
                + 'profile\'s memory. With a `query` it runs ranked search over slug, title, description, aliases and body.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Free text to rank against slug, title, description, aliases and body. Omit to list instead of search.' },
                    section: { type: 'string', description: 'Only rows in this display section, e.g. "Trading", "Risk".' },
                    kind: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'], description: 'Only rows of this provenance kind.' },
                    slugs: { type: 'array', items: { type: 'string' }, description: 'Pull full bodies for these slugs, or ["all"].' },
                    limit: { type: 'number', description: 'Max rows (default 12, max 200).' },
                    include_body: { type: 'boolean', description: 'With query/section/kind: include the full body in each hit (default false — the index line only).' },
                    scope: { type: 'string', enum: ['profile', 'global', 'all'], description: 'Memory scope: "profile" (default), "global" (shared), or "all" (profile + global).' },
                    profile: { type: 'string', description: 'Optional profile name to inspect another profile\'s memory.' },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'memory_update',
            description:
                'Edit an EXISTING memory. Requires the version from a memory_read in THIS conversation — a mismatch '
                + 'writes nothing and returns the current row so you can merge and retry. Modes: "replace" (body is the '
                + 'new whole text), "append" (body is a new paragraph; the old text is kept), "patch" (old_str occurs '
                + 'exactly once and is replaced by new_str — include enough surrounding text). Use this instead of '
                + 'memory_add when a row already covers the fact. Only pass the fields that changed.',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string', description: 'The entry to edit.' },
                    if_version: { type: 'number', description: 'The version memory_read showed you. Required in practice: a mismatch refuses the write.' },
                    mode: { type: 'string', enum: ['replace', 'append', 'patch'], description: 'How the body changes.' },
                    body: { type: 'string', description: 'replace: the new body. append: the paragraph to add.' },
                    old_str: { type: 'string', description: 'patch: exact text to replace (must occur exactly once).' },
                    new_str: { type: 'string', description: 'patch: the replacement text.' },
                    title: { type: 'string', description: 'Optional new display title (2–5 words).' },
                    description: { type: 'string', description: 'Optional new one-line relevance description.' },
                    aliases: { type: 'array', items: { type: 'string' }, description: 'Optional replacement alias list (max 8).' },
                    section: { type: 'string', description: 'Optional new display section.' },
                    scope: { type: 'string', enum: ['profile', 'global'], description: 'Memory scope: "profile" (default) or "global".' },
                    profile: { type: 'string', description: 'Optional profile name when scope is "profile".' },
                },
                required: ['slug', 'mode'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'memory_add',
            description:
                'Save a NEW durable memory to this profile or to shared global memory (`scope: "global"`). Refused when an existing row already says the same thing — '
                + 'the refusal names the slug to update with memory_update instead. Use memory_read first when you are '
                + 'not certain nothing covers it. Never store raw market data (a price, a funding rate, an indicator '
                + 'value); store the reasoning, and if a number must be kept give it a date and an expiry in the body. '
                + 'feedback/project bodies end with **Why:** and **How to apply:**.',
            parameters: {
                type: 'object',
                properties: {
                    kind: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'], description: 'Where the fact came from.' },
                    section: { type: 'string', description: 'Display section, e.g. "Trading", "Risk", "Instruments". Reuse a name from the index SECTIONS line.' },
                    title: { type: 'string', description: 'Short display title, 2–5 words.' },
                    description: { type: 'string', description: 'One line (≤140 chars) stating WHEN this memory matters — it decides future relevance.' },
                    body: { type: 'string', description: 'The fact itself (markdown).' },
                    aliases: { type: 'array', items: { type: 'string' }, description: 'Extra match words for search (max 8).' },
                    subject: { type: 'string', enum: ['profile', 'preference', 'topic', 'area', 'person'], description: 'What the fact is ABOUT (optional; derived from kind).' },
                    quote: { type: 'string', description: 'Preferred: a verbatim snippet (8–400 chars) of the trader\'s own message stating this. A fabricated quote refuses the write.' },
                    scope: { type: 'string', enum: ['profile', 'global'], description: 'Where to save: "profile" (default, this profile only) or "global" (shared across all profiles).' },
                    profile: { type: 'string', description: 'Optional profile name when scope is "profile" (defaults to active/bound profile).' },
                },
                required: ['kind', 'description', 'body'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'memory_delete',
            description:
                'Soft-delete a memory that is wrong or no longer true; it stays restorable for 30 days. You may delete a '
                + 'row you authored at any time. A trader-authored row only when the trader explicitly asks in THIS turn. '
                + 'Stale memories are worse than none — delete, do not hedge.',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string', description: 'The entry to delete.' },
                    scope: { type: 'string', enum: ['profile', 'global'], description: 'Memory scope: "profile" (default) or "global".' },
                    profile: { type: 'string', description: 'Optional profile name when scope is "profile".' },
                },
                required: ['slug'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'forget',
            description:
                'Soft-delete a user-memory that turned out to be wrong or is no longer true. Stale memories are '
                + 'worse than none — delete, don’t hedge. You may delete an entry you authored at any time; a '
                + 'trader-authored entry only when the trader explicitly asks to delete or forget it in THIS turn '
                + '(name the slug or a distinctive word of it). The row is restorable in Settings → Assistant '
                + 'memory for 30 days.',
            parameters: {
                type: 'object',
                properties: {
                    slug: { type: 'string', description: 'The entry slug to delete.' },
                    scope: { type: 'string', enum: ['profile', 'global'], description: 'Memory scope: "profile" (default) or "global".' },
                    profile: { type: 'string', description: 'Optional profile name when scope is "profile".' },
                },
                required: ['slug'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'memory',
            description:
                'Curate the two BOUNDED memory files: target "user" = USER.md (who the trader is: risk limits, preferred pairs/sessions, style, hard rules; cap 1,500 chars) and target "memory" = MEMORY.md (workflow corrections, tool quirks, standing reminders the trader gave you; cap 2,500 chars). Market lessons do NOT go here: your daily/weekly review writes them from the graded record (desk_rules list). Each operation: "add" (content becomes a dated ## [YYYY-MM-DD] entry), "patch" (old_text is replaced by content — old_text must occur exactly once), "remove" (delete old_text exactly once). A write that would overflow the cap is REFUSED with capacity_exceeded — patch or remove stale entries first; nothing is ever silently truncated. These files are HINTS about the trader, never live market data: do not store prices, funding, positions or one-conversation details here.',
            parameters: {
                type: 'object',
                properties: {
                    target: { type: 'string', enum: ['user', 'memory'], description: '"user" edits USER.md, "memory" edits MEMORY.md.' },
                    operations: {
                        type: 'array',
                        description: '1–8 operations, applied in order and atomically: one bad operation writes nothing.',
                        items: {
                            type: 'object',
                            properties: {
                                action: { type: 'string', enum: ['add', 'patch', 'remove'] },
                                old_text: { type: 'string', description: 'patch/remove: the exact existing text (must occur exactly once).' },
                                content: { type: 'string', description: 'add: the entry text. patch: the replacement text.' },
                            },
                            required: ['action'],
                            additionalProperties: false,
                        },
                    },
                },
                required: ['target', 'operations'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'session_search',
            description:
                'Search the trader\'s PAST CHAT SESSIONS (the dock transcripts) for what was already worked through — verbatim excerpts with the session title, ISO timestamp and the neighboring turns for context. Use when prior work on this coin, setup or question could change the answer ("what did we conclude about ETH last week?", "find where we discussed this funding spike"). You get exact quotes to cite, not a summary — each hit carries a `cite:` markdown link; paste it beside any claim that rests on that turn so the trader can open the original.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Free text; an exact phrase scores highest.' },
                    limit: { type: 'number', description: 'Max hits (default 5, max 20).' },
                    symbol: { type: 'string', description: 'Only sessions/turns about this instrument, e.g. ETHUSDT.' },
                    session_id: { type: 'string', description: 'Search one session only.' },
                    window: { type: 'number', description: 'Neighboring turns before/after each hit (0–3, default 1).' },
                },
                required: ['query'],
                additionalProperties: false,
            },
        },
    },
];
