import React, { Component, ErrorInfo, ReactNode } from 'react';
import { toneClass, TONE } from '../../utils/runStatus';

interface Props {
    children: ReactNode;
    /** Compact inline fallback (e.g. per-message) instead of the full-screen one. */
    compact?: boolean;
    /** A surface-sized fallback: fills its own box instead of the viewport, so
     *  a chart that throws leaves the rest of the screen usable. */
    pane?: boolean;
    /** What failed, for the fallback's heading ("The chart"). */
    label?: string;
    /** Changing this clears the error. A chart is remounted on every symbol and
     *  interval change, so the same boundary must survive one bad render and
     *  try again for the next — without it the fallback becomes permanent. */
    resetKey?: string;
}

interface State {
    hasError: boolean;
    error: Error | null;
    errorInfo: ErrorInfo | null;
    resetKey?: string;
}

/**
 * ErrorBoundary - Catches React rendering errors and prevents blank screen crashes
 * Particularly important for Android WebView where unhandled errors cause black screens
 */
class ErrorBoundary extends Component<Props, State> {
    state: State = {
        hasError: false,
        error: null,
        errorInfo: null
    };

    static getDerivedStateFromError(error: Error): Partial<State> {
        // Update state so the next render shows the fallback UI
        return { hasError: true, error };
    }

    componentDidUpdate(prevProps: Props): void {
        if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
            this.setState({ hasError: false, error: null, errorInfo: null, resetKey: this.props.resetKey });
        }
    }

    componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
        // Log error details for debugging
        console.error('[ErrorBoundary] Caught error:', error);
        console.error('[ErrorBoundary] Error info:', errorInfo);

        this.setState({ errorInfo });

        // Store error in localStorage for debugging on mobile
        try {
            const errorLog = {
                timestamp: new Date().toISOString(),
                message: error.message,
                stack: error.stack,
                componentStack: errorInfo.componentStack
            };
            localStorage.setItem('lastCrashError', JSON.stringify(errorLog));
        } catch (e) {
            console.error('[ErrorBoundary] Failed to save error log:', e);
        }
    }

    handleReload = (): void => {
        // Clear error state and reload
        this.setState({ hasError: false, error: null, errorInfo: null });
        window.location.reload();
    };

    handleReset = (): void => {
        // Clear error state and re-render the subtree (no page reload).
        this.setState({ hasError: false, error: null, errorInfo: null });
    };

    handleClearAndReload = (): void => {
        // Clear potentially corrupt session data and reload
        try {
            // Only clear session-related data, not user data
            sessionStorage.clear();
            localStorage.removeItem('lastCrashError');
        } catch (e) {
            console.error('[ErrorBoundary] Failed to clear storage:', e);
        }
        window.location.reload();
    };

    render(): ReactNode {
        if (this.state.hasError) {
            if (this.props.pane) {
                // Surface-sized fallback. The chart owns a flex box of its own;
                // a full-screen overlay from a study that threw would take the
                // trader's whole workspace down for one broken line.
                return (
                    <div role="alert" data-testid="pane-error-boundary" className={`flex h-full min-h-[240px] w-full flex-col items-center justify-center gap-3 rounded-control border ${TONE.negative.softBorder} ${TONE.negative.faintSurface} p-6 text-center`}>
                        <div className={`text-ui-sm font-bold uppercase tracking-widest ${toneClass('negative', 'softText')}`}>
                            {this.props.label ?? 'This panel'} failed to render
                        </div>
                        <div className={`max-w-md truncate text-ui-sm ${TONE.negative.mutedText}`} title={this.state.error?.message || 'Unknown error'}>
                            {this.state.error?.message || 'Unknown error'}
                        </div>
                        <button
                            onClick={this.handleReset}
                            className="rounded-control bg-zinc-800 px-3 py-1.5 text-ui-xs font-bold uppercase tracking-widest text-zinc-300 transition-colors hover:bg-zinc-700"
                        >
                            Retry
                        </button>
                    </div>
                );
            }
            if (this.props.compact) {
                // Inline fallback — one bad message must not take down the app.
                return (
                    <div className={` rounded-bubble border ${toneClass('negative', 'border')} ${toneClass('negative', 'surface')} p-3 text-ui-sm ${toneClass('negative', 'softText')}`}>
                        <div className="font-bold uppercase tracking-widest text-ui-2xs mb-1">This message failed to render</div>
                        <div className={`${TONE.negative.mutedText} truncate`} title={this.state.error?.message || 'Unknown error'}>{this.state.error?.message || 'Unknown error'}</div>
                        <button
                            onClick={this.handleReset}
                            className="mt-2 px-2.5 py-1 rounded-control bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-ui-xs font-bold uppercase tracking-widest transition-colors"
                        >
                            Retry
                        </button>
                    </div>
                );
            }
            return (
                <div role="alert" className=" fixed inset-0 bg-surface-panel flex flex-col items-center justify-center p-6 text-white">
                    <div className="max-w-md w-full text-center space-y-6">

                        {/* Title */}
                        <h1 className={`text-2xl font-bold ${toneClass('negative', 'text')}`}>
                            Something went wrong
                        </h1>

                        {/* Description */}
                        <p className="text-zinc-400 text-ui-base">
                            The app encountered an unexpected error. This sometimes happens
                            when processing trade data. Your data is safe.
                        </p>

                        {/* Error Details (Collapsed) */}
                        <details className="text-left bg-zinc-800 rounded-bubble p-3 text-ui-sm">
                            <summary className="cursor-pointer text-zinc-500 hover:text-zinc-300">
                                Technical Details
                            </summary>
                            <pre className={`mt-2 overflow-auto max-h-32 ${toneClass('negative', 'softText')} whitespace-pre-wrap`}>
                                {this.state.error?.message || 'Unknown error'}
                            </pre>
                        </details>

                        {/* Action Buttons */}
                        <div className="flex flex-col gap-3">
                            <button
                                onClick={this.handleReload}
                                className="w-full py-3 px-4 bg-accent hover:bg-zinc-500 text-accent-ink font-bold rounded-control transition-colors"
                            >
                                Reload App
                            </button>
                            <button
                                onClick={this.handleClearAndReload}
                                className="w-full py-2 px-4 bg-zinc-700 hover:bg-zinc-600 text-zinc-300 text-ui-base rounded-control transition-colors"
                            >
                                Clear Session &amp; Reload
                            </button>
                        </div>

                        {/* Help Text */}
                        <p className="text-zinc-600 text-ui-sm">
                            If this keeps happening, try switching users or exporting your data.
                        </p>
                    </div>
                </div>
            );
        }

        return this.props.children;
    }
}

export default ErrorBoundary;
