import React from 'react';
import { AISettingsIcon, BookOpen, Brain, CodeIcon, Database, FileText, GraduationCap, HistoryIcon, LayersIcon, SettingsIcon, User } from '../../shared/Icons';
import type { SettingsTab } from '../settingsSections';

const NAV_ICON = 'h-4 w-4 shrink-0';

export interface NavEntry {
    id: SettingsTab;
    label: string;
    icon: React.ReactNode;
    /** More words the search finds, for example "strategy" for "Playbooks". */
    keywords: string;
}

interface NavGroup { title: string; entries: NavEntry[] }

/** The menu is built from this list, so a new tab only has to be added here. */
export const NAV_GROUPS: NavGroup[] = [
    {
        title: 'Setup',
        entries: [
            { id: 'models', label: 'AI setup', icon: <AISettingsIcon className={NAV_ICON} />, keywords: 'provider api key model vision memory ocr connect' },
        ],
    },
    {
        title: 'Analysis',
        entries: [
            { id: 'general', label: 'Analysis', icon: <SettingsIcon className={NAV_ICON} />, keywords: 'hybrid desk tools reduce motion idle motion capture advanced' },
            { id: 'prompts', label: 'Prompts', icon: <CodeIcon className={NAV_ICON} />, keywords: 'template library editing' },
            { id: 'instructions', label: 'Instructions', icon: <FileText className={NAV_ICON} />, keywords: 'custom system instruction rules' },
        ],
    },
    {
        title: 'Learning',
        entries: [
            { id: 'learn', label: 'Learning & accuracy', icon: <GraduationCap className={NAV_ICON} />, keywords: 'accuracy stats setups pool drawdown health telemetry' },
            { id: 'skills', label: 'Skills', icon: <LayersIcon className={NAV_ICON} />, keywords: 'skill library catalog import studio format' },
            { id: 'memory', label: 'Memory', icon: <Brain className={NAV_ICON} />, keywords: 'notebook amendment profile memory files global' },
            { id: 'strategies', label: 'Playbooks', icon: <BookOpen className={NAV_ICON} />, keywords: 'strategy book pdf upload studio families import' },
        ],
    },
    {
        title: 'Account',
        entries: [
            { id: 'profile', label: 'Profile', icon: <User className={NAV_ICON} />, keywords: 'account trader switch export data version about' },
            { id: 'journal', label: 'Trade Log', icon: <HistoryIcon className={NAV_ICON} />, keywords: 'trades log summary insights statistics win rate' },
            { id: 'paper', label: 'Paper Trading', icon: <FileText className={NAV_ICON} />, keywords: 'paper trading simulation broker orders positions balance risk fees' },
            { id: 'actions', label: 'Data', icon: <Database className={NAV_ICON} />, keywords: 'usage backup restore session tokens agent access mcp claude codex cli' },
        ],
    },
];

export const entryOf = (tab: SettingsTab): NavEntry | undefined => NAV_GROUPS.flatMap(g => g.entries).find(e => e.id === tab);
export const groupOf = (tab: SettingsTab): NavGroup | undefined => NAV_GROUPS.find(g => g.entries.some(e => e.id === tab));

/** One control inside a page. The menu only finds pages; a hit here opens the page and scrolls to the row with this label. */
export interface SettingsSearchHit {
    id: string;
    label: string;
    tab: SettingsTab;
    keywords: string;
}
const SETTINGS_SEARCH_ROWS: SettingsSearchHit[] = [
    { id: 'hybrid', label: 'Hybrid intelligence', tab: 'general', keywords: 'real time market data rsi macd ema price context' },
    { id: 'desk-tools', label: 'Desk Tools', tab: 'general', keywords: 'web search funding open interest order book liquidations tools' },
    { id: 'reduce-motion', label: 'Reduce motion', tab: 'general', keywords: 'animation indicators still idle motion accessibility' },
    { id: 'capture', label: 'Auto-capture', tab: 'general', keywords: 'capture prompts context injection advanced' },
    { id: 'providers', label: 'Model settings', tab: 'models', keywords: 'provider api key base url endpoint add custom' },
    { id: 'prompts', label: 'Prompt library', tab: 'prompts', keywords: 'prompts template edit override' },
    { id: 'instructions', label: 'Custom instructions', tab: 'instructions', keywords: 'system rules persona behaviour' },
    { id: 'memory', label: 'Memory behavior', tab: 'memory', keywords: 'global notebook switches learning sensitive' },
    { id: 'notebook', label: 'Memory files', tab: 'memory', keywords: 'memory files entries export learning surface' },
    { id: 'playbooks', label: 'Playbooks', tab: 'strategies', keywords: 'strategy book pdf upload studio' },
    { id: 'profile', label: 'Profile', tab: 'profile', keywords: 'trader account switch version update' },
    { id: 'journal', label: 'Trade Log', tab: 'journal', keywords: 'trades log summary insights statistics' },
    { id: 'paper', label: 'Paper Trading', tab: 'paper', keywords: 'paper trading simulation broker balance positions orders' },
    { id: 'paper-mode', label: 'Paper Mode', tab: 'paper', keywords: 'paper mode enable disable simulation on off' },
    { id: 'paper-balance', label: 'Starting balance', tab: 'paper', keywords: 'paper starting balance wallet usd' },
    { id: 'paper-risk', label: 'Risk limits', tab: 'paper', keywords: 'paper fees leverage concurrent positions drawdown kill switch' },
    { id: 'storage', label: 'Storage location', tab: 'actions', keywords: 'sqlite indexeddb journal disk path' },
    { id: 'backup', label: 'Backups', tab: 'actions', keywords: 'backup restore export import json' },
    { id: 'usage', label: 'Session usage', tab: 'actions', keywords: 'tokens usage cost training export' },
    { id: 'agent-access', label: 'Agent access', tab: 'actions', keywords: 'agent mcp claude code codex gemini cli external connect token bridge' },
];

/** `query` in small letters, without spaces around it. An empty one finds every page and no control. */
export const pageMatches = (entry: NavEntry, query: string): boolean =>
    !query || entry.label.toLowerCase().includes(query) || entry.keywords.includes(query);

export const findControls = (query: string): SettingsSearchHit[] => {
    if (!query) return [];
    return SETTINGS_SEARCH_ROWS.filter(hit => hit.label.toLowerCase().includes(query) || hit.keywords.includes(query)).slice(0, 7);
};
