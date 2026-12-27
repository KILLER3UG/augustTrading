//! Closed trades on Binance. Binance has no list of closed positions, only single fills, so the fills are put
//! back together here: a position runs from flat to flat, however many targets it closed at.
//!
//! The walk goes backwards from the size held now, so every flat point is known even when the oldest fills are
//! missing. A position whose opening was not found is left out, because its result would be wrong.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use super::binance_orders::BinanceApi;
use super::clients::parse_f64;
use super::ExchangeClosedFill;

const DAY_MS: u64 = 86_400_000;
/// The longest period Binance answers for in one call.
const WINDOW_MS: u64 = 7 * DAY_MS;
/// Binance keeps three months of fills.
const MAX_WINDOWS: u64 = 12;
const PAGE: usize = 1_000;
/// Windows overlap by this much, so a clock that is a little off loses no fill.
const OVERLAP_MS: u64 = 60_000;

#[derive(Debug, Clone, PartialEq)]
struct Fill {
    id: u64,
    order_id: Option<u64>,
    /// `BOTH`, or `LONG` and `SHORT` when the account holds both sides at once.
    position_side: String,
    /// Positive for a buy.
    signed_qty: f64,
    price: f64,
    pnl_usd: f64,
    fee_usd: f64,
    at: u64,
}

#[derive(Debug, Default)]
struct Trade {
    first_fill: u64,
    entry_orders: BTreeSet<u64>,
    long: bool,
    opened_qty: f64,
    opened_cost: f64,
    closed_qty: f64,
    closed_value: f64,
    pnl_usd: f64,
    fees_usd: f64,
    opened_at: u64,
    closed_at: u64,
    still_open: bool,
}

/// Binance sizes have at most eight decimals, and adding them up as floats leaves dust.
fn size(n: f64) -> f64 {
    let rounded = (n * 1e8).round() / 1e8;
    if rounded == 0.0 { 0.0 } else { rounded }
}

/// The size held before the oldest fill.
fn held_before(fills: &[Fill], held_now: f64) -> f64 {
    size(held_now - fills.iter().map(|f| f.signed_qty).sum::<f64>())
}

/// `fills` are of one position side, oldest first.
fn trades_from_fills(fills: &[Fill], held_now: f64) -> Vec<Trade> {
    let mut held = held_before(fills, held_now);
    let mut current: Option<Trade> = None;
    let mut out = Vec::new();
    for f in fills {
        let reduces = held != 0.0 && (held > 0.0) != (f.signed_qty > 0.0);
        let closing = if reduces { f.signed_qty.abs().min(held.abs()) } else { 0.0 };
        let opening = size(f.signed_qty.abs() - closing);
        let share = closing / f.signed_qty.abs();
        let after = size(held + f.signed_qty);
        if closing > 0.0 {
            if let Some(t) = current.as_mut() {
                t.closed_qty += closing;
                t.closed_value += closing * f.price;
                t.pnl_usd += f.pnl_usd;
                t.fees_usd += f.fee_usd * share;
                t.closed_at = f.at;
            }
            if opening > 0.0 || after == 0.0 {
                out.extend(current.take());
            }
        }
        if opening > 0.0 {
            // A fill that turns a long into a short closes one trade and opens the next.
            if held == 0.0 || closing > 0.0 {
                current = Some(Trade {
                    first_fill: f.id,
                    long: f.signed_qty > 0.0,
                    opened_at: f.at,
                    ..Trade::default()
                });
            }
            if let Some(t) = current.as_mut() {
                t.entry_orders.extend(f.order_id);
                t.opened_qty += opening;
                t.opened_cost += opening * f.price;
                t.fees_usd += f.fee_usd * (1.0 - share);
            }
        }
        held = after;
    }
    out.extend(current.filter(|t| t.closed_qty > 0.0).map(|t| Trade { still_open: true, ..t }));
    out
}

