//! Tauri commands — names and arguments are the contract in `src/api/db.ts`. All of them are
//! async (they run on Tauri's tokio runtime, never on the main thread) and reject with a
//! `DbError` object.

use crate::conn::ServerInfo;
use crate::datasource::{DataSource, DataSourceInput};
use crate::error::DbResult;
use crate::exec::{ExecRequest, QueryResult};
use crate::meta::{SchemaInfo, TableColumns, TableDetails, TableInfo, TableKind};
use crate::state::{self, AppState};
use std::path::Path;
use tauri::State;

// ---------- data sources ----------

#[tauri::command]
pub async fn ds_list(state: State<'_, AppState>) -> DbResult<Vec<DataSource>> {
    state.ds_list().await
}

#[tauri::command]
pub async fn ds_save(state: State<'_, AppState>, input: DataSourceInput) -> DbResult<DataSource> {
    state.ds_save(input).await
}

#[tauri::command]
pub async fn ds_delete(state: State<'_, AppState>, id: String) -> DbResult<()> {
    state.ds_delete(&id).await
}

#[tauri::command]
pub async fn ds_test(state: State<'_, AppState>, input: DataSourceInput) -> DbResult<ServerInfo> {
    state.ds_test(input).await
}

// ---------- connections ----------

#[tauri::command]
pub async fn db_connect(state: State<'_, AppState>, ds_id: String, password: Option<String>) -> DbResult<ServerInfo> {
    state.connect(&ds_id, password).await
}

#[tauri::command]
pub async fn db_disconnect(state: State<'_, AppState>, ds_id: String) -> DbResult<()> {
    state.disconnect(&ds_id).await;
    Ok(())
}

// ---------- metadata ----------

#[tauri::command]
pub async fn db_schemas(state: State<'_, AppState>, ds_id: String) -> DbResult<Vec<SchemaInfo>> {
    state.schemas(&ds_id).await
}

#[tauri::command]
pub async fn db_tables(state: State<'_, AppState>, ds_id: String, schema: String) -> DbResult<Vec<TableInfo>> {
    state.tables(&ds_id, &schema).await
}

#[tauri::command]
pub async fn db_table_details(state: State<'_, AppState>, ds_id: String, schema: String, table: String) -> DbResult<TableDetails> {
    state.table_details(&ds_id, &schema, &table).await
}

#[tauri::command]
pub async fn db_schema_columns(state: State<'_, AppState>, ds_id: String, schema: String) -> DbResult<Vec<TableColumns>> {
    state.schema_columns(&ds_id, &schema).await
}

#[tauri::command]
pub async fn db_ddl(state: State<'_, AppState>, ds_id: String, schema: String, name: String, kind: TableKind) -> DbResult<String> {
    state.ddl(&ds_id, &schema, &name, kind).await
}

// ---------- statements ----------

#[tauri::command]
pub async fn db_execute(state: State<'_, AppState>, req: ExecRequest) -> DbResult<QueryResult> {
    state.execute(req).await
}

#[tauri::command]
pub async fn db_cancel(state: State<'_, AppState>, query_id: String) -> DbResult<()> {
    state.cancel(&query_id).await
}

#[tauri::command]
pub async fn db_close_session(state: State<'_, AppState>, ds_id: String, session_id: String) -> DbResult<()> {
    state.close_session(&ds_id, &session_id).await;
    Ok(())
}

#[tauri::command]
pub async fn db_export_csv(state: State<'_, AppState>, ds_id: String, schema: Option<String>, sql: String, path: String, query_id: String) -> DbResult<u64> {
    state.export_csv(&ds_id, schema.as_deref(), &sql, Path::new(&path), &query_id).await
}

#[tauri::command]
pub async fn save_text_file(path: String, contents: String) -> DbResult<()> {
    state::save_text_file(Path::new(&path), &contents).await
}
