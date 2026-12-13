//! Metadata for the database tree, completion and DDL tabs. `information_schema` is queried
//! with bound parameters; `SHOW CREATE` takes backtick-quoted identifiers.

use crate::conn::quote_ident;
use crate::error::{DbError, DbResult};
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Row, Value};
use serde::{Deserialize, Serialize};

/// `SchemaInfo` in `src/api/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaInfo {
    pub name: String,
    pub is_system: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TableKind {
    Table,
    View,
}

/// `TableInfo` in `src/api/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableInfo {
    pub schema: String,
    pub name: String,
    pub kind: TableKind,
    pub engine: Option<String>,
    /// the server's estimate; `None` for views
    pub rows_estimate: Option<u64>,
    pub comment: String,
}

/// `ColumnInfo` in `src/api/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    /// 1-based
    pub ordinal: u32,
    /// e.g. "varchar"
    pub data_type: String,
    /// e.g. "varchar(255)", "bigint(20) unsigned"
    pub column_type: String,
    pub nullable: bool,
    pub default_value: Option<String>,
    /// "PRI" | "UNI" | "MUL" | ""
    pub key: String,
    /// e.g. "auto_increment"
    pub extra: String,
    pub comment: String,
}

/// `IndexInfo` in `src/api/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexInfo {
    pub name: String,
    pub unique: bool,
    pub columns: Vec<String>,
    /// e.g. "BTREE", "FULLTEXT"
    pub index_type: String,
}

/// `ForeignKeyInfo` in `src/api/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub ref_schema: String,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
}

/// `TableDetails` in `src/api/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableDetails {
    pub columns: Vec<ColumnInfo>,
    pub indexes: Vec<IndexInfo>,
    pub foreign_keys: Vec<ForeignKeyInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnBrief {
    pub name: String,
    pub column_type: String,
    pub key: String,
}

/// `TableColumns` in `src/api/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableColumns {
    pub table: String,
    pub kind: TableKind,
    pub columns: Vec<ColumnBrief>,
}

const SYSTEM_SCHEMAS: [&str; 4] = ["information_schema", "mysql", "performance_schema", "sys"];

pub fn is_system_schema(name: &str) -> bool {
    SYSTEM_SCHEMAS.iter().any(|s| s.eq_ignore_ascii_case(name))
}

/// `information_schema.TABLES.TABLE_TYPE` → table or view.
fn table_kind(table_type: &str) -> TableKind {
    if table_type.to_ascii_uppercase().contains("VIEW") { TableKind::View } else { TableKind::Table }
}

// information_schema columns come back as text, numbers or bytes depending on server and
// version; these read whatever arrives.
fn text(v: &Value) -> Option<String> {
    match v {
        Value::NULL => None,
        Value::Bytes(b) => Some(String::from_utf8_lossy(b).into_owned()),
        Value::Int(n) => Some(n.to_string()),
        Value::UInt(n) => Some(n.to_string()),
        Value::Float(n) => Some(n.to_string()),
        Value::Double(n) => Some(n.to_string()),
        other => Some(other.as_sql(true).trim_matches('\'').to_string()),
    }
}

fn number(v: &Value) -> Option<u64> {
    match v {
        Value::Int(n) => u64::try_from(*n).ok(),
        Value::UInt(n) => Some(*n),
        Value::Bytes(b) => std::str::from_utf8(b).ok()?.trim().parse().ok(),
        _ => None,
    }
}

fn string(row: &[Value], i: usize) -> String {
    row.get(i).and_then(text).unwrap_or_default()
}

pub async fn schemas(conn: &mut Conn) -> DbResult<Vec<SchemaInfo>> {
    let rows: Vec<Row> = conn.query("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME").await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let name = string(&r.unwrap(), 0);
            SchemaInfo { is_system: is_system_schema(&name), name }
        })
        .collect())
}

/// Tables and views of a schema, by name.
pub async fn tables(conn: &mut Conn, schema: &str) -> DbResult<Vec<TableInfo>> {
    let rows: Vec<Row> = conn
        .exec(
            "SELECT TABLE_NAME, TABLE_TYPE, ENGINE, TABLE_ROWS, TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
            (schema,),
        )
        .await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let r = r.unwrap();
            let kind = table_kind(&string(&r, 1));
            let is_table = kind == TableKind::Table;
            TableInfo {
                schema: schema.to_string(),
                name: string(&r, 0),
                kind,
                engine: r.get(2).and_then(text).filter(|_| is_table),
                rows_estimate: r.get(3).and_then(number).filter(|_| is_table),
                // for a view the server puts the word "VIEW" here
                comment: if is_table { string(&r, 4) } else { String::new() },
            }
        })
        .collect())
}

