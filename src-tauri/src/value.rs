//! Result columns and cells as the frontend sees them. Statements run over the text protocol,
//! so the server has already formatted every value; a cell is that text (or NULL). Only binary
//! columns are rewritten (hex), because their bytes are not text.

use mysql_async::consts::{ColumnFlags, ColumnType};
use mysql_async::{Column, Value};
use serde::Serialize;
use std::fmt::Write;

/// `ColumnCategory` in `src/api/types.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Category {
    Number,
    Text,
    Datetime,
    Binary,
    Json,
    Other,
}

/// `ResultColumn` in `src/api/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultColumn {
    /// column label (the alias if there is one)
    pub name: String,
    /// server type, upper case: "BIGINT UNSIGNED", "VARCHAR", "LONGBLOB", …
    pub type_name: String,
    pub category: Category,
    /// the table the column comes from, when the server reports one
    pub table: Option<String>,
}

/// How the bytes of a cell become text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Render {
    /// the server's text, as is
    Text,
    /// `0x` + upper-case hex
    Hex,
    /// BIT(n): the bits as an unsigned decimal number
    Bit,
}

/// Bytes of a binary value shown in a result grid; the rest is summarised as `…(+N bytes)`.
pub const GRID_BINARY_LIMIT: usize = 4096;

/// The character set number the server reports for binary strings.
const BINARY_CHARSET: u16 = 63;

pub fn describe(col: &Column) -> (ResultColumn, Render) {
    let (type_name, category, render) = classify(col.column_type(), col.flags(), col.character_set(), col.column_length());
    let table = col.org_table_str();
    let column = ResultColumn {
        name: col.name_str().into_owned(),
        type_name,
        category,
        table: (!table.is_empty()).then(|| table.into_owned()),
    };
    (column, render)
}

/// Type name, category and rendering from what a column definition packet carries.
pub fn classify(column_type: ColumnType, flags: ColumnFlags, charset: u16, length: u32) -> (String, Category, Render) {
    use ColumnType::*;
    let binary = charset == BINARY_CHARSET;
    let unsigned = |name: &str| if flags.contains(ColumnFlags::UNSIGNED_FLAG) { format!("{name} UNSIGNED") } else { name.to_string() };
    let number = |name: &str| (unsigned(name), Category::Number, Render::Text);
    let datetime = |name: &str| (name.to_string(), Category::Datetime, Render::Text);
    let string = |text_name: &str, binary_name: &str| {
        if binary { (binary_name.to_string(), Category::Binary, Render::Hex) } else { (text_name.to_string(), Category::Text, Render::Text) }
    };
    match column_type {
        MYSQL_TYPE_TINY => number("TINYINT"),
        MYSQL_TYPE_SHORT => number("SMALLINT"),
        MYSQL_TYPE_INT24 => number("MEDIUMINT"),
        MYSQL_TYPE_LONG => number("INT"),
        MYSQL_TYPE_LONGLONG => number("BIGINT"),
        MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL => number("DECIMAL"),
        MYSQL_TYPE_FLOAT => number("FLOAT"),
        MYSQL_TYPE_DOUBLE => number("DOUBLE"),
        MYSQL_TYPE_BIT => ("BIT".to_string(), Category::Number, Render::Bit),
        MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE => datetime("DATE"),
        MYSQL_TYPE_DATETIME | MYSQL_TYPE_DATETIME2 => datetime("DATETIME"),
        MYSQL_TYPE_TIMESTAMP | MYSQL_TYPE_TIMESTAMP2 => datetime("TIMESTAMP"),
        MYSQL_TYPE_TIME | MYSQL_TYPE_TIME2 => datetime("TIME"),
        MYSQL_TYPE_YEAR => datetime("YEAR"),
        // MySQL's JSON type. (MariaDB's JSON is LONGTEXT on the wire and arrives as such.)
        MYSQL_TYPE_JSON => ("JSON".to_string(), Category::Json, Render::Text),
        MYSQL_TYPE_ENUM => ("ENUM".to_string(), Category::Text, Render::Text),
        MYSQL_TYPE_SET => ("SET".to_string(), Category::Text, Render::Text),
        MYSQL_TYPE_VARCHAR | MYSQL_TYPE_VAR_STRING => string("VARCHAR", "VARBINARY"),
        MYSQL_TYPE_STRING => {
            if flags.contains(ColumnFlags::ENUM_FLAG) {
                ("ENUM".to_string(), Category::Text, Render::Text)
            } else if flags.contains(ColumnFlags::SET_FLAG) {
                ("SET".to_string(), Category::Text, Render::Text)
            } else {
                string("CHAR", "BINARY")
            }
        }
        MYSQL_TYPE_TINY_BLOB | MYSQL_TYPE_MEDIUM_BLOB | MYSQL_TYPE_LONG_BLOB | MYSQL_TYPE_BLOB => {
            // Results report every blob/text as MYSQL_TYPE_BLOB; the size class shows in the maximum
            // length (bytes, so up to 4 per character for text).
            let size = match column_type {
                MYSQL_TYPE_TINY_BLOB => "TINY",
                MYSQL_TYPE_MEDIUM_BLOB => "MEDIUM",
                MYSQL_TYPE_LONG_BLOB => "LONG",
                _ if length <= 255 * 4 => "TINY",
                _ if length <= 65_535 * 4 => "",
                _ if length <= 16_777_215 * 4 => "MEDIUM",
                _ => "LONG",
            };
            string(&format!("{size}TEXT"), &format!("{size}BLOB"))
        }
        MYSQL_TYPE_GEOMETRY => ("GEOMETRY".to_string(), Category::Binary, Render::Hex),
        MYSQL_TYPE_VECTOR => ("VECTOR".to_string(), Category::Binary, Render::Hex),
        MYSQL_TYPE_NULL => ("NULL".to_string(), Category::Other, Render::Text),
        MYSQL_TYPE_TYPED_ARRAY | MYSQL_TYPE_UNKNOWN => ("UNKNOWN".to_string(), Category::Other, if binary { Render::Hex } else { Render::Text }),
    }
}

