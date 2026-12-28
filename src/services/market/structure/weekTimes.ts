/**
 * Known habits of the crypto week: Monday's Asian open tends to be good, weekends drift, and the hour before US stocks
 * open (13:00 to 14:00 UTC) whipsaws.
 */
export const weekTimeNotes = (now: Date): string[] => {
    const day = now.getUTCDay();
    const hour = now.getUTCHours();
    const [isSunday, isMonday, isSaturday] = [day === 0, day === 1, day === 6];
    const notes: string[] = [];
    // From 7 pm on Sunday in New York, give or take the hour of summer time.
    if ((isSunday && hour >= 23) || (isMonday && hour < 23)) {
        notes.push('Monday-Asia-open window: favorable (Sun ~7pm ET +24h — best-evidenced timing window)');
    }
    if (isSaturday || isSunday) {
        notes.push('Weekend chop risk: historically negative realized drift — tighten targets or skip (Concretum)');
    } else if (hour === 13) {
        notes.push('Pre-open caution: 13:00–14:00 UTC (hour before US equity open) — known whipsaw window');
    }
    return notes;
};
