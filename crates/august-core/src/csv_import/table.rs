//! CSV text to rows of cells.

use super::types::CsvImportError;

pub const CSV_MAX_BYTES: usize = 5 * 1024 * 1024;
pub const CSV_MAX_ROWS: usize = 5_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableRow {
    pub cells: Vec<String>,
    pub line: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedTable {
    pub headers: Vec<String>,
    pub rows: Vec<TableRow>,
    pub errors: Vec<CsvImportError>,
}

struct CsvBuilder {
    cells: Vec<String>,
    field: String,
    all: Vec<TableRow>,
    line: usize,
    row_start: usize,
    quote_closed: bool,
}

impl CsvBuilder {
    fn new() -> Self {
        Self {
            cells: Vec::new(),
            field: String::new(),
            all: Vec::new(),
            line: 1,
            row_start: 1,
            quote_closed: false,
        }
    }

    fn commit_row(&mut self) {
        self.cells.push(std::mem::take(&mut self.field));
        if self.cells.iter().any(|cell| !cell.trim().is_empty()) {
            self.all.push(TableRow {
                cells: std::mem::take(&mut self.cells),
                line: self.row_start,
            });
        } else {
            self.cells.clear();
        }
        self.quote_closed = false;
        self.row_start = self.line;
    }
}

/// Splits CSV text into rows. Handles quoted commas, escaped `""`, a byte-order mark and both line
/// endings.
pub fn parse_csv_table(text: &str) -> ParsedTable {
    let mut errors: Vec<CsvImportError> = Vec::new();
    let source = text.strip_prefix('\u{feff}').unwrap_or(text);
    if source.encode_utf16().count() > CSV_MAX_BYTES {
        return ParsedTable {
            headers: Vec::new(),
            rows: Vec::new(),
            errors: vec![CsvImportError {
                line: 1,
                reason: format!("CSV is larger than {} bytes", CSV_MAX_BYTES),
            }],
        };
    }
    let chars: Vec<char> = source.chars().collect();
    let mut builder = CsvBuilder::new();
    let mut in_quotes = false;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if in_quotes {
            if ch == '"' {
                if chars.get(i + 1) == Some(&'"') {
                    builder.field.push('"');
                    i += 2;
                    continue;
                }
                in_quotes = false;
                builder.quote_closed = true;
                i += 1;
                continue;
            }
            builder.field.push(ch);
            if ch == '\n' {
                builder.line += 1;
            }
            i += 1;
            continue;
        }
        if ch == '"' && builder.field.is_empty() && !builder.quote_closed {
            in_quotes = true;
            i += 1;
            continue;
        }
        if ch == ',' {
            builder.cells.push(std::mem::take(&mut builder.field));
            builder.quote_closed = false;
            i += 1;
            continue;
        }
        if ch == '\r' || ch == '\n' {
            if ch == '\r' && chars.get(i + 1) == Some(&'\n') {
                i += 1;
            }
            builder.line += 1;
            builder.commit_row();
            i += 1;
            continue;
        }
        builder.field.push(ch);
        i += 1;
    }
    if in_quotes {
        errors.push(CsvImportError {
            line: builder.row_start,
            reason: "unterminated quoted field".to_string(),
        });
    }
    if !builder.field.is_empty() || !builder.cells.is_empty() {
        builder.commit_row();
    }
    if builder.all.is_empty() {
        return ParsedTable {
            headers: Vec::new(),
            rows: Vec::new(),
            errors: vec![CsvImportError {
                line: 1,
                reason: "CSV is empty".to_string(),
            }],
        };
    }
    let headers: Vec<String> = builder.all[0].cells.iter().map(|c| as_header(c)).collect();
    let mut data: Vec<TableRow> = builder.all.split_off(1);
    if data.len() > CSV_MAX_ROWS {
        errors.push(CsvImportError {
            line: data[CSV_MAX_ROWS].line,
            reason: format!("CSV has more than {} data rows", CSV_MAX_ROWS),
        });
    }
    data.truncate(CSV_MAX_ROWS);
    ParsedTable {
        headers,
        rows: data,
        errors,
    }
}

fn as_header(value: &str) -> String {
    value
        .strip_prefix('\u{feff}')
        .unwrap_or(value)
        .trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
