//! Leftover Binance exits. When a stop or target fires, or the trader closes a
//! position, Binance keeps the other exit open, and `closePosition` means it would
//! close whatever is opened there next.
//!
//! Removing an exit that is still needed is worse than leaving one behind, so one
//! goes only when August placed it, its own entry is over and settled, and the
//! position reads flat twice. Exits August did not place are only reported.

use std::collections::BTreeMap;

use serde_json::Value;

use super::binance_orders::{
    disarm_exit, exit_of, find_entry, has_waiting_entry, is_over, reads_flat, BinanceApi, Exit,
};

const OPEN_ALGO_PATH: &str = "/fapi/v1/openAlgoOrders";
/// A fill this recent may not show in the position yet.
const ENTRY_SETTLED_MS: u64 = 5_000;
/// An entry still unknown to Binance after this long never arrived, or was purged.
const ENTRY_LOST_MS: u64 = 10 * 60_000;

/// What a sweep found on one symbol.
#[derive(Debug, Default, PartialEq)]
pub(super) struct SymbolSweep {
    pub symbol: String,
    /// August's leftovers, now gone.
    pub removed: usize,
    /// August's leftovers that could not be removed.
    pub kept: usize,
    /// August's exits that may still be needed: new, or their entry could not be read.
    pub unsettled: usize,
    /// August's exits whose limit order is still waiting to fill.
    pub working: usize,
    /// Stops and targets August did not place.
    pub foreign_exits: usize,
    /// Trigger orders August did not place that would open a position.
    pub foreign_entries: usize,
    /// An entry is waiting, so exits with no position are not leftovers.
    pub waiting: bool,
    /// The position or the waiting orders could not be read.
    pub unchecked: bool,
    /// A position is open, so its exits were left alone.
    pub in_use: bool,
}

impl SymbolSweep {
    /// Nothing is left that could close a new position.
    pub(super) fn is_clear(&self) -> bool {
        self.kept + self.unsettled + self.working + self.foreign_exits + self.foreign_entries == 0
            && !self.in_use
            && !self.unchecked
    }

    /// Everything in the way is the trader's to cancel; no exit here may be needed.
    fn trader_can_clear(&self) -> bool {
        self.unsettled + self.working == 0 && !self.in_use && !self.unchecked
    }

    pub(super) fn notes(&self) -> Vec<String> {
        let symbol = &self.symbol;
        let mut out = Vec::new();
        if self.removed > 0 {
            out.push(format!("{symbol}: removed {} left from a closed trade.", exits(self.removed)));
        }
        if self.unchecked {
            out.push(format!(
                "{symbol}: could not check whether its open stops are still needed. They were left in place."
            ));
            return out;
        }
        if self.kept > 0 {
            out.push(format!(
                "{symbol}: could not remove {} left over from a closed trade. Cancel on Binance.",
                exits(self.kept)
            ));
        }
        if self.unsettled > 0 {
            out.push(format!(
                "{symbol}: could not tell yet whether {} from August are still needed. Left in place. Sync again in a moment.",
                exits(self.unsettled)
            ));
        }
        if self.foreign_exits > 0 && self.foreign_entries == 0 && !self.waiting {
            out.push(format!(
                "{symbol}: {} not placed by August still open with no position. Cancel on Binance if not needed.",
                exits(self.foreign_exits)
            ));
        }
        out
    }
}

fn exits(n: usize) -> String {
    format!("{n} stop or target order{}", if n == 1 { "" } else { "s" })
}

/// Remove August's leftover exits on one symbol, or on all of them.
pub(super) async fn clear_leftovers<A: BinanceApi>(
    api: &A,
    symbol: Option<&str>,
) -> Result<Vec<SymbolSweep>, String> {
    let params: Vec<_> = symbol.iter().map(|s| ("symbol", (*s).to_owned())).collect();
    let reply = api
        .call("GET", OPEN_ALGO_PATH, &params)
        .await
        .map_err(|e| e.to_string())?;
    let mut by_symbol: BTreeMap<&str, Vec<&Value>> = BTreeMap::new();
    for row in reply.as_array().ok_or("unexpected open-stops reply")? {
        let name = row.get("symbol").and_then(Value::as_str).ok_or("unexpected open-stops reply")?;
        by_symbol.entry(name).or_default().push(row);
    }
    let mut out = Vec::new();
    for (name, rows) in by_symbol {
        out.push(sweep_symbol(api, name, &rows).await);
    }
    Ok(out)
}

