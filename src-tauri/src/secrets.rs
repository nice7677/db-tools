//! Where data source passwords live. The app uses the OS keychain; tests use `MemoryStore` and
//! never touch the real keychain.

use crate::error::{DbError, DbResult};
use std::collections::HashMap;
use std::sync::Mutex;

pub trait SecretStore: Send + Sync {
    /// `None` when nothing is stored for `id`.
    fn get(&self, id: &str) -> DbResult<Option<String>>;
    fn set(&self, id: &str, password: &str) -> DbResult<()>;
    /// Deleting a missing entry is not an error.
    fn delete(&self, id: &str) -> DbResult<()>;
}

/// macOS Keychain, Windows Credential Manager or the Secret Service on Linux.
/// One entry per data source: service `db-tools`, account = data source id.
pub struct KeychainStore;

const SERVICE: &str = "db-tools";

fn keychain_error(e: keyring::Error) -> DbError {
    DbError::other(format!("Keychain: {e}"))
}

impl SecretStore for KeychainStore {
    fn get(&self, id: &str) -> DbResult<Option<String>> {
        match keyring::Entry::new(SERVICE, id).map_err(keychain_error)?.get_password() {
            Ok(p) => Ok(Some(p)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(keychain_error(e)),
        }
    }

    fn set(&self, id: &str, password: &str) -> DbResult<()> {
        keyring::Entry::new(SERVICE, id).map_err(keychain_error)?.set_password(password).map_err(keychain_error)
    }

    fn delete(&self, id: &str) -> DbResult<()> {
        match keyring::Entry::new(SERVICE, id).map_err(keychain_error)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(keychain_error(e)),
        }
    }
}

/// Keeps passwords in memory — for tests.
#[derive(Default)]
pub struct MemoryStore(Mutex<HashMap<String, String>>);

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.0.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

impl SecretStore for MemoryStore {
    fn get(&self, id: &str) -> DbResult<Option<String>> {
        Ok(self.0.lock().unwrap().get(id).cloned())
    }

    fn set(&self, id: &str, password: &str) -> DbResult<()> {
        self.0.lock().unwrap().insert(id.to_string(), password.to_string());
        Ok(())
    }

    fn delete(&self, id: &str) -> DbResult<()> {
        self.0.lock().unwrap().remove(id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_store_round_trip() {
        let s = MemoryStore::new();
        assert_eq!(s.get("a").unwrap(), None);
        s.set("a", "pw").unwrap();
        s.set("b", "").unwrap();
        assert_eq!(s.get("a").unwrap().as_deref(), Some("pw"));
        assert_eq!(s.get("b").unwrap().as_deref(), Some(""), "an empty password is still a stored password");
        s.delete("a").unwrap();
        s.delete("a").unwrap();
        assert_eq!(s.get("a").unwrap(), None);
        assert_eq!(s.len(), 1);
    }
}
