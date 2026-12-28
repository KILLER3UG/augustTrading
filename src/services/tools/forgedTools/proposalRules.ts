/** What a proposed tool may ask for. The address is checked when it is saved and again before every request. */

import { hostAddresses, isPrivateOrReservedIp, isSafeProviderTargetUrl } from '../../../../shared/providerRequestPolicy.cjs';
import type { ToolForgeProposal } from './types';

const MAX_URL_LENGTH = 600;

/** The name as it is used in the tool's id. */
export const slugOf = (name: string): string =>
    name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);

const isPrivateHost = (hostname: string): boolean => {
    // "localhost." with a dot at the end is the same as "localhost".
    const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.+$/, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost')) return true;
    // Only addresses made of numbers can be checked. August can't look up what a name stands for.
    const { ipv4, ipv6 } = hostAddresses(host);
    return Boolean(ipv4 || ipv6) && isPrivateOrReservedIp(host);
};

/** Throws unless it is a public https address. `label` names the address in the error. */
export const requirePublicUrl = (address: string, label: string): URL => {
    let url: URL;
    try {
        url = new URL(address);
    } catch {
        throw new Error(`${label} is not a valid absolute URL`);
    }
    if (url.protocol !== 'https:') throw new Error(`${label} must use https://`);
    if (url.username || url.password) throw new Error(`${label} must not embed credentials`);
    if (url.port === '22') throw new Error(`${label} must not use port 22`);
    // The rules for AI providers allow this computer, so private addresses are refused on top.
    if (!isSafeProviderTargetUrl(url.toString()) || isPrivateHost(url.hostname)) {
        throw new Error(`${label} points at a private/loopback host`);
    }
    return url;
};

const urlErrors = (template: string): string[] => {
    const errors: string[] = [];
    if (!/^https:\/\//i.test(template?.trim() ?? '')) errors.push('urlTemplate must be an https:// URL template');
    if ((template ?? '').length > MAX_URL_LENGTH) errors.push(`urlTemplate exceeds ${MAX_URL_LENGTH} chars`);
    try {
        // A slot in the host would let the model choose where the request goes.
        if (/\{[a-zA-Z_][a-zA-Z0-9_]*\}/.test(requirePublicUrl(template, 'urlTemplate').host)) {
            errors.push('urlTemplate must not place {param} slots in the host');
        }
    } catch (error) {
        errors.push((error as Error).message);
    }
    return errors;
};

const headerErrors = ([name, value]: [string, string]): string[] => {
    const errors: string[] = [];
    if (/\{[a-zA-Z]+\}/.test(value)) errors.push(`header "${name}" must not embed {param} slots`);
    if (!/cookie|authorization/i.test(name) && /bearer|secret|token/i.test(value)) {
        errors.push(`header "${name}" looks like it carries a secret`);
    }
    return errors;
};

export const validateProposal = (proposal: ToolForgeProposal): { ok: boolean; errors: string[] } => {
    const errors: string[] = [];
    if (!slugOf(proposal.name || '')) errors.push('name is required');
    if (!(proposal.description ?? '').trim()) errors.push('description is required');
    errors.push(...urlErrors(proposal.urlTemplate));
    if (!['GET', 'POST'].includes((proposal.method ?? 'GET').toUpperCase())) errors.push('method must be GET or POST');
    errors.push(...Object.entries(proposal.headers ?? {}).flatMap(headerErrors));
    for (const type of Object.values(proposal.parameters ?? {})) {
        if (!['string', 'number', 'boolean'].includes(type)) errors.push('parameters must be string/number/boolean types');
    }
    return { ok: errors.length === 0, errors };
};
