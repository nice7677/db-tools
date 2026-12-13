//! A-3: running statements — values, row limit, sessions, read-only guards, cancellation —
//! against the throwaway test containers (see `common`).

mod common;

use common::{Harness, affected, rows, servers};
use db_tools_lib::conn::Connected;
use db_tools_lib::error::ErrorCode;
use db_tools_lib::exec::QueryResult;
use db_tools_lib::value::Category;
use mysql_async::prelude::Queryable;
use std::time::{Duration, Instant};

fn s(v: &str) -> Option<String> {
    Some(v.to_string())
}

/// `type_zoo` columns by name for one row id.
async fn zoo(h: &Harness, ds: &str, id: u32, columns: &str) -> (Vec<db_tools_lib::value::ResultColumn>, Vec<Option<String>>) {
    let (cols, mut data, truncated) = rows(h.exec(ds, &format!("SELECT {columns} FROM type_zoo WHERE id = {id}")).await.unwrap());
    assert!(!truncated);
    assert_eq!(data.len(), 1);
    (cols, data.remove(0))
}

// ---------- values (review focus 2) ----------

#[tokio::test(flavor = "multi_thread")]
async fn select_returns_strings_and_nulls() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        // NULL, the empty string and the four letters N-U-L-L are three different cells
        let (columns, data, truncated) = rows(h.exec(&ds, "SELECT id, txt, long_txt FROM type_zoo ORDER BY id").await.unwrap());
        assert!(!truncated);
        assert_eq!(data.len(), 4);
        assert_eq!(data[0][1], s("plain"));
        assert_eq!(data[1][1], s(""), "{}: empty string", server.name);
        assert_eq!(data[2][1], None, "{}: SQL NULL", server.name);
        assert_eq!(data[3][1], s("NULL"), "{}: the text 'NULL'", server.name);
        assert_eq!((data[1][2].clone(), data[2][2].clone(), data[3][2].clone()), (s(""), None, s("tab\there")));
        // numbers are strings too
        assert_eq!(data.iter().map(|r| r[0].clone()).collect::<Vec<_>>(), [s("1"), s("2"), s("3"), s("4")]);
        // long text is not cut: 4000 × "가나다라 " = 20,000 characters
        let long = data[0][2].as_deref().unwrap();
        assert_eq!(long.chars().count(), 20_000);
        assert!(long.starts_with("가나다라 가나다라 ") && long.ends_with("가나다라 "));

        assert_eq!(columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "txt", "long_txt"]);
        assert_eq!(columns.iter().map(|c| (c.type_name.as_str(), c.category)).collect::<Vec<_>>(), [("INT", Category::Number), ("VARCHAR", Category::Text), ("LONGTEXT", Category::Text)]);
        assert!(columns.iter().all(|c| c.table.as_deref() == Some("type_zoo")));

        // labels are the aliases; expressions have no table
        let (columns, data, _) = rows(h.exec(&ds, "SELECT name AS n, 1 + 1 AS two, NULL AS nothing, '' AS blank FROM customers WHERE id = 1").await.unwrap());
        assert_eq!(columns.iter().map(|c| (c.name.as_str(), c.table.as_deref())).collect::<Vec<_>>(), [("n", Some("customers")), ("two", None), ("nothing", None), ("blank", None)]);
        assert_eq!(columns[1].category, Category::Number);
        assert_eq!((columns[2].type_name.as_str(), columns[2].category), ("NULL", Category::Other));
        assert_eq!(data[0][1..], [s("2"), None, s("")]);

        // a result without rows still has its columns
        let (columns, data, truncated) = rows(h.exec(&ds, "SELECT id, status FROM orders WHERE 1 = 0").await.unwrap());
        assert_eq!((columns.len(), data.len(), truncated), (2, 0, false));
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn bigint_unsigned_max_exact() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let (columns, row) = zoo(&h, &ds, 1, "big_u, big_s").await;
        assert_eq!(row, [s("18446744073709551615"), s("-9223372036854775808")], "{}", server.name);
        assert_eq!(columns.iter().map(|c| (c.type_name.as_str(), c.category)).collect::<Vec<_>>(), [("BIGINT UNSIGNED", Category::Number), ("BIGINT", Category::Number)]);
        // arithmetic the server does stays exact as well
        assert_eq!(h.scalar(&ds, "SELECT 18446744073709551615 - 1").await, s("18446744073709551614"));
        assert_eq!(h.scalar(&ds, "SELECT id FROM customers ORDER BY id DESC LIMIT 1").await, s("1200"));
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn decimal_keeps_scale() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let (columns, row) = zoo(&h, &ds, 1, "dec_wide, dbl").await;
        assert_eq!(row[0], s("12345678901234567890123456789012345.123456789012345678901234567890"), "{}", server.name);
        assert_eq!(row[1], s("1.5e300"));
        assert_eq!(columns.iter().map(|c| (c.type_name.as_str(), c.category)).collect::<Vec<_>>(), [("DECIMAL", Category::Number), ("DOUBLE", Category::Number)]);
        // trailing zeros of the scale are kept
        assert_eq!(zoo(&h, &ds, 2, "dec_wide").await.1, [s("0.000000000000000000000000000000")]);
        assert_eq!(zoo(&h, &ds, 4, "dec_wide, dbl").await.1, [s("1.500000000000000000000000000000"), s("0.1")]);
        assert_eq!(h.scalar(&ds, "SELECT price FROM products WHERE id = 1").await, s("1000.00"));
        assert_eq!(h.scalar(&ds, "SELECT amount FROM orders WHERE id = 2").await, s("2274.50"));
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn blob_is_hex() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let (columns, row) = zoo(&h, &ds, 1, "bin, blb").await;
        assert_eq!(columns.iter().map(|c| (c.type_name.as_str(), c.category)).collect::<Vec<_>>(), [("VARBINARY", Category::Binary), ("LONGBLOB", Category::Binary)], "{}", server.name);
        assert_eq!(row[0], s("0x00FF10"));
        // 12,000 bytes: the first 4,096 as hex, the rest as a count
        let blb = row[1].as_deref().unwrap();
        assert_eq!(blb, format!("0x{}…(+7904 bytes)", "DEADBEEF".repeat(1024)));
        // empty binary is not NULL, and NULL is not empty
        assert_eq!(zoo(&h, &ds, 2, "bin, blb").await.1, [s("0x"), s("0x")]);
        assert_eq!(zoo(&h, &ds, 3, "bin, blb").await.1, [None, None]);
        // bytes that are not valid UTF-8 are no problem as hex
        assert_eq!(zoo(&h, &ds, 4, "bin, blb").await.1, [s("0xC328"), s("0xFFFE")]);

        let (columns, data, _) = rows(h.exec(&ds, "SELECT thumb FROM products WHERE id IN (1, 2) ORDER BY id").await.unwrap());
        assert_eq!((columns[0].type_name.as_str(), columns[0].category), ("BLOB", Category::Binary));
        assert_eq!(data, vec![vec![None], vec![s("0x89504E470D0A1A0A0000000D49484452")]]);

        // broken UTF-8 forced into a text column: replaced, never an error
        let (columns, data, _) = rows(h.exec(&ds, "SELECT CONVERT(UNHEX('41C32842') USING latin1) AS ok, CAST(UNHEX('41C32842') AS CHAR) AS maybe").await.unwrap());
        assert_eq!(columns[0].category, Category::Text);
        assert_eq!(data[0][0], s("AÃ(B"));
        assert!(data[0][1].is_none() || data[0][1].as_deref().is_some_and(|v| v.starts_with('A')), "{:?}", data[0][1]);
        h.state.shutdown().await;
    }
}