/// The size held on each position side. Sides without a position are left out.
async fn held_sizes<A: BinanceApi>(api: &A, symbol: &str) -> Result<BTreeMap<String, f64>, String> {
    let rows = api
        .call("GET", "/fapi/v3/positionRisk", &[("symbol", symbol.to_owned())])
        .await
        .map_err(|e| e.to_string())?;
    let rows = rows.as_array().ok_or("the position could not be read")?;
    Ok(rows
        .iter()
        .map(|p| (text(p, "positionSide").to_owned(), size(parse_f64(p.get("positionAmt")))))
        .filter(|(_, amount)| *amount != 0.0)
        .collect())
}

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("")
}

/// `None` for a fill that cannot be read. `fee_unknown` is set for a fee in a coin without a price.
fn read_fill(row: &Value, bnb_usd: Option<f64>, fee_unknown: &mut bool) -> Option<Fill> {
    let qty = parse_f64(row.get("qty"));
    let price = parse_f64(row.get("price"));
    let signed_qty = match text(row, "side") {
        "BUY" => qty,
        "SELL" => -qty,
        _ => return None,
    };
    let commission = parse_f64(row.get("commission"));
    let fee_usd = match text(row, "commissionAsset") {
        "USDT" | "USDC" | "FDUSD" | "BUSD" => commission,
        "BNB" if bnb_usd.is_some() => commission * bnb_usd.unwrap_or_default(),
        _ => {
            *fee_unknown |= commission != 0.0;
            0.0
        }
    };
    (qty > 0.0 && price > 0.0).then_some(Fill {
        id: row.get("id")?.as_u64()?,
        order_id: row.get("orderId").and_then(Value::as_u64),
        position_side: text(row, "positionSide").to_owned(),
        signed_qty,
        price,
        pnl_usd: parse_f64(row.get("realizedPnl")),
        fee_usd,
        at: row.get("time")?.as_u64()?,
    })
}

type FillsBySide = BTreeMap<String, Vec<Fill>>;

fn by_side(fills: &BTreeMap<u64, Fill>) -> FillsBySide {
    let mut sides = FillsBySide::new();
    for f in fills.values() {
        sides.entry(f.position_side.clone()).or_default().push(f.clone());
    }
    for side in sides.values_mut() {
        side.sort_by_key(|f| (f.at, f.id));
    }
    sides
}

/// Reads back week by week until every position in view has its opening.
async fn read_fills<A: BinanceApi>(
    api: &A,
    symbol: &str,
    held: &BTreeMap<String, f64>,
    bnb_usd: Option<f64>,
    fee_unknown: &mut bool,
) -> Result<FillsBySide, String> {
    let now = api.now_ms();
    let mut fills = BTreeMap::new();
    for window in 0..MAX_WINDOWS {
        let mut params = vec![("symbol", symbol.to_owned()), ("limit", PAGE.to_string())];
        // Without times Binance answers for the last seven days, by its own clock.
        if window > 0 {
            let end = now - window * WINDOW_MS + OVERLAP_MS;
            params.push(("startTime", (end - WINDOW_MS + 1).to_string()));
            params.push(("endTime", end.to_string()));
        }
        let page = api.call("GET", "/fapi/v1/userTrades", &params).await.map_err(|e| e.to_string())?;
        let rows = page.as_array().ok_or("the fills could not be read")?;
        if rows.len() >= PAGE {
            return Err("too many fills in one week to add up".to_owned());
        }
        for row in rows {
            let fill = read_fill(row, bnb_usd, fee_unknown).ok_or("a fill could not be read")?;
            fills.insert(fill.id, fill);
        }
        let sides = by_side(&fills);
        let complete = sides
            .iter()
            .all(|(side, fills)| held_before(fills, held.get(side).copied().unwrap_or(0.0)) == 0.0);
        if complete {
            break;
        }
    }
    Ok(by_side(&fills))
}

