//! Running one statement: row limit, cancellation, and keeping the connection usable afterwards.

use crate::conn::{Connected, in_time, quit, quote_ident};
use crate::error::{DbError, DbResult, ER_QUERY_INTERRUPTED};
use crate::sql_guard::Inspection;
use crate::value::{self, GRID_BINARY_LIMIT, Render, ResultColumn};
use mysql_async::Conn;
use mysql_async::prelude::Queryable;
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;

/// `ExecRequest` in `src/api/types.ts`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecRequest {
    pub ds_id: String,
    /// a console's dedicated server session; `None` = borrow a pooled connection
    pub session_id: Option<String>,
    /// schema to make current before running; `None` = leave as is
    pub schema: Option<String>,
    /// exactly one statement
    pub sql: String,
    /// rows to return at most
    #[serde(deserialize_with = "row_limit")]
    pub max_rows: usize,
    /// caller-chosen id for `db_cancel`
    pub query_id: String,
}

/// Accepts any JSON number for `maxRows` (JavaScript may send a float, a huge value, or `null`
/// for `Infinity`) and clamps it instead of rejecting the call.
fn row_limit<'de, D: Deserializer<'de>>(d: D) -> Result<usize, D::Error> {
    Ok(match Option::<f64>::deserialize(d)? {
        None => usize::MAX,
        Some(n) if n.is_nan() || n <= 0.0 => 0,
        Some(n) if n >= usize::MAX as f64 => usize::MAX,
        Some(n) => n as usize,
    })
}

/// `QueryResult` in `src/api/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum QueryResult {
    #[serde(rename_all = "camelCase")]
    Rows {
        columns: Vec<ResultColumn>,
        rows: Vec<Vec<Option<String>>>,
        /// the statement produced more than `maxRows` rows
        truncated: bool,
        elapsed_ms: u64,
    },
    #[serde(rename_all = "camelCase")]
    Update { affected_rows: u64, last_insert_id: Option<u64>, elapsed_ms: u64 },
}

/// A statement in flight, findable by its query id so that `db_cancel` can stop it without
/// touching any lock the statement itself holds.
pub struct Running {
    owner: Arc<Connected>,
    session_id: Option<String>,
    /// server connection id once the statement has a connection (0 before)
    connection_id: AtomicU32,
    cancel: watch::Sender<bool>,
    done: watch::Sender<bool>,
    /// Held while a `KILL QUERY` for this statement is being sent. The statement takes it once
    /// it is over, so no kill can still arrive after the connection went back to work.
    kill_lock: tokio::sync::Mutex<()>,
    /// we sent a `KILL QUERY` ourselves (to stop the rest of a truncated result)
    self_killed: AtomicBool,
}

impl Running {
    fn new(owner: Arc<Connected>, session_id: Option<String>) -> Running {
        Running {
            owner,
            session_id,
            connection_id: AtomicU32::new(0),
            cancel: watch::Sender::new(false),
            done: watch::Sender::new(false),
            kill_lock: tokio::sync::Mutex::new(()),
            self_killed: AtomicBool::new(false),
        }
    }

    pub fn owner(&self) -> &Arc<Connected> {
        &self.owner
    }

    pub fn is_cancelled(&self) -> bool {
        *self.cancel.borrow()
    }

    /// Resolves once `cancel` was called.
    pub async fn cancelled(&self) {
        let mut rx = self.cancel.subscribe();
        let _ = rx.wait_for(|c| *c).await;
    }

    fn finish(&self) {
        self.done.send_replace(true);
    }

    /// Stops the statement: `KILL QUERY` on its connection, repeated until the statement returns
    /// (the first one can land just before the server starts on the statement). A statement that
    /// has no connection yet gives up on its own when it sees the flag.
    pub async fn cancel(&self) -> DbResult<()> {
        self.cancel.send_replace(true);
        let _kill = self.kill_lock.lock().await;
        let mut done = self.done.subscribe();
        for _ in 0..20 {
            if *done.borrow() {
                break;
            }
            let id = self.connection_id.load(Ordering::SeqCst);
            if id != 0 {
                self.owner.kill_query(id).await?;
            }
            if tokio::time::timeout(Duration::from_millis(500), done.wait_for(|d| *d)).await.is_ok() {
                break;
            }
        }
        Ok(())
    }