/// MySQL has a JSON type and says so. MariaDB's JSON is an alias for LONGTEXT and — over the
/// protocol this driver speaks — is announced as LONGTEXT, so it is reported as text.
#[tokio::test(flavor = "multi_thread")]
async fn json_category() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let (columns, row) = zoo(&h, &ds, 1, "js").await;
        let expected = if server.is_maria_db { ("LONGTEXT", Category::Text) } else { ("JSON", Category::Json) };
        assert_eq!((columns[0].type_name.as_str(), columns[0].category), expected, "{}", server.name);
        // either way the value is the JSON text, never hex
        let parsed: serde_json::Value = serde_json::from_str(row[0].as_deref().unwrap()).unwrap();
        assert_eq!(parsed, serde_json::json!({ "a": [1, 2, { "b": null }], "한글": "값" }));
        assert_eq!(zoo(&h, &ds, 2, "js").await.1, [s("[]")]);
        assert_eq!(zoo(&h, &ds, 3, "js").await.1, [None]);
        assert_eq!(zoo(&h, &ds, 4, "js").await.1, [s("\"text\"")]);
        let (columns, data, _) = rows(h.exec(&ds, "SELECT attrs FROM products WHERE id = 1").await.unwrap());
        assert_eq!(columns[0].category, expected.1);
        assert_eq!(serde_json::from_str::<serde_json::Value>(data[0][0].as_deref().unwrap()).unwrap()["color"], "red");
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn zero_date_survives() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let (columns, row) = zoo(&h, &ds, 2, "d, dt, ts, tm, yr").await;
        assert_eq!(row, [s("0000-00-00"), s("0000-00-00 00:00:00.000000"), None, s("00:00:00"), s("0000")], "{}", server.name);
        assert_eq!(columns.iter().map(|c| c.type_name.as_str()).collect::<Vec<_>>(), ["DATE", "DATETIME", "TIMESTAMP", "TIME", "YEAR"]);
        assert!(columns.iter().all(|c| c.category == Category::Datetime), "{columns:?}");
        // fractional seconds, a negative TIME beyond 24h, the ends of the ranges
        assert_eq!(zoo(&h, &ds, 1, "d, dt, ts, tm, yr").await.1, [s("2026-12-12"), s("2026-12-12 13:45:59.123456"), s("2026-12-12 13:45:59"), s("-838:59:59"), s("2026")]);
        assert_eq!(zoo(&h, &ds, 4, "d, dt, ts, tm, yr").await.1, [s("1000-01-01"), s("9999-12-31 23:59:59.999999"), s("2038-01-19 03:14:07"), s("12:00:00"), s("1901")]);
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn bit_enum_set_and_boolean_values() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let (columns, row) = zoo(&h, &ds, 1, "flag, bits, en, st").await;
        assert_eq!(
            columns.iter().map(|c| (c.type_name.as_str(), c.category)).collect::<Vec<_>>(),
            [("TINYINT", Category::Number), ("BIT", Category::Number), ("ENUM", Category::Text), ("SET", Category::Text)],
            "{}",
            server.name
        );
        // BIT(8) b'10100101' is the number 165
        assert_eq!(row, [s("1"), s("165"), s("b"), s("x,z")]);
        assert_eq!(zoo(&h, &ds, 2, "flag, bits, en, st").await.1, [s("0"), s("0"), s("a"), s("")]);
        assert_eq!(zoo(&h, &ds, 4, "flag, bits, en, st").await.1, [s("1"), s("1"), s("c"), s("x,y,z")]);
        // the decimal form can be used to filter the column again
        assert_eq!(h.scalar(&ds, "SELECT id FROM type_zoo WHERE bits = 165").await, s("1"));
        h.state.shutdown().await;
    }
}

// ---------- row limit (review focus 1) ----------

