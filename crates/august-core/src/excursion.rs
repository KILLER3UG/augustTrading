//! Excursion arithmetic shared by the two candle-walking engines.
//!
//! `signals` folds a resolved signal's excursion in R: `mfe` is the best
//! signed favourable move (>= 0), `mae` the worst signed adverse move (<= 0).
//! `outcome_engine` folds a held trade's excursion in raw price percent where
//! BOTH reads are positive magnitudes (worst move against, best move for) and
//! the TS uses `Math.max` for each.
//!
//! The shared pieces are the directional move and the two folds. The pair fold
//! itself is deliberately not shared: the adverse side is a signed minimum in
//! one engine and a magnitude maximum in the other, and pretending they match
//! is how the numbers would drift.

/// The signed move of `price` from `entry` in the position's direction:
/// `price - entry` for a long, `entry - price` for a short. In R it is this
/// over the risk distance; in percent it is this over the entry.
pub(crate) fn signed_move(is_long: bool, entry: f64, price: f64) -> f64 {
    if is_long {
        price - entry
    } else {
        entry - price
    }
}

/// Keep the larger observation. Strict `>`, so a NaN observation is ignored
/// (the TS guards are `if (value > best)`, not `Math.max`).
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