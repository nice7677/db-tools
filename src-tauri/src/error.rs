use serde::Serialize;

/// `DbErrorCode` in `src/api/types.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    PasswordRequired,
    NotConnected,
    ReadOnly,
    Cancelled,
    Mysql,
    Io,
    Other,
}

/// Every rejected command carries this object (`DbError` in `src/api/types.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbError {
    pub code: ErrorCode,
    pub message: String,
    /// server error number, e.g. 1064
    pub mysql_code: Option<u16>,
    pub sql_state: Option<String>,
}

pub type DbResult<T> = std::result::Result<T, DbError>;

/// `ER_QUERY_INTERRUPTED`: the statement was stopped by `KILL QUERY`.
pub const ER_QUERY_INTERRUPTED: u16 = 1317;

impl DbError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        DbError { code, message: message.into(), mysql_code: None, sql_state: None }
    }

    pub fn other(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Other, message)
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Io, message)
    }

    pub fn password_required() -> Self {
        Self::new(ErrorCode::PasswordRequired, "Password required")
    }

    pub fn not_connected() -> Self {
        Self::new(ErrorCode::NotConnected, "Data source is not connected")
    }

    pub fn read_only() -> Self {
        Self::new(ErrorCode::ReadOnly, "Data source is read-only: only statements that read data can be executed")
    }

    pub fn cancelled() -> Self {
        DbError {
            code: ErrorCode::Cancelled,
            message: "Query execution was interrupted".into(),
            mysql_code: Some(ER_QUERY_INTERRUPTED),
            sql_state: Some("70100".into()),
        }
    }

    /// An error reported by the server (or shaped like one).
    pub fn server(code: u16, state: impl Into<String>, message: impl Into<String>) -> Self {
        DbError {
            code: if code == ER_QUERY_INTERRUPTED { ErrorCode::Cancelled } else { ErrorCode::Mysql },
            message: message.into(),
            mysql_code: Some(code),
            sql_state: Some(state.into()),
        }
    }
}

impl std::fmt::Display for DbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.mysql_code {
            Some(code) => write!(f, "[{}] {}", code, self.message),
            None => write!(f, "{}", self.message),
        }
    }
}

impl std::error::Error for DbError {}

impl From<mysql_async::Error> for DbError {
    fn from(e: mysql_async::Error) -> Self {
        use mysql_async::{DriverError, Error, IoError};
        match e {
            Error::Server(s) => DbError::server(s.code, s.state, s.message),
            Error::Io(IoError::Io(io)) => DbError::io(io.to_string()),
            Error::Io(other) => DbError::io(other.to_string()),
            Error::Driver(d @ (DriverError::ConnectionClosed | DriverError::PoolDisconnected)) => DbError::io(d.to_string()),
            Error::Driver(d) => DbError::other(d.to_string()),
            other => DbError::other(other.to_string()),
        }
    }
}

impl From<std::io::Error> for DbError {
    fn from(e: std::io::Error) -> Self {
        DbError::io(e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_to_the_contract_shape() {
        let e = DbError::server(1064, "42000", "You have an error in your SQL syntax");
        assert_eq!(
            serde_json::to_value(&e).unwrap(),
            serde_json::json!({ "code": "MYSQL", "message": "You have an error in your SQL syntax", "mysqlCode": 1064, "sqlState": "42000" })
        );
        assert_eq!(
            serde_json::to_value(DbError::password_required()).unwrap(),
            serde_json::json!({ "code": "PASSWORD_REQUIRED", "message": "Password required", "mysqlCode": null, "sqlState": null })
        );
        for (code, text) in [
            (ErrorCode::NotConnected, "NOT_CONNECTED"),
            (ErrorCode::ReadOnly, "READ_ONLY"),
            (ErrorCode::Cancelled, "CANCELLED"),
            (ErrorCode::Io, "IO"),
            (ErrorCode::Other, "OTHER"),
        ] {
            assert_eq!(serde_json::to_value(code).unwrap(), serde_json::json!(text));
        }
    }

    #[test]
    fn server_error_1317_is_cancelled() {
        let e: DbError = mysql_async::Error::Server(mysql_async::ServerError { code: 1317, message: "Query execution was interrupted".into(), state: "70100".into() }).into();
        assert_eq!(e.code, ErrorCode::Cancelled);
        assert_eq!(e.mysql_code, Some(1317));
    }

    #[test]
    fn io_error_maps_to_io() {
        let e: DbError = std::io::Error::new(std::io::ErrorKind::NotFound, "no such file").into();
        assert_eq!(e.code, ErrorCode::Io);
        assert_eq!(e.message, "no such file");
    }
}
