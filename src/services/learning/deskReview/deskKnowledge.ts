/** What August learned about its own calls, added to every chat turn so it starts out knowing it. */
import { getActiveUsername } from '../../../utils/activeUser';
import { deskRuleLine, readDeskRules } from './deskRules';
import { fmtR } from './reviewPacket';
import { readDeskReview } from './reviewRecord';

/** After this, the latest review's note is too old to repeat. */
const REVIEW_NOTE_FRESH_MS = 36 * 3_600_000;

/** Empty while there is nothing to tell. */
export const deskKnowledgeBlock = (user: string = getActiveUsername(), now = Date.now()): string => {
    const env = readDeskReview(user);
    const rules = readDeskRules(user);
    const adopted = rules.filter(r => r.status === 'adopted');
    const shadow = rules.filter(r => r.status === 'shadow');
    const latest = env.reviews[0];
    const parts: string[] = [];
    if (latest && latest.note && now - latest.at < REVIEW_NOTE_FRESH_MS) {
        parts.push(`Latest ${latest.kind} review (${new Date(latest.at).toISOString().slice(0, 10)}): ${latest.note}`);
    }
    if (env.lessons.length > 0) {
        parts.push(`Lessons from your graded record:\n${env.lessons.slice(0, 6)
            .map(l => `- ${l.situation}: ${l.lesson} (${l.worked}/${l.n} worked${l.avgR !== null ? `, avg ${fmtR(l.avgR)}` : ''})`).join('\n')}`);
    }
    if (adopted.length > 0) {
        parts.push(`Desk rules in force (adopted after a shadow test; context, not a veto):\n${adopted.slice(0, 6).map(r => `- ${deskRuleLine(r)}`).join('\n')}`);
    }
    if (shadow.length > 0) parts.push(`${shadow.length} rule(s) in shadow test — not in force yet.`);
    if (parts.length === 0) return '';
    return `WHAT YOUR RECORD TAUGHT YOU (desk review; mention a lesson or rule when it bears on the setup):\n${parts.join('\n')}`;
};
