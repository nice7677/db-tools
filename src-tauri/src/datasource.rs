//! Saved data sources: `datasources.json` in the app config directory. Passwords never go into
//! that file — they live in a `SecretStore` (the OS keychain in the app).

use crate::error::{DbError, DbResult};
use crate::secrets::SecretStore;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DbKind {
    Mysql,
    Mariadb,
}

/// `DataSource` in `src/api/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataSource {
    pub id: String,
    pub name: String,
    pub kind: DbKind,
    pub host: String,
    /// validated to 1–65535 on save (kept wide so a bad value is reported as a `DbError`)
    pub port: u32,
    pub user: String,
    /// default schema to select after connecting
    pub database: Option<String>,
    /// the backend rejects every statement that is not read-only
    pub read_only: bool,
    /// keep the password in the OS keychain; false = keep it in memory while connected
    pub save_password: bool,
    /// require TLS (the certificate is not verified)
    pub use_ssl: bool,
}

/// `DataSourceInput` in `src/api/types.ts`: `id == ""` creates, `password == None` keeps the stored one.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceInput {
    #[serde(flatten)]
    pub ds: DataSource,
    pub password: Option<String>,
}

impl DataSource {
    /// Trims the text fields, turns an empty default schema into `None` and checks host and port.
    pub fn normalized(mut self) -> DbResult<DataSource> {
        self.name = self.name.trim().to_string();
        self.host = self.host.trim().to_string();
        self.user = self.user.trim().to_string();
        self.database = self.database.map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
        if self.host.is_empty() {
            return Err(DbError::other("Host is required"));
        }
        if !(1..=65535).contains(&self.port) {
            return Err(DbError::other("Port must be between 1 and 65535"));
        }
        Ok(self)
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct FileFormat {
    version: u32,
    data_sources: Vec<DataSource>,
}

pub struct DataSourceStore {
    path: PathBuf,
    items: Vec<DataSource>,
    secrets: Arc<dyn SecretStore>,
}

impl DataSourceStore {
    /// Reads `path`. A missing file is an empty list; an unreadable one is set aside as
    /// `<name>.corrupt` so the next save does not destroy it.
    pub fn load(path: impl Into<PathBuf>, secrets: Arc<dyn SecretStore>) -> DataSourceStore {
        let path = path.into();
        let items = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<FileFormat>(&bytes) {
                Ok(f) => f.data_sources,
                Err(_) => {
                    let mut aside = path.clone().into_os_string();
                    aside.push(".corrupt");
                    let _ = std::fs::rename(&path, aside);
                    Vec::new()
                }
            },
            Err(_) => Vec::new(),
        };
        DataSourceStore { path, items, secrets }
    }

    pub fn list(&self) -> Vec<DataSource> {
        self.items.clone()
    }

    pub fn get(&self, id: &str) -> Option<DataSource> {
        self.items.iter().find(|d| d.id == id).cloned()
    }

    /// The saved password of a data source, if there is one.
    pub fn password(&self, id: &str) -> DbResult<Option<String>> {
        self.secrets.get(id)
    }

    /// Stores a password given at connect time (only called for `save_password` data sources).
    pub fn remember_password(&self, id: &str, password: &str) -> DbResult<()> {
        self.secrets.set(id, password)
    }

    /// Creates (`id == ""`) or updates a data source and writes the file.
    /// Password: stored when `save_password` and one is given, kept when `None`, removed when
    /// `save_password` is off.
    pub fn save(&mut self, input: DataSourceInput) -> DbResult<DataSource> {
        let mut ds = input.ds.normalized()?;
        if ds.id.is_empty() {
            ds.id = uuid::Uuid::new_v4().to_string();
        }
        let mut items = self.items.clone();
        match items.iter_mut().find(|d| d.id == ds.id) {
            Some(existing) => *existing = ds.clone(),
            None => items.push(ds.clone()),
        }
        write_atomically(&self.path, &items)?;
        self.items = items;
        if !ds.save_password {
            self.secrets.delete(&ds.id)?;
        } else if let Some(password) = &input.password {
            self.secrets.set(&ds.id, password)?;
        }
        Ok(ds)
    }

    /// Removes a data source and its saved password. Unknown ids are ignored.
    pub fn delete(&mut self, id: &str) -> DbResult<()> {
        let items: Vec<DataSource> = self.items.iter().filter(|d| d.id != id).cloned().collect();
        if items.len() != self.items.len() {
            write_atomically(&self.path, &items)?;
            self.items = items;
        }
        self.secrets.delete(id)
    }
}

/// Temp file in the same directory + rename, so a crash never leaves a half-written file.
fn write_atomically(path: &Path, items: &[DataSource]) -> DbResult<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let json = serde_json::to_vec_pretty(&FileFormat { version: 1, data_sources: items.to_vec() }).map_err(|e| DbError::other(e.to_string()))?;
    let mut tmp = path.to_path_buf().into_os_string();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    let written = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(&json)?;
        f.sync_all()?;
        std::fs::rename(&tmp, path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(written?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::MemoryStore;

    const SECRET: &str = "s3cr3t-P@ss\"word";

    fn input(id: &str, password: Option<&str>) -> DataSourceInput {
        DataSourceInput {
            ds: DataSource {
                id: id.into(),
                name: "local".into(),
                kind: DbKind::Mariadb,
                host: "127.0.0.1".into(),
                port: 4307,
                user: "root".into(),
                database: Some("shop".into()),
                read_only: false,
                save_password: true,
                use_ssl: false,
            },
            password: password.map(str::to_string),
        }
    }

    fn store() -> (tempfile::TempDir, Arc<MemoryStore>, DataSourceStore) {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Arc::new(MemoryStore::new());
        let store = DataSourceStore::load(dir.path().join("config").join("datasources.json"), secrets.clone());
        (dir, secrets, store)
    }

    #[test]
    fn save_new_assigns_id() {
        let (_dir, _secrets, mut store) = store();
        let a = store.save(input("", Some(SECRET))).unwrap();
        let b = store.save(input("", Some(SECRET))).unwrap();
        assert!(!a.id.is_empty());
        assert_ne!(a.id, b.id);
        assert_eq!(store.list().len(), 2);
        assert_eq!(store.get(&a.id).unwrap(), a);
    }

    #[test]
    fn save_existing_keeps_password_when_null() {
        let (_dir, secrets, mut store) = store();
        let a = store.save(input("", Some(SECRET))).unwrap();
        let mut edit = input(&a.id, None);
        edit.ds.name = "renamed".into();
        let saved = store.save(edit).unwrap();
        assert_eq!(saved.id, a.id);
        assert_eq!(store.list().len(), 1);
        assert_eq!(store.get(&a.id).unwrap().name, "renamed");
        assert_eq!(secrets.get(&a.id).unwrap().as_deref(), Some(SECRET));
        // a new password replaces the old one
        store.save(input(&a.id, Some("other"))).unwrap();
        assert_eq!(store.password(&a.id).unwrap().as_deref(), Some("other"));
    }

    #[test]
    fn json_file_never_contains_password() {
        let (dir, _secrets, mut store) = store();
        let a = store.save(input("", Some(SECRET))).unwrap();
        let mut no_keychain = input("", Some(SECRET));
        no_keychain.ds.save_password = false;
        store.save(no_keychain).unwrap();
        store.save(input(&a.id, Some(SECRET))).unwrap();
        let path = dir.path().join("config").join("datasources.json");
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("127.0.0.1"), "the file holds the data sources");
        assert!(!text.contains(SECRET) && !text.contains("s3cr3t"), "password leaked into {text}");
        let json: serde_json::Value = serde_json::from_str(&text).unwrap();
        for ds in json["dataSources"].as_array().unwrap() {
            assert!(ds.get("password").is_none(), "no password field at all: {text}");
        }
        // nothing else was written next to it (no leftover temp file)
        let names: Vec<_> = std::fs::read_dir(path.parent().unwrap()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from("datasources.json")]);
    }

