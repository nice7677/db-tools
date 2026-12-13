-- Sample data for db-tools development. Works on MariaDB 11 and MySQL 8.4.
SET NAMES utf8mb4;
SET sql_mode = '';

CREATE DATABASE shop CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE blog CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE shop;

CREATE TABLE digits (d INT PRIMARY KEY);
INSERT INTO digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9);
CREATE VIEW numbers AS
  SELECT a.d + b.d * 10 + c.d * 100 + e.d * 1000 + f.d * 10000 AS n
  FROM digits a, digits b, digits c, digits e, digits f;

CREATE TABLE customers (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(100) NOT NULL,
  email VARCHAR(255) NULL,
  city VARCHAR(50) NOT NULL,
  phone VARCHAR(30) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_email (email),
  KEY idx_city (city)
) ENGINE=InnoDB COMMENT='고객';

INSERT INTO customers (id, name, email, city, phone, created_at)
SELECT n + 1,
       CONCAT(ELT(n % 6 + 1, '김', '이', '박', '최', '정', 'Smith '), ELT(n % 5 + 1, '민준', '서연', '지호', '하은', 'Alex'), ' ', n + 1),
       IF(n % 7 = 0, NULL, CONCAT('user', n + 1, '@example.com')),
       ELT(n % 8 + 1, 'Seoul', 'Busan', 'Incheon', 'Daegu', 'Daejeon', 'Gwangju', 'Suwon', 'Jeju'),
       IF(n % 11 = 0, '', CONCAT('010-', 1000 + n % 9000, '-', LPAD(n % 10000, 4, '0'))),
       TIMESTAMP('2025-01-01 00:00:00') + INTERVAL n * 37 MINUTE
FROM numbers WHERE n < 1200;

CREATE TABLE products (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(100) NOT NULL,
  price DECIMAL(12,2) NOT NULL,
  stock INT NOT NULL DEFAULT 0,
  attrs JSON NULL,
  thumb BLOB NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB;

INSERT INTO products (id, name, price, stock, attrs, thumb)
SELECT n + 1, CONCAT(ELT(n % 4 + 1, '키보드', 'Mouse', '모니터', 'Cable'), ' ', n + 1), 1000 + n * 137.25, (n * 13) % 500,
       JSON_OBJECT('color', ELT(n % 3 + 1, 'red', 'blue', 'green'), 'weight', n * 10, 'tags', JSON_ARRAY('a', 'b')),
       IF(n % 5 = 0, NULL, UNHEX('89504E470D0A1A0A0000000D49484452'))
FROM numbers WHERE n < 80;

CREATE TABLE orders (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  qty INT NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  status VARCHAR(20) NOT NULL,
  memo TEXT NULL,
  ordered_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY idx_customer (customer_id),
  KEY idx_status_date (status, ordered_at),
  CONSTRAINT fk_orders_customer FOREIGN KEY (customer_id) REFERENCES customers (id),
  CONSTRAINT fk_orders_product FOREIGN KEY (product_id) REFERENCES products (id)
) ENGINE=InnoDB COMMENT='주문';

INSERT INTO orders (id, customer_id, product_id, qty, amount, status, memo, ordered_at)
SELECT n + 1, n % 1200 + 1, n % 80 + 1, n % 5 + 1, (1000 + (n % 80) * 137.25) * (n % 5 + 1),
       ELT(n % 5 + 1, 'NEW', 'PAID', 'SHIPPED', 'DELIVERED', 'CANCELLED'),
       IF(n % 9 = 0, NULL, CONCAT('배송 메모 ', n + 1, '\n두 번째 줄, "따옴표", comma')),
       TIMESTAMP('2025-06-01 00:00:00') + INTERVAL n * 11 MINUTE
FROM numbers WHERE n < 20000;

CREATE VIEW v_order_summary AS
  SELECT status, COUNT(*) AS orders, SUM(amount) AS total FROM orders GROUP BY status;

-- values that are easy to get wrong in a client
CREATE TABLE type_zoo (
  id INT NOT NULL PRIMARY KEY,
  big_u BIGINT UNSIGNED NULL,
  big_s BIGINT NULL,
  dec_wide DECIMAL(65,30) NULL,
  dbl DOUBLE NULL,
  flag TINYINT(1) NULL,
  bits BIT(8) NULL,
  txt VARCHAR(50) NULL,
  long_txt LONGTEXT NULL,
  d DATE NULL,
  dt DATETIME(6) NULL,
  ts TIMESTAMP NULL,
  tm TIME NULL,
  yr YEAR NULL,
  bin VARBINARY(16) NULL,
  blb LONGBLOB NULL,
  js JSON NULL,
  en ENUM('a','b','c') NULL,
  st SET('x','y','z') NULL
) ENGINE=InnoDB;

INSERT INTO type_zoo VALUES
 (1, 18446744073709551615, -9223372036854775808, 12345678901234567890123456789012345.123456789012345678901234567890, 1.5e300, 1, b'10100101',
  'plain', REPEAT('가나다라 ', 4000), '2026-12-12', '2026-12-12 13:45:59.123456', '2026-12-12 13:45:59', '-838:59:59', 2026,
  UNHEX('00FF10'), REPEAT(UNHEX('DEADBEEF'), 3000), '{"a": [1, 2, {"b": null}], "한글": "값"}', 'b', 'x,z'),
 (2, 0, 0, 0, 0, 0, b'0', '', '', '0000-00-00', '0000-00-00 00:00:00', NULL, '00:00:00', 0, UNHEX(''), UNHEX(''), '[]', 'a', ''),
 (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
 (4, 1, 1, 1.5, 0.1, 1, b'1', 'NULL', 'tab\there', '1000-01-01', '9999-12-31 23:59:59.999999', '2038-01-19 03:14:07', '12:00:00', 1901,
  UNHEX('C328'), UNHEX('FFFE'), '"text"', 'c', 'x,y,z');

-- names that need quoting
CREATE TABLE `weird ``name` (`select` INT NOT NULL PRIMARY KEY, `col with space` VARCHAR(20), `back``tick` VARCHAR(20));
INSERT INTO `weird ``name` VALUES (1, 'a', 'b'), (2, NULL, 'c');
CREATE TABLE `주문 내역` (`번호` INT NOT NULL PRIMARY KEY, `상품명` VARCHAR(50), `비고` TEXT);
INSERT INTO `주문 내역` VALUES (1, '키보드', '빠른 배송'), (2, '모니터', NULL);

USE blog;
CREATE TABLE posts (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(200) NOT NULL,
  body LONGTEXT NOT NULL,
  published TINYINT(1) NOT NULL DEFAULT 0,
  FULLTEXT KEY ft_body (body)
) ENGINE=InnoDB;
INSERT INTO posts (title, body, published)
SELECT CONCAT('글 제목 ', n + 1), REPEAT(CONCAT('본문 ', n + 1, ' lorem ipsum '), 30), n % 2 FROM shop.numbers WHERE n < 40;

-- an account that can only read, for trying the app against a "production-like" login
CREATE USER 'reader'@'%' IDENTIFIED BY 'reader';
GRANT SELECT, SHOW VIEW ON shop.* TO 'reader'@'%';
GRANT SELECT, SHOW VIEW ON blog.* TO 'reader'@'%';
