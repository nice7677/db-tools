//! A-2: connecting and metadata, against the throwaway test containers (see `common`).

mod common;

use common::{Harness, PASSWORD, rows, servers};
use db_tools_lib::error::ErrorCode;
use db_tools_lib::meta::TableKind;
use db_tools_lib::secrets::SecretStore;

#[tokio::test(flavor = "multi_thread")]
async fn connect_reports_version_and_mariadb_flag() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.state.ds_save(h.input()).await.unwrap();
        let info = h.state.connect(&ds.id, None).await.unwrap();
        assert_eq!(info.is_maria_db, server.is_maria_db, "{}: {info:?}", server.name);
        assert_eq!(info.version.contains("MariaDB"), server.is_maria_db, "{info:?}");
        assert!(info.version.starts_with(if server.is_maria_db { "11." } else { "8.4" }), "{info:?}");
        assert!(info.current_user.starts_with("root@"), "{info:?}");
        assert!(h.state.is_connected(&ds.id));
        // connecting again answers from the live connection
        assert_eq!(h.state.connect(&ds.id, None).await.unwrap(), info);
        // testing the same settings reports the same server
        let mut input = h.input();
        input.ds.id = ds.id.clone();
        input.password = None; // use the saved password
        assert_eq!(h.state.ds_test(input).await.unwrap(), info);
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn wrong_password_is_mysql_error_1045() {
    for server in servers() {
        let h = Harness::new(server);
        let mut input = h.input();
        input.password = Some("not-the-password".into());
        let ds = h.state.ds_save(input.clone()).await.unwrap();
        let err = h.state.connect(&ds.id, None).await.unwrap_err();
        assert_eq!((err.code, err.mysql_code, err.sql_state.as_deref()), (ErrorCode::Mysql, Some(1045), Some("28000")), "{}: {err:?}", server.name);
        assert!(err.message.contains("Access denied"), "{err:?}");
        assert!(!h.state.is_connected(&ds.id));
        let err = h.state.schemas(&ds.id).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::NotConnected);
        // Test Connection reports the same error
        let err = h.state.ds_test(input).await.unwrap_err();
        assert_eq!((err.code, err.mysql_code), (ErrorCode::Mysql, Some(1045)));
        // a password given at connect time wins over the saved one (and replaces it)
        h.state.connect(&ds.id, Some(PASSWORD.into())).await.unwrap();
        assert_eq!(h.secrets.get(&ds.id).unwrap().as_deref(), Some(PASSWORD));
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn unreachable_server_and_unknown_database_are_reported() {
    for server in servers() {
        let h = Harness::new(server);
        let mut input = h.input();
        input.ds.database = Some("no_such_schema_dbtools".into());
        let err = h.state.ds_test(input).await.unwrap_err();
        assert_eq!((err.code, err.mysql_code), (ErrorCode::Mysql, Some(1049)), "{err:?}");
    }
    // nothing listens on port 1
    let h = Harness::new(servers()[0]);
    let mut input = h.input();
    input.ds.port = 1;
    let err = h.state.ds_test(input).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Io, "{err:?}");
    assert_eq!(err.mysql_code, None);
    let err = h.state.connect("no-such-data-source", None).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Other);
}

