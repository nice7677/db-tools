//! Shared by the integration tests. They run against the throwaway containers of
//! `dev/docker-compose.yml`: MariaDB on 127.0.0.1:4307 (required) and MySQL on 127.0.0.1:4308
//! (used when it is up). Nothing else is ever contacted, passwords go to a `MemoryStore`, and
//! the only objects created live in scratch schemas named `dbtools_it_…`.
#![allow(dead_code)]

use db_tools_lib::conn;
use db_tools_lib::datasource::{DataSource, DataSourceInput, DbKind};
use db_tools_lib::error::DbResult;
use db_tools_lib::exec::{ExecRequest, QueryResult};
use db_tools_lib::secrets::MemoryStore;
use db_tools_lib::state::AppState;
use db_tools_lib::value::ResultColumn;
use mysql_async::prelude::Queryable;
use std::net::{SocketAddr, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

pub const PASSWORD: &str = "dbtools";

#[derive(Debug, Clone, Copy)]
pub struct Server {
    pub name: &'static str,
    pub port: u32,
    pub is_maria_db: bool,
}

const MARIADB: Server = Server { name: "MariaDB 11 (4307)", port: 4307, is_maria_db: true };
const MYSQL: Server = Server { name: "MySQL 8.4 (4308)", port: 4308, is_maria_db: false };

fn reachable(port: u32) -> bool {
    let addr: SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();
    TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_ok()
}

/// The servers every integration test loops over.
pub fn servers() -> Vec<Server> {
    assert!(reachable(MARIADB.port), "the MariaDB test container is not reachable on 127.0.0.1:4307 — start it with `docker compose -f dev/docker-compose.yml up -d`");
    let mut out = vec![MARIADB];
    if reachable(MYSQL.port) {
        out.push(MYSQL);
    } else {
        eprintln!("NOTE: MySQL test container (127.0.0.1:4308) is not reachable — running against MariaDB only");
    }
    out
}

static COUNTER: AtomicU32 = AtomicU32::new(0);

/// A name that no other test (or test run) uses.
pub fn unique(prefix: &str) -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos();
    format!("{prefix}{:x}_{:x}_{}", std::process::id(), nanos, COUNTER.fetch_add(1, Ordering::SeqCst))
}

/// One backend (`AppState`) with its own config directory and in-memory secret store.
pub struct Harness {
    pub state: AppState,
    pub secrets: Arc<MemoryStore>,
    pub dir: tempfile::TempDir,
    pub server: Server,
}

impl Harness {
    pub fn new(server: Server) -> Harness {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Arc::new(MemoryStore::new());
        let state = AppState::new(dir.path().join("datasources.json"), secrets.clone());
        Harness { state, secrets, dir, server }
    }

    /// The settings of a data source for this server (root, default schema `shop`, password saved).
    pub fn input(&self) -> DataSourceInput {
        DataSourceInput {
            ds: DataSource {
                id: String::new(),
                name: self.server.name.to_string(),
                kind: if self.server.is_maria_db { DbKind::Mariadb } else { DbKind::Mysql },
                host: "127.0.0.1".into(),
                port: self.server.port,
                user: "root".into(),
                database: Some("shop".into()),
                read_only: false,
                save_password: true,
                use_ssl: false,
            },
            password: Some(PASSWORD.into()),
        }
    }

    /// Saves a data source (after `tweak`) and connects it. Returns its id.
    pub async fn connect_with(&self, tweak: impl FnOnce(&mut DataSourceInput)) -> String {
        let mut input = self.input();
        tweak(&mut input);
        let ds = self.state.ds_save(input).await.unwrap();
        self.state.connect(&ds.id, None).await.unwrap_or_else(|e| panic!("connect to {}: {e}", self.server.name));
        ds.id
    }

    pub async fn connect(&self) -> String {
        self.connect_with(|_| {}).await
    }

    pub fn request(ds: &str, session: Option<&str>, schema: Option<&str>, sql: &str, max_rows: usize) -> ExecRequest {
        ExecRequest {
            ds_id: ds.to_string(),
            session_id: session.map(str::to_string),
            schema: schema.map(str::to_string),
            sql: sql.to_string(),
            max_rows,
            query_id: unique("q"),
        }
    }

    /// Runs a statement on a pooled connection with schema `shop`.
    pub async fn exec(&self, ds: &str, sql: &str) -> DbResult<QueryResult> {
        self.state.execute(Self::request(ds, None, Some("shop"), sql, 10_000)).await
    }