    /// The statement is over (however it ended) and its connection is about to be reused.
    /// Waits for a kill that is on its way and clears a kill flag that may have been left on
    /// the idle connection, then says whether the connection is still good.
    async fn settle(&self, conn: &mut Conn, failed: Option<&mysql_async::Error>) -> bool {
        self.finish();
        if failed.is_some_and(mysql_async::Error::is_fatal) {
            return false;
        }
        if self.is_cancelled() || self.self_killed.load(Ordering::SeqCst) {
            let _kill = self.kill_lock.lock().await;
            return match in_time(conn.query_drop("DO 0")).await {
                Some(Ok(())) => true,
                Some(Err(mysql_async::Error::Server(e))) => e.code == ER_QUERY_INTERRUPTED,
                _ => false,
            };
        }
        // A server error usually leaves the connection fine (syntax error, …) but it can also be
        // the server's last word before closing it (killed, idle timeout). Ask.
        failed.is_none() || matches!(in_time(conn.ping()).await, Some(Ok(())))
    }
}

/// Statements in flight by query id.
#[derive(Default)]
pub struct Registry(Mutex<HashMap<String, Arc<Running>>>);

impl Registry {
    pub fn register(&self, query_id: &str, owner: Arc<Connected>, session_id: Option<String>) -> Registration<'_> {
        let running = Arc::new(Running::new(owner, session_id));
        self.0.lock().unwrap().insert(query_id.to_string(), running.clone());
        Registration { registry: self, query_id: query_id.to_string(), running }
    }

    pub fn get(&self, query_id: &str) -> Option<Arc<Running>> {
        self.0.lock().unwrap().get(query_id).cloned()
    }

    /// Statements running on `owner` — all of them, or those of one console session.
    pub fn running_on(&self, owner: &Arc<Connected>, session_id: Option<&str>) -> Vec<Arc<Running>> {
        self.0
            .lock()
            .unwrap()
            .values()
            .filter(|r| Arc::ptr_eq(&r.owner, owner) && session_id.is_none_or(|s| r.session_id.as_deref() == Some(s)))
            .cloned()
            .collect()
    }

    pub fn len(&self) -> usize {
        self.0.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Keeps a statement registered; dropping it (on any exit path) unregisters.
pub struct Registration<'a> {
    registry: &'a Registry,
    query_id: String,
    pub running: Arc<Running>,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        let mut map = self.registry.0.lock().unwrap();
        if map.get(&self.query_id).is_some_and(|r| Arc::ptr_eq(r, &self.running)) {
            map.remove(&self.query_id);
        }
        drop(map);
        self.running.finish();
    }
}

/// What can go wrong while a statement runs: the driver's error (kept as is, because whether
/// it is fatal decides the fate of the connection) or one of ours.
pub enum Failure {
    Driver(mysql_async::Error),
    /// our own error; the connection is in a clean state
    Other(DbError),
    /// our own error with a result still unread: the connection must not be reused
    Unusable(DbError),
}

impl Failure {
    pub fn driver(&self) -> Option<&mysql_async::Error> {
        match self {
            Failure::Driver(e) => Some(e),
            Failure::Other(_) | Failure::Unusable(_) => None,
        }
    }
}

impl From<mysql_async::Error> for Failure {
    fn from(e: mysql_async::Error) -> Self {
        Failure::Driver(e)
    }
}

impl From<DbError> for Failure {
    fn from(e: DbError) -> Self {
        Failure::Other(e)
    }
}

impl From<std::io::Error> for Failure {
    fn from(e: std::io::Error) -> Self {
        Failure::Other(e.into())
    }
}

impl From<Failure> for DbError {
    fn from(f: Failure) -> Self {
        match f {
            Failure::Driver(e) => e.into(),
            Failure::Other(e) | Failure::Unusable(e) => e,
        }
    }
}

/// Where a statement gets its connection from.
pub enum Target<'a> {
    /// a pooled connection, returned afterwards
    Pool,
    /// the dedicated connection of a console session (opened on first use)
    Session(&'a str),
}

