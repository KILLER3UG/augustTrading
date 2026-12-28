//! The input and the result of a replay.

/// The canonical setup names supported by `setup_replay`
/// (`types/playbook.REPLAY_SUPPORTED_SETUPS`).
pub const REPLAY_SUPPORTED_SETUPS: [&str; 7] = [
    "turtle_soup",
    "trend_pullback",
    "wyckoff_spring",
    "wyckoff_utad",
    "sweep_structure_shift",
    "vwap_reclaim",
    "absorption_reversal",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplaySetupName {
    TurtleSoup,
    TrendPullback,
    WyckoffSpring,
    WyckoffUtad,
    SweepStructureShift,
    VwapReclaim,
    AbsorptionReversal,
}

impl ReplaySetupName {
    pub const ALL: [ReplaySetupName; 7] = [
        ReplaySetupName::TurtleSoup,
        ReplaySetupName::TrendPullback,
        ReplaySetupName::WyckoffSpring,
        ReplaySetupName::WyckoffUtad,
        ReplaySetupName::SweepStructureShift,
        ReplaySetupName::VwapReclaim,
        ReplaySetupName::AbsorptionReversal,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            ReplaySetupName::TurtleSoup => "turtle_soup",
            ReplaySetupName::TrendPullback => "trend_pullback",
            ReplaySetupName::WyckoffSpring => "wyckoff_spring",
            ReplaySetupName::WyckoffUtad => "wyckoff_utad",
            ReplaySetupName::SweepStructureShift => "sweep_structure_shift",
            ReplaySetupName::VwapReclaim => "vwap_reclaim",
            ReplaySetupName::AbsorptionReversal => "absorption_reversal",
        }
    }

    /// `isSupportedReplaySetup`: trim, lowercase, exact membership.
    pub fn parse(name: &str) -> Option<Self> {
        let normalised = name.trim().to_lowercase();
        ReplaySetupName::ALL.into_iter().find(|s| s.as_str() == normalised)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayDirection {
    Long,
    Short,
    Both,
}

impl ReplayDirection {
    pub fn as_str(self) -> &'static str {
        match self {
            ReplayDirection::Long => "Long",
            ReplayDirection::Short => "Short",
            ReplayDirection::Both => "both",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TradeSide {
    Long,
    Short,
}

impl TradeSide {
    pub fn as_str(self) -> &'static str {
        match self {
            TradeSide::Long => "Long",
            TradeSide::Short => "Short",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitReason {
    Target,
    Stop,
    Timeout,
}

impl ExitReason {
    pub fn as_str(self) -> &'static str {
        match self {
            ExitReason::Target => "target",
            ExitReason::Stop => "stop",
            ExitReason::Timeout => "timeout",
        }
    }
}

#[derive(Debug, Clone)]
pub struct SetupReplayInput {
    pub symbol: String,
    pub interval: String,
    pub setup: String,
    pub direction: Option<ReplayDirection>,
    pub lookback_bars: Option<f64>,
    pub stop_atr_mult: Option<f64>,
    pub target_r: Option<f64>,
    pub max_hold_bars: Option<f64>,
}

impl SetupReplayInput {
    pub fn new(symbol: impl Into<String>, interval: impl Into<String>, setup: impl Into<String>) -> Self {
        Self {
            symbol: symbol.into(),
            interval: interval.into(),
            setup: setup.into(),
            direction: None,
            lookback_bars: None,
            stop_atr_mult: None,
            target_r: None,
            max_hold_bars: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SetupReplayOccurrence {
    pub trigger_time: f64,
    pub entry_time: f64,
    pub direction: TradeSide,
    pub entry: f64,
    pub stop: f64,
    pub target: f64,
    pub exit_reason: ExitReason,
    pub bars_held: usize,
    pub gross_r: f64,
    pub net_r: f64,
    pub mfe_r: f64,
    pub mae_r: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WilsonInterval {
    pub low: f64,
    pub high: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SetupReplaySuccess {
    pub setup: ReplaySetupName,
    pub symbol: String,
    pub interval: String,
    pub direction: ReplayDirection,
    pub bars_scanned: usize,
    pub sample_count: usize,
    /// Winning trades (TP hits + positive-netR timeouts).
    pub wins: usize,
    /// Losing trades; `wins + losses == sample_count`.
    pub losses: usize,
    pub target_hits: usize,
    pub stop_hits: usize,
    pub timeouts: usize,
    pub win_rate: Option<f64>,
    pub wilson95_ci: Option<WilsonInterval>,
    pub gross_expectancy_r: Option<f64>,
    pub net_expectancy_r: Option<f64>,
    pub round_trip_fee_rate: f64,
    pub median_mfe_r: Option<f64>,
    pub median_mae_r: Option<f64>,
    pub avg_bars_to_resolve: Option<f64>,
    pub sufficient_sample: bool,
    pub warning: Option<String>,
    pub recent_occurrences: Vec<SetupReplayOccurrence>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayErrorKind {
    UnknownSetup,
    InsufficientCandles,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SetupReplayError {
    pub error: ReplayErrorKind,
    pub message: String,
    pub supported_setups: Option<Vec<&'static str>>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum SetupReplayResult {
    Success(Box<SetupReplaySuccess>),
    Error(SetupReplayError),
}

impl SetupReplayResult {
    pub fn is_ok(&self) -> bool {
        matches!(self, SetupReplayResult::Success(_))
    }

    pub fn success(&self) -> Option<&SetupReplaySuccess> {
        match self {
            SetupReplayResult::Success(s) => Some(s.as_ref()),
            SetupReplayResult::Error(_) => None,
        }
    }

    pub fn error(&self) -> Option<&SetupReplayError> {
        match self {
            SetupReplayResult::Error(e) => Some(e),
            SetupReplayResult::Success(_) => None,
        }
    }
}
