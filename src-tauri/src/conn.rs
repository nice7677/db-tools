//! Connections of one connected data source: a small pool for metadata and session-less
//! statements, one dedicated connection per console session, and a control connection for
//! `KILL QUERY`.
//!
//! The pool is hand-rolled on plain `mysql_async::Conn`s instead of `mysql_async::Pool` because
//! disconnecting must not wait for running statements, and a statement that is stopped half-way
//! has to decide for itself whether its connection is still good.

use crate::datasource::DataSource;
use crate::error::{DbError, DbResult};
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Opts, OptsBuilder, SslOpts};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// `ServerInfo` in `src/api/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    /// e.g. "11.4.2-MariaDB-ubu2404" or "8.4.3"
    pub version: String,
    pub is_maria_db: bool,
    /// e.g. "root@172.17.0.1"
    pub current_user: String,
}

/// Second guard of a read-only data source: every transaction of the session is read-only.
/// It is a `setup` statement, so the driver runs it again after a connection reset.
pub const READ_ONLY_SESSION: &str = "SET SESSION TRANSACTION READ ONLY";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Session-less statements that may run at once on one data source; more wait their turn.
const MAX_POOLED: usize = 12;
/// Idle pooled connections kept open.
const MAX_IDLE: usize = 4;
/// An idle connection older than this is pinged before it is handed out.
const PING_IF_IDLE_FOR: Duration = Duration::from_secs(5);
/// Housekeeping round trips (ping, reset, KILL) give up after this long, so a server that
/// stopped answering cannot hold a pool slot or a cancel forever.
pub const HOUSEKEEPING_TIMEOUT: Duration = Duration::from_secs(10);
/// `ER_NO_SUCH_THREAD`: the connection to kill is already gone.
const ER_NO_SUCH_THREAD: u16 = 1094;

/// Driver options for a data source. Multi-statement text is rejected before it reaches the
/// driver (see `sql_guard`), because this driver always negotiates `CLIENT_MULTI_STATEMENTS`.
pub fn opts_for(ds: &DataSource, password: &str) -> Opts {
    let mut b = OptsBuilder::default()
        .ip_or_hostname(ds.host.clone())
        .tcp_port(u16::try_from(ds.port).unwrap_or(3306))
        .user(Some(ds.user.clone()))
        .pass(Some(password.to_string()))
        .db_name(ds.database.clone())
        // never swap the TCP connection for a local socket found through @@socket
        .prefer_socket(false)
        .tcp_keepalive(Some(Duration::from_secs(60)))
        .connect_attribute("program_name", "db-tools");
    if ds.use_ssl {
        // TLS is required; the certificate is deliberately not verified (self-signed servers)
        b = b.ssl_opts(SslOpts::default().with_danger_accept_invalid_certs(true).with_danger_skip_domain_validation(true));
    }
    if ds.read_only {
        b = b.setup(vec![READ_ONLY_SESSION]);
    }
    b.into()
}

/// Opens one connection (with a timeout, so an unreachable host does not hang the caller).
pub async fn open(opts: &Opts) -> DbResult<Conn> {
    match tokio::time::timeout(CONNECT_TIMEOUT, Conn::new(opts.clone())).await {
        Ok(conn) => Ok(conn?),
        Err(_) => Err(DbError::io(format!("Connection to {}:{} timed out", opts.ip_or_hostname(), opts.tcp_port()))),
    }
}

/// `Some(output)` if `work` finished within the housekeeping timeout.
pub async fn in_time<T>(work: impl Future<Output = T>) -> Option<T> {
    tokio::time::timeout(HOUSEKEEPING_TIMEOUT, work).await.ok()
}

/// Says goodbye to the server and closes the socket; never waits long.
pub async fn quit(conn: Conn) {
    let _ = tokio::time::timeout(Duration::from_secs(3), conn.disconnect()).await;
}

pub async fn server_info(conn: &mut Conn) -> DbResult<ServerInfo> {
    let row: Option<(String, String)> = conn.query_first("SELECT VERSION(), USER()").await?;
    let (version, current_user) = row.ok_or_else(|| DbError::other("The server did not report its version"))?;
    Ok(ServerInfo { is_maria_db: version.to_ascii_lowercase().contains("mariadb"), version, current_user })
}

/// Connects, asks the server who it is, and leaves nothing behind.
pub async fn test(ds: &DataSource, password: &str) -> DbResult<ServerInfo> {
    let mut conn = open(&opts_for(ds, password)).await?;
    let info = server_info(&mut conn).await;
    quit(conn).await;
    info
}

