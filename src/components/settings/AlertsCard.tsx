/** Settings › Analysis › Alerts: how August tells the trader that a watch,
 *  a trigger or the market scan fired, with a button to try it. */
import React, { useState, useSyncExternalStore } from 'react';
import { Bell, Volume2 } from '../shared/Icons';
import { ToggleSwitch } from '../shared/ToggleSwitch';
import { Button } from '../ui/Button';
import { SettingsGroup, SettingsRow } from './tabs/shared';
import { getHarnessSettings, saveHarnessSettings, subscribeHarnessSettings } from '../../utils/harnessSettings';
import { testAlert } from '../../services/infrastructure/alertService';

const AlertsCard: React.FC = () => {
    const settings = useSyncExternalStore(subscribeHarnessSettings, getHarnessSettings, getHarnessSettings);
    const [result, setResult] = useState<string | null>(null);
    const test = (): void => {
        void testAlert().then(shown => setResult(shown
            ? 'Sent to Windows. If no banner appeared, check that Do not disturb is off and that Windows allows notifications for August Trading.'
            : 'Shown inside August only: this window could not send a Windows notification.'));
    };
    return (
        <SettingsGroup title="Alerts" description="How August tells you that a price watch, a trigger or a market scan found something.">
            <SettingsRow
                icon={<Bell className="h-4 w-4" aria-hidden="true" />}
                title="Banner"
                description="A Windows notification when you are in another app, or a banner inside August when it is in front. August must be running. While a market watch is on, closing the window keeps it in the tray."
                control={(
                    <ToggleSwitch checked={settings.alertBanners} label="Toggle alert banners" testId="settings-alert-banners"
                        onChange={() => saveHarnessSettings({ alertBanners: !settings.alertBanners })} />
                )}
            />
            <SettingsRow
                icon={<Volume2 className="h-4 w-4" aria-hidden="true" />}
                title="Sound"
                description={result ?? 'Plays with every alert.'}
                control={(
                    <div className="flex shrink-0 items-center gap-2">
                        <Button variant="secondary" type="button" onClick={test} data-testid="settings-alert-test">Send a test</Button>
                        <ToggleSwitch checked={settings.alertSound} label="Toggle alert sound" testId="settings-alert-sound"
                            onChange={() => saveHarnessSettings({ alertSound: !settings.alertSound })} />
                    </div>
                )}
            />
        </SettingsGroup>
    );
};

export default AlertsCard;