#[tokio::test(flavor = "multi_thread")]
async fn max_rows_truncates() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;

        // pooled connection
        let (_, data, truncated) = rows(h.state.execute(Harness::request(&ds, None, Some("shop"), "SELECT * FROM orders ORDER BY id", 10)).await.unwrap());
        assert_eq!((data.len(), truncated), (10, true), "{}", server.name);
        assert_eq!(data.iter().map(|r| r[0].clone().unwrap()).collect::<Vec<_>>(), ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);

        // exactly maxRows rows is not truncated; fewer neither
        let (_, data, truncated) = rows(h.state.execute(Harness::request(&ds, None, Some("shop"), "SELECT * FROM orders LIMIT 10", 10)).await.unwrap());
        assert_eq!((data.len(), truncated), (10, false));
        let (_, data, truncated) = rows(h.state.execute(Harness::request(&ds, None, Some("shop"), "SELECT * FROM orders LIMIT 9", 10)).await.unwrap());
        assert_eq!((data.len(), truncated), (9, false));
        let (_, data, truncated) = rows(h.state.execute(Harness::request(&ds, None, Some("shop"), "SELECT * FROM orders LIMIT 11", 10)).await.unwrap());
        assert_eq!((data.len(), truncated), (10, true));
        let (columns, data, truncated) = rows(h.state.execute(Harness::request(&ds, None, Some("shop"), "SELECT * FROM orders", 0)).await.unwrap());
        assert_eq!((columns.len(), data.len(), truncated), (8, 0, true));

        // In a console session the connection has to survive the cut: same connection, the
        // session's variables are still there, and the next statements run normally.
        let id = h.scalar_in(&ds, "c1", "SELECT CONNECTION_ID()").await.unwrap();
        h.exec_in(&ds, "c1", "SET @kept = 'still here'").await.unwrap();
        for round in 0..5 {
            let (_, data, truncated) = rows(h.state.execute(Harness::request(&ds, Some("c1"), Some("shop"), "SELECT * FROM orders", 10)).await.unwrap());
            assert_eq!((data.len(), truncated), (10, true), "{} round {round}", server.name);
            // immediately afterwards — a late KILL must not hit these
            for n in 0..5 {
                assert_eq!(h.scalar_in(&ds, "c1", &format!("SELECT {n}")).await, s(&n.to_string()), "{} round {round}", server.name);
            }
        }
        assert_eq!(h.scalar_in(&ds, "c1", "SELECT CONNECTION_ID()").await.unwrap(), id, "{}: the session lost its connection", server.name);
        assert_eq!(h.scalar_in(&ds, "c1", "SELECT @kept").await, s("still here"));
        assert_eq!(h.scalar_in(&ds, "c1", "SELECT COUNT(*) FROM orders").await, s("20000"));

        // A result of 400 million rows: reading stops after maxRows + 1 and the server is told
        // to stop, so this takes moments, not minutes — and the connection is usable right away.
        let started = Instant::now();
        let (_, data, truncated) = rows(h.state.execute(Harness::request(&ds, Some("c1"), Some("shop"), "SELECT a.id, b.memo FROM orders a CROSS JOIN orders b", 100)).await.unwrap());
        assert_eq!((data.len(), truncated), (100, true));
        assert_eq!(h.scalar_in(&ds, "c1", "SELECT @kept").await, s("still here"));
        let (_, data, truncated) = rows(h.state.execute(Harness::request(&ds, None, Some("shop"), "SELECT a.id, b.memo FROM orders a CROSS JOIN orders b", 100)).await.unwrap());
        assert_eq!((data.len(), truncated), (100, true));
        assert_eq!(h.scalar(&ds, "SELECT 1").await, s("1"));
        assert!(started.elapsed() < Duration::from_secs(20), "{}: cutting a huge result took {:?}", server.name, started.elapsed());
        assert_eq!(h.scalar_in(&ds, "c1", "SELECT CONNECTION_ID()").await.unwrap(), id);
        assert_eq!(h.state.running_count(), 0);
        h.state.shutdown().await;
    }
}

/// A statement that changes data and returns rows must run to its end even when the result
/// is longer than maxRows — it is read to the end instead of being stopped.
#[tokio::test(flavor = "multi_thread")]
async fn truncating_a_result_never_stops_a_statement_that_writes() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let scratch = h.scratch(&ds).await;
        let t = scratch.table("t");
        h.exec(&ds, &format!("CREATE TABLE {t} (id INT PRIMARY KEY)")).await.unwrap();
        h.exec(&ds, &format!("INSERT INTO {t} SELECT n FROM shop.numbers WHERE n < 5000")).await.unwrap();

        // a procedure with several result sets: the first one is returned, cut at maxRows
        let p = scratch.table("p");
        h.exec(&ds, &format!("CREATE PROCEDURE {p}() BEGIN SELECT id FROM {t} ORDER BY id; DELETE FROM {t} WHERE id >= 4000; SELECT 'second' AS s; END")).await.unwrap();
        let (columns, data, truncated) = rows(h.state.execute(Harness::request(&ds, Some("w"), None, &format!("CALL {p}()"), 5)).await.unwrap());
        assert_eq!((columns[0].name.as_str(), data.len(), truncated), ("id", 5, true), "{}", server.name);
        assert_eq!(h.scalar_in(&ds, "w", &format!("SELECT COUNT(*) FROM {t}")).await, s("4000"), "{}: the procedure ran to its end", server.name);

        if server.is_maria_db {
            let (_, data, truncated) = rows(h.state.execute(Harness::request(&ds, Some("w"), None, &format!("DELETE FROM {t} RETURNING id"), 5)).await.unwrap());
            assert_eq!((data.len(), truncated), (5, true));
            assert_eq!(h.scalar_in(&ds, "w", &format!("SELECT COUNT(*) FROM {t}")).await, s("0"), "DELETE … RETURNING was not interrupted");
        }
        h.state.shutdown().await;
    }
}

// ---------- updates and sessions ----------

