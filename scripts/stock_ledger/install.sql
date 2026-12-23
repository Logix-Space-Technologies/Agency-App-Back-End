-- STOCK LEDGER: a passbook of every stock change, written by the database itself.
--     mysql -u root -p AgencyDb < scripts/stock_ledger/install.sql
-- Run while nobody is billing, right after the stock reset is committed, so the ledger starts from the counted stock.
-- Safe to run again: the opening lines are written only once.
-- total_change = good pieces owned (store + with salespeople); staff_change = pieces with salespeople;
-- free in store = total - with salespeople (the number on the Stock page).
CREATE TABLE IF NOT EXISTS stock_ledger (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  at DATETIME NOT NULL,
  product_id INT NOT NULL,
  total_change INT NOT NULL DEFAULT 0,
  staff_change INT NOT NULL DEFAULT 0,
  damaged_change INT NOT NULL DEFAULT 0,
  staff_id INT NULL,
  alloc_date DATE NULL,
  source VARCHAR(12) NOT NULL,
  request_id VARCHAR(40) NULL,
  action VARCHAR(120) NULL,
  user_id VARCHAR(20) NULL,
  ref VARCHAR(255) NULL,
  KEY idx_ledger_product (product_id, at),
  KEY idx_ledger_at (at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

INSERT INTO stock_ledger (at, product_id, total_change, staff_change, damaged_change, source, action)
SELECT DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE), x.product_id, SUM(x.total), SUM(x.staff), SUM(x.damaged), 'opening', 'Ledger started'
FROM (
  SELECT s.product_id, IF(IFNULL(s.isActive,0)=1, IFNULL(s.quantity,0) - IFNULL(s.Damage_Qty,0), 0) AS total, 0 AS staff, IF(IFNULL(s.isActive,0)=1, IFNULL(s.Damage_Qty,0), 0) AS damaged FROM stock s
  UNION ALL
  SELECT d.product_id, 0, IF(IFNULL(d.isActive,0)=1 AND IFNULL(d.converted_to_sales,0)=0, IFNULL(d.allocated_quantity,0), 0), 0 FROM daily_stock_allocation d
) x
WHERE NOT EXISTS (SELECT 1 FROM stock_ledger WHERE source = 'opening')
GROUP BY x.product_id;

DROP TRIGGER IF EXISTS trg_ledger_stock_ai;
CREATE TRIGGER trg_ledger_stock_ai AFTER INSERT ON stock FOR EACH ROW
INSERT INTO stock_ledger (at, product_id, total_change, damaged_change, source, request_id, action, user_id, ref)
SELECT DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE), NEW.product_id, IF(IFNULL(NEW.isActive,0)=1, IFNULL(NEW.quantity,0) - IFNULL(NEW.Damage_Qty,0), 0), IF(IFNULL(NEW.isActive,0)=1, IFNULL(NEW.Damage_Qty,0), 0), 'stock', LEFT(@app_request,40), LEFT(@app_action,120), LEFT(@app_user,20), LEFT(@app_ref,255)
FROM DUAL WHERE (IF(IFNULL(NEW.isActive,0)=1, IFNULL(NEW.quantity,0) - IFNULL(NEW.Damage_Qty,0), 0)) <> 0 OR (IF(IFNULL(NEW.isActive,0)=1, IFNULL(NEW.Damage_Qty,0), 0)) <> 0;

DROP TRIGGER IF EXISTS trg_ledger_stock_au;
CREATE TRIGGER trg_ledger_stock_au AFTER UPDATE ON stock FOR EACH ROW
INSERT INTO stock_ledger (at, product_id, total_change, damaged_change, source, request_id, action, user_id, ref)
SELECT DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE), NEW.product_id, IF(IFNULL(NEW.isActive,0)=1, IFNULL(NEW.quantity,0) - IFNULL(NEW.Damage_Qty,0), 0) - IF(IFNULL(OLD.isActive,0)=1, IFNULL(OLD.quantity,0) - IFNULL(OLD.Damage_Qty,0), 0), IF(IFNULL(NEW.isActive,0)=1, IFNULL(NEW.Damage_Qty,0), 0) - IF(IFNULL(OLD.isActive,0)=1, IFNULL(OLD.Damage_Qty,0), 0), 'stock', LEFT(@app_request,40), LEFT(@app_action,120), LEFT(@app_user,20), LEFT(@app_ref,255)
FROM DUAL WHERE (IF(IFNULL(NEW.isActive,0)=1, IFNULL(NEW.quantity,0) - IFNULL(NEW.Damage_Qty,0), 0) - IF(IFNULL(OLD.isActive,0)=1, IFNULL(OLD.quantity,0) - IFNULL(OLD.Damage_Qty,0), 0)) <> 0 OR (IF(IFNULL(NEW.isActive,0)=1, IFNULL(NEW.Damage_Qty,0), 0) - IF(IFNULL(OLD.isActive,0)=1, IFNULL(OLD.Damage_Qty,0), 0)) <> 0;