async fn sweep_symbol<A: BinanceApi>(api: &A, symbol: &str, rows: &[&Value]) -> SymbolSweep {
    let mut sweep = SymbolSweep { symbol: symbol.to_owned(), ..Default::default() };
    let mut ours: BTreeMap<&str, Vec<(Exit, u64)>> = BTreeMap::new();
    for row in rows {
        let id = row.get("clientAlgoId").and_then(Value::as_str).unwrap_or("");
        match exit_of(id) {
            Some((tag, exit)) => {
                let placed = row.get("createTime").and_then(Value::as_u64).unwrap_or(u64::MAX);
                ours.entry(tag).or_default().push((exit, placed));
            }
            None if ["closePosition", "reduceOnly"]
                .iter()
                .any(|key| row.get(*key).and_then(Value::as_bool) == Some(true)) =>
            {
                sweep.foreign_exits += 1;
            }
            None => sweep.foreign_entries += 1,
        }
    }
    // Ages count from BEFORE the flat reads: a fill after them was never looked for,
    // however long Binance takes to answer what follows.
    let as_of = api.now_ms();
    match reads_flat(api, symbol).await {
        Ok(true) => {}
        Ok(false) => {
            return SymbolSweep { symbol: symbol.to_owned(), in_use: true, ..Default::default() };
        }
        Err(_) => {
            sweep.unchecked = true;
            return sweep;
        }
    }
    // The trader's own exits may be waiting for an entry of theirs.
    if sweep.foreign_exits > 0 {
        match has_waiting_entry(api, symbol).await {
            Ok(waiting) => sweep.waiting = waiting,
            Err(_) => sweep.unchecked = true,
        }
    }
    for (tag, exits) in ours {
        let newest = exits.iter().map(|(_, placed)| *placed).max().unwrap_or(u64::MAX);
        match entry_state(api, symbol, tag, newest, as_of).await {
            // Its limit order is still resting: these exits are its protection.
            EntryState::Working => sweep.working += exits.len(),
            EntryState::Unclear => sweep.unsettled += exits.len(),
            EntryState::Over => {
                for (exit, _) in exits {
                    match disarm_exit(api, exit, tag).await {
                        Ok(()) => sweep.removed += 1,
                        Err(_) => sweep.kept += 1,
                    }
                }
            }
        }
    }
    sweep
}

enum EntryState {
    Working,
    Over,
    Unclear,
}

async fn entry_state<A: BinanceApi>(
    api: &A,
    symbol: &str,
    tag: &str,
    exits_placed_ms: u64,
    as_of: u64,
) -> EntryState {
    let older_than = |then: u64, age: u64| as_of.saturating_sub(then) >= age;
    match find_entry(api, symbol, tag).await {
        Ok(order) if is_over(&order) => {
            match order.get("updateTime").and_then(Value::as_u64) {
                Some(at) if older_than(at, ENTRY_SETTLED_MS) => EntryState::Over,
                _ => EntryState::Unclear,
            }
        }
        Ok(order) => match order.get("status").and_then(Value::as_str) {
            Some("NEW" | "PARTIALLY_FILLED") => EntryState::Working,
            _ => EntryState::Unclear,
        },
        // Binance also forgets old orders, so one must not still be waiting there.
        Err(err)
            if err.is_no_such_order()
                && older_than(exits_placed_ms, ENTRY_LOST_MS)
                && has_waiting_entry(api, symbol).await == Ok(false)
                && reads_flat(api, symbol).await == Ok(true) =>
        {
            EntryState::Over
        }
        Err(_) => EntryState::Unclear,
    }
}

/// Before a new entry: anything left on the symbol could close it early.
pub(super) async fn refuse_if_leftovers<A: BinanceApi>(api: &A, symbol: &str) -> Result<(), String> {
    let sweeps = clear_leftovers(api, Some(symbol)).await.map_err(|why| {
        format!("Order not sent: August could not check for leftover stops on {symbol} ({why}).")
    })?;
    if sweeps.iter().all(SymbolSweep::is_clear) {
        return Ok(());
    }
    if !sweeps.iter().all(SymbolSweep::trader_can_clear) {
        return Err(format!(
            "Order not sent: August could not confirm {symbol} is free. Leave its stops in place and try again in a few seconds."
        ));
    }
    Err(format!(
        "Order not sent: an older stop, target or trigger order is still open on {symbol} and could close or change this trade. Cancel it on Binance first."
    ))
}