#[tokio::test(flavor = "multi_thread")]
async fn update_reports_affected_rows() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let scratch = h.scratch(&ds).await;
        let in_session = |sql: String| {
            let (state, ds, schema) = (&h.state, ds.clone(), scratch.name.clone());
            async move { state.execute(Harness::request(&ds, Some("tmp"), Some(&schema), &sql, 100)).await }
        };
        // a temporary table lives in the console session
        assert_eq!(affected(in_session("CREATE TEMPORARY TABLE tmp_t (id INT AUTO_INCREMENT PRIMARY KEY, v VARCHAR(10))".into()).await.unwrap()), (0, None), "{}", server.name);
        assert_eq!(affected(in_session("INSERT INTO tmp_t (v) VALUES ('a'), ('b'), ('c')".into()).await.unwrap()), (3, Some(1)));
        assert_eq!(affected(in_session("INSERT INTO tmp_t (v) VALUES ('d')".into()).await.unwrap()), (1, Some(4)));
        assert_eq!(affected(in_session("UPDATE tmp_t SET v = 'x' WHERE id <= 2".into()).await.unwrap()), (2, None));
        // rows that already have the value are matched but not changed
        assert_eq!(affected(in_session("UPDATE tmp_t SET v = 'x' WHERE id <= 2".into()).await.unwrap()), (0, None));
        assert_eq!(affected(in_session("DELETE FROM tmp_t WHERE id > 1".into()).await.unwrap()), (3, None));
        assert_eq!(rows(in_session("SELECT id, v FROM tmp_t".into()).await.unwrap()).1, vec![vec![s("1"), s("x")]]);
        match in_session("UPDATE tmp_t SET v = 'y'".into()).await.unwrap() {
            QueryResult::Update { elapsed_ms, .. } => assert!(elapsed_ms < 5_000),
            other => panic!("{other:?}"),
        }
        // other connections do not see the temporary table
        let err = h.state.execute(Harness::request(&ds, None, Some(&scratch.name), "SELECT * FROM tmp_t", 10)).await.unwrap_err();
        assert_eq!((err.code, err.mysql_code), (ErrorCode::Mysql, Some(1146)), "{err:?}");
        // statements without a result set and without rows
        assert_eq!(affected(h.exec(&ds, "DO 1").await.unwrap()), (0, None));
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn session_keeps_user_variables() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        h.exec_in(&ds, "a", "SET @x = 42").await.unwrap();
        assert_eq!(h.scalar_in(&ds, "a", "SELECT @x").await, s("42"), "{}", server.name);
        // another console and the pool are different server sessions
        assert_eq!(h.scalar_in(&ds, "b", "SELECT @x").await, None);
        assert_eq!(h.scalar(&ds, "SELECT @x").await, None);
        assert_eq!(h.scalar_in(&ds, "a", "SELECT @x + 1").await, s("43"));

        // a variable set on a pooled connection does not leak to the next borrower
        h.exec(&ds, "SET @leak = 'leaked'").await.unwrap();
        for _ in 0..6 {
            assert_eq!(h.scalar(&ds, "SELECT @leak").await, None, "{}: pooled connections are reset after SET", server.name);
        }

        // the requested schema is applied when it changes; a USE typed in the console sticks
        let in_a = |schema: Option<&'static str>, sql: &'static str| {
            let (state, ds) = (&h.state, ds.clone());
            async move { rows(state.execute(Harness::request(&ds, Some("a"), schema, sql, 10)).await.unwrap()).1[0][0].clone() }
        };
        assert_eq!(in_a(None, "SELECT DATABASE()").await, s("shop"), "the data source's default schema");
        assert_eq!(in_a(Some("blog"), "SELECT DATABASE()").await, s("blog"));
        assert_eq!(in_a(None, "SELECT DATABASE()").await, s("blog"), "null leaves the schema as it is");
        h.state.execute(Harness::request(&ds, Some("a"), Some("blog"), "USE shop", 10)).await.unwrap();
        assert_eq!(in_a(Some("blog"), "SELECT DATABASE()").await, s("shop"), "same requested schema: the console's own USE is kept");
        assert_eq!(in_a(Some("information_schema"), "SELECT DATABASE()").await, s("information_schema"));
        assert_eq!(in_a(Some("blog"), "SELECT COUNT(*) FROM posts").await, s("40"));
        // an unknown schema is the server's error and changes nothing
        let err = h.state.execute(Harness::request(&ds, Some("a"), Some("no_such_schema_dbtools"), "SELECT 1", 10)).await.unwrap_err();
        assert_eq!((err.code, err.mysql_code), (ErrorCode::Mysql, Some(1049)), "{err:?}");
        assert_eq!(in_a(Some("blog"), "SELECT DATABASE()").await, s("blog"));
        assert_eq!(in_a(None, "SELECT @x").await, s("42"), "still the same session");

        // pooled statements run in the schema they ask for, whatever the previous borrower used
        for schema in ["blog", "shop", "blog", "information_schema", "shop"] {
            let got = rows(h.state.execute(Harness::request(&ds, None, Some(schema), "SELECT DATABASE()", 10)).await.unwrap()).1[0][0].clone();
            assert_eq!(got.as_deref(), Some(schema));
        }
        let got = rows(h.state.execute(Harness::request(&ds, None, None, "SELECT DATABASE()", 10)).await.unwrap()).1[0][0].clone();
        assert_eq!(got, s("shop"), "no schema requested: the data source's default");
        // a USE on a pooled connection does not stick to the pool
        h.state.execute(Harness::request(&ds, None, None, "USE blog", 10)).await.unwrap();
        for _ in 0..4 {
            let got = rows(h.state.execute(Harness::request(&ds, None, None, "SELECT DATABASE()", 10)).await.unwrap()).1[0][0].clone();
            assert_eq!(got, s("shop"), "{}", server.name);
        }

        // statements of one console run one after another, in order
        let slow = h.state.execute(Harness::request(&ds, Some("a"), None, "SELECT SLEEP(0.3), @order := 1", 10));
        let fast = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            h.state.execute(Harness::request(&ds, Some("a"), None, "SELECT @order := @order + 1", 10)).await
        };
        let (slow, fast) = tokio::join!(slow, fast);
        slow.unwrap();
        assert_eq!(rows(fast.unwrap()).1[0][0], s("2"));
        h.state.shutdown().await;
    }
}

