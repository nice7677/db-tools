//! Decides whether one SQL statement only reads. This is the first of the two guards on a
//! read-only data source (the second is `SET SESSION TRANSACTION READ ONLY` on every connection),
//! and it also catches text that holds more than one statement.
//!
//! The decision is an allow-list on the first keyword after comments, whitespace and opening
//! parentheses. Because the server's lexer depends on `sql_mode` (`NO_BACKSLASH_ESCAPES`,
//! `ANSI_QUOTES`), the text is read under every interpretation of backslashes in quotes and must
//! pass under all of them.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Inspection {
    /// the statement can only read (and does not weaken the read-only session)
    pub read_only: bool,
    /// there is more text after a `;`
    pub multiple: bool,
    /// a stored program definition (`CREATE PROCEDURE … BEGIN …; … END`), whose body holds `;`
    /// without being several statements
    pub compound: bool,
    /// first keyword, upper case (`None` for empty text)
    pub keyword: Option<String>,
}

/// True when `sql` is exactly one statement that only reads.
pub fn is_read_only(sql: &str) -> bool {
    let i = inspect(sql);
    i.read_only && !i.multiple
}

pub fn inspect(sql: &str) -> Inspection {
    // (backslash escapes in '...', backslash escapes in "...")
    // default sql_mode · ANSI_QUOTES ("..." is an identifier) · NO_BACKSLASH_ESCAPES
    const MODES: [(bool, bool); 3] = [(true, true), (true, false), (false, false)];
    let mut out = inspect_mode(sql, MODES[0].0, MODES[0].1);
    for (single, double) in &MODES[1..] {
        let other = inspect_mode(sql, *single, *double);
        out.read_only &= other.read_only;
        out.multiple |= other.multiple;
        out.compound &= other.compound;
    }
    out
}

#[derive(Debug, PartialEq, Eq)]
enum Tok {
    /// keyword, identifier or number — upper case
    Word(String),
    /// string literal or quoted identifier
    Quoted,
    Punct(u8),
    Semicolon,
}

struct Lexed {
    tokens: Vec<Tok>,
    /// a `/*! ... */` or `/*M! ... */` comment: the server runs its contents
    executable_comment: bool,
}

