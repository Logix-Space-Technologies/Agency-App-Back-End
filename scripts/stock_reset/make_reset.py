#!/usr/bin/env python3
"""Builds the SQL for a hard stock reset from a physical count.

    python3 make_reset.py <count.csv> [output folder]

The CSV is the app's "Current Stock Report" export with the counted pieces in the "Current Stock" column.
It writes 1_check.sql (changes no existing table), 2_apply.sql and 3_undo.sql. Nothing is run here.
"""
import csv, datetime, os, re, sys


def fail(msg):
    sys.exit("STOPPED: " + msg)


def read_count(path):
    qty_col, rows = None, []
    with open(path, encoding="utf-8-sig", newline="") as f:
        for r in csv.reader(f):
            cells = [c.strip() for c in r]
            if qty_col is None:
                if "Current Stock" in cells and "Product" in cells:
                    qty_col, name_col = cells.index("Current Stock"), cells.index("Product")
                continue
            if not cells or not re.fullmatch(r"\d+", cells[0]):
                continue
            name = re.sub(r"[ \t]*[\r\n]+[ \t]*", " ", r[name_col]).strip()
            qty = cells[qty_col] if qty_col < len(cells) else ""
            if not re.fullmatch(r"\d+", qty):
                fail(f"row {cells[0]} ({name}): Current Stock is '{qty}', a whole number (0 or more) is needed")
            rows.append((int(cells[0]), name, int(qty)))
    if not rows:
        fail("no rows found: the file needs a header line with 'Product' and 'Current Stock'")
    seen = {}
    for no, name, _ in rows:
        key = re.sub(r"\s+", "", name).lower()
        if key in seen:
            fail(f"'{name}' is in the list twice (rows {seen[key]} and {no})")
        seen[key] = no
    return rows


def q(s):
    return "'" + s.replace("\\", "\\\\").replace("'", "''") + "'"


def key(col):
    return f"(LOWER(REGEXP_REPLACE(CONVERT({col} USING utf8mb4), '[[:space:]]+', '')) COLLATE utf8mb4_general_ci)"


OPEN = ("COALESCE((SELECT SUM(d.allocated_quantity) FROM daily_stock_allocation d WHERE d.product_id = s.product_id"
        " AND d.converted_to_sales = 0 AND d.isActive = 1), 0)")
NOW_SHOWN = f"s.quantity - {OPEN} - COALESCE(s.Damage_Qty, 0)"
IST = "DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE)"
TODAY_MISC = f"isActive = 1 AND DATE(addedDate) = DATE({IST})"
TODAY_SALES = f"isActive = 1 AND sale_date = DATE({IST})"