/// Adds each funding payment to the trade that was open then. Binance does not say which side it was for, so a
/// payment that fits two trades is left out.
fn add_funding(trades: &mut [ExchangeClosedFill], rows: &Value) {
    for row in rows.as_array().into_iter().flatten() {
        let Some(at) = row.get("time").and_then(Value::as_u64) else { continue };
        let mut open_then =
            trades.iter_mut().filter(|t| t.opened_at.is_some_and(|o| o <= at) && (t.still_open || at <= t.closed_at));
        if let (Some(trade), None) = (open_then.next(), open_then.next()) {
            let usd = parse_f64(row.get("income"));
            trade.funding_usd += usd;
            trade.realized_pnl_usd += usd;
        }
    }
}

async fn symbol_trades<A: BinanceApi>(
    api: &A,
    symbol: &str,
    bnb_usd: Option<f64>,
    fee_unknown: &mut bool,
) -> Result<Vec<ExchangeClosedFill>, String> {
    let held = held_sizes(api, symbol).await?;
    let sides = read_fills(api, symbol, &held, bnb_usd, fee_unknown).await?;
    if held_sizes(api, symbol).await? != held {
        return Err("the position changed just now".to_owned());
    }
    let mut out: Vec<ExchangeClosedFill> = sides
        .iter()
        .flat_map(|(side, fills)| {
            trades_from_fills(fills, held.get(side).copied().unwrap_or(0.0))
                .into_iter()
                .map(move |t| to_closed_fill(symbol, side, &t))
        })
        .collect();
    if let Some(first) = out.iter().filter_map(|t| t.opened_at).min() {
        let params = [
            ("symbol", symbol.to_owned()),
            ("incomeType", "FUNDING_FEE".to_owned()),
            ("startTime", first.to_string()),
            ("limit", PAGE.to_string()),
        ];
        let rows = api.call("GET", "/fapi/v1/income", &params).await.map_err(|e| e.to_string())?;
        add_funding(&mut out, &rows);
    }
    Ok(out)
}

fn to_closed_fill(symbol: &str, side: &str, t: &Trade) -> ExchangeClosedFill {
    ExchangeClosedFill {
        // The opening fill never changes, so the trade keeps its id from the first partial close to the last.
        fill_id: format!("{symbol}-{side}-{}", t.first_fill),
        symbol: symbol.to_owned(),
        side: if t.long { "long" } else { "short" }.to_owned(),
        quantity: size(t.closed_qty),
        entry_price: Some(t.opened_cost / t.opened_qty),
        exit_price: Some(t.closed_value / t.closed_qty),
        realized_pnl_usd: t.pnl_usd - t.fees_usd,
        fees_usd: t.fees_usd,
        funding_usd: 0.0,
        leverage: None,
        opened_at: Some(t.opened_at),
        closed_at: t.closed_at,
        still_open: t.still_open,
        entry_order_ids: t.entry_orders.iter().map(u64::to_string).collect(),
    }
}