DROP TRIGGER IF EXISTS trg_ledger_stock_ad;
CREATE TRIGGER trg_ledger_stock_ad AFTER DELETE ON stock FOR EACH ROW
INSERT INTO stock_ledger (at, product_id, total_change, damaged_change, source, request_id, action, user_id, ref)
SELECT DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE), OLD.product_id, - IF(IFNULL(OLD.isActive,0)=1, IFNULL(OLD.quantity,0) - IFNULL(OLD.Damage_Qty,0), 0), - IF(IFNULL(OLD.isActive,0)=1, IFNULL(OLD.Damage_Qty,0), 0), 'stock', LEFT(@app_request,40), LEFT(@app_action,120), LEFT(@app_user,20), LEFT(@app_ref,255)
FROM DUAL WHERE (- IF(IFNULL(OLD.isActive,0)=1, IFNULL(OLD.quantity,0) - IFNULL(OLD.Damage_Qty,0), 0)) <> 0 OR (- IF(IFNULL(OLD.isActive,0)=1, IFNULL(OLD.Damage_Qty,0), 0)) <> 0;

DROP TRIGGER IF EXISTS trg_ledger_alloc_ai;
CREATE TRIGGER trg_ledger_alloc_ai AFTER INSERT ON daily_stock_allocation FOR EACH ROW
INSERT INTO stock_ledger (at, product_id, staff_change, staff_id, alloc_date, source, request_id, action, user_id, ref)
SELECT DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE), NEW.product_id, IF(IFNULL(NEW.isActive,0)=1 AND IFNULL(NEW.converted_to_sales,0)=0, IFNULL(NEW.allocated_quantity,0), 0), NEW.marketing_staff_id, NEW.date, 'allocation', LEFT(@app_request,40), LEFT(@app_action,120), LEFT(@app_user,20), LEFT(@app_ref,255)
FROM DUAL WHERE (IF(IFNULL(NEW.isActive,0)=1 AND IFNULL(NEW.converted_to_sales,0)=0, IFNULL(NEW.allocated_quantity,0), 0)) <> 0;

DROP TRIGGER IF EXISTS trg_ledger_alloc_au;
CREATE TRIGGER trg_ledger_alloc_au AFTER UPDATE ON daily_stock_allocation FOR EACH ROW
INSERT INTO stock_ledger (at, product_id, staff_change, staff_id, alloc_date, source, request_id, action, user_id, ref)
SELECT DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE), NEW.product_id, IF(IFNULL(NEW.isActive,0)=1 AND IFNULL(NEW.converted_to_sales,0)=0, IFNULL(NEW.allocated_quantity,0), 0) - IF(IFNULL(OLD.isActive,0)=1 AND IFNULL(OLD.converted_to_sales,0)=0, IFNULL(OLD.allocated_quantity,0), 0), NEW.marketing_staff_id, NEW.date, 'allocation', LEFT(@app_request,40), LEFT(@app_action,120), LEFT(@app_user,20), LEFT(@app_ref,255)
FROM DUAL WHERE (IF(IFNULL(NEW.isActive,0)=1 AND IFNULL(NEW.converted_to_sales,0)=0, IFNULL(NEW.allocated_quantity,0), 0) - IF(IFNULL(OLD.isActive,0)=1 AND IFNULL(OLD.converted_to_sales,0)=0, IFNULL(OLD.allocated_quantity,0), 0)) <> 0;

DROP TRIGGER IF EXISTS trg_ledger_alloc_ad;
CREATE TRIGGER trg_ledger_alloc_ad AFTER DELETE ON daily_stock_allocation FOR EACH ROW
INSERT INTO stock_ledger (at, product_id, staff_change, staff_id, alloc_date, source, request_id, action, user_id, ref)
SELECT DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE), OLD.product_id, - IF(IFNULL(OLD.isActive,0)=1 AND IFNULL(OLD.converted_to_sales,0)=0, IFNULL(OLD.allocated_quantity,0), 0), OLD.marketing_staff_id, OLD.date, 'allocation', LEFT(@app_request,40), LEFT(@app_action,120), LEFT(@app_user,20), LEFT(@app_ref,255)
FROM DUAL WHERE (- IF(IFNULL(OLD.isActive,0)=1 AND IFNULL(OLD.converted_to_sales,0)=0, IFNULL(OLD.allocated_quantity,0), 0)) <> 0;

SELECT 'Stock ledger installed' AS result, COUNT(*) AS opening_lines FROM stock_ledger WHERE source = 'opening';

-- The web page "Stock Ledger", in the menu next to Stock History.
INSERT INTO menu_items (name, href, menu_id, parent_id, access_roles, isActive, sort_order)
SELECT 'Stock Ledger', '/stock-ledger', h.menu_id, h.parent_id, h.access_roles, 1, h.sort_order
FROM menu_items h
WHERE h.href = '/stock-history' AND NOT EXISTS (SELECT 1 FROM menu_items x WHERE x.href = '/stock-ledger')
LIMIT 1;
