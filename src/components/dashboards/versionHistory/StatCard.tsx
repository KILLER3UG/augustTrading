import type { FC, ReactNode } from 'react';

interface StatCardProps {
    title: string;
    icon: ReactNode;
    isLarge?: boolean;
    children: ReactNode;
}

export const StatCard: FC<StatCardProps> = ({ title, icon, isLarge = false, children }) => (
    <div className={`
        relative overflow-hidden
        bg-surface-panel/60
        rounded-bubble border border-hairline
        transition-[border-color,transform] duration-[150ms] ease-[var(--ease-snappy)] hover:border-line hover:-translate-y-1
        ${isLarge ? 'col-span-1 md:col-span-2 row-span-2' : 'col-span-1'}
        flex flex-col group
      `}>
        <div className="p-6 flex-1 flex flex-col relative z-10">
            <div className="flex items-center justify-between mb-4">
                <div className="p-2 rounded-control bg-zinc-800 text-zinc-300 group-hover:scale-110 transition-transform duration-[150ms] ease-[var(--ease-snappy)]">
                    {icon}
                </div>
                {isLarge && <div className="text-ui-sm font-figure text-zinc-500">Live Monitor</div>}
            </div>
            <h3 className="text-ui-base font-medium text-zinc-400 mb-1">{title}</h3>
            {children}
        </div>
    </div>
);

export const CardBody: FC<{ children: ReactNode }> = ({ children }) => (
    <div className="mt-2 flex-1 flex flex-col min-w-0">{children}</div>
);

export const BigNumber: FC<{ value: string; subtitle: string }> = ({ value, subtitle }) => (
    <>
        <div className="text-3xl font-light text-white tracking-tight">{value}</div>
        <div className="text-ui-sm text-zinc-500 mt-2 font-light">{subtitle}</div>
    </>
);
