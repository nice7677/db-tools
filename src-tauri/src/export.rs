//! CSV export: the result is streamed row by row from the server into the file, so its size
//! is not limited by memory.
//!
//! Format: RFC 4180 — comma separated, CRLF line ends, fields quoted when they contain a
//! comma, a quote or a line break, quotes doubled; UTF-8 without BOM; a header line.
//! NULL is an empty field, and an empty string is written as `""` so the two stay apart.
//! Binary values are written in full as `0x…` hex.

use crate::exec::{Failure, Running, Target, with_connection};
use crate::error::DbResult;
use crate::value::{self, Render};
use mysql_async::Conn;
use mysql_async::prelude::Queryable;
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;

/// Appends one CSV field (without separator).
pub fn push_field(line: &mut String, field: Option<&str>) {
    match field {
        None => {}
        Some("") => line.push_str("\"\""),
        Some(s) if s.contains([',', '"', '\n', '\r']) => {
            line.push('"');
            for c in s.chars() {
                if c == '"' {
                    line.push('"');
                }
                line.push(c);
            }
            line.push('"');
        }
        Some(s) => line.push_str(s),
    }
}

/// Appends one CSV record, including its line end.
pub fn push_record<'a>(line: &mut String, fields: impl IntoIterator<Item = Option<&'a str>>) {
    for (i, field) in fields.into_iter().enumerate() {
        if i > 0 {
            line.push(',');
        }
        push_field(line, field);
    }
    line.push_str("\r\n");
}

/// The file being written: `<target>.part` next to the target, renamed over it at the end, so
/// a failed or cancelled export neither leaves half a file nor damages an existing one.
fn part_path(path: &Path) -> PathBuf {
    let mut p = path.as_os_str().to_owned();
    p.push(".part");
    PathBuf::from(p)
}

/// Runs `sql` (already checked to be one read-only statement) on a pooled connection and
/// writes the whole result to `path`. Returns the number of data rows written.
pub async fn export_csv(running: &Running, schema: Option<&str>, sql: &str, path: &Path) -> DbResult<u64> {
    let part = part_path(path);
    let written = with_connection(running, Target::Pool, schema, false, async |conn: &mut Conn| write_rows(running, conn, sql, &part).await).await;
    match written {
        Ok(rows) => match tokio::fs::rename(&part, path).await {
            Ok(()) => Ok(rows),
            Err(e) => {
                let _ = tokio::fs::remove_file(&part).await;
                Err(e.into())
            }
        },
        Err(e) => {
            let _ = tokio::fs::remove_file(&part).await;
            Err(e)
        }
    }
}

async fn write_rows(running: &Running, conn: &mut Conn, sql: &str, part: &Path) -> Result<(u64, bool), Failure> {
    let mut out = tokio::io::BufWriter::with_capacity(256 * 1024, tokio::fs::File::create(part).await?);
    let connection_id = conn.id();
    let mut result = conn.query_iter(sql).await?;
    let columns: Vec<(value::ResultColumn, Render)> = result.columns_ref().iter().map(value::describe).collect();

    let mut line = String::new();
    push_record(&mut line, columns.iter().map(|(c, _)| Some(c.name.as_str())));
    let mut rows = 0u64;
    let mut cells: Vec<Option<String>> = Vec::with_capacity(columns.len());
    loop {
        if let Err(e) = out.write_all(line.as_bytes()).await {
            // The disk failed, not the query. The rest of the result is still coming, so the
            // statement is stopped on the server and this connection is not reused.
            let _ = running.owner().kill_query(connection_id).await;
            return Err(Failure::Unusable(e.into()));
        }
        let Some(row) = result.next().await? else { break };
        cells.clear();
        cells.extend(row.unwrap().into_iter().zip(&columns).map(|(v, (_, render))| value::cell(v, *render, None)));
        line.clear();
        push_record(&mut line, cells.iter().map(Option::as_deref));
        rows += 1;
    }
    // further result sets (a statement that is not a plain SELECT) are not part of the export
    result.drop_result().await?;
    out.flush().await?;
    out.into_inner().sync_all().await?;
    Ok((rows, true))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(fields: &[Option<&str>]) -> String {
        let mut s = String::new();
        push_record(&mut s, fields.iter().copied());
        s
    }

    #[test]
    fn csv_escapes_quotes_commas_newlines() {
        assert_eq!(record(&[Some("plain"), Some("a,b"), Some("say \"hi\""), Some("line1\nline2"), Some("cr\rlf")]), "plain,\"a,b\",\"say \"\"hi\"\"\",\"line1\nline2\",\"cr\rlf\"\r\n");
        // the memo text of shop.orders
        assert_eq!(record(&[Some("배송 메모 2\n두 번째 줄, \"따옴표\", comma")]), "\"배송 메모 2\n두 번째 줄, \"\"따옴표\"\", comma\"\r\n");
        // spaces, tabs and semicolons need no quotes
        assert_eq!(record(&[Some(" padded "), Some("tab\there"), Some("a;b")]), " padded ,tab\there,a;b\r\n");
    }

    #[test]
    fn null_is_empty_and_empty_string_is_quoted() {
        assert_eq!(record(&[None, Some(""), Some("NULL"), None]), ",\"\",NULL,\r\n");
        assert_eq!(record(&[None]), "\r\n");
        assert_eq!(record(&[]), "\r\n");
    }

    #[test]
    fn part_file_sits_next_to_the_target() {
        assert_eq!(part_path(Path::new("/tmp/out.csv")), PathBuf::from("/tmp/out.csv.part"));
    }
}