/// The trades on every coin that realized a profit or loss in the last seven days, and what could not be read.
pub(super) async fn closed_trades<A: BinanceApi>(
    api: &A,
    bnb_usd: Option<f64>,
) -> Result<(Vec<ExchangeClosedFill>, Vec<String>), String> {
    let params = [("incomeType", "REALIZED_PNL".to_owned()), ("limit", PAGE.to_string())];
    let income = api.call("GET", "/fapi/v1/income", &params).await.map_err(|e| e.to_string())?;
    let symbols: BTreeSet<String> = income
        .as_array()
        .into_iter()
        .flatten()
        .map(|row| text(row, "symbol").to_uppercase())
        .filter(|s| !s.is_empty())
        .collect();
    let mut trades = Vec::new();
    let mut notes = Vec::new();
    let mut fee_unknown = false;
    for symbol in symbols {
        match symbol_trades(api, &symbol, bnb_usd, &mut fee_unknown).await {
            Ok(found) => trades.extend(found),
            Err(why) => notes.push(format!("{symbol}: closed trades were not logged, {why}. Sync again to retry.")),
        }
    }
    if fee_unknown {
        notes.push("Some Binance fees were paid in a coin without a known price. They are not in the results.".to_owned());
    }
    Ok((trades, notes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exchange::binance_orders::BinanceFailure;
    use serde_json::json;
    use tokio::sync::Mutex;

    const NOW: u64 = 1_798_000_000_000;

    /// Answers from a list of fills by time, the way Binance does.
    struct Desk {
        lock: Mutex<()>,
        fills: Vec<Value>,
        funding: Value,
        /// One answer per read; the last one repeats.
        positions: std::sync::Mutex<Vec<Value>>,
    }

    fn desk(fills: Vec<Value>, amounts: &[&str]) -> Desk {
        let positions =
            amounts.iter().map(|a| json!([{ "positionSide": "BOTH", "positionAmt": a }])).collect();
        Desk { lock: Mutex::new(()), fills, funding: json!([]), positions: std::sync::Mutex::new(positions) }
    }

    impl BinanceApi for Desk {
        async fn call(&self, _: &str, path: &str, params: &[(&str, String)]) -> Result<Value, BinanceFailure> {
            let get = |key: &str| params.iter().find(|(k, _)| *k == key).map(|(_, v)| v.clone());
            Ok(match path {
                "/fapi/v1/income" if get("incomeType").unwrap() == "FUNDING_FEE" => self.funding.clone(),
                "/fapi/v1/income" => json!([{ "symbol": "SOLUSDT" }, { "symbol": "SOLUSDT" }]),
                "/fapi/v3/positionRisk" => {
                    let mut all = self.positions.lock().unwrap();
                    if all.len() > 1 { all.remove(0) } else { all[0].clone() }
                }
                "/fapi/v1/userTrades" => {
                    let time = |key: &str| get(key).map(|v| v.parse::<u64>().unwrap());
                    let (from, to) = (time("startTime").unwrap_or(NOW - WINDOW_MS), time("endTime").unwrap_or(NOW));
                    assert!(to - from <= WINDOW_MS, "Binance refuses a longer period");
                    let seen = |f: &&Value| (from..=to).contains(&f["time"].as_u64().unwrap());
                    Value::Array(self.fills.iter().filter(seen).cloned().collect())
                }
                other => panic!("unexpected call to {other}"),
            })
        }
        fn entry_lock(&self) -> &Mutex<()> {
            &self.lock
        }
        fn now_ms(&self) -> u64 {
            NOW
        }
    }

    fn fill(id: u64, side: &str, qty: &str, price: &str, pnl: &str, ago_ms: u64) -> Value {
        json!({ "id": id, "orderId": 100 + id, "side": side, "positionSide": "BOTH", "qty": qty, "price": price, "realizedPnl": pnl,
            "commission": "0.5", "commissionAsset": "USDT", "time": NOW - ago_ms })
    }

    fn near(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-6
    }

    #[tokio::test]
    async fn a_target_and_then_a_stop_are_one_trade_with_its_costs() {
        let mut api = desk(
            vec![
                fill(1, "BUY", "2", "100", "0", 9_000),
                fill(2, "SELL", "1", "110", "10", 6_000),
                fill(3, "SELL", "1", "96", "-4", 3_000),
            ],
            &["0"],
        );
        api.funding = json!([{ "time": NOW - 5_000, "income": "-0.25" }, { "time": NOW - 1_000, "income": "-9" }]);
        let (trades, notes) = closed_trades(&api, None).await.unwrap();
        assert_eq!((trades.len(), notes.len()), (1, 0));
        let t = &trades[0];
        assert_eq!((t.fill_id.as_str(), t.side.as_str(), t.still_open), ("SOLUSDT-BOTH-1", "long", false));
        assert!(near(t.realized_pnl_usd, 10.0 - 4.0 - 1.5 - 0.25), "{}", t.realized_pnl_usd);
        assert_eq!((t.entry_price, t.exit_price, t.quantity), (Some(100.0), Some(103.0), 2.0));
        assert_eq!((t.opened_at, t.closed_at), (Some(NOW - 9_000), NOW - 3_000));
    }

    #[tokio::test]
    async fn a_partial_close_keeps_its_id_when_the_rest_closes() {
        let first = vec![fill(1, "SELL", "0.3", "100", "0", 9_000), fill(2, "BUY", "0.1", "90", "1", 6_000)];
        let (open, _) = closed_trades(&desk(first.clone(), &["-0.2"]), None).await.unwrap();
        assert_eq!((open[0].side.as_str(), open[0].still_open, open[0].quantity), ("short", true, 0.1));

        let all = [first, vec![fill(3, "BUY", "0.2", "95", "1", 3_000)]].concat();
        let (done, _) = closed_trades(&desk(all, &["0"]), None).await.unwrap();
        assert_eq!((done.len(), done[0].still_open), (1, false));
        assert_eq!(done[0].fill_id, open[0].fill_id);
    }

    #[tokio::test]
    async fn a_fill_that_flips_the_side_ends_one_trade_and_starts_the_next() {
        let api = desk(
            vec![
                fill(1, "BUY", "1", "100", "0", 9_000),
                fill(2, "SELL", "3", "110", "10", 6_000),
                fill(3, "BUY", "2", "105", "10", 3_000),
            ],
            &["0"],
        );
        let (trades, _) = closed_trades(&api, None).await.unwrap();
        assert_eq!(trades.iter().map(|t| t.side.as_str()).collect::<Vec<_>>(), ["long", "short"]);
        assert!(near(trades.iter().map(|t| t.fees_usd).sum(), 1.5), "each fee is counted once");
        assert_eq!(trades[1].quantity, 2.0);
        assert_eq!((&trades[0].entry_order_ids, &trades[1].entry_order_ids), (&vec!["101".to_owned()], &vec!["102".to_owned()]));
    }

    #[tokio::test]
    async fn an_opening_weeks_ago_is_found_and_a_missing_one_is_not_guessed() {
        let old = fill(1, "BUY", "1", "100", "0", 20 * DAY_MS);
        let close = fill(2, "SELL", "1", "110", "10", 3_000);
        let (found, _) = closed_trades(&desk(vec![old, close.clone()], &["0"]), None).await.unwrap();
        assert_eq!(found[0].opened_at, Some(NOW - 20 * DAY_MS));
        let (missing, _) = closed_trades(&desk(vec![close], &["0"]), None).await.unwrap();
        assert!(missing.is_empty());
    }

    #[tokio::test]
    async fn a_position_that_moves_during_the_read_is_left_for_the_next_sync() {
        let api = desk(vec![fill(1, "BUY", "2", "100", "0", 9_000), fill(2, "SELL", "1", "110", "10", 10)], &["2", "1"]);
        let (trades, notes) = closed_trades(&api, None).await.unwrap();
        assert!(trades.is_empty());
        assert!(notes[0].contains("Sync again"));
    }

    #[tokio::test]
    async fn fees_in_bnb_count_in_dollars_or_are_reported() {
        let mut fills = vec![fill(1, "BUY", "1", "100", "0", 9_000), fill(2, "SELL", "1", "110", "10", 3_000)];
        for f in &mut fills {
            f["commissionAsset"] = json!("BNB");
            f["commission"] = json!("0.001");
        }
        let (priced, notes) = closed_trades(&desk(fills.clone(), &["0"]), Some(600.0)).await.unwrap();
        assert!(near(priced[0].fees_usd, 1.2) && notes.is_empty());
        let (unpriced, notes) = closed_trades(&desk(fills, &["0"]), None).await.unwrap();
        assert!(near(unpriced[0].fees_usd, 0.0) && notes[0].contains("fees"));
    }
}
