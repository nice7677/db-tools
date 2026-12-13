//! Grid editing: the table tab submits its pending changes as single-row statements inside one
//! transaction on a session of its own. The statements below are written exactly as the frontend
//! writes them (`src/features/tableview/edits.ts`).

mod common;

use common::{Harness, affected, rows, servers};

fn s(v: &str) -> Option<String> {
    Some(v.to_string())
}

#[tokio::test(flavor = "multi_thread")]
async fn submitted_changes_commit_together_or_not_at_all() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let scratch = h.scratch(&ds).await;
        let t = scratch.table("zoo");
        h.exec(&ds, &format!("CREATE TABLE {t} LIKE shop.type_zoo")).await.unwrap();
        // the seed has zero dates, which strict mode refuses to copy
        h.exec_in(&ds, "setup", "SET SESSION sql_mode = ''").await.unwrap();
        h.exec_in(&ds, "setup", &format!("INSERT INTO {t} SELECT * FROM shop.type_zoo")).await.unwrap();
        h.state.close_session(&ds, "setup").await;
        let edit = |sql: String| {
            let (state, ds) = (&h.state, ds.clone());
            async move { state.execute(Harness::request(&ds, Some("edit"), None, &sql, 1)).await }
        };
        let snapshot = || async { h.rows(&ds, &format!("SELECT id, txt, big_u, big_s, bits, flag, HEX(bin), en, dt FROM {t} ORDER BY id")).await };
        let before = snapshot().await;
        assert_eq!(before.len(), 4);

        // —— one statement fails: nothing of the batch is kept ——
        edit("START TRANSACTION".into()).await.unwrap();
        assert_eq!(affected(edit(format!("DELETE FROM {t} WHERE `id` = 3")).await.unwrap()).0, 1, "{}", server.name);
        assert_eq!(affected(edit(format!("UPDATE {t} SET `txt` = 'changed' WHERE `id` = 4")).await.unwrap()).0, 1);
        assert_eq!(affected(edit(format!("INSERT INTO {t} (`id`, `txt`) VALUES (99, 'new')")).await.unwrap()).0, 1);
        // text typed into a number column is sent quoted; the server refuses it
        let err = edit(format!("UPDATE {t} SET `big_s` = 'abc' WHERE `id` = 1")).await.unwrap_err();
        assert!(err.mysql_code.is_some(), "{}: {err:?}", server.name);
        edit("ROLLBACK".into()).await.unwrap();
        assert_eq!(snapshot().await, before, "{}: the rollback left something behind", server.name);

        // —— all statements succeed: the values arrive exactly as typed ——
        edit("START TRANSACTION".into()).await.unwrap();
        assert_eq!(affected(edit(format!("DELETE FROM {t} WHERE `id` = 3")).await.unwrap()).0, 1);
        let update = format!(
            "UPDATE {t} SET `txt` = 'o''brien \\\\ 한글', `big_u` = 18446744073709551614, `big_s` = -5, `bits` = 3, `flag` = NULL, \
             `bin` = 0xDEADBEEF, `en` = 'c', `dt` = '2020-01-02 03:04:05.000001' WHERE `id` = 4"
        );
        assert_eq!(affected(edit(update).await.unwrap()).0, 1);
        // an emptied binary cell is written as ''
        assert_eq!(affected(edit(format!("UPDATE {t} SET `bin` = '' WHERE `id` = 1")).await.unwrap()).0, 1);
        // a row whose key no longer exists changes nothing (the frontend reports it as "matched no row")
        assert_eq!(affected(edit(format!("UPDATE {t} SET `txt` = 'x' WHERE `id` = 12345")).await.unwrap()).0, 0);
        assert_eq!(affected(edit(format!("INSERT INTO {t} (`id`, `txt`, `big_u`) VALUES (99, 'new', NULL)")).await.unwrap()).0, 1);
        // not visible to other connections before the commit
        assert_eq!(snapshot().await, before, "{}: uncommitted changes leaked", server.name);
        edit("COMMIT".into()).await.unwrap();
        h.state.close_session(&ds, "edit").await;

        let after = snapshot().await;
        assert_eq!(after.iter().map(|r| r[0].clone()).collect::<Vec<_>>(), [s("1"), s("2"), s("4"), s("99")], "{}", server.name);
        assert_eq!(after[0][6], s(""), "{}: emptied binary", server.name);
        assert_eq!(after[2][1..], [s("o'brien \\ 한글"), s("18446744073709551614"), s("-5"), s("3"), None, s("DEADBEEF"), s("c"), s("2020-01-02 03:04:05.000001")]);
        assert_eq!(after[3][1..3], [s("new"), None]);

        // a new row that leaves every column to its default
        let d = scratch.table("auto");
        h.exec(&ds, &format!("CREATE TABLE {d} (id INT AUTO_INCREMENT PRIMARY KEY, v VARCHAR(10) NOT NULL DEFAULT 'dflt')")).await.unwrap();
        assert_eq!(affected(h.exec(&ds, &format!("INSERT INTO {d} () VALUES ()")).await.unwrap()), (1, Some(1)));
        assert_eq!(rows(h.exec(&ds, &format!("SELECT id, v FROM {d}")).await.unwrap()).1, vec![vec![s("1"), s("dflt")]]);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn read_only_data_source_refuses_every_edit_statement() {
    for server in servers() {
        let h = Harness::new(server);
        let ro = h.connect_with(|d| d.ds.read_only = true).await;
        for sql in [
            "UPDATE `shop`.`type_zoo` SET `txt` = 'x' WHERE `id` = 1",
            "DELETE FROM `shop`.`type_zoo` WHERE `id` = 1",
            "INSERT INTO `shop`.`type_zoo` (`id`) VALUES (77)",
            "INSERT INTO `shop`.`type_zoo` () VALUES ()",
        ] {
            let err = h.state.execute(Harness::request(&ro, Some("edit"), None, sql, 1)).await.unwrap_err();
            assert_eq!(err.code, db_tools_lib::error::ErrorCode::ReadOnly, "{}: {sql}: {err:?}", server.name);
        }
        assert_eq!(h.scalar(&ro, "SELECT COUNT(*) FROM shop.type_zoo").await, s("4"));
    }
}