/// After a close: give the position a moment to read flat, then sweep the symbol.
pub(super) async fn clear_after_close<A: BinanceApi>(api: &A, symbol: &str) -> Vec<String> {
    let mut last = Vec::new();
    for _ in 0..3 {
        let pause = api.settle();
        if !pause.is_zero() {
            tokio::time::sleep(pause).await;
        }
        match clear_leftovers(api, Some(symbol)).await {
            Ok(sweeps) => {
                last = sweeps.iter().flat_map(SymbolSweep::notes).collect();
                if !sweeps.iter().any(|s| s.in_use) {
                    break;
                }
            }
            Err(why) => {
                last = vec![format!("Could not check {symbol} for leftover stops ({why}). Check Binance.")];
            }
        }
    }
    last
}

/// On sync: sweep every symbol. Never fails the sync.
pub(super) async fn clear_on_sync<A: BinanceApi>(api: &A) -> Vec<String> {
    match clear_leftovers(api, None).await {
        Ok(sweeps) => sweeps.iter().flat_map(SymbolSweep::notes).collect(),
        Err(why) => vec![format!("Could not check for leftover stops ({why}).")],
    }
}

#[cfg(test)]
mod tests {
    use super::super::binance_orders::tests::{
        draft, holding, place, rejected, unknown, FakeBinance, ENTRY, STOP,
    };
    use super::super::{RealOrderDraft, RealOrderType};
    use super::*;
    use crate::exchange::binance_orders::BinanceFailure;
    use crate::exchange::vault::now_ms;
    use serde_json::json;

    const LIST: &str = "GET algo list";
    type Reply = Result<Value, BinanceFailure>;

    fn row(id: &str, age_ms: u64) -> Value {
        json!({ "symbol": "BTCUSDT", "clientAlgoId": id, "closePosition": true, "createTime": now_ms() - age_ms })
    }
    fn pair() -> Reply {
        Ok(json!([row("aug-old-sl", 60_000), row("aug-old-tp", 60_000)]))
    }
    fn entry(status: &str, age_ms: u64) -> Reply {
        Ok(json!({ "status": status, "executedQty": "0.01", "updateTime": now_ms() - age_ms }))
    }
    fn removed(api: &FakeBinance) -> usize {
        api.keys().iter().filter(|k| k.starts_with("DELETE")).count()
    }
    async fn sweep(api: &FakeBinance) -> SymbolSweep {
        clear_leftovers(api, None).await.unwrap().pop().unwrap()
    }

    #[tokio::test]
    async fn both_exits_of_a_finished_trade_are_removed() {
        for status in ["FILLED", "CANCELED", "EXPIRED"] {
            let api = FakeBinance::default().on(LIST, vec![pair()]).on("GET entry", vec![entry(status, 60_000)]);
            let s = sweep(&api).await;
            assert_eq!((s.removed, s.kept), (2, 0), "{status}");
            assert!(api.sent("DELETE stop").unwrap().contains("clientAlgoId=aug-old-sl"));
            assert!(api.sent("DELETE target").unwrap().contains("clientAlgoId=aug-old-tp"));
            assert!(api.sent("GET entry").unwrap().contains("origClientOrderId=aug-old"));
            assert!(s.notes()[0].contains("removed 2 stop or target orders"));
        }
    }

    #[tokio::test]
    async fn an_exit_that_may_be_needed_is_never_removed() {
        let done = || entry("FILLED", 60_000);
        let cases: Vec<(&str, FakeBinance)> = vec![
            ("position open", FakeBinance::default().on("GET position", vec![holding("0.01")]).on("GET entry", vec![done()])),
            ("open on second read", FakeBinance::default().on("GET position", vec![holding("0"), holding("0.01")]).on("GET entry", vec![done()])),
            ("position unreadable", FakeBinance::default().on("GET position", vec![unknown()]).on("GET entry", vec![done()])),
            ("limit resting", FakeBinance::default().on("GET entry", vec![entry("NEW", 60_000)])),
            ("limit part filled", FakeBinance::default().on("GET entry", vec![entry("PARTIALLY_FILLED", 60_000)])),
            ("just filled", FakeBinance::default().on("GET entry", vec![entry("FILLED", 1_000)])),
            ("no fill time", FakeBinance::default().on("GET entry", vec![Ok(json!({ "status": "FILLED" }))])),
            ("entry not sent yet", FakeBinance::default().on("GET entry", vec![rejected(-2013)])),
            ("very old resting limit", FakeBinance::default()
                .on("GET entry", vec![rejected(-2013)])
                .on("GET open orders", vec![Ok(json!([{ "reduceOnly": false }]))])),
            ("entry unreadable", FakeBinance::default().on("GET entry", vec![unknown()])),
        ];
        for (name, api) in cases {
            let exits = if name == "very old resting limit" {
                Ok(json!([row("aug-old-sl", 11 * 60_000)]))
            } else {
                pair()
            };
            let api = api.on(LIST, vec![exits]);
            assert_eq!(sweep(&api).await.removed, 0, "{name}");
            assert_eq!(removed(&api), 0, "{name}");
        }
    }

