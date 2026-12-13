//! Application state and everything the Tauri commands do. `commands.rs` only forwards to the
//! methods here, so integration tests can drive the backend without a window.

use crate::conn::{self, Connected, ServerInfo};
use crate::datasource::{DataSource, DataSourceInput, DataSourceStore};
use crate::error::{DbError, DbResult};
use crate::exec::{self, ExecRequest, QueryResult, Registry};
use crate::meta::{self, SchemaInfo, TableColumns, TableDetails, TableInfo, TableKind};
use crate::secrets::SecretStore;
use crate::{export, sql_guard};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub struct AppState {
    store: Arc<Mutex<DataSourceStore>>,
    /// data source id → its open connections
    connected: Mutex<HashMap<String, Arc<Connected>>>,
    /// statements in flight, for `db_cancel`
    running: Registry,
}

impl AppState {
    /// `file` is `datasources.json`; `secrets` is the OS keychain in the app and a `MemoryStore` in tests.
    pub fn new(file: impl Into<PathBuf>, secrets: Arc<dyn SecretStore>) -> AppState {
        AppState { store: Arc::new(Mutex::new(DataSourceStore::load(file, secrets))), connected: Mutex::new(HashMap::new()), running: Registry::default() }
    }

    /// Store access happens on a blocking thread: the file is small, but the keychain may show
    /// a system prompt and wait for the user.
    async fn with_store<T: Send + 'static>(&self, f: impl FnOnce(&mut DataSourceStore) -> DbResult<T> + Send + 'static) -> DbResult<T> {
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || f(&mut store.lock().unwrap())).await.map_err(|e| DbError::other(e.to_string()))?
    }

    fn connection(&self, ds_id: &str) -> DbResult<Arc<Connected>> {
        self.connected.lock().unwrap().get(ds_id).cloned().ok_or_else(DbError::not_connected)
    }

    /// Stops what is running on `connected` and closes all of its connections.
    async fn close(&self, connected: Arc<Connected>) {
        for running in self.running.running_on(&connected, None) {
            let _ = running.cancel().await;
        }
        connected.shutdown().await;
    }

    // ---------- data sources ----------

    pub async fn ds_list(&self) -> DbResult<Vec<DataSource>> {
        self.with_store(|s| Ok(s.list())).await
    }

    pub async fn ds_save(&self, input: DataSourceInput) -> DbResult<DataSource> {
        let new_password = input.password.clone();
        let saved = self.with_store(move |s| s.save(input)).await?;
        // A connected data source follows its settings: when anything that shapes a connection
        // changed, the old connections are closed and new ones are opened on demand.
        let replaced = {
            let mut connected = self.connected.lock().unwrap();
            match connected.get(&saved.id).cloned() {
                Some(current) => {
                    let password = new_password.unwrap_or_else(|| current.password());
                    let same = current.password() == password && {
                        let (a, b) = (&current.ds, &saved);
                        (&a.host, a.port, &a.user, &a.database, a.read_only, a.use_ssl) == (&b.host, b.port, &b.user, &b.database, b.read_only, b.use_ssl)
                    };
                    if same {
                        None
                    } else {
                        connected.insert(saved.id.clone(), Arc::new(Connected::new(saved.clone(), &password, current.info.clone())));
                        Some(current)
                    }
                }
                None => None,
            }
        };
        if let Some(old) = replaced {
            self.close(old).await;
        }
        Ok(saved)
    }

    /// Disconnects, removes the data source and its saved password.
    pub async fn ds_delete(&self, id: &str) -> DbResult<()> {
        self.disconnect(id).await;
        let id = id.to_string();
        self.with_store(move |s| s.delete(&id)).await
    }

    /// Tries the settings in `input` without keeping any connection. Password: the one given,
    /// else the one in use / saved for `input.id`, else an empty one.
    pub async fn ds_test(&self, input: DataSourceInput) -> DbResult<ServerInfo> {
        let ds = input.ds.normalized()?;
        let in_use = self.connected.lock().unwrap().get(&ds.id).map(|c| c.password());
        let password = match (input.password, in_use) {
            (Some(p), _) => p,
            (None, _) if ds.id.is_empty() => String::new(),
            (None, Some(p)) => p,
            (None, None) => {
                let id = ds.id.clone();
                self.with_store(move |s| s.password(&id)).await?.unwrap_or_default()
            }
        };
        conn::test(&ds, &password).await
    }

    // ---------- connections ----------

    /// Connects a data source. Password: the one given, else the one already in use, else the
    /// saved one; none of those → `PASSWORD_REQUIRED`.
    pub async fn connect(&self, ds_id: &str, password: Option<String>) -> DbResult<ServerInfo> {
        let id = ds_id.to_string();
        let ds = self.with_store(move |s| Ok(s.get(&id))).await?.ok_or_else(|| DbError::other("Unknown data source"))?;
        let current = self.connected.lock().unwrap().get(ds_id).cloned();
        let given = password.is_some();
        let password = match (password, &current) {
            (Some(p), _) => p,
            (None, Some(current)) => {
                // already connected: answer from the live connection if it still works
                if let Ok(mut lease) = current.checkout().await
                    && let Ok(info) = conn::server_info(lease.conn()).await
                {
                    lease.release(false);
                    return Ok(info);
                }
                current.password()
            }
            (None, None) => {
                let id = ds_id.to_string();
                let saved = if ds.save_password { self.with_store(move |s| s.password(&id)).await? } else { None };
                saved.ok_or_else(DbError::password_required)?
            }
        };
        let fresh = Connected::connect(ds.clone(), &password).await?;
        let info = fresh.info.clone();
        let old = self.connected.lock().unwrap().insert(ds_id.to_string(), fresh);
        if let Some(old) = old {
            self.close(old).await;
        }
        if given && ds.save_password {
            // a password typed at connect time for a data source that keeps its password
            let id = ds_id.to_string();
            let _ = self.with_store(move |s| s.remember_password(&id, &password)).await;
        }
        Ok(info)
    }

    /// Closes the pool and every console session of a data source. Not being connected is fine.
    pub async fn disconnect(&self, ds_id: &str) {
        let old = self.connected.lock().unwrap().remove(ds_id);
        if let Some(old) = old {
            self.close(old).await;
        }
    }

    /// Closes everything (app exit).
    pub async fn shutdown(&self) {
        let all: Vec<Arc<Connected>> = self.connected.lock().unwrap().drain().map(|(_, c)| c).collect();
        for connected in all {
            self.close(connected).await;
        }
    }

    pub fn is_connected(&self, ds_id: &str) -> bool {
        self.connected.lock().unwrap().contains_key(ds_id)
    }

    // ---------- metadata ----------

    pub async fn schemas(&self, ds_id: &str) -> DbResult<Vec<SchemaInfo>> {
        let mut lease = self.connection(ds_id)?.checkout().await?;
        let out = meta::schemas(lease.conn()).await;
        lease.finish(out)
    }

    pub async fn tables(&self, ds_id: &str, schema: &str) -> DbResult<Vec<TableInfo>> {
        let mut lease = self.connection(ds_id)?.checkout().await?;
        let out = meta::tables(lease.conn(), schema).await;
        lease.finish(out)
    }

    pub async fn table_details(&self, ds_id: &str, schema: &str, table: &str) -> DbResult<TableDetails> {
        let connected = self.connection(ds_id)?;
        let mut lease = connected.checkout().await?;
        let out = meta::table_details(lease.conn(), schema, table, connected.info.is_maria_db).await;
        lease.finish(out)
    }

    pub async fn schema_columns(&self, ds_id: &str, schema: &str) -> DbResult<Vec<TableColumns>> {
        let mut lease = self.connection(ds_id)?.checkout().await?;
        let out = meta::schema_columns(lease.conn(), schema).await;
        lease.finish(out)
    }

    pub async fn ddl(&self, ds_id: &str, schema: &str, name: &str, kind: TableKind) -> DbResult<String> {
        let mut lease = self.connection(ds_id)?.checkout().await?;
        let out = meta::ddl(lease.conn(), schema, name, kind).await;
        lease.finish(out)
    }

    // ---------- statements ----------

    /// Runs one statement. On a read-only data source anything that is not a read is refused
    /// here, before it reaches the server (whose session is read-only as well).
    pub async fn execute(&self, req: ExecRequest) -> DbResult<QueryResult> {
        let connected = self.connection(&req.ds_id)?;
        let inspection = sql_guard::inspect(&req.sql);
        // The driver always enables multi-statement packets, so text with more than one
        // statement is turned away here. The body of a stored program is the one exception.
        if inspection.multiple && !inspection.compound {
            return Err(several_statements());
        }
        if connected.ds.read_only && !inspection.read_only {
            return Err(DbError::read_only());
        }
        let registration = self.running.register(&req.query_id, connected, req.session_id.clone());
        exec::execute(&registration.running, &req, &inspection).await
    }

    /// Stops the statement registered under `query_id`; unknown ids are ignored.
    pub async fn cancel(&self, query_id: &str) -> DbResult<()> {
        match self.running.get(query_id) {
            Some(running) => running.cancel().await,
            None => Ok(()),
        }
    }

    /// Closes a console's connection (stopping its statement if one is running).
    pub async fn close_session(&self, ds_id: &str, session_id: &str) {
        let Ok(connected) = self.connection(ds_id) else { return };
        for running in self.running.running_on(&connected, Some(session_id)) {
            let _ = running.cancel().await;
        }
        connected.close_session(session_id).await;
    }

    /// Streams the whole result of one read-only statement to a CSV file; returns the row count.
    pub async fn export_csv(&self, ds_id: &str, schema: Option<&str>, sql: &str, path: &Path, query_id: &str) -> DbResult<u64> {
        let connected = self.connection(ds_id)?;
        let inspection = sql_guard::inspect(sql);
        if inspection.multiple {
            return Err(several_statements());
        }
        if !inspection.read_only {
            return Err(DbError::new(crate::error::ErrorCode::ReadOnly, "Only statements that read data can be exported"));
        }
        let registration = self.running.register(query_id, connected, None);
        export::export_csv(&registration.running, schema, sql, path).await
    }

    /// Number of statements in flight (tests).
    pub fn running_count(&self) -> usize {
        self.running.len()
    }
}

fn several_statements() -> DbError {
    DbError::other("Only one statement can be executed at a time")
}

pub async fn save_text_file(path: &Path, contents: &str) -> DbResult<()> {
    Ok(tokio::fs::write(path, contents).await?)
}