pub async fn table_details(conn: &mut Conn, schema: &str, table: &str, is_maria_db: bool) -> DbResult<TableDetails> {
    let rows: Vec<Row> = conn
        .exec(
            "SELECT COLUMN_NAME, ORDINAL_POSITION, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT \
             FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
            (schema, table),
        )
        .await?;
    if rows.is_empty() {
        return Err(DbError::server(1146, "42S02", format!("Table '{schema}.{table}' doesn't exist")));
    }
    let columns = rows
        .into_iter()
        .map(|r| {
            let r = r.unwrap();
            let nullable = string(&r, 4).eq_ignore_ascii_case("YES");
            ColumnInfo {
                name: string(&r, 0),
                ordinal: r.get(1).and_then(number).and_then(|n| u32::try_from(n).ok()).unwrap_or(0),
                data_type: string(&r, 2),
                column_type: string(&r, 3),
                nullable,
                // MariaDB writes "no default" of a nullable column as the word NULL (a string
                // default would be quoted: 'NULL'); MySQL sends SQL NULL
                default_value: r.get(5).and_then(text).filter(|d| !(is_maria_db && nullable && d == "NULL")),
                key: string(&r, 6),
                extra: string(&r, 7),
                comment: string(&r, 8),
            }
        })
        .collect();

    // `SELECT *` because MySQL 8 has an EXPRESSION column (functional index parts) that MariaDB lacks
    let rows: Vec<Row> =
        conn.exec("SELECT * FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX", (schema, table)).await?;
    let mut indexes: Vec<IndexInfo> = Vec::new();
    for r in rows {
        let at = |name: &str| r.columns_ref().iter().position(|c| c.name_str().eq_ignore_ascii_case(name));
        let (name_at, non_unique_at, column_at, type_at, expression_at) = (at("INDEX_NAME"), at("NON_UNIQUE"), at("COLUMN_NAME"), at("INDEX_TYPE"), at("EXPRESSION"));
        let r = r.unwrap();
        let get = |i: Option<usize>| i.and_then(|i| r.get(i)).and_then(text);
        let name = get(name_at).unwrap_or_default();
        let part = get(column_at).or_else(|| get(expression_at).map(|e| format!("({e})"))).unwrap_or_default();
        match indexes.last_mut() {
            Some(last) if last.name == name => last.columns.push(part),
            _ => indexes.push(IndexInfo {
                name,
                unique: non_unique_at.and_then(|i| r.get(i)).and_then(number) == Some(0),
                columns: vec![part],
                index_type: get(type_at).unwrap_or_default(),
            }),
        }
    }
    // primary key first, the rest by name
    indexes.sort_by_key(|i| i.name != "PRIMARY");

    let rows: Vec<Row> = conn
        .exec(
            "SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME \
             FROM information_schema.KEY_COLUMN_USAGE \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION",
            (schema, table),
        )
        .await?;
    let mut foreign_keys: Vec<ForeignKeyInfo> = Vec::new();
    for r in rows {
        let r = r.unwrap();
        let name = string(&r, 0);
        match foreign_keys.last_mut() {
            Some(last) if last.name == name => {
                last.columns.push(string(&r, 1));
                last.ref_columns.push(string(&r, 4));
            }
            _ => foreign_keys.push(ForeignKeyInfo { name, columns: vec![string(&r, 1)], ref_schema: string(&r, 2), ref_table: string(&r, 3), ref_columns: vec![string(&r, 4)] }),
        }
    }
    Ok(TableDetails { columns, indexes, foreign_keys })
}

/// Every table and view of a schema with its columns, in one query.
pub async fn schema_columns(conn: &mut Conn, schema: &str) -> DbResult<Vec<TableColumns>> {
    let rows: Vec<Row> = conn
        .exec(
            "SELECT c.TABLE_NAME, t.TABLE_TYPE, c.COLUMN_NAME, c.COLUMN_TYPE, c.COLUMN_KEY \
             FROM information_schema.COLUMNS c \
             JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME \
             WHERE c.TABLE_SCHEMA = ? AND t.TABLE_SCHEMA = ? ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION",
            (schema, schema),
        )
        .await?;
    let mut out: Vec<TableColumns> = Vec::new();
    for r in rows {
        let r = r.unwrap();
        let table = string(&r, 0);
        let column = ColumnBrief { name: string(&r, 2), column_type: string(&r, 3), key: string(&r, 4) };
        match out.last_mut() {
            Some(last) if last.table == table => last.columns.push(column),
            _ => out.push(TableColumns { table, kind: table_kind(&string(&r, 1)), columns: vec![column] }),
        }
    }
    Ok(out)
}

