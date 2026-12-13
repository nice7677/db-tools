//! The contract end to end: every command is invoked through Tauri's IPC layer (mock runtime,
//! no window) with exactly the argument objects `src/api/db.ts` sends, and the JSON that comes
//! back is checked against the shapes in `src/api/types.ts`.

mod common;

use db_tools_lib::secrets::MemoryStore;
use db_tools_lib::state::AppState;
use serde_json::{Value, json};
use std::sync::Arc;
use tauri::Manager;
use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};

const COMMANDS: [&str; 16] = [
    "ds_list",
    "ds_save",
    "ds_delete",
    "ds_test",
    "db_connect",
    "db_disconnect",
    "db_schemas",
    "db_tables",
    "db_table_details",
    "db_schema_columns",
    "db_ddl",
    "db_execute",
    "db_cancel",
    "db_close_session",
    "db_export_csv",
    "save_text_file",
];

struct Ipc {
    webview: tauri::WebviewWindow<MockRuntime>,
    _app: tauri::App<MockRuntime>,
    dir: tempfile::TempDir,
}

impl Ipc {
    fn new() -> Ipc {
        let dir = tempfile::tempdir().unwrap();
        let app = mock_builder().invoke_handler(db_tools_lib::handler()).build(mock_context(noop_assets())).expect("failed to build the mock app");
        // same state as the real app, but with an in-memory secret store and a temp config dir
        app.manage(AppState::new(dir.path().join("datasources.json"), Arc::new(MemoryStore::new())));
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        Ipc { webview, _app: app, dir }
    }

    fn invoke(&self, cmd: &str, args: Value) -> Result<Value, Value> {
        invoke(&self.webview, cmd, args)
    }

    fn ok(&self, cmd: &str, args: Value) -> Value {
        self.invoke(cmd, args.clone()).unwrap_or_else(|e| panic!("{cmd}({args}) was rejected: {e}"))
    }

    fn err(&self, cmd: &str, args: Value) -> Value {
        rejection(&self.webview, cmd, args)
    }
}

/// What `invoke(cmd, args)` resolves (`Ok`) or rejects (`Err`) with in the frontend.
fn invoke(webview: &tauri::WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
    assert!(COMMANDS.contains(&cmd), "{cmd} is not a command of the contract");
    tauri::test::get_ipc_response(
        webview,
        tauri::webview::InvokeRequest {
            cmd: cmd.into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: if cfg!(any(windows, target_os = "android")) { "http://tauri.localhost" } else { "tauri://localhost" }.parse().unwrap(),
            body: tauri::ipc::InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.to_string(),
        },
    )
    .map(|body| body.deserialize::<Value>().unwrap())
}

