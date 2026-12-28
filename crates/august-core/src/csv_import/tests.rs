use serde_json::Value;

use super::parse_exchange_fills_csv;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../tests/fixtures/paper_csv.json"))
        .expect("paper_csv fixture is valid JSON")
}

fn json_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => match (x.as_f64(), y.as_f64()) {
            (Some(x), Some(y)) => x == y || (x.is_nan() && y.is_nan()),
            _ => false,
        },
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(x, y)| json_eq(x, y))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).map(|w| json_eq(v, w)).unwrap_or(false))
        }
        _ => a == b,
    }
}

#[test]
fn exchange_fill_fixture_cases() {
    let fx = fixture();
    let cases = fx["cases"].as_array().expect("cases array");
    let mut checked = 0;
    for c in cases {
        let name = c["name"].as_str().unwrap();
        if !name.starts_with("csv-") {
            continue;
        }
        let input = c["input"].as_str().unwrap();
        let result = parse_exchange_fills_csv(input, &[]);
        let got = serde_json::to_value(&result).unwrap();
        assert!(
            json_eq(&got, &c["expected"]),
            "{name}: CSV import mismatch\n got: {got}\n expected: {}",
            c["expected"]
        );
        checked += 1;
    }
    assert_eq!(checked, 4, "all four CSV fixture cases ran");
}

#[test]
fn duplicate_rows_collapse_within_one_file() {
    // The same fill twice in one export is one trade; a re-import is zero.
    let csv = "symbol,side,pnl,price,time\nBTCUSDT,BUY,10,100,2024-01-01 00:00:00\nBTCUSDT,BUY,10,100,2024-01-01 00:00:00";
    let first = parse_exchange_fills_csv(csv, &[]);
    assert_eq!(first.rows.len(), 1);
    assert_eq!(first.duplicate_count, 1);
    let again = parse_exchange_fills_csv(csv, &first.rows);
    assert_eq!(again.rows.len(), 0);
    assert_eq!(again.duplicate_count, 2);
}

#[test]
fn row_errors_sort_by_line() {
    // Row 3 has a bad direction, row 2 a bad timestamp: sorted by line.
    let csv = "symbol,side,pnl,price,time\nBTCUSDT,BUY,1,100,not-a-time\nETHUSDT,MAYBE,1,100,2024-01-01 00:00:00";
    let result = parse_exchange_fills_csv(csv, &[]);
    assert_eq!(result.rows.len(), 0);
    let lines: Vec<usize> = result.errors.iter().map(|e| e.line).collect();
    assert_eq!(lines, vec![2, 3]);
    assert_eq!(result.errors[0].reason, "unrecognized timestamp \"not-a-time\"");
    assert_eq!(result.errors[1].reason, "unrecognized direction \"MAYBE\"");
}
