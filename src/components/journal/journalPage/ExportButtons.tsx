import type { FC, ReactNode } from 'react';
import type { LoggedTrade } from '../../../types';
import { exportTradesCSV, exportTradesHTML, exportTrainingDataJSONL } from '../../../utils/reportExport';
import { FileSpreadsheet, FileText } from '../../shared/Icons';

interface ExportButtonProps {
    label: string;
    title: string;
    icon: ReactNode;
    disabled: boolean;
    onClick: () => void;
    children: ReactNode;
}

const ExportButton: FC<ExportButtonProps> = ({ label, title, icon, disabled, onClick, children }) => (
    <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        title={disabled ? 'Log a trade to export' : title}
        aria-label={label}
        className="inline-flex items-center gap-1.5 rounded-control border border-hairline bg-zinc-800/80 px-3 py-1.5 text-ui-xs font-semibold text-zinc-400 transition-colors hover:border-line hover:bg-zinc-700/70 hover:text-zinc-100 disabled:opacity-40"
    >
        {icon}
        {children}
    </button>
);

const ExportButtons: FC<{ trades: LoggedTrade[] }> = ({ trades }) => {
    const empty = trades.length === 0;
    const document = <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
    return (
        <>
            <ExportButton
                label="Export trades as CSV"
                title="Download trade log as CSV"
                icon={<FileSpreadsheet className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                disabled={empty}
                onClick={() => exportTradesCSV(trades)}
            >
                CSV
            </ExportButton>
            <ExportButton
                label="Export printable trade report"
                title="Export the printable trade report (open it and print-to-PDF)"
                icon={document}
                disabled={empty}
                onClick={() => exportTradesHTML(trades)}
            >
                Report
            </ExportButton>
            <ExportButton
                label="Export training dataset as JSONL"
                title="Export full leak-free AI training dataset (JSONL)"
                icon={document}
                disabled={empty}
                onClick={() => exportTrainingDataJSONL(trades)}
            >
                JSONL
            </ExportButton>
        </>
    );
};

export default ExportButtons;