/// Review focus 5: the server drops a console's connection; that statement fails, the next
/// one runs on a new connection.
#[tokio::test(flavor = "multi_thread")]
async fn dead_session_reconnects_on_next_statement() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let first = h.scalar_in(&ds, "c", "SELECT CONNECTION_ID()").await.unwrap();
        h.exec_in(&ds, "c", "SET @v = 1").await.unwrap();
        // kill the connection from outside, as a restart or wait_timeout would
        let mut outside = common::outside_conn(server.port).await;
        outside.query_drop(format!("KILL {first}")).await.unwrap();
        assert!(common::wait_until_gone(server.port, &first).await);

        let err = h.exec_in(&ds, "c", "SELECT 1").await.unwrap_err();
        assert!(matches!(err.code, ErrorCode::Io | ErrorCode::Mysql), "{}: {err:?}", server.name);
        let second = h.scalar_in(&ds, "c", "SELECT CONNECTION_ID()").await.unwrap();
        assert_ne!(second, first, "{}: a new connection", server.name);
        assert_eq!(h.scalar_in(&ds, "c", "SELECT @v").await, None, "the old session state is gone");
        assert_eq!(h.scalar_in(&ds, "c", "SELECT DATABASE()").await, s("shop"));

        // the same with a wait_timeout the session set for itself
        h.exec_in(&ds, "c", "SET SESSION wait_timeout = 1").await.unwrap();
        tokio::time::sleep(Duration::from_millis(2500)).await;
        let err = h.exec_in(&ds, "c", "SELECT 1").await.unwrap_err();
        assert!(matches!(err.code, ErrorCode::Io | ErrorCode::Mysql), "{}: {err:?}", server.name);
        let third = h.scalar_in(&ds, "c", "SELECT CONNECTION_ID()").await.unwrap();
        assert!(third != second && third != first);

        // pooled connections that died while idle are replaced without an error
        let pooled = h.scalar(&ds, "SELECT CONNECTION_ID()").await.unwrap();
        outside.query_drop(format!("KILL {pooled}")).await.unwrap();
        assert!(common::wait_until_gone(server.port, &pooled).await);
        tokio::time::sleep(Duration::from_secs(6)).await; // idle long enough to be checked before reuse
        assert!(!h.state.schemas(&ds).await.unwrap().is_empty(), "{}", server.name);
        outside.disconnect().await.unwrap();
        h.state.shutdown().await;
    }
}

// ---------- read-only data sources ----------

#[tokio::test(flavor = "multi_thread")]
async fn read_only_ds_rejects_update_and_ddl() {
    for server in servers() {
        let h = Harness::new(server);
        let rw = h.connect().await;
        let scratch = h.scratch(&rw).await;
        let t = scratch.table("t");
        h.exec(&rw, &format!("CREATE TABLE {t} (a INT PRIMARY KEY, b INT)")).await.unwrap();
        h.exec(&rw, &format!("INSERT INTO {t} VALUES (1, 1)")).await.unwrap();
        let ro = h.connect_with(|i| i.ds.read_only = true).await;

        let refused = [
            format!("UPDATE {t} SET b = 2"),
            format!("DELETE FROM {t}"),
            format!("INSERT INTO {t} VALUES (2, 2)"),
            format!("REPLACE INTO {t} VALUES (1, 9)"),
            format!("CREATE TABLE {} (a INT)", scratch.table("t2")),
            format!("ALTER TABLE {t} ADD c INT"),
            format!("DROP TABLE {t}"),
            format!("TRUNCATE {t}"),
            format!("DROP DATABASE {}", scratch.quoted()),
            format!("/*!50000 DELETE FROM {t} */"),
            format!("SELECT * FROM {t} INTO OUTFILE '/tmp/dbtools_it_should_not_exist'"),
            format!("WITH c AS (SELECT 1) DELETE FROM {t}"),
            // these would switch the session back to read-write
            "SET SESSION TRANSACTION READ WRITE".to_string(),
            "SET transaction_read_only = 0".to_string(),
            "START TRANSACTION READ WRITE".to_string(),
            "SET GLOBAL max_connections = 151".to_string(),
            format!("CALL {}()", scratch.table("p")),
        ];
        for sql in &refused {
            for session in [None, Some("console")] {
                let err = h.state.execute(Harness::request(&ro, session, None, sql, 10)).await.unwrap_err();
                assert_eq!(err.code, ErrorCode::ReadOnly, "{}: {sql} → {err:?}", server.name);
                assert_eq!(err.mysql_code, None, "refused before it reached the server");
            }
        }
        // nothing happened
        assert_eq!(h.rows(&rw, &format!("SELECT a, b FROM {t}")).await, vec![vec![s("1"), s("1")]]);
        assert_eq!(h.scalar(&rw, &format!("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '{}'", scratch.name)).await, s("1"));

        // reading works, on the pool and in a console
        assert_eq!(h.scalar(&ro, &format!("SELECT b FROM {t}")).await, s("1"));
        for sql in ["SELECT COUNT(*) FROM shop.orders", "SHOW TABLES FROM shop", "DESCRIBE shop.orders", "EXPLAIN SELECT * FROM shop.orders", "SET @a = 1", "USE blog", "WITH c AS (SELECT 1 AS x) SELECT * FROM c"] {
            h.exec_in(&ro, "console", sql).await.unwrap_or_else(|e| panic!("{}: {sql}: {e}", server.name));
            h.exec(&ro, sql).await.unwrap_or_else(|e| panic!("{}: {sql}: {e}", server.name));
        }
        assert_eq!(h.scalar_in(&ro, "console", "SELECT @@transaction_read_only").await, s("1"));
        assert_eq!(h.scalar(&ro, "SELECT @@transaction_read_only").await, s("1"));
        // EXPLAIN of a write is a read for the statement check (it runs nothing), but both
        // servers refuse to even plan a write inside a read-only transaction: the session guard
        // answers with error 1792.
        let err = h.exec(&ro, &format!("EXPLAIN DELETE FROM {t}")).await.unwrap_err();
        assert_eq!((err.code, err.mysql_code), (ErrorCode::Mysql, Some(1792)), "{}: {err:?}", server.name);
        assert!(!rows(h.exec(&rw, &format!("EXPLAIN DELETE FROM {t}")).await.unwrap()).1.is_empty());
        assert_eq!(h.scalar(&rw, &format!("SELECT COUNT(*) FROM {t}")).await, s("1"));
        // the same data source without the flag accepts them
        h.exec(&rw, &format!("UPDATE {t} SET b = 2")).await.unwrap();
        h.state.shutdown().await;
    }
}

