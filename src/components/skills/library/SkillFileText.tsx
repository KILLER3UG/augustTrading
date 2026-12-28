import React from 'react';
import type { SkillFile } from '../../../services/learning/skills/skillFiles';
import MarkdownContent from '../../shared/MarkdownContent';

export interface NamedFile {
    path: string;
    content: string;
}

const isMarkdownPath = (p: string): boolean => /\.(md|markdown)$/i.test(p);

/** The file exactly as it is written, with line numbers. */
export const FileSource: React.FC<{ content: string }> = ({ content }) => (
    <div className="font-figure text-ui-dense leading-relaxed">
        {content.split('\n').map((line, i) => (
            <div key={i} className="flex">
                <span className="w-8 shrink-0 select-none pr-3 text-right text-zinc-600">{i + 1}</span>
                <span className="min-w-0 whitespace-pre-wrap break-words text-zinc-300">{line || ' '}</span>
            </div>
        ))}
    </div>
);

/** The head of SKILL.md as a table. The text below it is only the body. */
const SkillHeadTable: React.FC<{ skill: SkillFile }> = ({ skill }) => (
    <table className="mb-4 w-full text-ui-dense">
        <tbody>
            <tr className="border-b border-hairline">
                <td className="w-36 py-1.5 align-top text-zinc-500">Name</td>
                <td className="py-1.5 text-zinc-200">{skill.name}</td>
            </tr>
            <tr className="border-b border-hairline">
                <td className="w-36 py-1.5 align-top text-zinc-500">Description</td>
                <td className="py-1.5 text-zinc-200">{skill.description || '—'}</td>
            </tr>
            <tr className="border-b border-hairline">
                <td className="w-36 py-1.5 align-top text-zinc-500">Revision</td>
                <td className="break-all py-1.5 font-figure text-zinc-300">{skill.version}</td>
            </tr>
            <tr className="border-b border-hairline">
                <td className="w-36 py-1.5 align-top text-zinc-500">Support files</td>
                <td className="py-1.5 text-zinc-200">{skill.bundled.length}</td>
            </tr>
            <tr>
                <td className="w-36 py-1.5 align-top text-zinc-500">Instruction mode</td>
                <td className="py-1.5 text-zinc-200">embedded</td>
            </tr>
        </tbody>
    </table>
);

/** The file as it reads: SKILL.md with its head as a table, other Markdown formatted, anything else as plain text. */
export const FileReading: React.FC<{ skill: SkillFile; file: NamedFile }> = ({ skill, file }) => {
    if (file.path === 'SKILL.md') {
        return (
            <>
                <SkillHeadTable skill={skill} />
                <MarkdownContent content={skill.body || '(empty body)'} className="text-ui-base leading-relaxed text-zinc-300" />
            </>
        );
    }
    if (isMarkdownPath(file.path)) {
        return <MarkdownContent content={file.content || '(empty file)'} className="text-ui-base leading-relaxed text-zinc-300" />;
    }
    return <pre className="overflow-auto whitespace-pre-wrap break-words font-mono text-ui-dense text-zinc-300">{file.content || '(empty file)'}</pre>;
};