    /// Runs a statement in a console session (schema left as is).
    pub async fn exec_in(&self, ds: &str, session: &str, sql: &str) -> DbResult<QueryResult> {
        self.state.execute(Self::request(ds, Some(session), None, sql, 10_000)).await
    }

    /// The rows of a pooled statement that must succeed.
    pub async fn rows(&self, ds: &str, sql: &str) -> Vec<Vec<Option<String>>> {
        rows(self.exec(ds, sql).await.unwrap_or_else(|e| panic!("{sql}: {e}"))).1
    }

    /// First cell of a pooled statement that must succeed.
    pub async fn scalar(&self, ds: &str, sql: &str) -> Option<String> {
        self.rows(ds, sql).await.into_iter().next().and_then(|r| r.into_iter().next()).flatten()
    }

    /// First cell of a statement in a console session.
    pub async fn scalar_in(&self, ds: &str, session: &str, sql: &str) -> Option<String> {
        rows(self.exec_in(ds, session, sql).await.unwrap_or_else(|e| panic!("{sql}: {e}"))).1.into_iter().next().and_then(|r| r.into_iter().next()).flatten()
    }

    /// Creates an empty scratch schema; it is dropped when the returned guard goes out of scope.
    pub async fn scratch(&self, ds: &str) -> Scratch {
        self.scratch_named(ds, unique("dbtools_it_")).await
    }

    /// A scratch schema with a chosen name (which must start with `dbtools_it_`).
    pub async fn scratch_named(&self, ds: &str, name: String) -> Scratch {
        assert!(name.starts_with("dbtools_it_"));
        let scratch = Scratch { name, port: self.server.port };
        self.exec(ds, &format!("CREATE DATABASE {}", scratch.quoted())).await.unwrap();
        scratch
    }
}

/// Columns, rows and the truncated flag of a row result.
pub fn rows(result: QueryResult) -> (Vec<ResultColumn>, Vec<Vec<Option<String>>>, bool) {
    match result {
        QueryResult::Rows { columns, rows, truncated, .. } => (columns, rows, truncated),
        other => panic!("expected rows, got {other:?}"),
    }
}

pub fn affected(result: QueryResult) -> (u64, Option<u64>) {
    match result {
        QueryResult::Update { affected_rows, last_insert_id, .. } => (affected_rows, last_insert_id),
        other => panic!("expected an update count, got {other:?}"),
    }
}

/// A connection that does not go through the backend under test — for looking at the server
/// from outside (is that connection gone?) and for cleaning up.
pub async fn outside_conn(port: u32) -> mysql_async::Conn {
    assert!(port == 4307 || port == 4308, "tests only ever talk to the throwaway containers");
    let ds = DataSource {
        id: String::new(),
        name: "outside".into(),
        kind: DbKind::Mysql,
        host: "127.0.0.1".into(),
        port,
        user: "root".into(),
        database: None,
        read_only: false,
        save_password: false,
        use_ssl: false,
    };
    conn::open(&conn::opts_for(&ds, PASSWORD)).await.unwrap()
}

/// Whether the server still has a connection with this id.
pub async fn connection_exists(port: u32, id: &str) -> bool {
    let mut c = outside_conn(port).await;
    let n: Option<u64> = c.exec_first("SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE ID = ?", (id,)).await.unwrap();
    let _ = c.disconnect().await;
    n.unwrap_or(0) > 0
}

/// Waits (briefly) until the server no longer lists the connection.
pub async fn wait_until_gone(port: u32, id: &str) -> bool {
    for _ in 0..40 {
        if !connection_exists(port, id).await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

/// A schema created by a test; dropped again when the guard is dropped, also when the test fails.
pub struct Scratch {
    pub name: String,
    port: u32,
}

impl Scratch {
    /// The schema name, backtick-quoted.
    pub fn quoted(&self) -> String {
        format!("`{}`", self.name.replace('`', "``"))
    }

    /// `` `schema`.`table` ``
    pub fn table(&self, table: &str) -> String {
        format!("{}.`{}`", self.quoted(), table.replace('`', "``"))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        assert!(self.name.starts_with("dbtools_it_"));
        let (name, port) = (self.name.clone(), self.port);
        // own thread + runtime: Drop cannot await, and the test's runtime may be unwinding
        let _ = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
            rt.block_on(async {
                let mut c = outside_conn(port).await;
                let _ = c.query_drop(format!("DROP DATABASE IF EXISTS `{}`", name.replace('`', "``"))).await;
                let _ = c.disconnect().await;
            });
        })
        .join();
    }
}