/// Backtick-quotes an identifier.
pub fn quote_ident(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

struct Idle {
    conn: Conn,
    since: Instant,
    /// the schema that is current on the connection, when known
    schema: Option<String>,
}

/// A console's dedicated connection. The lock is held for the whole statement, so statements
/// of one console run one after another.
pub struct Session {
    state: tokio::sync::Mutex<SessionState>,
    closed: AtomicBool,
}

#[derive(Default)]
pub struct SessionState {
    /// `None` until the first statement, and again after the connection died
    pub conn: Option<Conn>,
    /// the schema last made current on request of the frontend
    pub schema: Option<String>,
}

impl Session {
    pub async fn lock(&self) -> tokio::sync::MutexGuard<'_, SessionState> {
        self.state.lock().await
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Closes the connection now if no statement is using it; a running statement closes it
    /// when it finishes (see `exec`), and dropping the last reference closes it in any case.
    async fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        if let Ok(mut state) = self.state.try_lock()
            && let Some(conn) = state.conn.take()
        {
            quit(conn).await;
        }
    }
}

/// Everything that is open for one connected data source.
pub struct Connected {
    /// the data source as it was when these connections were configured
    pub ds: DataSource,
    pub info: ServerInfo,
    opts: Opts,
    idle: Mutex<Vec<Idle>>,
    permits: Arc<Semaphore>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// reused for `KILL QUERY`
    control: tokio::sync::Mutex<Option<Conn>>,
    closed: AtomicBool,
}

impl Connected {
    pub fn new(ds: DataSource, password: &str, info: ServerInfo) -> Connected {
        Connected {
            opts: opts_for(&ds, password),
            ds,
            info,
            idle: Mutex::new(Vec::new()),
            permits: Arc::new(Semaphore::new(MAX_POOLED)),
            sessions: Mutex::new(HashMap::new()),
            control: tokio::sync::Mutex::new(None),
            closed: AtomicBool::new(false),
        }
    }

    /// Connects and keeps the first connection for the pool.
    pub async fn connect(ds: DataSource, password: &str) -> DbResult<Arc<Connected>> {
        let mut conn = open(&opts_for(&ds, password)).await?;
        let info = match server_info(&mut conn).await {
            Ok(info) => info,
            Err(e) => {
                quit(conn).await;
                return Err(e);
            }
        };
        let connected = Arc::new(Connected::new(ds, password, info));
        let schema = connected.ds.database.clone();
        connected.put_back(conn, schema);
        Ok(connected)
    }

    /// The password these connections use — the in-memory copy for data sources that do not save it.
    pub fn password(&self) -> String {
        self.opts.pass().unwrap_or_default().to_string()
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// A new connection with this data source's settings (console sessions use this).
    pub async fn open_conn(&self) -> DbResult<Conn> {
        if self.is_closed() {
            return Err(DbError::not_connected());
        }
        open(&self.opts).await
    }

    /// Borrows a pooled connection, opening one if none is idle.
    pub async fn checkout(self: &Arc<Self>) -> DbResult<Lease> {
        let permit = self.permits.clone().acquire_owned().await.map_err(|_| DbError::not_connected())?;
        loop {
            let next = self.idle.lock().unwrap().pop();
            let Some(Idle { mut conn, since, schema }) = next else { break };
            // a connection that sat idle may have been closed by the server (restart, wait_timeout)
            if since.elapsed() < PING_IF_IDLE_FOR || matches!(in_time(conn.ping()).await, Some(Ok(()))) {
                return Ok(Lease { conn: Some(conn), schema, owner: self.clone(), _permit: permit });
            }
        }
        let conn = self.open_conn().await?;
        Ok(Lease { conn: Some(conn), schema: self.ds.database.clone(), owner: self.clone(), _permit: permit })
    }

    fn put_back(&self, conn: Conn, schema: Option<String>) {
        if self.is_closed() {
            return; // dropping a connection closes it
        }
        let mut idle = self.idle.lock().unwrap();
        if idle.len() < MAX_IDLE {
            idle.push(Idle { conn, since: Instant::now(), schema });
        }
    }

    /// The console session `id`, created on first use.
    pub fn session(&self, id: &str) -> DbResult<Arc<Session>> {
        if self.is_closed() {
            return Err(DbError::not_connected());
        }
        let mut sessions = self.sessions.lock().unwrap();
        Ok(sessions
            .entry(id.to_string())
            .or_insert_with(|| Arc::new(Session { state: tokio::sync::Mutex::new(SessionState::default()), closed: AtomicBool::new(false) }))
            .clone())
    }

    pub async fn close_session(&self, id: &str) {
        let session = self.sessions.lock().unwrap().remove(id);
        if let Some(session) = session {
            session.close().await;
        }
    }

    pub fn session_count(&self) -> usize {
        self.sessions.lock().unwrap().len()
    }

    /// `KILL QUERY` for a connection of this data source, sent over the control connection.
    /// A connection that is already gone is not an error.
    pub async fn kill_query(&self, connection_id: u32) -> DbResult<()> {
        let sql = format!("KILL QUERY {connection_id}");
        let mut control = self.control.lock().await;
        if let Some(conn) = control.as_mut() {
            match in_time(conn.query_drop(&sql)).await {
                Some(Ok(())) => return Ok(()),
                Some(Err(mysql_async::Error::Server(e))) if e.code == ER_NO_SUCH_THREAD => return Ok(()),
                // the control connection went stale: try once more on a fresh one
                _ => *control = None,
            }
        }
        let mut conn = open(&self.opts).await?;
        let killed = in_time(conn.query_drop(&sql)).await;
        match killed {
            None => Err(DbError::io("The server did not answer the request to stop the statement")),
            Some(result) => {
                if self.is_closed() {
                    quit(conn).await;
                } else {
                    *control = Some(conn);
                }
                match result {
                    Ok(()) => Ok(()),
                    Err(mysql_async::Error::Server(e)) if e.code == ER_NO_SUCH_THREAD => Ok(()),
                    Err(e) => Err(e.into()),
                }
            }
        }
    }

    /// Closes the pool, every console session and the control connection. Statements that are
    /// still running keep their connection until they return (cancel them first).
    pub async fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.permits.close();
        let idle = std::mem::take(&mut *self.idle.lock().unwrap());
        for Idle { conn, .. } in idle {
            quit(conn).await;
        }
        let sessions = std::mem::take(&mut *self.sessions.lock().unwrap());
        for session in sessions.into_values() {
            session.close().await;
        }
        let control = self.control.lock().await.take();
        if let Some(conn) = control {
            quit(conn).await;
        }
    }
}