    /// The limit fills just after the flat reads and Binance answers late: by then the
    /// fill looks old, but the position was never seen after it.
    #[tokio::test]
    async fn a_slow_answer_does_not_make_a_new_fill_look_settled() {
        let filled = Ok(json!({ "status": "FILLED", "executedQty": "0.01", "updateTime": now_ms() + 600 }));
        let api = FakeBinance::default()
            .on(LIST, vec![pair()])
            .on("GET entry", vec![filled])
            .slow("GET entry", std::time::Duration::from_millis(6_000));
        let s = sweep(&api).await;
        assert_eq!((s.removed, removed(&api)), (0, 0));
        assert!(!s.is_clear());
    }

    #[tokio::test]
    async fn an_unread_position_never_invites_cancelling_a_stop() {
        for key in ["GET position", "GET open orders"] {
            let api = FakeBinance::default()
                .on(LIST, vec![Ok(json!([row("web_1", 60_000)]))])
                .on(key, vec![unknown()]);
            let s = sweep(&api).await;
            assert!(!s.is_clear(), "{key}");
            let notes = s.notes().join(" ");
            assert!(notes.contains("left in place") && !notes.contains("Cancel"), "{key}: {notes}");
        }
    }

    #[tokio::test]
    async fn a_stop_that_may_be_needed_is_never_called_left_over() {
        for (name, answer) in [
            ("unread entry", unknown()),
            ("fresh fill", entry("FILLED", 1_000)),
            ("entry not known yet", rejected(-2013)),
            ("limit resting", entry("NEW", 60_000)),
        ] {
            let api = || FakeBinance::default().on(LIST, vec![pair()]).on("GET entry", vec![answer.clone()]);
            let mut said = sweep(&api()).await.notes();
            said.push(place(&api(), &draft(RealOrderType::Market)).await.unwrap_err());
            let said = said.join(" ").to_lowercase();
            assert!(!said.contains("left over") && !said.contains("cancel"), "{name}: {said}");
            assert!(said.contains("order not sent"), "{name}: {said}");
        }
        // One that is over but could not be removed is the trader's to cancel.
        let api = FakeBinance::default()
            .on(LIST, vec![pair()])
            .on("GET entry", vec![entry("FILLED", 60_000)])
            .on("DELETE stop", vec![unknown()]);
        assert!(place(&api, &draft(RealOrderType::Market)).await.unwrap_err().contains("Cancel it on Binance"));
    }

    #[tokio::test]
    async fn a_waiting_trigger_entry_is_not_called_a_leftover_but_blocks_an_entry() {
        let trigger = json!({ "symbol": "BTCUSDT", "clientAlgoId": "web_9", "closePosition": false, "reduceOnly": false });
        let api = FakeBinance::default().on(LIST, vec![Ok(json!([trigger, row("web_1", 60_000)]))]);
        let s = sweep(&api).await;
        assert!(s.notes().is_empty() && !s.is_clear(), "{s:?}");
    }

    #[tokio::test]
    async fn an_entry_long_unknown_to_binance_counts_as_over() {
        let old = Ok(json!([row("aug-old-sl", 11 * 60_000)]));
        let api = FakeBinance::default().on(LIST, vec![old]).on("GET entry", vec![rejected(-2013)]);
        assert_eq!(sweep(&api).await.removed, 1);
        // No placing time: not old enough to judge.
        let undated = Ok(json!([{ "symbol": "BTCUSDT", "clientAlgoId": "aug-old-sl" }]));
        let api = FakeBinance::default().on(LIST, vec![undated]).on("GET entry", vec![rejected(-2013)]);
        assert_eq!(sweep(&api).await.removed, 0);
    }

