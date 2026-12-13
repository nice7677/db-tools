//! A-4: CSV export, against the throwaway test containers (see `common`).

mod common;

use common::{Harness, rows, servers};
use db_tools_lib::error::ErrorCode;
use std::path::Path;
use std::time::{Duration, Instant};

/// A small RFC 4180 reader: records of fields; `None` = unquoted empty field (NULL).
fn parse_csv(text: &str) -> Vec<Vec<Option<String>>> {
    let mut records = Vec::new();
    let mut record = Vec::new();
    let mut chars = text.chars().peekable();
    loop {
        // one field
        let mut field = String::new();
        let mut quoted = false;
        if chars.peek() == Some(&'"') {
            quoted = true;
            chars.next();
            loop {
                match chars.next().expect("unterminated quoted field") {
                    '"' if chars.peek() == Some(&'"') => {
                        chars.next();
                        field.push('"');
                    }
                    '"' => break,
                    c => field.push(c),
                }
            }
        } else {
            while let Some(c) = chars.peek() {
                if *c == ',' || *c == '\r' {
                    break;
                }
                assert!(*c != '"' && *c != '\n', "bare quote or line feed in an unquoted field");
                field.push(*c);
                chars.next();
            }
        }
        record.push(if field.is_empty() && !quoted { None } else { Some(field) });
        match chars.next() {
            Some(',') => {}
            Some('\r') => {
                assert_eq!(chars.next(), Some('\n'), "records end with CRLF");
                records.push(std::mem::take(&mut record));
                if chars.peek().is_none() {
                    return records;
                }
            }
            other => panic!("unexpected {other:?} after a field"),
        }
    }
}

async fn export(h: &Harness, ds: &str, sql: &str, path: &Path) -> db_tools_lib::error::DbResult<u64> {
    h.state.export_csv(ds, Some("shop"), sql, path, &common::unique("x")).await
}