    #[test]
    fn delete_removes_secret() {
        let (_dir, secrets, mut store) = store();
        let a = store.save(input("", Some(SECRET))).unwrap();
        let b = store.save(input("", Some("keep"))).unwrap();
        store.delete(&a.id).unwrap();
        assert_eq!(secrets.get(&a.id).unwrap(), None);
        assert_eq!(secrets.get(&b.id).unwrap().as_deref(), Some("keep"));
        assert_eq!(store.list(), vec![b]);
        store.delete("no-such-id").unwrap();
    }

    #[test]
    fn save_password_false_removes_stored_secret() {
        let (_dir, secrets, mut store) = store();
        let a = store.save(input("", Some(SECRET))).unwrap();
        let mut edit = input(&a.id, None);
        edit.ds.save_password = false;
        store.save(edit).unwrap();
        assert_eq!(secrets.get(&a.id).unwrap(), None);
        // and a password sent together with savePassword=false is not stored either
        let mut again = input(&a.id, Some(SECRET));
        again.ds.save_password = false;
        store.save(again).unwrap();
        assert!(secrets.is_empty());
    }

    #[test]
    fn reload_reads_what_was_saved() {
        let (dir, secrets, mut store) = store();
        let a = store.save(input("", Some(SECRET))).unwrap();
        let reloaded = DataSourceStore::load(dir.path().join("config").join("datasources.json"), secrets);
        assert_eq!(reloaded.list(), vec![a]);
    }

    #[test]
    fn corrupt_file_is_set_aside_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("datasources.json");
        std::fs::write(&path, b"{ not json").unwrap();
        let mut store = DataSourceStore::load(&path, Arc::new(MemoryStore::new()));
        assert!(store.list().is_empty());
        store.save(input("", None)).unwrap();
        assert_eq!(std::fs::read(dir.path().join("datasources.json.corrupt")).unwrap(), b"{ not json");
    }

    #[test]
    fn rejects_bad_port_and_normalizes_fields() {
        let (_dir, _secrets, mut store) = store();
        let mut bad = input("", None);
        bad.ds.port = 70000;
        assert!(store.save(bad).is_err());
        let mut blank = input("", None);
        blank.ds.database = Some("  ".into());
        blank.ds.host = " db.example.com ".into();
        let saved = store.save(blank).unwrap();
        assert_eq!(saved.database, None);
        assert_eq!(saved.host, "db.example.com");
    }

    #[test]
    fn input_deserializes_from_the_frontend_shape() {
        let v = serde_json::json!({
            "id": "", "name": "n", "kind": "mysql", "host": "h", "port": 3306, "user": "u", "database": null,
            "readOnly": true, "savePassword": false, "useSsl": true, "password": null
        });
        let i: DataSourceInput = serde_json::from_value(v).unwrap();
        assert!(i.ds.read_only && !i.ds.save_password && i.ds.use_ssl && i.password.is_none());
        assert_eq!(i.ds.kind, DbKind::Mysql);
        let out = serde_json::to_value(&i.ds).unwrap();
        assert_eq!(out["readOnly"], true);
        assert_eq!(out["savePassword"], false);
        assert_eq!(out["useSsl"], true);
        assert!(out.get("password").is_none());
    }
}