/// `SHOW CREATE TABLE` / `SHOW CREATE VIEW` text.
pub async fn ddl(conn: &mut Conn, schema: &str, name: &str, kind: TableKind) -> DbResult<String> {
    let what = match kind {
        TableKind::Table => "TABLE",
        TableKind::View => "VIEW",
    };
    let row: Option<Row> = conn.query_first(format!("SHOW CREATE {what} {}.{}", quote_ident(schema), quote_ident(name))).await?;
    // both forms answer (name, create statement, …)
    row.and_then(|r| r.unwrap().get(1).and_then(text)).ok_or_else(|| DbError::other(format!("The server returned no definition for {schema}.{name}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_schemas() {
        for s in ["information_schema", "mysql", "performance_schema", "sys", "INFORMATION_SCHEMA", "Sys"] {
            assert!(is_system_schema(s), "{s}");
        }
        for s in ["shop", "mysql2", "system", ""] {
            assert!(!is_system_schema(s), "{s}");
        }
    }

    #[test]
    fn table_types() {
        assert_eq!(table_kind("BASE TABLE"), TableKind::Table);
        assert_eq!(table_kind("VIEW"), TableKind::View);
        assert_eq!(table_kind("SYSTEM VIEW"), TableKind::View);
        assert_eq!(table_kind("SEQUENCE"), TableKind::Table);
        assert_eq!(table_kind("SYSTEM VERSIONED"), TableKind::Table);
    }

    #[test]
    fn reads_values_of_any_wire_type() {
        assert_eq!(text(&Value::Bytes(b"abc".to_vec())).as_deref(), Some("abc"));
        assert_eq!(text(&Value::UInt(7)).as_deref(), Some("7"));
        assert_eq!(text(&Value::NULL), None);
        assert_eq!(number(&Value::Bytes(b"42".to_vec())), Some(42));
        assert_eq!(number(&Value::Int(-1)), None);
        assert_eq!(number(&Value::UInt(u64::MAX)), Some(u64::MAX));
        assert_eq!(number(&Value::NULL), None);
    }

    #[test]
    fn shapes_match_the_contract() {
        let t = TableInfo { schema: "shop".into(), name: "v".into(), kind: TableKind::View, engine: None, rows_estimate: None, comment: String::new() };
        assert_eq!(serde_json::to_value(&t).unwrap(), serde_json::json!({ "schema": "shop", "name": "v", "kind": "view", "engine": null, "rowsEstimate": null, "comment": "" }));
        let c = ColumnInfo {
            name: "id".into(),
            ordinal: 1,
            data_type: "bigint".into(),
            column_type: "bigint(20) unsigned".into(),
            nullable: false,
            default_value: None,
            key: "PRI".into(),
            extra: "auto_increment".into(),
            comment: String::new(),
        };
        assert_eq!(
            serde_json::to_value(&c).unwrap(),
            serde_json::json!({ "name": "id", "ordinal": 1, "dataType": "bigint", "columnType": "bigint(20) unsigned", "nullable": false, "defaultValue": null, "key": "PRI", "extra": "auto_increment", "comment": "" })
        );
        let d = TableDetails {
            columns: vec![],
            indexes: vec![IndexInfo { name: "PRIMARY".into(), unique: true, columns: vec!["id".into()], index_type: "BTREE".into() }],
            foreign_keys: vec![ForeignKeyInfo { name: "fk".into(), columns: vec!["a".into()], ref_schema: "s".into(), ref_table: "t".into(), ref_columns: vec!["id".into()] }],
        };
        assert_eq!(
            serde_json::to_value(&d).unwrap(),
            serde_json::json!({
                "columns": [],
                "indexes": [{ "name": "PRIMARY", "unique": true, "columns": ["id"], "indexType": "BTREE" }],
                "foreignKeys": [{ "name": "fk", "columns": ["a"], "refSchema": "s", "refTable": "t", "refColumns": ["id"] }]
            })
        );
        let tc = TableColumns { table: "t".into(), kind: TableKind::Table, columns: vec![ColumnBrief { name: "a".into(), column_type: "int(11)".into(), key: "".into() }] };
        assert_eq!(serde_json::to_value(&tc).unwrap(), serde_json::json!({ "table": "t", "kind": "table", "columns": [{ "name": "a", "columnType": "int(11)", "key": "" }] }));
        assert_eq!(serde_json::to_value(SchemaInfo { name: "sys".into(), is_system: true }).unwrap(), serde_json::json!({ "name": "sys", "isSystem": true }));
        assert_eq!(serde_json::from_value::<TableKind>(serde_json::json!("view")).unwrap(), TableKind::View);
    }
}