/// Runs `body` on a connection of `owner` with `schema` made current, wired up for
/// cancellation through `running`. `body` returns its value and whether the connection is
/// still in a clean state. Afterwards the connection goes back to where it came from, or is
/// closed if it is no longer good — a console session then reconnects on its next statement.
pub async fn with_connection<T>(
    running: &Running,
    target: Target<'_>,
    schema: Option<&str>,
    reset_after: bool,
    body: impl AsyncFnOnce(&mut Conn) -> Result<(T, bool), Failure>,
) -> DbResult<T> {
    let owner = running.owner.clone();
    match target {
        Target::Pool => {
            // waiting for a free connection and connecting can be cancelled by walking away
            let mut lease = tokio::select! {
                lease = owner.checkout() => lease?,
                _ = running.cancelled() => return Err(DbError::cancelled()),
            };
            // session-less statements start from the data source's default schema
            let wanted = schema.or(owner.ds.database.as_deref());
            let switch = wanted.filter(|w| lease.schema.as_deref() != Some(*w));
            let done = on_connection(running, lease.conn(), switch, body).await;
            if done.schema_applied {
                lease.schema = switch.map(str::to_string);
            }
            if done.reusable {
                lease.release(reset_after);
            }
            done.result
        }
        Target::Session(id) => {
            let session = owner.session(id)?;
            let mut state = tokio::select! {
                state = session.lock() => state,
                _ = running.cancelled() => return Err(DbError::cancelled()),
            };
            if session.is_closed() {
                return Err(DbError::other("The console session was closed"));
            }
            if state.conn.is_none() {
                let conn = tokio::select! {
                    conn = owner.open_conn() => conn?,
                    _ = running.cancelled() => return Err(DbError::cancelled()),
                };
                state.conn = Some(conn);
                state.schema = None;
            }
            // `USE` only when the requested schema changes, so a `USE` typed in the console sticks
            let switch = schema.filter(|s| state.schema.as_deref() != Some(*s));
            let conn = state.conn.as_mut().expect("the session connection was opened above");
            let done = on_connection(running, conn, switch, body).await;
            if !done.reusable {
                // dead or in an unknown state: drop it, the next statement gets a new one
                state.conn = None;
                state.schema = None;
            } else if done.schema_applied {
                state.schema = switch.map(str::to_string);
            }
            if session.is_closed()
                && let Some(conn) = state.conn.take()
            {
                quit(conn).await;
            }
            done.result
        }
    }
}

struct Done<T> {
    result: DbResult<T>,
    /// the connection can run another statement
    reusable: bool,
    /// the `USE` for the requested schema went through
    schema_applied: bool,
}

async fn on_connection<T>(
    running: &Running,
    conn: &mut Conn,
    schema: Option<&str>,
    body: impl AsyncFnOnce(&mut Conn) -> Result<(T, bool), Failure>,
) -> Done<T> {
    running.connection_id.store(conn.id(), Ordering::SeqCst);
    let mut schema_applied = false;
    let outcome: Result<(T, bool), Failure> = async {
        if let Some(schema) = schema {
            conn.query_drop(format!("USE {}", quote_ident(schema))).await?;
            schema_applied = true;
        }
        if running.is_cancelled() {
            return Err(DbError::cancelled().into());
        }
        body(conn).await
    }
    .await;
    let settled = if matches!(outcome, Err(Failure::Unusable(_))) {
        running.finish();
        false
    } else {
        running.settle(conn, outcome.as_ref().err().and_then(Failure::driver)).await
    };
    match outcome {
        Ok((value, clean)) => Done { result: Ok(value), reusable: clean && settled, schema_applied },
        Err(f) => Done { result: Err(f.into()), reusable: settled, schema_applied },
    }
}

/// Executes one statement and reads at most `max_rows` rows of its result.
pub async fn execute(running: &Running, req: &ExecRequest, inspection: &Inspection) -> DbResult<QueryResult> {
    let target = match &req.session_id {
        Some(id) => Target::Session(id),
        None => Target::Pool,
    };
    // Only a statement that just reads may be stopped with KILL QUERY once enough rows arrived.
    let kill_safe = inspection.read_only;
    // A pooled connection is cleaned before reuse unless the statement cannot have left anything
    // behind (SET and USE are "read-only" but change the session).
    let reset_after = !inspection.read_only || matches!(inspection.keyword.as_deref(), Some("SET" | "USE"));
    let result = with_connection(running, target, req.schema.as_deref(), reset_after, async |conn: &mut Conn| fetch(running, conn, &req.sql, req.max_rows, kill_safe).await).await?;
    // A stopped statement does not always end in an error: MySQL lets an interrupted
    // `SELECT SLEEP(n)` return normally, and Stop can arrive as the last row leaves. Rows that
    // come back after Stop are dropped; the outcome of a statement that changed data is kept.
    match result {
        QueryResult::Rows { .. } if kill_safe && running.is_cancelled() => Err(DbError::cancelled()),
        other => Ok(other),
    }
}

