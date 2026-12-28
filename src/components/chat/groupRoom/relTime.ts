import { ageMinutes, floorAgoLabel } from '../../../utils/relativeTime';

export const relTime = (at: string | number): string =>
    floorAgoLabel(ageMinutes(typeof at === 'number' ? at : Date.parse(at))) || 'now';
