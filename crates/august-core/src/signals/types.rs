//! Candles, signals and results, as they are saved and sent.

use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// One closed candle.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct SignalCandle {
    /// Open time, ms.
    pub time: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    /// Base-asset volume when the venue supplied it; the resolver never reads it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume: Option<f64>,
}

/// A signal's direction. Any text but `long` and `short` is `Other`: priced as a short, but its
/// levels are not checked. The TypeScript does the same.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignalDirection {
    Long,
    Short,
    Other,
}

impl SignalDirection {
    pub fn is_long(self) -> bool {
        matches!(self, Self::Long)
    }

    pub fn is_short(self) -> bool {
        matches!(self, Self::Short)
    }
}

impl<'de> Deserialize<'de> for SignalDirection {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Ok(match raw.as_str() {
            "long" => Self::Long,
            "short" => Self::Short,
            _ => Self::Other,
        })
    }
}

impl Serialize for SignalDirection {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(match self {
            Self::Long => "long",
            Self::Short => "short",
            Self::Other => "other",
        })
    }
}

/// The three bracket prices.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct SignalLevels {
    pub entry: f64,
    pub stop: f64,
    pub target: f64,
}

/// The part of a signal the resolver needs.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalBracket {
    pub direction: SignalDirection,
    pub entry: f64,
    pub stop: f64,
    pub target: f64,
    pub emitted_at: i64,
    pub expires_at: i64,
}

impl SignalBracket {
    pub fn levels(&self) -> SignalLevels {
        SignalLevels { entry: self.entry, stop: self.stop, target: self.target }
    }
}

/// Where a signal stands. When the order inside a bar can't be known, the stop counts and
/// `ambiguous` is true.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignalStatus {
    Open,
    Won,
    Lost,
    Expired,
    NeverTriggered,
}

/// A terminal resolution status (everything but `open`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResolvedStatus {
    Won,
    Lost,
    Expired,
    NeverTriggered,
}

/// Which series ordered the decision.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResolvePath {
    #[serde(rename = "bar")]
    Bar,
    #[serde(rename = "1m")]
    OneMinute,
}

/// The deterministic settlement of one signal.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolutionDraft {
    pub status: ResolvedStatus,
    pub gross_r: f64,
    pub fee_r: f64,
    pub outcome_r: f64,
    pub used_bar_times: Vec<i64>,
    pub path: ResolvePath,
    pub ambiguous: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub triggered_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_price: Option<f64>,
    /// The exit bar opened beyond the stop, so the fill is the open.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gap_adjusted: Option<bool>,
    /// Signed R from the trigger bar's open to the assumed entry fill.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry_open_r: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_open_r: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mfe_r: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mae_r: Option<f64>,
}

/// The same stop and target distances, entered at every bar. All fields are optional, because an
/// old saved result may lack some. The lanes add the rule fields.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalBaseRate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub samples: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hit_rate: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub horizon_bars: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub risk_pct: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reward_pct: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_hit_rate: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_fills: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_expectancy_r: Option<f64>,
}

/// The stored-resolution view `compare_to_rule` reads.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalRowResolution {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome_r: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<SignalBaseRate>,
}

/// One folded signal row.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalRow {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<SignalStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<SignalRowResolution>,
}

/// A confidence interval on a proportion or a mean difference.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct ConfidenceInterval {
    pub low: f64,
    pub high: f64,
}

/// The paired "does the desk beat a rule" verdict.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleVerdict {
    Thin,
    BeatsRule,
    LosesToRule,
    CannotTell,
}

/// The result of `compare_to_rule`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VsRuleVerdict {
    pub n: usize,
    pub model_r: Option<f64>,
    pub rule_r: Option<f64>,
    pub diff_r: Option<f64>,
    pub ci: Option<ConfidenceInterval>,
    pub verdict: RuleVerdict,
}

/// The baseline lane's headline numbers.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaselineLane {
    pub rule: String,
    pub signals: usize,
    pub fills: usize,
    pub hit_rate: Option<f64>,
    pub expectancy_r: Option<f64>,
}

/// `resolve_long_lane` also returns each fill's net R, in entry order.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LongLane {
    pub rule: String,
    pub signals: usize,
    pub fills: usize,
    pub hit_rate: Option<f64>,
    pub expectancy_r: Option<f64>,
    pub outcome_rs: Vec<f64>,
}
