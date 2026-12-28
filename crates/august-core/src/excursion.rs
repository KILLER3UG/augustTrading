//! The price-move helpers that `signals` and `replay` share.

/// How far `price` moved from `entry` in the trade's favour. Negative means against it.
pub(crate) fn signed_move(is_long: bool, entry: f64, price: f64) -> f64 {
    if is_long {
        price - entry
    } else {
        entry - price
    }
}

/// Keep the larger value. NaN is ignored.
pub(crate) fn extend_max(best: &mut f64, observed: f64) {
    if observed > *best {
        *best = observed;
    }
}

/// Keep the smaller observation. Strict `<`, so a NaN observation is ignored.
pub(crate) fn extend_min(worst: &mut f64, observed: f64) {
    if observed < *worst {
        *worst = observed;
    }
}