#[tokio::test(flavor = "multi_thread")]
async fn password_is_required_when_it_is_not_saved() {
    for server in servers() {
        let h = Harness::new(server);
        let mut input = h.input();
        input.ds.save_password = false;
        let ds = h.state.ds_save(input).await.unwrap();
        assert!(h.secrets.is_empty(), "savePassword=false must not store the password");
        let err = h.state.connect(&ds.id, None).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::PasswordRequired);
        h.state.connect(&ds.id, Some(PASSWORD.into())).await.unwrap();
        assert!(h.secrets.is_empty(), "the password stays in memory only");
        // The in-memory password serves every later connection: more pooled connections …
        let (a, b, c) = tokio::join!(h.exec(&ds.id, "SELECT SLEEP(0.2)"), h.exec(&ds.id, "SELECT SLEEP(0.2)"), h.exec(&ds.id, "SELECT SLEEP(0.2)"));
        for result in [a, b, c] {
            result.unwrap();
        }
        // … console sessions …
        assert_eq!(h.scalar_in(&ds.id, "s1", "SELECT 1").await.as_deref(), Some("1"));
        // … and Test Connection for this data source without retyping it.
        let mut again = h.input();
        again.ds.id = ds.id.clone();
        again.ds.save_password = false;
        again.password = None;
        h.state.ds_test(again).await.unwrap();
        // After disconnecting it is forgotten.
        h.state.disconnect(&ds.id).await;
        assert_eq!(h.state.connect(&ds.id, None).await.unwrap_err().code, ErrorCode::PasswordRequired);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn schemas_include_shop_and_flag_system() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let schemas = h.state.schemas(&ds).await.unwrap();
        let flag = |name: &str| schemas.iter().find(|s| s.name == name).unwrap_or_else(|| panic!("{}: no schema {name} in {schemas:?}", server.name)).is_system;
        assert!(!flag("shop"));
        assert!(!flag("blog"));
        assert!(flag("information_schema"));
        assert!(flag("mysql"));
        assert!(flag("performance_schema"));
        assert!(flag("sys"));
        let names: Vec<&str> = schemas.iter().map(|s| s.name.as_str()).collect();
        let mut sorted = names.clone();
        sorted.sort_unstable();
        assert_eq!(names, sorted, "schemas come sorted by name");
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn tables_list_views_as_view() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let tables = h.state.tables(&ds, "shop").await.unwrap();
        let get = |name: &str| tables.iter().find(|t| t.name == name).unwrap_or_else(|| panic!("{}: no table {name}", server.name));

        for view in ["v_order_summary", "numbers"] {
            let v = get(view);
            assert_eq!(v.kind, TableKind::View, "{v:?}");
            assert_eq!((v.engine.as_deref(), v.rows_estimate, v.comment.as_str()), (None, None, ""), "{v:?}");
        }
        let orders = get("orders");
        assert_eq!(orders.kind, TableKind::Table);
        assert_eq!(orders.schema, "shop");
        assert_eq!(orders.engine.as_deref(), Some("InnoDB"));
        assert_eq!(orders.comment, "주문");
        let estimate = orders.rows_estimate.expect("tables have a row estimate");
        assert!((10_000..40_000).contains(&estimate), "{}: estimate {estimate} for 20,000 rows", server.name);
        assert_eq!(get("customers").comment, "고객");

        let names: Vec<&str> = tables.iter().map(|t| t.name.as_str()).collect();
        for expected in ["customers", "digits", "numbers", "orders", "products", "type_zoo", "v_order_summary", "weird `name", "주문 내역"] {
            assert!(names.contains(&expected), "{}: {expected} missing from {names:?}", server.name);
        }
        let position = |n: &str| names.iter().position(|x| *x == n).unwrap();
        assert!(position("customers") < position("orders") && position("orders") < position("products") && position("products") < position("v_order_summary"), "sorted by name: {names:?}");

        assert!(h.state.tables(&ds, "no_such_schema_dbtools").await.unwrap().is_empty());
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn table_details_have_pk_indexes_fks() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let d = h.state.table_details(&ds, "shop", "orders").await.unwrap();

        let names: Vec<&str> = d.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["id", "customer_id", "product_id", "qty", "amount", "status", "memo", "ordered_at"]);
        assert_eq!(d.columns.iter().map(|c| c.ordinal).collect::<Vec<_>>(), (1..=8).collect::<Vec<u32>>());
        let id = &d.columns[0];
        assert_eq!((id.data_type.as_str(), id.nullable, id.key.as_str(), id.extra.as_str()), ("bigint", false, "PRI", "auto_increment"), "{id:?}");
        // MariaDB: "bigint(20) unsigned", MySQL 8: "bigint unsigned"
        assert!(id.column_type.starts_with("bigint") && id.column_type.ends_with("unsigned"), "{id:?}");
        assert_eq!(id.default_value, None);
        let amount = &d.columns[4];
        assert_eq!((amount.data_type.as_str(), amount.column_type.as_str(), amount.nullable), ("decimal", "decimal(12,2)", false));
        let memo = &d.columns[6];
        assert_eq!((memo.data_type.as_str(), memo.nullable, memo.default_value.as_deref(), memo.key.as_str()), ("text", true, None, ""), "{}: {memo:?}", server.name);
        assert_eq!(d.columns[1].key, "MUL");
        assert_eq!(d.columns[5].key, "MUL");

        let index = |name: &str| d.indexes.iter().find(|i| i.name == name).unwrap_or_else(|| panic!("{}: no index {name} in {:?}", server.name, d.indexes));
        assert_eq!(d.indexes[0].name, "PRIMARY", "the primary key comes first");
        assert_eq!((index("PRIMARY").unique, index("PRIMARY").columns.clone(), index("PRIMARY").index_type.as_str()), (true, vec!["id".to_string()], "BTREE"));
        assert_eq!((index("idx_customer").unique, index("idx_customer").columns.clone()), (false, vec!["customer_id".to_string()]));
        assert_eq!(index("idx_status_date").columns, ["status", "ordered_at"], "index columns keep their order");
        // the index the server made for the second foreign key
        assert_eq!(index("fk_orders_product").columns, ["product_id"]);

        assert_eq!(d.foreign_keys.len(), 2, "{:?}", d.foreign_keys);
        let fk = &d.foreign_keys[0];
        assert_eq!((fk.name.as_str(), fk.columns.clone(), fk.ref_schema.as_str(), fk.ref_table.as_str(), fk.ref_columns.clone()), ("fk_orders_customer", vec!["customer_id".to_string()], "shop", "customers", vec!["id".to_string()]));
        let fk = &d.foreign_keys[1];
        assert_eq!((fk.name.as_str(), fk.columns.clone(), fk.ref_table.as_str(), fk.ref_columns.clone()), ("fk_orders_product", vec!["product_id".to_string()], "products", vec!["id".to_string()]));

        // unique keys, defaults, and a table without keys or foreign keys
        let c = h.state.table_details(&ds, "shop", "customers").await.unwrap();
        let email = c.columns.iter().find(|c| c.name == "email").unwrap();
        assert_eq!((email.key.as_str(), email.nullable, email.default_value.as_deref()), ("UNI", true, None), "{}: {email:?}", server.name);
        assert!(c.indexes.iter().any(|i| i.name == "uq_email" && i.unique));
        let phone = c.columns.iter().find(|c| c.name == "phone").unwrap();
        // an empty-string default: MariaDB reports it quoted, MySQL bare
        assert_eq!(phone.default_value.as_deref(), Some(if server.is_maria_db { "''" } else { "" }), "{phone:?}");
        assert!(c.foreign_keys.is_empty());
        let stock = h.state.table_details(&ds, "shop", "products").await.unwrap().columns.into_iter().find(|c| c.name == "stock").unwrap();
        assert_eq!(stock.default_value.as_deref(), Some("0"));

        // views have columns but no indexes
        let v = h.state.table_details(&ds, "shop", "v_order_summary").await.unwrap();
        assert_eq!(v.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["status", "orders", "total"]);
        assert!(v.indexes.is_empty() && v.foreign_keys.is_empty());

        // a full-text index reports its type
        let posts = h.state.table_details(&ds, "blog", "posts").await.unwrap();
        assert_eq!(posts.indexes.iter().find(|i| i.name == "ft_body").map(|i| i.index_type.as_str()), Some("FULLTEXT"));

        let err = h.state.table_details(&ds, "shop", "no_such_table").await.unwrap_err();
        assert_eq!((err.code, err.mysql_code), (ErrorCode::Mysql, Some(1146)), "{err:?}");
        // the pool still works after an error
        assert!(!h.state.schemas(&ds).await.unwrap().is_empty());
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn schema_columns_cover_tables_and_views_in_one_call() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let all = h.state.schema_columns(&ds, "shop").await.unwrap();
        let get = |name: &str| all.iter().find(|t| t.table == name).unwrap_or_else(|| panic!("{}: {name} missing", server.name));
        let orders = get("orders");
        assert_eq!(orders.kind, TableKind::Table);
        assert_eq!(orders.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "customer_id", "product_id", "qty", "amount", "status", "memo", "ordered_at"]);
        assert_eq!(orders.columns[0].key, "PRI");
        assert_eq!(orders.columns[4].column_type, "decimal(12,2)");
        assert_eq!(get("v_order_summary").kind, TableKind::View);
        assert_eq!(get("weird `name").columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["select", "col with space", "back`tick"]);
        assert_eq!(get("주문 내역").columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["번호", "상품명", "비고"]);
        let tables = h.state.tables(&ds, "shop").await.unwrap();
        assert_eq!(all.len(), tables.len(), "every table and view appears once");
        assert!(h.state.schema_columns(&ds, "no_such_schema_dbtools").await.unwrap().is_empty());
        h.state.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn ddl_of_table_and_view() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let table = h.state.ddl(&ds, "shop", "orders", TableKind::Table).await.unwrap();
        assert!(table.starts_with("CREATE TABLE `orders` ("), "{}: {table}", server.name);
        for part in ["`customer_id` bigint", "PRIMARY KEY (`id`)", "CONSTRAINT `fk_orders_customer` FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`)", "ENGINE=InnoDB", "COMMENT='주문'"] {
            assert!(table.contains(part), "{}: {part} missing in {table}", server.name);
        }
        let view = h.state.ddl(&ds, "shop", "v_order_summary", TableKind::View).await.unwrap();
        assert!(view.starts_with("CREATE "), "{view}");
        assert!(view.contains("VIEW `v_order_summary` AS") && view.to_lowercase().contains("group by"), "{}: {view}", server.name);

        let err = h.state.ddl(&ds, "shop", "no_such_table", TableKind::Table).await.unwrap_err();
        assert_eq!((err.code, err.mysql_code), (ErrorCode::Mysql, Some(1146)), "{err:?}");
        let err = h.state.ddl(&ds, "shop", "orders", TableKind::View).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Mysql, "asking for a table as a view is the server's error: {err:?}");
        h.state.shutdown().await;
    }
}

