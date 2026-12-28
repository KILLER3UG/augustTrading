//! Trading ranges and their springs and upthrusts. Part of `wyckoffCore`.

use crate::market::Kline;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WyckoffKind {
    Spring,
    Upthrust,
    Sos,
    Sow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Confidence {
    Low,
    Medium,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct WyckoffRange {
    top: f64,
    bottom: f64,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct WyckoffEvent {
    pub kind: WyckoffKind,
    pub time: f64,
    pub confidence: Confidence,
}

#[derive(Debug, Clone)]
pub(super) struct WyckoffRead {
    pub range: Option<WyckoffRange>,
    pub events: Vec<WyckoffEvent>,
}

fn median_of(xs: &[f64]) -> f64 {
    if xs.is_empty() {
        return 0.0;
    }
    let mut s = xs.to_vec();
    s.sort_by(|a, b| a.total_cmp(b));
    let m = s.len() / 2;
    if s.len() % 2 == 1 {
        s[m]
    } else {
        (s[m - 1] + s[m]) / 2.0
    }
}

/// `wyckoffCore.readWyckoff`, keeping the range and events.
pub(super) fn read_wyckoff(candles: &[Kline], atr: f64) -> Option<WyckoffRead> {
    // NaN-aware guard: NaN must fail the positivity check (TS parity).
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    if !(atr > 0.0) || candles.len() < 40 {
        return None;
    }
    let range_bars = 30usize;
    let max_width_atr = 3.0;
    let min_volume_ratio = 1.2;
    let sos_displacement_atr = 1.0;

    let completed = &candles[..candles.len() - 1];
    let window_end = completed.len().saturating_sub(1);
    let window_start = window_end.saturating_sub(range_bars);
    let window = &completed[window_start..window_end];
    if window.len() < 20 {
        return None;
    }
    let top = window.iter().map(|c| c.high).fold(f64::NEG_INFINITY, f64::max);
    let bottom = window.iter().map(|c| c.low).fold(f64::INFINITY, f64::min);
    let width_atr = (top - bottom) / atr;
    let median_volume = median_of(&window.iter().map(|c| c.volume).collect::<Vec<_>>());

    let range = if width_atr <= max_width_atr {
        Some(WyckoffRange { top, bottom })
    } else {
        None
    };

    let mut events: Vec<WyckoffEvent> = Vec::new();
    if let Some(range) = range {
        for c in completed {
            if c.time < window[0].time {
                continue;
            }
            let volume_ratio = if median_volume > 0.0 { c.volume / median_volume } else { 0.0 };
            if c.low < range.bottom && c.close > range.bottom {
                events.push(WyckoffEvent {
                    kind: WyckoffKind::Spring,
                    time: c.time,
                    confidence: if volume_ratio >= min_volume_ratio { Confidence::Medium } else { Confidence::Low },
                });
            }
            if c.high > range.top && c.close < range.top {
                events.push(WyckoffEvent {
                    kind: WyckoffKind::Upthrust,
                    time: c.time,
                    confidence: if volume_ratio >= min_volume_ratio { Confidence::Medium } else { Confidence::Low },
                });
            }
            if let Some(first_event) = events.first() {
                if c.time > first_event.time {
                    if c.close > range.top && (c.close - c.open) / atr >= sos_displacement_atr {
                        events.push(WyckoffEvent { kind: WyckoffKind::Sos, time: c.time, confidence: Confidence::Low });
                    }
                    if c.close < range.bottom && (c.open - c.close) / atr >= sos_displacement_atr {
                        events.push(WyckoffEvent { kind: WyckoffKind::Sow, time: c.time, confidence: Confidence::Low });
                    }
                }
            }
        }
    }

    Some(WyckoffRead { range, events: events[events.len().saturating_sub(6)..].to_vec() })
}
