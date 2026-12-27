/** A saved note that no bulk list may name: the trader flagged it sensitive, or
 *  deleted it. `facts/factFile` writes both marks into the file's own header, so
 *  the notebook can tell without loading the profile. A private note is still
 *  read by its exact name (`read_memory`), when the trader raises it. */
export const isHiddenNote = (content: string): boolean => {
    const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
    return /^(sensitive:\s*true|deleted:\s*\S.*)$/m.test(header.replace(/\r/g, ''));
};