/// Review focus 4: names with a backtick, reserved words, Korean, spaces — and a schema with a dot.
#[tokio::test(flavor = "multi_thread")]
async fn quoted_names_work() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;

        let weird = h.state.table_details(&ds, "shop", "weird `name").await.unwrap();
        assert_eq!(weird.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["select", "col with space", "back`tick"]);
        assert_eq!(weird.columns[0].key, "PRI");
        assert_eq!(weird.indexes[0].columns, ["select"]);
        let ddl = h.state.ddl(&ds, "shop", "weird `name", TableKind::Table).await.unwrap();
        assert!(ddl.starts_with("CREATE TABLE `weird ``name` (") && ddl.contains("`back``tick`"), "{}: {ddl}", server.name);

        let korean = h.state.table_details(&ds, "shop", "주문 내역").await.unwrap();
        assert_eq!(korean.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["번호", "상품명", "비고"]);
        let ddl = h.state.ddl(&ds, "shop", "주문 내역", TableKind::Table).await.unwrap();
        assert!(ddl.starts_with("CREATE TABLE `주문 내역` (") && ddl.contains("`상품명`"), "{}: {ddl}", server.name);

        // result columns keep these names too
        let (columns, data, _) = rows(h.exec(&ds, "SELECT * FROM `weird ``name` ORDER BY `select`").await.unwrap());
        assert_eq!(columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["select", "col with space", "back`tick"]);
        assert_eq!(columns[0].table.as_deref(), Some("weird `name"));
        assert_eq!(data, vec![vec![Some("1".to_string()), Some("a".to_string()), Some("b".to_string())], vec![Some("2".to_string()), None, Some("c".to_string())]]);
        let (columns, data, _) = rows(h.exec(&ds, "SELECT `상품명`, `비고` FROM `주문 내역` WHERE `번호` = 2").await.unwrap());
        assert_eq!(columns[0].name, "상품명");
        assert_eq!(data, vec![vec![Some("모니터".to_string()), None]]);

        // a schema whose name has a dot, a space and a backtick; a table with a quote in it
        let scratch = h.scratch_named(&ds, format!("{}.v2 `x", common::unique("dbtools_it_"))).await;
        let dotted = scratch.name.clone();
        h.exec(&ds, &format!("CREATE TABLE {} (`a.b` INT PRIMARY KEY, `c` VARCHAR(10) DEFAULT 'NULL')", scratch.table("it's a \"table\""))).await.unwrap();
        h.exec(&ds, &format!("CREATE VIEW {} AS SELECT 1 AS `one.two`", scratch.table("v.1"))).await.unwrap();
        assert!(h.state.schemas(&ds).await.unwrap().iter().any(|s| s.name == dotted && !s.is_system));
        let tables = h.state.tables(&ds, &dotted).await.unwrap();
        assert_eq!(tables.iter().map(|t| (t.name.as_str(), t.kind)).collect::<Vec<_>>(), [("it's a \"table\"", TableKind::Table), ("v.1", TableKind::View)]);
        let details = h.state.table_details(&ds, &dotted, "it's a \"table\"").await.unwrap();
        assert_eq!(details.columns[0].name, "a.b");
        // a string default that reads NULL is not "no default"
        assert_eq!(details.columns[1].default_value.as_deref(), Some(if server.is_maria_db { "'NULL'" } else { "NULL" }));
        assert!(h.state.ddl(&ds, &dotted, "it's a \"table\"", TableKind::Table).await.unwrap().contains("`a.b`"));
        assert!(h.state.ddl(&ds, &dotted, "v.1", TableKind::View).await.unwrap().contains("one.two"));
        assert_eq!(h.state.schema_columns(&ds, &dotted).await.unwrap().len(), 2);
        // making it the current schema works for pooled statements and console sessions
        let req = Harness::request(&ds, None, Some(&dotted), "SELECT DATABASE(), (SELECT COUNT(*) FROM `it's a \"table\"`)", 10);
        assert_eq!(rows(h.state.execute(req).await.unwrap()).1, vec![vec![Some(dotted.clone()), Some("0".to_string())]]);
        let req = Harness::request(&ds, Some("s"), Some(&dotted), "SELECT * FROM `v.1`", 10);
        assert_eq!(rows(h.state.execute(req).await.unwrap()).1, vec![vec![Some("1".to_string())]]);

        h.state.shutdown().await;
        drop(scratch);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn tls_is_used_when_requested() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect_with(|i| i.ds.use_ssl = true).await;
        let cipher = h.rows(&ds, "SHOW SESSION STATUS LIKE 'Ssl_cipher'").await;
        assert!(cipher[0][1].as_deref().is_some_and(|c| !c.is_empty()), "{}: pooled connection is not encrypted: {cipher:?}", server.name);
        let (_, data, _) = rows(h.exec_in(&ds, "s", "SHOW SESSION STATUS LIKE 'Ssl_cipher'").await.unwrap());
        assert!(data[0][1].as_deref().is_some_and(|c| !c.is_empty()), "{}: session connection is not encrypted", server.name);
        // and without it the connection is plain
        let plain = h.connect().await;
        let cipher = h.rows(&plain, "SHOW SESSION STATUS LIKE 'Ssl_cipher'").await;
        assert_eq!(cipher[0][1].as_deref(), Some(""), "{}", server.name);
        h.state.shutdown().await;
    }
}