async fn fetch(running: &Running, conn: &mut Conn, sql: &str, max_rows: usize, kill_safe: bool) -> Result<(QueryResult, bool), Failure> {
    let connection_id = conn.id();
    let started = Instant::now();
    let mut result = conn.query_iter(sql).await?;
    let columns: Vec<(ResultColumn, Render)> = result.columns_ref().iter().map(value::describe).collect();
    if columns.is_empty() {
        let (affected_rows, last_insert_id) = (result.affected_rows(), result.last_insert_id());
        let elapsed_ms = elapsed_ms(started);
        // a CALL can carry more result sets after this one
        result.drop_result().await?;
        return Ok((QueryResult::Update { affected_rows, last_insert_id, elapsed_ms }, true));
    }

    let mut rows: Vec<Vec<Option<String>>> = Vec::new();
    let mut truncated = false;
    while let Some(row) = result.next().await? {
        if rows.len() >= max_rows {
            // this is row maxRows + 1: enough to know there is more
            truncated = true;
            break;
        }
        rows.push(row.unwrap().into_iter().zip(&columns).map(|(v, (_, render))| value::cell(v, *render, Some(GRID_BINARY_LIMIT))).collect());
    }
    let elapsed_ms = elapsed_ms(started);

    // The rest of the result must be off the wire before the connection can run anything else.
    let clean = if truncated && kill_safe {
        // Reading it all could take as long as the full query, so the statement is stopped on
        // the server first; what is already in flight ends with error 1317 or with the last row.
        running.self_killed.store(true, Ordering::SeqCst);
        let _ = running.owner.kill_query(connection_id).await;
        !matches!(result.drop_result().await, Err(e) if e.is_fatal())
    } else {
        // Not safe to kill (it may be changing data) or nothing left: read to the end.
        result.drop_result().await?;
        true
    };
    let columns = columns.into_iter().map(|(c, _)| c).collect();
    Ok((QueryResult::Rows { columns, rows, truncated, elapsed_ms }, clean))
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::value::Category;

    #[test]
    fn request_deserializes_from_the_frontend_shape() {
        let req: ExecRequest =
            serde_json::from_value(serde_json::json!({ "dsId": "d", "sessionId": null, "schema": "shop", "sql": "SELECT 1", "maxRows": 500, "queryId": "q" })).unwrap();
        assert_eq!((req.ds_id.as_str(), req.session_id, req.schema.as_deref(), req.max_rows, req.query_id.as_str()), ("d", None, Some("shop"), 500, "q"));
    }

    #[test]
    fn max_rows_tolerates_what_javascript_sends() {
        let with = |n: serde_json::Value| {
            serde_json::from_value::<ExecRequest>(serde_json::json!({ "dsId": "d", "sessionId": "s", "schema": null, "sql": "x", "maxRows": n, "queryId": "q" })).unwrap().max_rows
        };
        assert_eq!(with(serde_json::json!(10)), 10);
        assert_eq!(with(serde_json::json!(10.9)), 10);
        assert_eq!(with(serde_json::json!(-1)), 0);
        assert_eq!(with(serde_json::json!(9007199254740991u64)), 9007199254740991);
        assert_eq!(with(serde_json::json!(1e300)), usize::MAX);
        // JSON.stringify(Infinity) === "null"
        assert_eq!(with(serde_json::Value::Null), usize::MAX);
    }

    #[test]
    fn results_serialize_to_the_contract_shape() {
        let rows = QueryResult::Rows {
            columns: vec![ResultColumn { name: "id".into(), type_name: "BIGINT UNSIGNED".into(), category: Category::Number, table: Some("orders".into()) }],
            rows: vec![vec![Some("18446744073709551615".into())], vec![None]],
            truncated: true,
            elapsed_ms: 12,
        };
        assert_eq!(
            serde_json::to_value(&rows).unwrap(),
            serde_json::json!({
                "kind": "rows",
                "columns": [{ "name": "id", "typeName": "BIGINT UNSIGNED", "category": "number", "table": "orders" }],
                "rows": [["18446744073709551615"], [null]],
                "truncated": true,
                "elapsedMs": 12
            })
        );
        let update = QueryResult::Update { affected_rows: 3, last_insert_id: None, elapsed_ms: 1 };
        assert_eq!(serde_json::to_value(&update).unwrap(), serde_json::json!({ "kind": "update", "affectedRows": 3, "lastInsertId": null, "elapsedMs": 1 }));
    }
}