fn lex(sql: &str, single_backslash: bool, double_backslash: bool) -> Lexed {
    let b = sql.as_bytes();
    let mut tokens = Vec::new();
    let mut executable_comment = false;
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        match c {
            _ if c.is_ascii_whitespace() || c < 0x20 => i += 1,
            b'#' => i = line_end(b, i),
            b'-' if b.get(i + 1) == Some(&b'-') && b.get(i + 2).is_none_or(|n| n.is_ascii_whitespace() || *n < 0x20) => i = line_end(b, i),
            b'/' if b.get(i + 1) == Some(&b'*') => {
                let bang = match (b.get(i + 2), b.get(i + 3)) {
                    (Some(b'!'), _) => Some(i + 3),
                    (Some(b'M' | b'm'), Some(b'!')) => Some(i + 4),
                    _ => None,
                };
                match bang {
                    Some(mut after) => {
                        // the contents are code: keep lexing them (the closing `*/` is skipped below)
                        executable_comment = true;
                        while b.get(after).is_some_and(u8::is_ascii_digit) {
                            after += 1;
                        }
                        i = after;
                    }
                    None => i = find(b, i + 2, b"*/").map_or(b.len(), |end| end + 2),
                }
            }
            b'*' if b.get(i + 1) == Some(&b'/') => i += 2,
            b'\'' | b'"' | b'`' => {
                let backslash = match c {
                    b'\'' => single_backslash,
                    b'"' => double_backslash,
                    _ => false,
                };
                i += 1;
                while i < b.len() {
                    if b[i] == b'\\' && backslash {
                        i += 2;
                    } else if b[i] == c {
                        if b.get(i + 1) == Some(&c) {
                            i += 2;
                        } else {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                i += 1;
                tokens.push(Tok::Quoted);
            }
            b';' => {
                tokens.push(Tok::Semicolon);
                i += 1;
            }
            _ if is_word_byte(c) => {
                let start = i;
                while i < b.len() && is_word_byte(b[i]) {
                    i += 1;
                }
                tokens.push(Tok::Word(String::from_utf8_lossy(&b[start..i]).to_ascii_uppercase()));
            }
            _ => {
                tokens.push(Tok::Punct(c));
                i += 1;
            }
        }
    }
    Lexed { tokens, executable_comment }
}

fn is_word_byte(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_' || c == b'$' || c >= 0x80
}

fn line_end(b: &[u8], from: usize) -> usize {
    b[from..].iter().position(|c| *c == b'\n').map_or(b.len(), |p| from + p + 1)
}

fn find(b: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    if from > b.len() {
        return None;
    }
    b[from..].windows(needle.len()).position(|w| w == needle).map(|p| from + p)
}

fn inspect_mode(sql: &str, single_backslash: bool, double_backslash: bool) -> Inspection {
    let Lexed { tokens, executable_comment } = lex(sql, single_backslash, double_backslash);
    let first_end = tokens.iter().position(|t| *t == Tok::Semicolon).unwrap_or(tokens.len());
    let multiple = tokens[first_end..].iter().any(|t| *t != Tok::Semicolon);
    let stmt = &tokens[..first_end];
    let body_start = stmt.iter().position(|t| *t != Tok::Punct(b'(')).unwrap_or(stmt.len());
    let keyword = match stmt.get(body_start) {
        Some(Tok::Word(w)) => Some(w.clone()),
        _ => None,
    };
    let read_only = !executable_comment && keyword.as_deref().is_some_and(|k| reads_only(k, &stmt[body_start..]));
    let compound = keyword.as_deref().is_some_and(|k| defines_stored_program(k, &stmt[body_start..]));
    Inspection { read_only, multiple, compound, keyword }
}

/// `CREATE … PROCEDURE | FUNCTION | TRIGGER | EVENT | PACKAGE`, `ALTER EVENT … DO BEGIN … END`
/// and MariaDB's `BEGIN NOT ATOMIC … END`. `stmt` is the text up to the first `;`, which for
/// these is the header in front of the body.
fn defines_stored_program(keyword: &str, stmt: &[Tok]) -> bool {
    let has = |word: &str| stmt.iter().any(|t| matches!(t, Tok::Word(w) if w == word));
    match keyword {
        "CREATE" | "ALTER" => ["PROCEDURE", "FUNCTION", "TRIGGER", "EVENT", "PACKAGE"].into_iter().any(has),
        "BEGIN" => matches!(stmt.get(1..3), Some([Tok::Word(a), Tok::Word(b)]) if a == "NOT" && b == "ATOMIC"),
        _ => false,
    }
}

fn reads_only(keyword: &str, stmt: &[Tok]) -> bool {
    let has = |word: &str| stmt.iter().any(|t| matches!(t, Tok::Word(w) if w == word));
    // SELECT ... INTO OUTFILE / DUMPFILE / @var, TABLE t INTO OUTFILE
    if has("INTO") {
        return false;
    }
    match keyword {
        "SELECT" | "TABLE" | "VALUES" | "SHOW" | "USE" => true,
        // EXPLAIN ANALYZE (MySQL 8) runs the statement, so it is only as harmless as that statement
        "EXPLAIN" | "DESCRIBE" | "DESC" => !has("ANALYZE") || !writes(stmt),
        // WITH ... SELECT reads; WITH ... UPDATE / DELETE does not
        "WITH" => !writes(stmt),
        "SET" => set_is_harmless(stmt),
        _ => false,
    }
}

/// A data-changing keyword anywhere in the statement (`INSERT(` and `REPLACE(` are string
/// functions, `FOR UPDATE` is a locking read).
fn writes(stmt: &[Tok]) -> bool {
    stmt.iter().enumerate().any(|(i, t)| {
        let Tok::Word(w) = t else { return false };
        match w.as_str() {
            "DELETE" => true,
            "INSERT" | "REPLACE" => stmt.get(i + 1) != Some(&Tok::Punct(b'(')),
            "UPDATE" => !matches!(i.checked_sub(1).and_then(|p| stmt.get(p)), Some(Tok::Word(prev)) if prev == "FOR"),
            _ => false,
        }
    })
}

/// `SET` of user variables and session settings is fine. Not fine: server-wide scope, statements
/// that are really writes (`SET PASSWORD`, `SET DEFAULT ROLE`), `SET STATEMENT ... FOR <any
/// statement>` (MariaDB), and anything that could switch the session back to read-write.
fn set_is_harmless(stmt: &[Tok]) -> bool {
    const FORBIDDEN: [&str; 9] =
        ["GLOBAL", "PERSIST", "PERSIST_ONLY", "TRANSACTION", "TRANSACTION_READ_ONLY", "TX_READ_ONLY", "PASSWORD", "STATEMENT", "ROLE"];
    !stmt.iter().any(|t| matches!(t, Tok::Word(w) if FORBIDDEN.contains(&w.as_str())))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every row of the table in the plan ("읽기 전용 문장 판정"), both columns.
    #[test]
    fn guard_table() {
        let read_only = [
            "SELECT 1",
            "select * from t",
            "(SELECT 1) UNION (SELECT 2)",
            "SHOW TABLES",
            "DESCRIBE t",
            "DESC t",
            "EXPLAIN UPDATE t SET a=1",
            "USE shop",
            "SET @a = 1",
            "SET NAMES utf8mb4",
            "WITH c AS (SELECT 1) SELECT * FROM c",
            "/* c */ -- x\nSELECT 1",
            "SELECT 'DELETE FROM t'",
            "TABLE t",
            "VALUES ROW(1)",
        ];
        let not_read_only = [
            "UPDATE t SET a=1",
            "DELETE FROM t",
            "INSERT INTO t VALUES (1)",
            "REPLACE INTO t VALUES (1)",
            "CREATE TABLE x (a int)",
            "DROP TABLE t",
            "ALTER TABLE t ADD b int",
            "TRUNCATE t",
            "SET GLOBAL max_connections = 10",
            "SET PERSIST x = 1",
            "SET @@global.x = 1",
            "WITH c AS (SELECT 1) DELETE FROM t WHERE id IN (SELECT * FROM c)",
            "/*!50000 DROP TABLE t */",
            "SELECT * FROM t INTO OUTFILE '/tmp/x'",
            "CALL p()",
            "ANALYZE UPDATE t SET a=1",
            "GRANT ALL ON *.* TO u",
            "LOCK TABLES t WRITE",
            "",
        ];
        for sql in read_only {
            assert!(is_read_only(sql), "should be read-only: {sql:?}");
        }
        for sql in not_read_only {
            assert!(!is_read_only(sql), "should NOT be read-only: {sql:?}");
        }
    }

    #[test]
    fn comments_and_whitespace_before_the_keyword() {
        for sql in ["  \n\t select 1", "# note\nselect 1", "-- note\r\nselect 1", "/* a */ /* b */ ( ( select 1 ) )", "--\nselect 1", "select 1 -- trailing", "select 1;", "select 1 ; ; "] {
            assert!(is_read_only(sql), "{sql:?}");
        }
        // `--x` is not a comment, so this starts with a minus sign, not SELECT
        assert!(!is_read_only("--x\nselect 1"));
        for sql in ["   ", "-- only a comment", "/* nothing */", ";", "((("] {
            assert!(!is_read_only(sql), "{sql:?}");
        }
    }

    #[test]
    fn executable_comments_anywhere_are_not_read_only() {
        for sql in ["SELECT 1 /*! , sleep(1) */", "SELECT /*!80000 1 */", "/*M!100100 DROP TABLE t */", "SELECT 1 /*m! x */", "SELECT 1 /*!*/"] {
            assert!(!is_read_only(sql), "{sql:?}");
        }
        // optimizer hints and ordinary comments are fine
        assert!(is_read_only("SELECT /*+ MAX_EXECUTION_TIME(1000) */ * FROM t /* done */"));
        // what looks like an executable comment inside a string is text
        assert!(is_read_only("SELECT '/*! DROP TABLE t */'"));
    }

    #[test]
    fn keywords_inside_strings_identifiers_and_comments_do_not_count() {
        for sql in [
            "SELECT 'x INTO OUTFILE y'",
            "SELECT `into` FROM `delete`",
            "SELECT 1 /* INTO OUTFILE */",
            "SELECT \"; DROP TABLE t\"",
            "SELECT 'it''s; fine', 'a\\\\; b'",
            "WITH c AS (SELECT 'DELETE' AS `update`) SELECT * FROM c",
            "SET @a = 'GLOBAL'",
        ] {
            assert!(is_read_only(sql), "{sql:?}");
        }
    }

    #[test]
    fn select_into_is_not_read_only() {
        for sql in ["SELECT 1 INTO @a", "SELECT a FROM t INTO DUMPFILE '/tmp/x'", "select 1 into outfile 'x'", "TABLE t INTO OUTFILE '/tmp/x'", "(SELECT 1 INTO OUTFILE 'x')"] {
            assert!(!is_read_only(sql), "{sql:?}");
        }
    }

    #[test]
    fn with_and_explain_follow_the_inner_statement() {
        assert!(is_read_only("WITH RECURSIVE n AS (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < 5) SELECT * FROM n"));
        assert!(is_read_only("WITH c AS (SELECT 1) SELECT * FROM c FOR UPDATE"));
        assert!(is_read_only("WITH c AS (SELECT REPLACE('a', 'a', 'b'), INSERT('abc', 1, 1, 'x')) SELECT * FROM c"));
        for sql in [
            "WITH c AS (SELECT 1) UPDATE t SET a = 1",
            "with c as (select 1) insert into t select * from c",
            "WITH c AS (SELECT 1) REPLACE INTO t SELECT * FROM c",
        ] {
            assert!(!is_read_only(sql), "{sql:?}");
        }
        assert!(is_read_only("EXPLAIN SELECT * FROM t"));
        assert!(is_read_only("EXPLAIN FORMAT=JSON DELETE FROM t"));
        assert!(is_read_only("EXPLAIN ANALYZE SELECT * FROM t"));
        assert!(is_read_only("DESC ANALYZE SELECT * FROM t FOR UPDATE"));
        // EXPLAIN ANALYZE runs the statement
        for sql in ["EXPLAIN ANALYZE DELETE t1 FROM t1 JOIN t2 ON t1.a = t2.a", "explain analyze update t set a = 1", "DESCRIBE ANALYZE DELETE FROM t"] {
            assert!(!is_read_only(sql), "{sql:?}");
        }
    }

    #[test]
    fn set_statements() {
        for sql in ["SET @a = 1, @b = 'x'", "SET NAMES utf8mb4", "SET SESSION sql_mode = 'ANSI_QUOTES'", "SET autocommit = 1", "SET @@session.max_execution_time = 1000", "SET CHARACTER SET utf8mb4"] {
            assert!(is_read_only(sql), "{sql:?}");
        }
        for sql in [
            "SET GLOBAL x = 1",
            "set @@GLOBAL.x = 1",
            "SET @@global . x = 1",
            "SET @a = 1, GLOBAL x = 2",
            "SET PERSIST_ONLY x = 1",
            "SET @@persist.x = 1",
            // these would undo the read-only session
            "SET SESSION TRANSACTION READ WRITE",
            "SET TRANSACTION READ WRITE",
            "SET transaction_read_only = 0",
            "SET @@session.transaction_read_only = OFF",
            "SET SESSION tx_read_only = 0",
            // writes in disguise
            "SET PASSWORD = 'x'",
            "SET PASSWORD FOR 'u'@'%' = 'x'",
            "SET DEFAULT ROLE r TO u",
            "SET ROLE r",
            "SET STATEMENT max_statement_time = 1 FOR DELETE FROM t",
        ] {
            assert!(!is_read_only(sql), "{sql:?}");
        }
    }

    #[test]
    fn transaction_control_and_everything_else_is_not_read_only() {
        for sql in [
            "BEGIN",
            "START TRANSACTION READ WRITE",
            "COMMIT",
            "ROLLBACK",
            "DO SLEEP(1)",
            "KILL 1",
            "FLUSH TABLES",
            "OPTIMIZE TABLE t",
            "ANALYZE TABLE t",
            "LOAD DATA INFILE 'x' INTO TABLE t",
            "RENAME TABLE a TO b",
            "CREATE VIEW v AS SELECT 1",
            "HANDLER t OPEN",
            "PREPARE s FROM 'DELETE FROM t'",
            "EXECUTE s",
            "XA START 'x'",
            "INSTALL PLUGIN x SONAME 'y'",
            "SHUTDOWN",
            "selectx 1",
        ] {
            assert!(!is_read_only(sql), "{sql:?}");
        }
    }

    #[test]
    fn several_statements_are_detected() {
        for sql in ["SELECT 1; DROP TABLE t", "SELECT 1;SELECT 2", "SELECT 1; -- c\n SELECT 2", "SELECT 1 /*! ; DROP TABLE t */", ";SELECT 1"] {
            let i = inspect(sql);
            assert!(i.multiple, "{sql:?}");
            assert!(!is_read_only(sql), "{sql:?}");
        }
        for sql in ["SELECT 1;", "SELECT ';' ; ", "SELECT 1 -- ; not a delimiter", "SELECT `a;b` /* ; */ FROM t # ;"] {
            assert!(!inspect(sql).multiple, "{sql:?}");
        }
    }

    /// With `NO_BACKSLASH_ESCAPES` the string in the first statement ends at `\'`, so the server
    /// would see a second statement. Whatever the sql_mode is, this must not pass.
    #[test]
    fn backslash_ambiguity_is_resolved_pessimistically() {
        let sql = r"SELECT '\'; DROP TABLE t; -- '";
        assert!(inspect(sql).multiple);
        assert!(!is_read_only(sql));
        // ANSI_QUOTES: "..." is an identifier without backslash escapes
        let sql = r#"SELECT "\"; DELETE FROM t; -- ""#;
        assert!(inspect(sql).multiple);
        assert!(!is_read_only(sql));
        // an unterminated quote swallows the rest under every reading
        assert!(is_read_only("SELECT 'abc; DROP TABLE t"));
    }

    #[test]
    fn stored_program_bodies_are_one_statement() {
        for sql in [
            "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END",
            "create definer=`root`@`%` function f() returns int deterministic begin insert into t values (1); return 1; end",
            "CREATE OR REPLACE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END",
            "ALTER EVENT e DO BEGIN DELETE FROM t; END",
            "BEGIN NOT ATOMIC SELECT 1; SELECT 2; END",
        ] {
            let i = inspect(sql);
            assert!(i.multiple && i.compound, "{sql:?}");
            assert!(!is_read_only(sql), "{sql:?}");
        }
        for sql in ["CREATE TABLE t (a int); DROP TABLE u", "BEGIN; UPDATE t SET a = 1; COMMIT", "SELECT 1; CREATE PROCEDURE p() BEGIN END", "SELECT 'PROCEDURE'; SELECT 2"] {
            assert!(!inspect(sql).compound, "{sql:?}");
        }
    }

    #[test]
    fn reports_the_first_keyword() {
        assert_eq!(inspect(" /* x */ (select 1)").keyword.as_deref(), Some("SELECT"));
        assert_eq!(inspect("set @a = 1").keyword.as_deref(), Some("SET"));
        assert_eq!(inspect("").keyword, None);
        assert_eq!(inspect("'x'").keyword, None);
    }
}