def build(rows, stamp):
    total = sum(r[2] for r in rows)
    values = ",\n".join(f"({no}, {q(name)}, {qty})" for no, name, qty in rows)
    mark = f"stock reset {stamp}"

    check = f"""-- STOCK RESET {stamp}, STEP 1: load the counted list ({len(rows)} products, {total} pieces) and CHECK.
-- Changes no existing table; it only (re)creates stock_reset_list and stock_reset_map.
DROP TABLE IF EXISTS stock_reset_list;
CREATE TABLE stock_reset_list (no INT PRIMARY KEY, product_name VARCHAR(255) NOT NULL, new_stock INT NOT NULL)
  ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
INSERT INTO stock_reset_list (no, product_name, new_stock) VALUES
{values};

-- Match by name (spaces and capital letters ignored).
DROP TABLE IF EXISTS stock_reset_map;
CREATE TABLE stock_reset_map AS
SELECT l.no, l.product_name AS list_name, l.new_stock, x.stock_id, x.product_id, x.product_name AS system_name
FROM stock_reset_list l
LEFT JOIN (SELECT s.stock_id, s.product_id, p.product_name FROM stock s JOIN products p ON p.product_id = s.product_id WHERE s.isActive = 1) x
  ON {key('x.product_name')} = {key('l.product_name')};

SELECT 'A. NAMES IN THE LIST BUT NOT IN THE SYSTEM (must be empty)' AS '';
SELECT no, list_name, new_stock FROM stock_reset_map WHERE stock_id IS NULL ORDER BY no;

SELECT 'B. LIST NAMES THAT MATCH MORE THAN ONE PRODUCT (must be empty)' AS '';
SELECT no, list_name, COUNT(*) AS matches, GROUP_CONCAT(product_id) AS product_ids FROM stock_reset_map WHERE stock_id IS NOT NULL GROUP BY no, list_name HAVING COUNT(*) > 1;

SELECT 'C. PRODUCTS IN THE SYSTEM BUT NOT IN THE LIST (they will become 0)' AS '';
SELECT s.product_id, p.product_name, {NOW_SHOWN} AS stock_now
FROM stock s JOIN products p ON p.product_id = s.product_id
WHERE s.isActive = 1 AND s.stock_id NOT IN (SELECT stock_id FROM stock_reset_map WHERE stock_id IS NOT NULL);

SELECT 'D. ALLOCATIONS NOT YET SOLD (all of these will be removed)' AS '';
SELECT COUNT(DISTINCT marketing_staff_id) AS salespeople, COUNT(*) AS lines_to_remove, COALESCE(SUM(allocated_quantity), 0) AS pieces
FROM daily_stock_allocation WHERE converted_to_sales = 0 AND isActive = 1;

SELECT 'E. PHONE BILLS NOT YET SETTLED (they stay; settling them later will not change the new stock)' AS '';
SELECT u.name AS salesperson, COUNT(*) AS bills, SUM(i.total_amount) AS amount, MIN(i.invoice_date) AS first_day, MAX(i.invoice_date) AS last_day
FROM app_invoices i LEFT JOIN users u ON u.user_id = i.staff_id
WHERE i.status = 'pending' GROUP BY u.name ORDER BY u.name;

SELECT "G. TODAY'S DAMAGE AND LOSS (all of it will be removed from the damage counts)" AS '';
SELECT (SELECT COALESCE(SUM(damaged_count), 0) FROM sales WHERE {TODAY_SALES}) AS damaged_in_sales,
       (SELECT COALESCE(SUM(loss_count), 0) FROM sales WHERE {TODAY_SALES}) AS loss_in_sales,
       (SELECT COALESCE(SUM(quantity), 0) FROM miscellaneous_damage WHERE {TODAY_MISC}) AS misc_damage,
       (SELECT COALESCE(SUM(damaged_qty), 0) FROM app_damage_reports WHERE report_date = DATE({IST})) AS phone_reports;

SELECT 'F. SUMMARY' AS '';
SELECT COUNT(*) AS products, SUM({NOW_SHOWN}) AS stock_now, SUM(COALESCE(m.new_stock, 0)) AS stock_after, SUM(COALESCE(s.Damage_Qty, 0)) AS damaged_kept
FROM stock s LEFT JOIN stock_reset_map m ON m.stock_id = s.stock_id WHERE s.isActive = 1;
"""

    apply = f"""-- STOCK RESET {stamp}, STEP 2: apply. Run 1_check.sql first.
-- Run inside the mysql prompt with:  source <this file>;   then type COMMIT;  (or ROLLBACK; to cancel).
-- Nothing changes if any check fails. Do not run while anyone is billing. Bills and invoices are not touched.

-- Where the server notes each reset (the app reads it: older bills stop moving stock, older days are not shown).
CREATE TABLE IF NOT EXISTS stock_reset (
  reset_at DATETIME NOT NULL, product_id INT NOT NULL, stock_count INT NOT NULL, batch VARCHAR(40) NOT NULL,
  -- Rows up to these ids were already there when the count was taken: the stock screens leave them out of that day.
  last_sale_id INT NOT NULL DEFAULT 0, last_purchase_id INT NOT NULL DEFAULT 0, last_return_id INT NOT NULL DEFAULT 0,
  PRIMARY KEY (reset_at, product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

SET @ok := (
  (SELECT COUNT(*) FROM stock_reset_list) = {len(rows)}
  AND (SELECT SUM(new_stock) FROM stock_reset_list) = {total}
  AND NOT EXISTS (SELECT 1 FROM stock_reset_map WHERE stock_id IS NULL)
  AND NOT EXISTS (SELECT 1 FROM stock_reset_map GROUP BY no HAVING COUNT(*) > 1)
  AND NOT EXISTS (SELECT 1 FROM stock_reset WHERE batch = '{mark}')
);
SELECT IF(@ok, 'CHECKS OK - applying', 'STOPPED - nothing will change. Run 1_check.sql and look at A and B.') AS result;

-- Backups (these give an error if they already exist; then the first backup is kept).
CREATE TABLE bak_stock_{stamp} AS SELECT * FROM stock;
CREATE TABLE bak_allocation_{stamp} AS SELECT * FROM daily_stock_allocation;
CREATE TABLE bak_stock_history_{stamp} AS SELECT * FROM stock_History;
CREATE TABLE bak_self_allocations_{stamp} AS SELECT * FROM app_self_allocations;
CREATE TABLE bak_misc_damage_{stamp} AS SELECT * FROM miscellaneous_damage;
CREATE TABLE bak_app_damage_{stamp} AS SELECT * FROM app_damage_reports;
-- What today's damage and loss added to the damaged / loss counts of each product.
CREATE TABLE bak_reset_damage_{stamp} AS
SELECT s.stock_id, LEAST(COALESCE(s.Damage_Qty, 0), COALESCE(x.damaged, 0)) AS damaged, LEAST(COALESCE(s.Loss_Qty, 0), COALESCE(x.loss, 0)) AS loss
FROM stock s
JOIN (SELECT MIN(stock_id) AS stock_id FROM stock WHERE isActive = 1 GROUP BY product_id) f ON f.stock_id = s.stock_id
JOIN (SELECT product_id, SUM(damaged) AS damaged, SUM(loss) AS loss
      FROM (SELECT product_id, damaged_count AS damaged, loss_count AS loss FROM sales WHERE {TODAY_SALES}
            UNION ALL SELECT product_id, quantity, 0 FROM miscellaneous_damage WHERE {TODAY_MISC}) t
      GROUP BY product_id) x ON x.product_id = s.product_id;

START TRANSACTION;
SET @now := {IST};
-- How the Stock Ledger labels these lines.
SET @app_request := UUID(), @app_action := 'Stock reset to counted list', @app_user := NULL, @app_ref := '{mark}';

DROP TEMPORARY TABLE IF EXISTS stock_before_tmp;
CREATE TEMPORARY TABLE stock_before_tmp AS SELECT stock_id, quantity AS old_quantity FROM stock WHERE isActive = 1;

-- 1. Delete every allocation not yet sold (the same as deleting it on the screen).
UPDATE daily_stock_allocation SET isActive = 0 WHERE converted_to_sales = 0 AND isActive = 1 AND @ok = 1;
-- 2. Delete the unsold "Take stock" entries from the phones (days not settled).
UPDATE app_self_allocations r SET r.status = 'cancelled', r.updated_at = @now, r.admin_note = '{mark}'
WHERE @ok = 1 AND r.status IN ('pending', 'verified')
  AND NOT EXISTS (SELECT 1 FROM app_day_settlements x WHERE x.staff_id = r.staff_id AND x.settle_date = r.alloc_date AND x.invoice_count > 0);
-- 3a. Remove today's damage and loss: the counts, the damage entries and the reports from the phones. Bills are not edited.
UPDATE stock s JOIN bak_reset_damage_{stamp} x ON x.stock_id = s.stock_id
SET s.Damage_Qty = COALESCE(s.Damage_Qty, 0) - x.damaged, s.Loss_Qty = COALESCE(s.Loss_Qty, 0) - x.loss
WHERE @ok = 1;
UPDATE miscellaneous_damage SET isActive = 0 WHERE @ok = 1 AND {TODAY_MISC};
DELETE FROM app_damage_reports WHERE @ok = 1 AND report_date = DATE(@now);
-- 3b. New stock. Older damaged pieces stay recorded separately, so they are added back into quantity. Not in the list = 0.
UPDATE stock s LEFT JOIN stock_reset_map m ON m.stock_id = s.stock_id
SET s.quantity = COALESCE(m.new_stock, 0) + COALESCE(s.Damage_Qty, 0)
WHERE s.isActive = 1 AND @ok = 1;
-- 4. One line per changed product in Stock History.
INSERT INTO stock_History (stock_Id, Qty, stock_type, AddedDate, AddedBy, CreditOrDebit, ReferenceInvoiceOrSale)
SELECT b.stock_id, s.quantity - b.old_quantity, 'correction', DATE(@now), 0,
       IF(s.quantity < b.old_quantity, 'debit', 'Credit'), '{mark}'
FROM stock_before_tmp b JOIN stock s ON s.stock_id = b.stock_id
WHERE s.quantity <> b.old_quantity AND @ok = 1;
-- 5. Note the time of the reset and the counted stock.
INSERT INTO stock_reset (reset_at, product_id, stock_count, batch, last_sale_id, last_purchase_id, last_return_id)
SELECT @now, s.product_id, SUM(COALESCE(m.new_stock, 0)), '{mark}',
       (SELECT COALESCE(MAX(sale_id), 0) FROM sales), (SELECT COALESCE(MAX(id), 0) FROM purchase),
       (SELECT COALESCE(MAX(direct_sale_return_id), 0) FROM direct_sale_return)
FROM stock s LEFT JOIN stock_reset_map m ON m.stock_id = s.stock_id
WHERE s.isActive = 1 AND @ok = 1 GROUP BY s.product_id;

SELECT 'CHECK (wrong_products and open_allocations must be 0)' AS '';
SELECT COUNT(*) AS products,
       SUM(({NOW_SHOWN}) <> COALESCE(m.new_stock, 0)) AS wrong_products,
       SUM({NOW_SHOWN}) AS total_stock,
       (SELECT COUNT(*) FROM daily_stock_allocation WHERE converted_to_sales = 0 AND isActive = 1) AS open_allocations,
       @now AS reset_time
FROM stock s LEFT JOIN stock_reset_map m ON m.stock_id = s.stock_id WHERE s.isActive = 1;
SET @app_request := NULL, @app_action := NULL, @app_ref := NULL;
SELECT IF(@ok, 'If wrong_products and open_allocations are 0, type:  COMMIT;   otherwise type:  ROLLBACK;', 'STOPPED - type:  ROLLBACK;') AS next_step;
"""

    undo = f"""-- STOCK RESET {stamp}: undo, only if the client wants the old stock back.
-- Run inside the mysql prompt:  source <this file>;   then COMMIT;
-- Sales and purchases made after the reset are kept: only the reset's own difference is taken back.
START TRANSACTION;
SET @app_request := UUID(), @app_action := 'Stock reset undone', @app_user := NULL, @app_ref := '{mark}';

UPDATE stock s JOIN stock_History h ON h.stock_Id = s.stock_id AND h.ReferenceInvoiceOrSale = '{mark}'
SET s.quantity = s.quantity - h.Qty;

UPDATE daily_stock_allocation d JOIN bak_allocation_{stamp} b ON b.daily_stock_id = d.daily_stock_id
SET d.isActive = 1
WHERE b.isActive = 1 AND b.converted_to_sales = 0 AND d.isActive = 0;

UPDATE app_self_allocations r JOIN bak_self_allocations_{stamp} b ON b.request_id = r.request_id
SET r.status = b.status, r.updated_at = b.updated_at, r.admin_note = b.admin_note
WHERE r.admin_note = '{mark}';

-- Today's damage and loss go back too.
UPDATE stock s JOIN bak_reset_damage_{stamp} x ON x.stock_id = s.stock_id
SET s.Damage_Qty = s.Damage_Qty + x.damaged, s.Loss_Qty = s.Loss_Qty + x.loss
WHERE EXISTS (SELECT 1 FROM stock_reset WHERE batch = '{mark}');
UPDATE miscellaneous_damage d JOIN bak_misc_damage_{stamp} b ON b.id = d.id
SET d.isActive = 1 WHERE b.isActive = 1 AND d.isActive = 0;
INSERT IGNORE INTO app_damage_reports SELECT * FROM bak_app_damage_{stamp}
WHERE report_date = (SELECT DATE(MAX(reset_at)) FROM stock_reset WHERE batch = '{mark}');

DELETE FROM stock_History WHERE ReferenceInvoiceOrSale = '{mark}';
DELETE FROM stock_reset WHERE batch = '{mark}';

SET @app_request := NULL, @app_action := NULL, @app_ref := NULL;
SELECT 'Type COMMIT; to keep the old stock back, or ROLLBACK;' AS next_step;
"""
    return {"1_check.sql": check, "2_apply.sql": apply, "3_undo.sql": undo}


if __name__ == "__main__":
    if len(sys.argv) < 2:
        fail("give the count file: python3 make_reset.py count.csv")
    rows = read_count(sys.argv[1])
    out = sys.argv[2] if len(sys.argv) > 2 else os.path.dirname(os.path.abspath(__file__))
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M")
    for name, text in build(rows, stamp).items():
        with open(os.path.join(out, name), "w", encoding="utf-8") as f:
            f.write(text)
    print(f"{len(rows)} products, {sum(r[2] for r in rows)} pieces -> {out} (batch {stamp})")
