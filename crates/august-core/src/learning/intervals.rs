//! How sure a hit rate or a mean result is, given how few cases there are.

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Interval {
    pub lower: f64,
    pub upper: f64,
}

/// Wilson score interval (95%) for `k` successes in `n` trials, `z = 1.96`.
pub fn wilson(k: usize, n: usize) -> Interval {
    wilson_with_z(k, n, 1.96)
}

/// Wilson score interval with an explicit z.
pub fn wilson_with_z(k: usize, n: usize, z: f64) -> Interval {
    if n == 0 {
        return Interval {
            lower: 0.0,
            upper: 1.0,
        };
    }
    let p = k as f64 / n as f64;
    let z2 = z * z;
    let denom = 1.0 + z2 / n as f64;
    let centre = (p + z2 / (2.0 * n as f64)) / denom;
    let half = (z * (p * (1.0 - p) / n as f64 + z2 / (4.0 * n as f64 * n as f64)).sqrt()) / denom;
    Interval {
        lower: (centre - half).max(0.0),
        upper: (centre + half).min(1.0),
    }
}

/// `wilsonInterval95` from `signalAccuracy.ts`. `None` for impossible input.
pub fn wilson_interval_95(wins: usize, n: usize) -> Option<Interval> {
    if n == 0 || wins > n {
        return None;
    }
    let z = 1.959_963_984_540_054_f64;
    let p = wins as f64 / n as f64;
    let denom = 1.0 + (z * z) / n as f64;
    let centre = (p + (z * z) / (2.0 * n as f64)) / denom;
    let half = (z * ((p * (1.0 - p)) / n as f64 + (z * z) / (4.0 * n as f64 * n as f64)).sqrt())
        / denom;
    Some(Interval {
        lower: (centre - half).max(0.0),
        upper: (centre + half).min(1.0),
    })
}

/// Two-sided 95% Student-t critical values, df 1..=30.
const T95: [f64; 30] = [
    12.71, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16,
    2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056,
    2.052, 2.048, 2.045, 2.042,
];

/// Two-sided 95% Student-t critical value: small samples get wider bounds.
pub fn t_crit95(df: usize) -> f64 {
    if (1..=30).contains(&df) {
        T95[df - 1]
    } else {
        1.96
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MeanRBounds {
    pub mean: f64,
    pub lower: f64,
    pub upper: f64,
}

/// 95% interval of a mean R. Fewer than two cases have no spread to measure,
/// so the bounds are infinite.
pub fn mean_r_bounds(rs: &[f64]) -> MeanRBounds {
    let k = rs.len();
    let mean = if k > 0 {
        rs.iter().copied().sum::<f64>() / k as f64
    } else {
        0.0
    };
    if k < 2 {
        return MeanRBounds {
            mean,
            lower: f64::NEG_INFINITY,
            upper: f64::INFINITY,
        };
    }
    let sd = (rs
        .iter()
        .map(|x| (x - mean) * (x - mean))
        .sum::<f64>()
        / (k - 1) as f64)
        .sqrt();
    let half = t_crit95(k - 1) * sd / (k as f64).sqrt();
    MeanRBounds {
        mean,
        lower: mean - half,
        upper: mean + half,
    }
}