/// One cell. `binary_limit` caps how many bytes of a binary value are written out
/// (`None` = everything, for exports).
pub fn cell(value: Value, render: Render, binary_limit: Option<usize>) -> Option<String> {
    match value {
        Value::NULL => None,
        Value::Bytes(bytes) => Some(match render {
            Render::Text => text(bytes),
            Render::Hex => hex(&bytes, binary_limit),
            Render::Bit => bit(&bytes, binary_limit),
        }),
        // The text protocol only produces NULL and bytes; these are here for completeness.
        Value::Int(n) => Some(n.to_string()),
        Value::UInt(n) => Some(n.to_string()),
        Value::Float(n) => Some(n.to_string()),
        Value::Double(n) => Some(n.to_string()),
        other => Some(other.as_sql(true).trim_matches('\'').to_string()),
    }
}

/// Text as UTF-8; bytes that are not valid UTF-8 become U+FFFD instead of failing the row.
fn text(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

fn hex(bytes: &[u8], limit: Option<usize>) -> String {
    let shown = limit.map_or(bytes.len(), |l| l.min(bytes.len()));
    let mut out = String::with_capacity(2 + shown * 2 + 24);
    out.push_str("0x");
    for b in &bytes[..shown] {
        let _ = write!(out, "{b:02X}");
    }
    if shown < bytes.len() {
        let _ = write!(out, "…(+{} bytes)", bytes.len() - shown);
    }
    out
}

/// BIT values arrive as big-endian bytes.
fn bit(bytes: &[u8], limit: Option<usize>) -> String {
    if bytes.len() > 8 {
        return hex(bytes, limit);
    }
    bytes.iter().fold(0u64, |acc, b| (acc << 8) | u64::from(*b)).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    const UTF8MB4: u16 = 45;

    fn bytes(s: &[u8]) -> Value {
        Value::Bytes(s.to_vec())
    }

    #[test]
    fn null_empty_and_the_word_null_stay_distinct() {
        assert_eq!(cell(Value::NULL, Render::Text, None), None);
        assert_eq!(cell(bytes(b""), Render::Text, None).as_deref(), Some(""));
        assert_eq!(cell(bytes(b"NULL"), Render::Text, None).as_deref(), Some("NULL"));
        assert_eq!(cell(Value::NULL, Render::Hex, None), None);
        assert_eq!(cell(bytes(b""), Render::Hex, None).as_deref(), Some("0x"));
    }

    #[test]
    fn numbers_are_passed_through_untouched() {
        for s in ["18446744073709551615", "-9223372036854775808", "12345678901234567890123456789012345.123456789012345678901234567890", "1.5e300", "0000-00-00"] {
            assert_eq!(cell(bytes(s.as_bytes()), Render::Text, Some(GRID_BINARY_LIMIT)).as_deref(), Some(s));
        }
    }

    #[test]
    fn binary_is_upper_case_hex() {
        assert_eq!(cell(bytes(&[0x00, 0xff, 0x10]), Render::Hex, Some(GRID_BINARY_LIMIT)).as_deref(), Some("0x00FF10"));
        assert_eq!(cell(bytes(&[0xde, 0xad, 0xbe, 0xef]), Render::Hex, None).as_deref(), Some("0xDEADBEEF"));
    }

    #[test]
    fn long_binary_is_cut_with_a_byte_count() {
        let data = vec![0xABu8; GRID_BINARY_LIMIT + 7904];
        let shown = cell(Value::Bytes(data.clone()), Render::Hex, Some(GRID_BINARY_LIMIT)).unwrap();
        assert_eq!(shown.len(), 2 + GRID_BINARY_LIMIT * 2 + "…(+7904 bytes)".len());
        assert!(shown.starts_with("0xABAB") && shown.ends_with("AB…(+7904 bytes)"), "{}", &shown[shown.len() - 30..]);
        // exactly at the limit: nothing is cut
        let exact = cell(Value::Bytes(vec![1u8; GRID_BINARY_LIMIT]), Render::Hex, Some(GRID_BINARY_LIMIT)).unwrap();
        assert_eq!(exact.len(), 2 + GRID_BINARY_LIMIT * 2);
        // exports write everything
        assert_eq!(cell(Value::Bytes(data), Render::Hex, None).unwrap().len(), 2 + (GRID_BINARY_LIMIT + 7904) * 2);
    }

    #[test]
    fn broken_utf8_is_replaced_not_fatal() {
        assert_eq!(cell(bytes(&[b'a', 0xC3, 0x28, b'b']), Render::Text, None).as_deref(), Some("a\u{FFFD}(b"));
        assert_eq!(cell(bytes("한글 ✓".as_bytes()), Render::Text, None).as_deref(), Some("한글 ✓"));
    }

    #[test]
    fn bit_values_are_decimal() {
        assert_eq!(cell(bytes(&[0b1010_0101]), Render::Bit, None).as_deref(), Some("165"));
        assert_eq!(cell(bytes(&[0]), Render::Bit, None).as_deref(), Some("0"));
        assert_eq!(cell(bytes(&[0x01, 0x00]), Render::Bit, None).as_deref(), Some("256"));
        assert_eq!(cell(bytes(&[0xFF; 8]), Render::Bit, None).as_deref(), Some("18446744073709551615"));
    }

    #[test]
    fn classifies_column_types() {
        use ColumnType::*;
        let none = ColumnFlags::empty();
        let c = |t, f, cs, len| {
            let (name, cat, _) = classify(t, f, cs, len);
            (name, cat)
        };
        assert_eq!(c(MYSQL_TYPE_LONGLONG, ColumnFlags::UNSIGNED_FLAG, BINARY_CHARSET, 20), ("BIGINT UNSIGNED".into(), Category::Number));
        assert_eq!(c(MYSQL_TYPE_LONG, none, BINARY_CHARSET, 11), ("INT".into(), Category::Number));
        assert_eq!(c(MYSQL_TYPE_NEWDECIMAL, none, BINARY_CHARSET, 67), ("DECIMAL".into(), Category::Number));
        assert_eq!(c(MYSQL_TYPE_DATETIME, ColumnFlags::BINARY_FLAG, BINARY_CHARSET, 26), ("DATETIME".into(), Category::Datetime));
        assert_eq!(c(MYSQL_TYPE_YEAR, none, BINARY_CHARSET, 4), ("YEAR".into(), Category::Datetime));
        assert_eq!(c(MYSQL_TYPE_VAR_STRING, none, UTF8MB4, 200), ("VARCHAR".into(), Category::Text));
        assert_eq!(c(MYSQL_TYPE_VAR_STRING, ColumnFlags::BINARY_FLAG, BINARY_CHARSET, 16), ("VARBINARY".into(), Category::Binary));
        assert_eq!(c(MYSQL_TYPE_STRING, none, UTF8MB4, 40), ("CHAR".into(), Category::Text));
        assert_eq!(c(MYSQL_TYPE_STRING, none, BINARY_CHARSET, 16), ("BINARY".into(), Category::Binary));
        assert_eq!(c(MYSQL_TYPE_STRING, ColumnFlags::ENUM_FLAG, UTF8MB4, 4), ("ENUM".into(), Category::Text));
        assert_eq!(c(MYSQL_TYPE_STRING, ColumnFlags::SET_FLAG, UTF8MB4, 20), ("SET".into(), Category::Text));
        assert_eq!(c(MYSQL_TYPE_BLOB, none, UTF8MB4, 1020), ("TINYTEXT".into(), Category::Text));
        assert_eq!(c(MYSQL_TYPE_BLOB, none, UTF8MB4, 262_140), ("TEXT".into(), Category::Text));
        assert_eq!(c(MYSQL_TYPE_BLOB, none, UTF8MB4, 67_108_860), ("MEDIUMTEXT".into(), Category::Text));
        assert_eq!(c(MYSQL_TYPE_BLOB, none, UTF8MB4, u32::MAX), ("LONGTEXT".into(), Category::Text));
        assert_eq!(c(MYSQL_TYPE_BLOB, ColumnFlags::BINARY_FLAG, BINARY_CHARSET, 255), ("TINYBLOB".into(), Category::Binary));
        assert_eq!(c(MYSQL_TYPE_BLOB, ColumnFlags::BINARY_FLAG, BINARY_CHARSET, 65_535), ("BLOB".into(), Category::Binary));
        assert_eq!(c(MYSQL_TYPE_BLOB, ColumnFlags::BINARY_FLAG, BINARY_CHARSET, 16_777_215), ("MEDIUMBLOB".into(), Category::Binary));
        assert_eq!(c(MYSQL_TYPE_BLOB, ColumnFlags::BINARY_FLAG, BINARY_CHARSET, u32::MAX), ("LONGBLOB".into(), Category::Binary));
        // MySQL reports JSON with the binary character set; it is still text
        assert_eq!(classify(MYSQL_TYPE_JSON, ColumnFlags::BINARY_FLAG, BINARY_CHARSET, u32::MAX), ("JSON".into(), Category::Json, Render::Text));
        assert_eq!(classify(MYSQL_TYPE_BIT, ColumnFlags::UNSIGNED_FLAG, BINARY_CHARSET, 8), ("BIT".into(), Category::Number, Render::Bit));
        assert_eq!(c(MYSQL_TYPE_GEOMETRY, none, BINARY_CHARSET, u32::MAX), ("GEOMETRY".into(), Category::Binary));
        assert_eq!(c(MYSQL_TYPE_NULL, none, BINARY_CHARSET, 0), ("NULL".into(), Category::Other));
    }

    #[test]
    fn category_serializes_lower_case() {
        let col = ResultColumn { name: "n".into(), type_name: "INT".into(), category: Category::Datetime, table: None };
        assert_eq!(serde_json::to_value(&col).unwrap(), serde_json::json!({ "name": "n", "typeName": "INT", "category": "datetime", "table": null }));
    }
}
