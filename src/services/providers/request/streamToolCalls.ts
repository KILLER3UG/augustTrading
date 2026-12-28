import { parseStreamedToolArguments } from './readAnswer';
import type { ChatRequestOptions, ToolCall } from './types';

const randomCallId = (): string => `call_${Math.random().toString(36).slice(2, 10)}`;

/** Puts tool calls together from the pieces of a stream. */
export class StreamToolCallBuffer {
    private readonly parts = new Map<number, { id: string; name: string; args: string }>();
    private readonly emitted = new Set<number>();
    private lastActiveIdx: number | null = null;

    /** Add a piece of `chat_completions`. Returns the calls that are complete, because the next one has begun. */
    push(delta: unknown): ToolCall[] {
        const frags = (delta as { tool_calls?: unknown })?.tool_calls;
        if (!Array.isArray(frags)) return [];
        const ready: ToolCall[] = [];
        frags.forEach((f: { index?: number; id?: string; function?: { name?: string; arguments?: string } }, position: number) => {
            // A whole message has no index. Its position keeps parallel calls apart.
            const idx = Number.isFinite(f?.index) ? Number(f.index) : position;
            if (this.lastActiveIdx !== null && idx > this.lastActiveIdx) {
                const completed = this.completeIndex(this.lastActiveIdx);
                if (completed) ready.push(completed);
            }
            this.lastActiveIdx = idx;
            const part = this.parts.get(idx) ?? { id: '', name: '', args: '' };
            if (typeof f?.id === 'string' && f.id) part.id = f.id;
            // Some gateways repeat the whole name in every piece.
            if (typeof f?.function?.name === 'string' && f.function.name && f.function.name !== part.name) {
                part.name += f.function.name;
            }
            if (typeof f?.function?.arguments === 'string') part.args += f.function.arguments;
            this.parts.set(idx, part);
        });
        return ready;
    }

    /** Add a piece of the other formats. */
    pushFragment(index: number, init: { id?: string; name?: string; argsDelta?: string }): void {
        const idx = Number.isFinite(index) ? index : 0;
        const part = this.parts.get(idx) ?? { id: '', name: '', args: '' };
        if (typeof init.id === 'string' && init.id) part.id = init.id;
        if (typeof init.name === 'string' && init.name) part.name += init.name;
        if (typeof init.argsDelta === 'string' && init.argsDelta) part.args += init.argsDelta;
        this.parts.set(idx, part);
    }

    /** One finished call, once, and only when its arguments can be read already. */
    completeIndex(index: number): ToolCall | null {
        if (this.emitted.has(index)) return null;
        const part = this.parts.get(index);
        if (!part || !part.name) return null;
        const parsed = parseStreamedToolArguments(part.args);
        if ('_unparsed' in parsed) return null;
        if (!part.id) part.id = randomCallId();
        this.emitted.add(index);
        return { id: part.id, name: part.name, arguments: parsed };
    }

    /** Hand over all calls at the end of the stream. */
    finish(options?: Pick<ChatRequestOptions, 'onStreamToolCalls'>): void {
        if (this.parts.size === 0) return;
        const calls = [...this.parts.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, p]) => ({
                id: p.id || randomCallId(),
                name: p.name,
                arguments: parseStreamedToolArguments(p.args),
            }))
            .filter(c => c.name.length > 0);
        if (calls.length > 0) options?.onStreamToolCalls?.(calls);
    }
}