fn dir_entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread")]
async fn export_writes_all_rows() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let out = tempfile::tempdir().unwrap();
        let path = out.path().join("orders.csv");
        let written = export(&h, &ds, "SELECT * FROM orders ORDER BY id", &path).await.unwrap();
        assert_eq!(written, 20_000, "{}", server.name);

        let bytes = std::fs::read(&path).unwrap();
        assert!(!bytes.starts_with(&[0xEF, 0xBB, 0xBF]), "no BOM");
        let text = String::from_utf8(bytes).expect("UTF-8");
        let records = parse_csv(&text);
        assert_eq!(records.len(), 20_001, "header + every row");
        let header: Vec<&str> = records[0].iter().map(|f| f.as_deref().unwrap()).collect();
        assert_eq!(header, ["id", "customer_id", "product_id", "qty", "amount", "status", "memo", "ordered_at"]);
        assert!(records.iter().all(|r| r.len() == 8));

        // the file holds exactly what a query returns, row for row: line breaks, quotes and
        // commas inside the memo survive, and NULL (empty) differs from text
        let (_, expected, truncated) = rows(h.state.execute(Harness::request(&ds, None, Some("shop"), "SELECT * FROM orders ORDER BY id", 100_000)).await.unwrap());
        assert!(!truncated);
        assert_eq!(records[1..], expected[..], "{}", server.name);
        assert_eq!(records[1][6], None, "order 1 has a NULL memo");
        assert_eq!(records[2][6].as_deref(), Some("배송 메모 2\n두 번째 줄, \"따옴표\", comma"));
        assert!(text.contains("\"배송 메모 2\n두 번째 줄, \"\"따옴표\"\", comma\""));
        assert_eq!(records[20_000][0].as_deref(), Some("20000"));
        assert_eq!(dir_entries(out.path()), ["orders.csv"], "no temporary file is left");
        assert_eq!(h.state.running_count(), 0);

        // the pooled connection is fine afterwards
        assert_eq!(h.scalar(&ds, "SELECT 1").await.as_deref(), Some("1"));
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn export_keeps_awkward_values_intact() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let out = tempfile::tempdir().unwrap();
        let path = out.path().join("zoo.csv");
        assert_eq!(export(&h, &ds, "SELECT id, big_u, dec_wide, txt, d, bin, blb, bits FROM type_zoo ORDER BY id", &path).await.unwrap(), 4);
        let records = parse_csv(&std::fs::read_to_string(&path).unwrap());
        let cell = |row: usize, col: usize| records[row][col].as_deref();
        assert_eq!(cell(1, 1), Some("18446744073709551615"), "{}", server.name);
        assert_eq!(cell(1, 2), Some("12345678901234567890123456789012345.123456789012345678901234567890"));
        // NULL is an empty field, the empty string is "", and the text NULL is NULL
        assert_eq!((cell(2, 3), cell(3, 3), cell(4, 3)), (Some(""), None, Some("NULL")));
        assert_eq!(cell(2, 4), Some("0000-00-00"));
        // binary is written in full, not cut like in the grid
        assert_eq!(cell(1, 5), Some("0x00FF10"));
        assert_eq!(cell(1, 6).unwrap(), format!("0x{}", "DEADBEEF".repeat(3000)));
        assert_eq!((cell(2, 6), cell(3, 6)), (Some("0x"), None));
        assert_eq!(cell(1, 7), Some("165"));

        // the current schema is applied, statements other than SELECT that read can be exported
        // too, and an empty result is a header line
        assert_eq!(h.state.export_csv(&ds, Some("blog"), "SELECT COUNT(*) AS n, '글 제목' AS t FROM posts", &path, "x1").await.unwrap(), 1);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "n,t\r\n40,글 제목\r\n");
        assert_eq!(export(&h, &ds, "SELECT id, memo FROM orders WHERE 1 = 0", &path).await.unwrap(), 0);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "id,memo\r\n");
        assert!(export(&h, &ds, "SHOW TABLES", &path).await.unwrap() >= 9);
        // column labels are escaped like values
        assert_eq!(export(&h, &ds, "SELECT 1 AS `a,b`, 2 AS `say \"x\"`", &path).await.unwrap(), 1);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "\"a,b\",\"say \"\"x\"\"\"\r\n1,2\r\n");
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn export_rejects_write_statement() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let scratch = h.scratch(&ds).await;
        let t = scratch.table("t");
        h.exec(&ds, &format!("CREATE TABLE {t} (a INT)")).await.unwrap();
        h.exec(&ds, &format!("INSERT INTO {t} VALUES (1), (2)")).await.unwrap();
        let out = tempfile::tempdir().unwrap();
        let path = out.path().join("out.csv");

        // refused although the data source itself is not read-only
        for sql in [
            format!("DELETE FROM {t}"),
            format!("UPDATE {t} SET a = 0"),
            format!("INSERT INTO {t} VALUES (3)"),
            format!("DROP TABLE {t}"),
            format!("SELECT * FROM {t} INTO OUTFILE '/tmp/dbtools_it_should_not_exist'"),
            format!("CALL {}()", scratch.table("p")),
            String::new(),
        ] {
            let err = export(&h, &ds, &sql, &path).await.unwrap_err();
            assert_eq!(err.code, ErrorCode::ReadOnly, "{}: {sql:?} → {err:?}", server.name);
        }
        let err = export(&h, &ds, &format!("SELECT 1; DELETE FROM {t}"), &path).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Other, "{err:?}");
        assert_eq!(h.scalar(&ds, &format!("SELECT COUNT(*) FROM {t}")).await.as_deref(), Some("2"), "{}: nothing was executed", server.name);
        assert!(dir_entries(out.path()).is_empty(), "no file was created");

        let err = h.state.export_csv("no-such-ds", None, "SELECT 1", &path, "x").await.unwrap_err();
        assert_eq!(err.code, ErrorCode::NotConnected);
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn failed_export_leaves_no_file_and_keeps_an_existing_one() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let out = tempfile::tempdir().unwrap();
        let path = out.path().join("out.csv");

        // the statement fails on the server
        let err = export(&h, &ds, "SELECT * FROM no_such_table", &path).await.unwrap_err();
        assert_eq!((err.code, err.mysql_code), (ErrorCode::Mysql, Some(1146)), "{}: {err:?}", server.name);
        assert!(dir_entries(out.path()).is_empty());
        // … or half-way through the result
        let err = export(&h, &ds, "SELECT id, IF(id < 15000, 1, (SELECT 1 UNION SELECT 2 FROM DUAL WHERE o.id > 0)) FROM orders o ORDER BY id", &path).await.unwrap_err();
        assert_eq!((err.code, err.mysql_code), (ErrorCode::Mysql, Some(1242)), "{}: {err:?}", server.name);
        assert!(dir_entries(out.path()).is_empty(), "{:?}", dir_entries(out.path()));

        // an existing file is only replaced by a complete export
        std::fs::write(&path, "previous export").unwrap();
        assert!(export(&h, &ds, "SELECT * FROM no_such_table", &path).await.is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "previous export");
        assert_eq!(export(&h, &ds, "SELECT 1 AS one", &path).await.unwrap(), 1);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "one\r\n1\r\n");
        assert_eq!(dir_entries(out.path()), ["out.csv"]);

        // a path that cannot be written
        let err = export(&h, &ds, "SELECT 1", &out.path().join("no-such-dir").join("out.csv")).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Io, "{err:?}");
        assert_eq!(h.scalar(&ds, "SELECT 1").await.as_deref(), Some("1"));
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn export_can_be_cancelled() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let out = tempfile::tempdir().unwrap();
        let path = out.path().join("slow.csv");
        // 20,000 rows at 10 ms each: 200 s if nobody stops it
        let started = Instant::now();
        let (result, cancelled) = tokio::join!(h.state.export_csv(&ds, Some("shop"), "SELECT id, SLEEP(0.01) FROM orders", &path, "slow-export"), async {
            tokio::time::sleep(Duration::from_millis(400)).await;
            h.state.cancel("slow-export").await
        });
        cancelled.unwrap();
        let err = result.unwrap_err();
        assert_eq!(err.code, ErrorCode::Cancelled, "{}: {err:?}", server.name);
        assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
        assert!(dir_entries(out.path()).is_empty(), "{}: a cancelled export leaves nothing behind: {:?}", server.name, dir_entries(out.path()));
        assert_eq!(h.state.running_count(), 0);
        // the pool is usable right away
        assert_eq!(h.scalar(&ds, "SELECT COUNT(*) FROM orders").await.as_deref(), Some("20000"));
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn export_works_on_a_read_only_data_source() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect_with(|i| i.ds.read_only = true).await;
        let out = tempfile::tempdir().unwrap();
        let path = out.path().join("summary.csv");
        assert_eq!(export(&h, &ds, "SELECT status, orders FROM v_order_summary ORDER BY status", &path).await.unwrap(), 5);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "status,orders\r\nCANCELLED,4000\r\nDELIVERED,4000\r\nNEW,4000\r\nPAID,4000\r\nSHIPPED,4000\r\n", "{}", server.name);
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn save_text_file_writes_the_contents() {
    let out = tempfile::tempdir().unwrap();
    let path = out.path().join("copy.sql");
    db_tools_lib::state::save_text_file(&path, "SELECT '한글';\n").await.unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "SELECT '한글';\n");
    db_tools_lib::state::save_text_file(&path, "").await.unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"");
    let err = db_tools_lib::state::save_text_file(&out.path().join("missing").join("x.txt"), "x").await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Io);
}