/// A pooled connection on loan. Dropping the lease closes the connection; `release` returns it.
pub struct Lease {
    conn: Option<Conn>,
    /// The schema that is current on the connection, so a `USE` is only sent when it changes.
    /// `None` = not known.
    pub schema: Option<String>,
    owner: Arc<Connected>,
    _permit: OwnedSemaphorePermit,
}

impl Lease {
    pub fn conn(&mut self) -> &mut Conn {
        self.conn.as_mut().expect("a lease holds its connection until it is released")
    }

    /// Returns the connection to the pool. With `reset`, session state a statement may have
    /// left behind (user variables, temporary tables, an open transaction, changed settings) is
    /// cleared first — in the background, the caller does not wait for it.
    pub fn release(mut self, reset: bool) {
        let Some(mut conn) = self.conn.take() else { return };
        if !reset {
            self.owner.put_back(conn, self.schema.take());
            return;
        }
        tokio::spawn(async move {
            // the lease (and with it the pool slot) is held until the connection is clean
            let lease = self;
            // `Ok(false)`: the server is too old for COM_RESET_CONNECTION — close instead of reusing
            if matches!(in_time(conn.reset()).await, Some(Ok(true))) {
                // whatever the statement did to the current schema, it is no longer known
                lease.owner.put_back(conn, None);
            }
        });
    }

    /// Releases after a metadata query: back to the pool on success, closed on failure.
    pub fn finish<T>(self, result: DbResult<T>) -> DbResult<T> {
        if result.is_ok() {
            self.release(false);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::datasource::DbKind;

    fn ds() -> DataSource {
        DataSource {
            id: "x".into(),
            name: "n".into(),
            kind: DbKind::Mysql,
            host: "db.example.com".into(),
            port: 3307,
            user: "app".into(),
            database: Some("shop".into()),
            read_only: false,
            save_password: false,
            use_ssl: false,
        }
    }

    #[test]
    fn opts_carry_the_data_source_settings() {
        let o = opts_for(&ds(), "pw");
        assert_eq!(o.ip_or_hostname(), "db.example.com");
        assert_eq!(o.tcp_port(), 3307);
        assert_eq!(o.user(), Some("app"));
        assert_eq!(o.pass(), Some("pw"));
        assert_eq!(o.db_name(), Some("shop"));
        assert!(!o.prefer_socket());
        assert!(o.ssl_opts().is_none());
        assert!(o.setup().is_empty());
    }

    #[test]
    fn ssl_and_read_only_are_applied_to_every_connection() {
        let mut d = ds();
        d.use_ssl = true;
        d.read_only = true;
        let o = opts_for(&d, "");
        let ssl = o.ssl_opts().expect("TLS is required");
        assert!(ssl.accept_invalid_certs() && ssl.skip_domain_validation());
        assert_eq!(o.setup(), [READ_ONLY_SESSION.to_string()]);
    }

    #[test]
    fn identifiers_are_backtick_quoted() {
        assert_eq!(quote_ident("orders"), "`orders`");
        assert_eq!(quote_ident("weird `name"), "`weird ``name`");
        assert_eq!(quote_ident("a.b"), "`a.b`");
        assert_eq!(quote_ident("주문 내역"), "`주문 내역`");
    }

    #[test]
    fn server_info_serializes_to_the_contract_shape() {
        let info = ServerInfo { version: "8.4.3".into(), is_maria_db: false, current_user: "root@localhost".into() };
        assert_eq!(serde_json::to_value(&info).unwrap(), serde_json::json!({ "version": "8.4.3", "isMariaDb": false, "currentUser": "root@localhost" }));
    }
}