/// The value a call is rejected with — which must be a `DbError` object.
fn rejection(webview: &tauri::WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Value {
    let e = invoke(webview, cmd, args.clone()).expect_err(&format!("{cmd}({args}) should be rejected"));
    assert_eq!(keys(&e), ["code", "message", "mysqlCode", "sqlState"], "every rejection is a DbError object: {e}");
    e
}

/// The keys of a JSON object, sorted.
fn keys(v: &Value) -> Vec<&str> {
    let mut k: Vec<&str> = v.as_object().unwrap_or_else(|| panic!("not an object: {v}")).keys().map(String::as_str).collect();
    k.sort_unstable();
    k
}

fn sorted<const N: usize>(mut names: [&'static str; N]) -> Vec<&'static str> {
    names.sort_unstable();
    names.to_vec()
}

const DATA_SOURCE_KEYS: [&str; 10] = ["id", "name", "kind", "host", "port", "user", "database", "readOnly", "savePassword", "useSsl"];

#[test]
fn every_command_answers_in_the_contract_shape() {
    for server in common::servers() {
        let ipc = Ipc::new();
        assert_eq!(ipc.ok("ds_list", json!({})), json!([]));

        // --- data sources ---
        let input = json!({
            "id": "", "name": server.name, "kind": if server.is_maria_db { "mariadb" } else { "mysql" }, "host": "127.0.0.1", "port": server.port,
            "user": "root", "database": "shop", "readOnly": false, "savePassword": true, "useSsl": false, "password": common::PASSWORD,
        });
        let ds = ipc.ok("ds_save", json!({ "input": input }));
        assert_eq!(keys(&ds), sorted(DATA_SOURCE_KEYS), "DataSource: {ds}");
        let ds_id = ds["id"].as_str().unwrap().to_string();
        assert!(!ds_id.is_empty());
        assert_eq!((ds["port"].as_u64(), ds["database"].as_str(), ds["readOnly"].as_bool()), (Some(u64::from(server.port)), Some("shop"), Some(false)));
        assert_eq!(ipc.ok("ds_list", json!({})), json!([ds]));
        assert!(!std::fs::read_to_string(ipc.dir.path().join("datasources.json")).unwrap().contains(common::PASSWORD));

        let info = ipc.ok("ds_test", json!({ "input": input }));
        assert_eq!(keys(&info), ["currentUser", "isMariaDb", "version"], "ServerInfo: {info}");
        assert_eq!(info["isMariaDb"], json!(server.is_maria_db));

        // --- connect ---
        let e = ipc.err("db_schemas", json!({ "dsId": ds_id }));
        assert_eq!(e, json!({ "code": "NOT_CONNECTED", "message": "Data source is not connected", "mysqlCode": null, "sqlState": null }));
        assert_eq!(ipc.ok("db_connect", json!({ "dsId": ds_id, "password": null })), info);

        // --- metadata ---
        let schemas = ipc.ok("db_schemas", json!({ "dsId": ds_id }));
        assert!(schemas.as_array().unwrap().contains(&json!({ "name": "shop", "isSystem": false })), "{schemas}");
        assert!(schemas.as_array().unwrap().contains(&json!({ "name": "information_schema", "isSystem": true })));

        let tables = ipc.ok("db_tables", json!({ "dsId": ds_id, "schema": "shop" }));
        let orders = tables.as_array().unwrap().iter().find(|t| t["name"] == "orders").unwrap();
        assert_eq!(keys(orders), sorted(["schema", "name", "kind", "engine", "rowsEstimate", "comment"]), "TableInfo: {orders}");
        assert_eq!((orders["kind"].as_str(), orders["engine"].as_str(), orders["rowsEstimate"].is_u64()), (Some("table"), Some("InnoDB"), true));
        let view = tables.as_array().unwrap().iter().find(|t| t["name"] == "v_order_summary").unwrap();
        assert_eq!((view["kind"].as_str(), &view["engine"], &view["rowsEstimate"]), (Some("view"), &Value::Null, &Value::Null));

        let details = ipc.ok("db_table_details", json!({ "dsId": ds_id, "schema": "shop", "table": "orders" }));
        assert_eq!(keys(&details), ["columns", "foreignKeys", "indexes"], "TableDetails");
        assert_eq!(keys(&details["columns"][0]), sorted(["name", "ordinal", "dataType", "columnType", "nullable", "defaultValue", "key", "extra", "comment"]), "ColumnInfo");
        assert_eq!((details["columns"][0]["ordinal"].as_u64(), details["columns"][0]["key"].as_str(), details["columns"][0]["nullable"].as_bool()), (Some(1), Some("PRI"), Some(false)));
        assert_eq!(details["indexes"][0], json!({ "name": "PRIMARY", "unique": true, "columns": ["id"], "indexType": "BTREE" }), "IndexInfo");
        assert_eq!(details["foreignKeys"][0], json!({ "name": "fk_orders_customer", "columns": ["customer_id"], "refSchema": "shop", "refTable": "customers", "refColumns": ["id"] }), "ForeignKeyInfo");

        let columns = ipc.ok("db_schema_columns", json!({ "dsId": ds_id, "schema": "shop" }));
        let orders = columns.as_array().unwrap().iter().find(|t| t["table"] == "orders").unwrap();
        assert_eq!(keys(orders), ["columns", "kind", "table"], "TableColumns");
        assert_eq!(keys(&orders["columns"][0]), ["columnType", "key", "name"]);
        assert_eq!(orders["columns"][5], json!({ "name": "status", "columnType": "varchar(20)", "key": "MUL" }));

        let ddl = ipc.ok("db_ddl", json!({ "dsId": ds_id, "schema": "shop", "name": "orders", "kind": "table" }));
        assert!(ddl.as_str().unwrap().starts_with("CREATE TABLE `orders`"));
        let ddl = ipc.ok("db_ddl", json!({ "dsId": ds_id, "schema": "shop", "name": "v_order_summary", "kind": "view" }));
        assert!(ddl.as_str().unwrap().contains("VIEW `v_order_summary`"));

        // --- statements ---
        let req = |session: Value, sql: &str, max_rows: u32, query_id: &str| json!({ "req": { "dsId": ds_id, "sessionId": session, "schema": "shop", "sql": sql, "maxRows": max_rows, "queryId": query_id } });
        let result = ipc.ok("db_execute", req(Value::Null, "SELECT id, memo, amount FROM orders ORDER BY id", 2, "q1"));
        assert_eq!(keys(&result), ["columns", "elapsedMs", "kind", "rows", "truncated"], "RowsResult: {result}");
        assert_eq!(result["kind"], "rows");
        assert_eq!(result["truncated"], true);
        assert!(result["elapsedMs"].is_u64());
        assert_eq!(result["columns"][0], json!({ "name": "id", "typeName": "BIGINT UNSIGNED", "category": "number", "table": "orders" }), "ResultColumn");
        assert_eq!(result["rows"], json!([["1", null, "1000.00"], ["2", "배송 메모 2\n두 번째 줄, \"따옴표\", comma", "2274.50"]]), "cells are strings or null");

        let result = ipc.ok("db_execute", req(json!("console-1"), "SET @a = 1", 500, "q2"));
        assert_eq!(keys(&result), ["affectedRows", "elapsedMs", "kind", "lastInsertId"], "UpdateResult: {result}");
        assert_eq!((result["kind"].as_str(), result["affectedRows"].as_u64(), &result["lastInsertId"]), (Some("update"), Some(0), &Value::Null));
        let result = ipc.ok("db_execute", req(json!("console-1"), "SELECT @a", 500, "q3"));
        assert_eq!(result["rows"], json!([["1"]]), "the console session kept its variable");

        let e = ipc.err("db_execute", req(Value::Null, "SELEC 1", 500, "q4"));
        assert_eq!((e["code"].as_str(), e["mysqlCode"].as_u64(), e["sqlState"].as_str()), (Some("MYSQL"), Some(1064), Some("42000")), "{e}");
        assert!(e["message"].as_str().unwrap().contains("SQL syntax"));

        assert_eq!(ipc.ok("db_cancel", json!({ "queryId": "not-running" })), Value::Null);

        // a statement stopped through db_cancel rejects with CANCELLED
        let (webview, sleep) = (ipc.webview.clone(), req(json!("console-1"), "SELECT SLEEP(30)", 500, "q-sleep"));
        let running = std::thread::spawn(move || rejection(&webview, "db_execute", sleep));
        std::thread::sleep(std::time::Duration::from_millis(400));
        assert_eq!(ipc.ok("db_cancel", json!({ "queryId": "q-sleep" })), Value::Null);
        let cancelled = running.join().unwrap();
        assert_eq!((cancelled["code"].as_str(), cancelled["mysqlCode"].as_u64()), (Some("CANCELLED"), Some(1317)), "{cancelled}");

        // --- export / files ---
        let csv = ipc.dir.path().join("out.csv");
        let written = ipc.ok("db_export_csv", json!({ "dsId": ds_id, "schema": null, "sql": "SELECT id, status FROM orders WHERE id <= 3 ORDER BY id", "path": csv, "queryId": "x1" }));
        assert_eq!(written, json!(3));
        assert_eq!(std::fs::read_to_string(&csv).unwrap(), "id,status\r\n1,NEW\r\n2,PAID\r\n3,SHIPPED\r\n");
        let e = ipc.err("db_export_csv", json!({ "dsId": ds_id, "schema": "shop", "sql": "DELETE FROM orders", "path": csv, "queryId": "x2" }));
        assert_eq!(e["code"], "READ_ONLY");

        let txt = ipc.dir.path().join("copy.txt");
        assert_eq!(ipc.ok("save_text_file", json!({ "path": txt, "contents": "a\tb\n" })), Value::Null);
        assert_eq!(std::fs::read_to_string(&txt).unwrap(), "a\tb\n");
        let e = ipc.err("save_text_file", json!({ "path": ipc.dir.path().join("missing").join("x"), "contents": "" }));
        assert_eq!(e["code"], "IO");

        // --- read-only flag, enforced by the backend ---
        let mut read_only = ds.clone();
        read_only["readOnly"] = json!(true);
        read_only["password"] = Value::Null; // keep the stored password
        assert_eq!(ipc.ok("ds_save", json!({ "input": read_only }))["readOnly"], true);
        let e = ipc.err("db_execute", req(json!("console-1"), "UPDATE orders SET qty = qty", 500, "q5"));
        assert_eq!(e, json!({ "code": "READ_ONLY", "message": e["message"], "mysqlCode": null, "sqlState": null }));
        assert_eq!(ipc.ok("db_execute", req(Value::Null, "SELECT COUNT(*) FROM orders", 500, "q6"))["rows"], json!([["20000"]]));

        // --- closing ---
        assert_eq!(ipc.ok("db_close_session", json!({ "dsId": ds_id, "sessionId": "console-1" })), Value::Null);
        assert_eq!(ipc.ok("db_disconnect", json!({ "dsId": ds_id })), Value::Null);
        assert_eq!(ipc.err("db_execute", req(Value::Null, "SELECT 1", 500, "q7"))["code"], "NOT_CONNECTED");

        // --- password prompts ---
        let mut ask = ds.clone();
        ask["savePassword"] = json!(false);
        ask["password"] = Value::Null;
        ipc.ok("ds_save", json!({ "input": ask }));
        assert_eq!(ipc.err("db_connect", json!({ "dsId": ds_id, "password": null }))["code"], "PASSWORD_REQUIRED");
        let e = ipc.err("db_connect", json!({ "dsId": ds_id, "password": "wrong" }));
        assert_eq!((e["code"].as_str(), e["mysqlCode"].as_u64(), e["sqlState"].as_str()), (Some("MYSQL"), Some(1045), Some("28000")));
        assert_eq!(keys(&ipc.ok("db_connect", json!({ "dsId": ds_id, "password": common::PASSWORD }))), ["currentUser", "isMariaDb", "version"]);

        assert_eq!(ipc.ok("ds_delete", json!({ "id": ds_id })), Value::Null);
        assert_eq!(ipc.ok("ds_list", json!({})), json!([]));
        assert_eq!(ipc.err("db_schemas", json!({ "dsId": ds_id }))["code"], "NOT_CONNECTED");
    }
}

/// The command names used by the frontend (`invoke<…>("name"` in `src/api/db.ts`) are exactly
/// the ones registered here.
#[test]
fn command_names_match_the_frontend() {
    let db_ts = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("src").join("api").join("db.ts");
    let Ok(source) = std::fs::read_to_string(&db_ts) else {
        eprintln!("NOTE: {} not found — skipping the comparison with the frontend", db_ts.display());
        return;
    };
    let mut used: Vec<&str> = source
        .lines()
        .filter(|line| line.contains("invoke<"))
        .filter_map(|line| {
            let rest = &line[line.find(">(\"")? + 3..];
            Some(&rest[..rest.find('"')?])
        })
        .collect();
    used.sort_unstable();
    used.dedup();
    assert_eq!(used, sorted(COMMANDS), "commands in src/api/db.ts vs. commands registered in src-tauri/src/lib.rs");
    // and every one of them is really registered: an unknown command is answered differently
    let ipc = Ipc::new();
    for cmd in COMMANDS {
        if let Err(e) = ipc.invoke(cmd, json!({})) {
            let text = e.to_string();
            assert!(!text.contains("not found") && !text.contains("not allowed"), "{cmd}: {text}");
        }
    }
}