/// The second guard on its own: every connection of a read-only data source is a read-only
/// session, so even a write that gets past the statement check is refused by the server.
#[tokio::test(flavor = "multi_thread")]
async fn read_only_session_blocks_even_if_guard_bypassed() {
    for server in servers() {
        let h = Harness::new(server);
        let rw = h.connect().await;
        let scratch = h.scratch(&rw).await;
        let t = scratch.table("t");
        h.exec(&rw, &format!("CREATE TABLE {t} (a INT)")).await.unwrap();
        // a function that writes: `SELECT f()` looks like a read to the statement check
        let f = scratch.table("f");
        h.exec(&rw, &format!("CREATE FUNCTION {f}() RETURNS INT DETERMINISTIC BEGIN INSERT INTO {t} VALUES (1); RETURN 1; END")).await.unwrap();
        assert_eq!(h.scalar(&rw, &format!("SELECT {f}()")).await, s("1"), "{}: the function works on a read-write data source", server.name);
        h.exec(&rw, &format!("DELETE FROM {t}")).await.unwrap();

        // 1. through the normal path: the statement check lets it pass, the session does not
        let ro = h.connect_with(|i| i.ds.read_only = true).await;
        assert!(db_tools_lib::sql_guard::is_read_only(&format!("SELECT {f}()")));
        for session in [None, Some("console")] {
            let err = h.state.execute(Harness::request(&ro, session, None, &format!("SELECT {f}()"), 10)).await.unwrap_err();
            assert_eq!((err.code, err.mysql_code, err.sql_state.as_deref()), (ErrorCode::Mysql, Some(1792), Some("25006")), "{}: {err:?}", server.name);
        }

        // 2. without the statement check at all: raw connections of a read-only data source
        let mut input = h.input();
        input.ds.read_only = true;
        let connected = Connected::connect(input.ds, common::PASSWORD).await.unwrap();
        let writes = [format!("INSERT INTO {t} VALUES (2)"), format!("UPDATE {t} SET a = 3"), format!("DELETE FROM {t}"), format!("CREATE TABLE {} (a INT)", scratch.table("t2")), format!("DROP TABLE {t}"), format!("TRUNCATE {t}")];
        let assert_refused = async |conn: &mut mysql_async::Conn, what: &str| {
            for sql in &writes {
                match conn.query_drop(sql).await {
                    Err(mysql_async::Error::Server(e)) => assert_eq!(e.code, 1792, "{} {what}: {sql} → {e:?}", server.name),
                    other => panic!("{} {what}: {sql} was not refused: {other:?}", server.name),
                }
            }
        };
        // the first pooled connection, and one opened on demand while that one is out
        let mut first = connected.checkout().await.unwrap();
        let mut second = connected.checkout().await.unwrap();
        assert_ne!(first.conn().id(), second.conn().id());
        assert_refused(first.conn(), "pooled").await;
        assert_refused(second.conn(), "pooled (new)").await;
        // a connection reset (done before a pooled connection is reused) keeps it read-only
        assert!(first.conn().reset().await.unwrap());
        assert_refused(first.conn(), "after reset").await;
        first.release(true);
        second.release(false);
        tokio::time::sleep(Duration::from_millis(200)).await;
        let mut reused = connected.checkout().await.unwrap();
        assert_refused(reused.conn(), "reused").await;
        drop(reused);
        // a console session's connection
        let mut session = connected.open_conn().await.unwrap();
        assert_refused(&mut session, "session").await;
        session.disconnect().await.unwrap();
        connected.shutdown().await;

        // nothing was written by any of it
        assert_eq!(h.scalar(&rw, &format!("SELECT COUNT(*) FROM {t}")).await, s("0"), "{}", server.name);
        assert_eq!(h.scalar(&rw, &format!("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '{}'", scratch.name)).await, s("1"));
        h.state.shutdown().await;
    }
}

// ---------- cancellation (review focus 5) ----------

#[tokio::test(flavor = "multi_thread")]
async fn cancel_stops_sleep() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let session_id = h.scalar_in(&ds, "c", "SELECT CONNECTION_ID()").await.unwrap();
        h.exec_in(&ds, "c", "SET @kept = 7").await.unwrap();

        for session in [Some("c"), None] {
            let req = Harness::request(&ds, session, None, "SELECT SLEEP(30)", 10);
            let query_id = req.query_id.clone();
            let started = Instant::now();
            let (result, cancelled) = tokio::join!(h.state.execute(req), async {
                tokio::time::sleep(Duration::from_millis(300)).await;
                h.state.cancel(&query_id).await
            });
            cancelled.unwrap();
            let err = result.unwrap_err();
            assert_eq!(err.code, ErrorCode::Cancelled, "{} ({session:?}): {err:?}", server.name);
            assert_eq!(err.mysql_code, Some(1317));
            assert!(started.elapsed() < Duration::from_secs(2), "{}: cancelling took {:?}", server.name, started.elapsed());
            assert_eq!(h.state.running_count(), 0);
        }
        // the console keeps its connection and state, and works right away
        assert_eq!(h.scalar_in(&ds, "c", "SELECT @kept").await, s("7"), "{}", server.name);
        assert_eq!(h.scalar_in(&ds, "c", "SELECT CONNECTION_ID()").await.unwrap(), session_id);
        assert_eq!(h.scalar(&ds, "SELECT 1").await, s("1"));

        // a statement that is busy reading rows (not sleeping) stops the same way
        let req = Harness::request(&ds, Some("c"), Some("shop"), "SELECT COUNT(*) FROM orders a, orders b, orders c WHERE a.memo = b.memo AND b.memo <> c.memo", 10);
        let query_id = req.query_id.clone();
        let started = Instant::now();
        let (result, cancelled) = tokio::join!(h.state.execute(req), async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            h.state.cancel(&query_id).await
        });
        cancelled.unwrap();
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled, "{}", server.name);
        assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
        assert_eq!(h.scalar_in(&ds, "c", "SELECT @kept").await, s("7"));

        // cancelling twice, after the fact, or something unknown is harmless
        h.state.cancel(&query_id).await.unwrap();
        h.state.cancel("never-ran").await.unwrap();
        for n in 0..10 {
            assert_eq!(h.scalar_in(&ds, "c", &format!("SELECT {n}")).await, s(&n.to_string()), "{}: statements after a cancel must not be interrupted", server.name);
        }
        h.state.shutdown().await;
    }
}