    #[tokio::test]
    async fn orders_august_did_not_place_are_reported_not_removed() {
        for id in ["web_123", "aug-x", "my-aug-x-sl", "aug--sl", ""] {
            let api = FakeBinance::default()
                .on(LIST, vec![Ok(json!([row(id, 60_000)]))])
                .on("GET entry", vec![entry("FILLED", 60_000)]);
            let s = sweep(&api).await;
            assert_eq!((s.removed, s.foreign_exits, removed(&api)), (0, 1, 0), "{id}");
            assert!(s.notes()[0].contains("not placed by August"));
        }
        // They may belong to an entry the trader has waiting.
        let api = FakeBinance::default()
            .on(LIST, vec![Ok(json!([row("web_123", 60_000)]))])
            .on("GET open orders", vec![Ok(json!([{ "reduceOnly": false }]))]);
        assert!(sweep(&api).await.notes().is_empty());
    }

    #[tokio::test]
    async fn a_new_entry_clears_leftovers_first_and_waits_if_it_cannot() {
        let api = FakeBinance::default().on(LIST, vec![pair()]).on("GET entry", vec![entry("FILLED", 60_000)]);
        place(&api, &draft(RealOrderType::Market)).await.unwrap();
        let keys = api.keys();
        let at = |k: &str| keys.iter().position(|x| x == k).unwrap();
        assert!(at("DELETE stop") < at(STOP) && at("DELETE target") < at(STOP), "{keys:?}");

        let over = || vec![entry("FILLED", 60_000)];
        for api in [
            FakeBinance::default().on(LIST, vec![unknown()]),
            FakeBinance::default().on(LIST, vec![Ok(json!({}))]),
            FakeBinance::default().on(LIST, vec![Ok(json!([row("web_1", 60_000)]))]),
            FakeBinance::default().on(LIST, vec![pair()]).on("GET entry", vec![unknown()]),
            FakeBinance::default().on(LIST, vec![pair()]).on("GET entry", vec![entry("NEW", 60_000)]),
            FakeBinance::default()
                .on(LIST, vec![Ok(json!([row("web_1", 60_000)]))])
                .on("GET open orders", vec![Ok(json!([])), unknown()]),
            FakeBinance::default().on(LIST, vec![pair()]).on("GET entry", over()).on("DELETE target", vec![unknown()]),
        ] {
            let err = place(&api, &draft(RealOrderType::Market)).await.unwrap_err();
            assert!(err.starts_with("Order not sent"), "{err}");
            assert_eq!((api.sent(STOP), api.sent(ENTRY)), (None, None));
        }
    }

    #[tokio::test]
    async fn closing_a_position_removes_its_exits_once_it_reads_flat() {
        let close = RealOrderDraft { reduce_only: true, stop_loss: None, take_profit: None, ..draft(RealOrderType::Market) };
        let api = FakeBinance::default()
            .on(LIST, vec![pair()])
            .on("GET position", vec![holding("0.01"), holding("0")])
            .on("GET entry", vec![entry("FILLED", 60_000)]);
        let r = place(&api, &close).await.unwrap();
        assert_eq!(api.keys()[0], ENTRY);
        assert_eq!(removed(&api), 2);
        assert!(r.warnings[0].contains("removed 2"), "{:?}", r.warnings);

        // A partial close still needs them.
        let api = FakeBinance::default().on(LIST, vec![pair()]).on("GET position", vec![holding("0.004")]);
        let r = place(&api, &close).await.unwrap();
        assert_eq!((removed(&api), r.warnings.len()), (0, 0));

        // The close stands even when the check fails.
        let api = FakeBinance::default().on(LIST, vec![unknown()]);
        let r = place(&api, &close).await.unwrap();
        assert!(r.ok && r.warnings[0].contains("Could not check"), "{:?}", r.warnings);
    }

    #[tokio::test]
    async fn a_sync_sweeps_each_symbol_and_never_fails() {
        let mut eth = row("aug-eth-sl", 60_000);
        eth["symbol"] = json!("ETHUSDT");
        let api = FakeBinance::default()
            .on(LIST, vec![Ok(json!([eth, row("aug-old-sl", 60_000)]))])
            .on("GET entry", vec![entry("FILLED", 60_000)]);
        let notes = clear_on_sync(&api).await;
        assert_eq!(notes.len(), 2, "{notes:?}");
        assert_eq!(api.sent(LIST).unwrap(), "");
        let api = FakeBinance::default().on(LIST, vec![rejected(-2015)]);
        assert!(clear_on_sync(&api).await[0].starts_with("Could not check"));
    }
}