/// `ds_test` must not leave a connection behind, successful or not. Uses the `reader` account,
/// which no other test logs in with, so its connections can be counted from outside.
#[tokio::test(flavor = "multi_thread")]
async fn ds_test_leaves_no_connection() {
    use mysql_async::prelude::Queryable;
    for server in servers() {
        let h = Harness::new(server);
        let mut input = h.input();
        input.ds.user = "reader".into();
        input.password = Some("reader".into());
        let info = h.state.ds_test(input.clone()).await.unwrap();
        assert!(info.current_user.starts_with("reader@"), "{info:?}");
        input.ds.database = Some("mysql".into()); // reader may not use this schema
        assert!(h.state.ds_test(input).await.is_err());

        let mut outside = common::outside_conn(server.port).await;
        let mut left = u64::MAX;
        for _ in 0..40 {
            left = outside.query_first("SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER = 'reader'").await.unwrap().unwrap();
            if left == 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert_eq!(left, 0, "{}: ds_test left {left} connection(s) open", server.name);
        outside.disconnect().await.unwrap();
        assert!(!h.state.is_connected(""), "testing does not connect anything");
        assert!(h.state.ds_list().await.unwrap().is_empty(), "testing does not save anything");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn disconnect_closes_pool_and_sessions() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let pooled = h.scalar(&ds, "SELECT CONNECTION_ID()").await.unwrap();
        let s1 = h.scalar_in(&ds, "s1", "SELECT CONNECTION_ID()").await.unwrap();
        let s2 = h.scalar_in(&ds, "s2", "SELECT CONNECTION_ID()").await.unwrap();
        assert!(pooled != s1 && s1 != s2, "sessions have their own connections");
        for id in [&pooled, &s1, &s2] {
            assert!(common::connection_exists(server.port, id).await);
        }

        // closing one console closes only its connection
        h.state.close_session(&ds, "s1").await;
        assert!(common::wait_until_gone(server.port, &s1).await, "{}: session connection still open", server.name);
        assert!(common::connection_exists(server.port, &s2).await);
        assert_eq!(h.scalar_in(&ds, "s2", "SELECT CONNECTION_ID()").await.as_deref(), Some(s2.as_str()));
        // the id can be used again and gets a new connection
        let again = h.scalar_in(&ds, "s1", "SELECT CONNECTION_ID()").await.unwrap();
        assert_ne!(again, s1);
        h.state.close_session(&ds, "never-opened").await;
        h.state.close_session("no-such-ds", "s1").await;

        h.state.disconnect(&ds).await;
        for id in [&pooled, &s2, &again] {
            assert!(common::wait_until_gone(server.port, id).await, "{}: connection {id} survived disconnect", server.name);
        }
        assert!(!h.state.is_connected(&ds));
        assert_eq!(h.exec(&ds, "SELECT 1").await.unwrap_err().code, ErrorCode::NotConnected);
        assert_eq!(h.exec_in(&ds, "s2", "SELECT 1").await.unwrap_err().code, ErrorCode::NotConnected);
        assert_eq!(h.state.tables(&ds, "shop").await.unwrap_err().code, ErrorCode::NotConnected);
        h.state.disconnect(&ds).await; // twice is fine

        // deleting a data source disconnects it and forgets the password
        let ds = h.connect().await;
        let id = h.scalar(&ds, "SELECT CONNECTION_ID()").await.unwrap();
        h.state.ds_delete(&ds).await.unwrap();
        assert!(common::wait_until_gone(server.port, &id).await);
        assert!(!h.state.is_connected(&ds));
        assert_eq!(h.secrets.get(&ds).unwrap(), None);
        assert!(h.state.ds_list().await.unwrap().iter().all(|d| d.id != ds));
    }
}

/// Saving changed settings of a connected data source takes effect on its next statement.
#[tokio::test(flavor = "multi_thread")]
async fn saving_a_connected_data_source_applies_the_new_settings() {
    for server in servers() {
        let h = Harness::new(server);
        let ds = h.connect().await;
        let before = h.scalar_in(&ds, "s", "SELECT CONNECTION_ID()").await.unwrap();
        assert_eq!(h.scalar(&ds, "SELECT DATABASE()").await.as_deref(), Some("shop"));

        // a rename changes nothing about the connections
        let mut input = h.input();
        input.ds.id = ds.clone();
        input.ds.name = "renamed".into();
        input.password = None;
        h.state.ds_save(input.clone()).await.unwrap();
        assert_eq!(h.scalar_in(&ds, "s", "SELECT CONNECTION_ID()").await.as_deref(), Some(before.as_str()));

        // another default schema + read-only: old connections are closed, new ones follow the settings
        input.ds.database = Some("blog".into());
        input.ds.read_only = true;
        h.state.ds_save(input).await.unwrap();
        assert!(common::wait_until_gone(server.port, &before).await);
        assert!(h.state.is_connected(&ds), "the data source stays connected");
        let req = Harness::request(&ds, None, None, "SELECT DATABASE(), @@transaction_read_only", 10);
        assert_eq!(rows(h.state.execute(req).await.unwrap()).1, vec![vec![Some("blog".to_string()), Some("1".to_string())]]);
        assert_eq!(h.exec(&ds, "DELETE FROM posts").await.unwrap_err().code, ErrorCode::ReadOnly);
        h.state.shutdown().await;
    }
}
