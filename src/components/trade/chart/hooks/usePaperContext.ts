import { useEffect, useRef, useState } from 'react';
import type { PaperAccount } from '../../../../services/paper/paperCore';
import { getPaperAccount, subscribePaperAccount } from '../../../../services/paper/PaperBrokerService';
import type { ChartDrawing } from '../../../../services/trade/chartDrawings';
import * as chatStore from '../../../../services/trade/chatStore';
import type { PositionBoxSizing } from '../../../../services/trade/positionHandleCore';
import { getHarnessSettings, subscribeHarnessSettings } from '../../../../utils/harnessSettings';
import { paperDrawingsFromAccount } from '../paperDrawings';

const sizingFor = (account: PaperAccount | null): PositionBoxSizing => {
    const s = getHarnessSettings();
    return {
        equityUsd: s.equityUsd > 0 ? s.equityUsd : account?.cashBalanceUsd ?? 0,
        riskPercent: s.riskPercent,
        leverage: s.defaultLeverage,
    };
};

/** The paper account, the risk settings and Plan Mode, as far as the chart needs them. Never writes to the account. */
export const usePaperContext = (symbol: string, sessionId: string, paperUser: string) => {
    /** Kept apart from the drawings, so a paper trade can never be saved or undone as one. */
    const [paperDrawings, setPaperDrawings] = useState<ReadonlyArray<ChartDrawing>>([]);
    const accountRef = useRef<PaperAccount | null>(null);
    const [paperEnabled, setPaperEnabled] = useState(false);
    const [sizing, setSizing] = useState<PositionBoxSizing>(() => {
        const s = getHarnessSettings();
        return { equityUsd: s.equityUsd, riskPercent: s.riskPercent, leverage: s.defaultLeverage };
    });
    const [planMode, setPlanMode] = useState<boolean>(() => chatStore.getPlanMode(sessionId));

    useEffect(() => subscribeHarnessSettings(() => setSizing(sizingFor(accountRef.current))), []);

    useEffect(() => {
        const read = (): void => setPlanMode(chatStore.getPlanMode(sessionId));
        read();
        return chatStore.subscribe(read);
    }, [sessionId]);

    useEffect(() => {
        let alive = true;
        const applyAccount = (account: PaperAccount): void => {
            if (!alive) return;
            accountRef.current = account;
            setPaperEnabled(account.config.enabled === true);
            setPaperDrawings(paperDrawingsFromAccount(account, symbol));
            setSizing({ ...sizingFor(account), takerFeeBps: account.config.takerFeeBps });
        };
        const unsubscribe = subscribePaperAccount(applyAccount);
        void getPaperAccount(paperUser).then(applyAccount).catch(() => { /* no account: nothing to draw */ });
        return () => { alive = false; unsubscribe(); };
    }, [symbol, paperUser]);

    return { paperDrawings, accountRef, paperEnabled, sizing, planMode };
};
