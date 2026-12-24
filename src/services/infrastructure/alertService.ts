/**
 * alertService — the one door for "tell the trader now": a fired watch, a plan
 * level, a standing trigger or a market scan. Where the trader is decides how:
 * August in front shows a banner inside the window and plays a chime; anywhere
 * else it is a Windows notification with Windows' own alert sound (`notify`).
 * Settings › Analysis › Alerts switches the banner and the sound.
 */
import { getHarnessSettings } from '../../utils/harnessSettings';
import { createEmitter } from '../../utils/emitter';
import { isForeground, notify } from './notify';

export interface AlertInput {
    title: string;
    body: string;
    tag?: string;
    /** The coin it is about: the in-app banner offers to put it on the chart. */
    symbol?: string;
}

/** Alerts to paint inside the window (`useWatchNotifications` shows them). */
const inApp = createEmitter<AlertInput>();
export const subscribeAlerts = inApp.subscribe;

/** Two rising notes, made here so no sound file ships. */
export const playChime = (): void => {
    try {
        const audio = new AudioContext();
        [660, 880].forEach((frequency, i) => {
            const at = audio.currentTime + i * 0.18;
            const tone = audio.createOscillator();
            const gain = audio.createGain();
            tone.frequency.value = frequency;
            gain.gain.setValueAtTime(0.0001, at);
            gain.gain.exponentialRampToValueAtTime(0.25, at + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.5);
            tone.connect(gain).connect(audio.destination);
            tone.start(at);
            tone.stop(at + 0.55);
        });
        setTimeout(() => { void audio.close(); }, 1500);
    } catch { /* no audio device: the banner still shows */ }
};

/** Show and sound one alert. Returns where it went. */
export const raiseAlert = async (alert: AlertInput): Promise<'app' | 'system' | 'none'> => {
    const { alertBanners, alertSound } = getHarnessSettings();
    const inFront = await isForeground();
    if (!inFront && alertBanners && await notify(alert.title, alert.body, { silent: !alertSound, tag: alert.tag })) return 'system';
    if (alertSound) playChime();
    // Also when Windows could not show it: this banner stays until dismissed,
    // so it is there on return.
    if (alertBanners) inApp.emit(alert);
    return alertBanners || alertSound ? 'app' : 'none';
};

/** Settings' test button: both kinds at once, whichever window is in front.
 *  Returns whether Windows took the notification. */
export const testAlert = async (): Promise<boolean> => {
    const { alertSound } = getHarnessSettings();
    const alert = { title: 'August alert test', body: 'This is how August tells you about a setup or a price.' };
    inApp.emit(alert);
    if (alertSound) playChime();
    return notify(alert.title, alert.body, { silent: true, force: true });
};