/// Stop pressed at every possible moment — before the statement reaches the server, while it
/// runs, as it returns: the statement after it must never be the one that gets interrupted.
#[tokio::test(flavor = "multi_thread")]
async fn cancel_never_hits_the_next_statement() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let id = h.scalar_in(&ds, "c", "SELECT CONNECTION_ID()").await.unwrap();
        let (mut cancelled, mut finished) = (0, 0);
        for round in 0..80u64 {
            for session in [Some("c"), None] {
                let req = Harness::request(&ds, session, Some("shop"), "SELECT COUNT(*) FROM orders WHERE memo LIKE '%7%' OR SLEEP(0.000002)", 10);
                let query_id = req.query_id.clone();
                let (result, stop) = tokio::join!(h.state.execute(req), async {
                    tokio::time::sleep(Duration::from_micros(round * 120)).await;
                    h.state.cancel(&query_id).await
                });
                stop.unwrap();
                match result {
                    Ok(_) => finished += 1,
                    Err(e) => {
                        assert_eq!(e.code, ErrorCode::Cancelled, "{} round {round}: {e:?}", server.name);
                        cancelled += 1;
                    }
                }
                // right behind it, on the same connection (console) or the pool
                let next = h.state.execute(Harness::request(&ds, session, Some("shop"), "SELECT 'next'", 10)).await;
                assert_eq!(rows(next.unwrap_or_else(|e| panic!("{} round {round}: the next statement failed: {e:?}", server.name))).1, vec![vec![s("next")]]);
            }
        }
        println!("{}: {cancelled} cancelled, {finished} finished", server.name);
        assert!(cancelled > 0, "{}: the test never cancelled anything ({finished} finished)", server.name);
        assert_eq!(h.scalar_in(&ds, "c", "SELECT CONNECTION_ID()").await.unwrap(), id, "{}: the console kept its connection through {cancelled} cancels", server.name);
        assert_eq!(h.state.running_count(), 0);
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_before_the_statement_has_a_connection() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        // the console is busy; a second statement waits for it and is cancelled while waiting
        let busy = Harness::request(&ds, Some("c"), None, "SELECT SLEEP(1.5)", 10);
        let waiting = Harness::request(&ds, Some("c"), None, "SELECT 'must not run'", 10);
        let waiting_id = waiting.query_id.clone();
        let started = Instant::now();
        let (busy, waiting, cancelled) = tokio::join!(
            h.state.execute(busy),
            async {
                tokio::time::sleep(Duration::from_millis(200)).await;
                let r = h.state.execute(waiting).await;
                (r, started.elapsed())
            },
            async {
                tokio::time::sleep(Duration::from_millis(500)).await;
                h.state.cancel(&waiting_id).await
            }
        );
        cancelled.unwrap();
        assert_eq!(waiting.0.unwrap_err().code, ErrorCode::Cancelled, "{}", server.name);
        assert!(waiting.1 < Duration::from_millis(1200), "the waiting statement returned at once: {:?}", waiting.1);
        // the statement that was running is not affected
        assert_eq!(rows(busy.unwrap()).1, vec![vec![s("0")]], "{}", server.name);
        assert_eq!(h.state.running_count(), 0);
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_works_on_a_read_only_data_source() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect_with(|i| i.ds.read_only = true).await;
        let req = Harness::request(&ds, Some("c"), None, "SELECT SLEEP(30)", 10);
        let query_id = req.query_id.clone();
        let started = Instant::now();
        let (result, cancelled) = tokio::join!(h.state.execute(req), async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            h.state.cancel(&query_id).await
        });
        cancelled.unwrap();
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled, "{}", server.name);
        assert!(started.elapsed() < Duration::from_secs(2));
        // and so does cutting a long result
        let (_, data, truncated) = rows(h.state.execute(Harness::request(&ds, Some("c"), Some("shop"), "SELECT * FROM orders", 3)).await.unwrap());
        assert_eq!((data.len(), truncated), (3, true));
        assert_eq!(h.scalar_in(&ds, "c", "SELECT 1").await, s("1"));
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_a_console_or_disconnecting_stops_its_statement() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        // closing the tab while its statement runs
        let id = h.scalar_in(&ds, "c", "SELECT CONNECTION_ID()").await.unwrap();
        let started = Instant::now();
        let (result, ()) = tokio::join!(h.exec_in(&ds, "c", "SELECT SLEEP(30)"), async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            h.state.close_session(&ds, "c").await;
        });
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled, "{}", server.name);
        assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
        assert!(common::wait_until_gone(server.port, &id).await, "{}: the closed console's connection is still open", server.name);

        // disconnecting the data source while statements run in a console and on the pool
        let console = h.scalar_in(&ds, "d", "SELECT CONNECTION_ID()").await.unwrap();
        let started = Instant::now();
        // (a sleep length no other test uses, so it can be looked for in the process list)
        let (a, b, ()) = tokio::join!(h.exec_in(&ds, "d", "SELECT SLEEP(31.5)"), h.exec(&ds, "SELECT SLEEP(31.5)"), async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            h.state.disconnect(&ds).await;
        });
        assert_eq!(a.unwrap_err().code, ErrorCode::Cancelled, "{}", server.name);
        assert_eq!(b.unwrap_err().code, ErrorCode::Cancelled, "{}", server.name);
        assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
        assert!(common::wait_until_gone(server.port, &console).await);
        assert_eq!(h.state.running_count(), 0);
        // nothing of this data source is left running on the server
        let mut outside = common::outside_conn(server.port).await;
        let mut sleeping = u64::MAX;
        for _ in 0..40 {
            sleeping = outside.query_first("SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO = 'SELECT SLEEP(31.5)'").await.unwrap().unwrap();
            if sleeping == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        outside.disconnect().await.unwrap();
        assert_eq!(sleeping, 0, "{}", server.name);
    }
}

// ---------- errors ----------

#[tokio::test(flavor = "multi_thread")]
async fn syntax_error_has_code_1064() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let id = h.scalar_in(&ds, "c", "SELECT CONNECTION_ID()").await.unwrap();
        for session in [Some("c"), None] {
            let err = h.state.execute(Harness::request(&ds, session, Some("shop"), "SELEC 1", 10)).await.unwrap_err();
            assert_eq!((err.code, err.mysql_code, err.sql_state.as_deref()), (ErrorCode::Mysql, Some(1064), Some("42000")), "{}: {err:?}", server.name);
            assert!(err.message.contains("SELEC 1"), "{err:?}");
        }
        // an error does not cost the console its connection
        assert_eq!(h.scalar_in(&ds, "c", "SELECT CONNECTION_ID()").await.unwrap(), id);

        let err = h.exec(&ds, "SELECT * FROM no_such_table").await.unwrap_err();
        assert_eq!((err.code, err.mysql_code, err.sql_state.as_deref()), (ErrorCode::Mysql, Some(1146), Some("42S02")));
        let err = h.exec(&ds, "SELECT no_such_column FROM orders").await.unwrap_err();
        assert_eq!((err.code, err.mysql_code), (ErrorCode::Mysql, Some(1054)));
        // an error in the middle of a result (after rows were already sent)
        let err = h.exec(&ds, "SELECT id, IF(id < 500, 1, (SELECT 1 UNION SELECT 2)) FROM orders ORDER BY id").await.unwrap_err();
        assert_eq!((err.code, err.mysql_code), (ErrorCode::Mysql, Some(1242)), "{}: {err:?}", server.name);
        assert_eq!(h.scalar(&ds, "SELECT 1").await, s("1"));

        let err = h.state.execute(Harness::request("no-such-ds", None, None, "SELECT 1", 10)).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::NotConnected);
        assert_eq!(h.state.running_count(), 0);
        h.state.shutdown().await;
    }
}

/// One call runs one statement. The driver cannot switch off multi-statement packets, so text
/// with a second statement is refused before it is sent — nothing of it runs.
#[tokio::test(flavor = "multi_thread")]
async fn multi_statement_is_rejected() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let scratch = h.scratch(&ds).await;
        let t = scratch.table("t");
        h.exec(&ds, &format!("CREATE TABLE {t} (a INT)")).await.unwrap();

        let attempts = [
            "SELECT 1; SELECT 2".to_string(),
            format!("SELECT 1; INSERT INTO {t} VALUES (1)"),
            format!("INSERT INTO {t} VALUES (1); INSERT INTO {t} VALUES (2)"),
            format!("SELECT 1 /*! ; INSERT INTO {t} VALUES (3) */"),
            // ends the string only when NO_BACKSLASH_ESCAPES is on — refused whatever the mode
            format!(r"SELECT '\'; INSERT INTO {t} VALUES (4); -- '"),
            format!("INSERT INTO {t} VALUES (5);\n-- comment\nDROP TABLE {t}"),
        ];
        for sql in &attempts {
            for session in [None, Some("c")] {
                let err = h.state.execute(Harness::request(&ds, session, None, sql, 10)).await.unwrap_err();
                assert_eq!(err.code, ErrorCode::Other, "{}: {sql} → {err:?}", server.name);
                assert!(err.message.contains("one statement"), "{err:?}");
            }
        }
        assert_eq!(h.scalar(&ds, &format!("SELECT COUNT(*) FROM {t}")).await, s("0"), "{}: no part of a multi-statement text may run", server.name);

        // a trailing delimiter and delimiters inside strings or comments are still one statement
        assert_eq!(h.scalar(&ds, "SELECT 1;").await, s("1"));
        assert_eq!(h.scalar(&ds, "SELECT ';' /* ; */ ; -- ;").await, s(";"));
        // and so is the body of a stored program
        let p = scratch.table("p");
        h.exec(&ds, &format!("CREATE PROCEDURE {p}() BEGIN INSERT INTO {t} VALUES (10); INSERT INTO {t} VALUES (11); SELECT COUNT(*) FROM {t}; SELECT 'second result'; END")).await.unwrap();
        // CALL returns the first result set; the rest is read and dropped
        assert_eq!(rows(h.exec_in(&ds, "c", &format!("CALL {p}()")).await.unwrap()).1, vec![vec![s("2")]], "{}", server.name);
        assert_eq!(h.scalar_in(&ds, "c", "SELECT 'next statement'").await, s("next statement"));
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn many_statements_at_once() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        // more than the pool runs at a time: the rest wait their turn and all succeed
        let started = Instant::now();
        let jobs = (0..30).map(|n| {
            let (h, ds) = (&h, ds.clone());
            async move { h.scalar(&ds, &format!("SELECT {n} + SLEEP(0.2)")).await }
        });
        let mut handles = Vec::new();
        for job in jobs {
            handles.push(job);
        }
        let results = join_all(handles).await;
        assert_eq!(results, (0..30).map(|n| s(&n.to_string())).collect::<Vec<_>>(), "{}", server.name);
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
        // metadata and statements in parallel
        let (a, b, c, d) = tokio::join!(h.state.schemas(&ds), h.state.tables(&ds, "shop"), h.state.table_details(&ds, "shop", "orders"), h.exec(&ds, "SELECT COUNT(*) FROM orders"));
        assert!(a.is_ok() && b.is_ok() && c.is_ok() && d.is_ok());
        h.state.shutdown().await;
    }
}

/// Runs futures concurrently on the current task and returns their outputs in order.
async fn join_all<F: Future>(futures: Vec<F>) -> Vec<F::Output> {
    let mut futures: Vec<std::pin::Pin<Box<F>>> = futures.into_iter().map(Box::pin).collect();
    let mut outputs: Vec<Option<F::Output>> = futures.iter().map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut pending = false;
        for (f, out) in futures.iter_mut().zip(outputs.iter_mut()) {
            if out.is_none() {
                match f.as_mut().poll(cx) {
                    std::task::Poll::Ready(v) => *out = Some(v),
                    std::task::Poll::Pending => pending = true,
                }
            }
        }
        if pending { std::task::Poll::Pending } else { std::task::Poll::Ready(()) }
    })
    .await;
    outputs.into_iter().map(Option::unwrap).collect()
}
