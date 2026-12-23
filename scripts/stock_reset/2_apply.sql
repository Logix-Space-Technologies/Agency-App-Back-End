-- STOCK RESET 20261223_2241, STEP 2: apply. Run 1_check.sql first.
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
  (SELECT COUNT(*) FROM stock_reset_list) = 414
  AND (SELECT SUM(new_stock) FROM stock_reset_list) = 7352
  AND NOT EXISTS (SELECT 1 FROM stock_reset_map WHERE stock_id IS NULL)
  AND NOT EXISTS (SELECT 1 FROM stock_reset_map GROUP BY no HAVING COUNT(*) > 1)
  AND NOT EXISTS (SELECT 1 FROM stock_reset WHERE batch = 'stock reset 20261223_2241')
);
SELECT IF(@ok, 'CHECKS OK - applying', 'STOPPED - nothing will change. Run 1_check.sql and look at A and B.') AS result;

-- Backups (these give an error if they already exist; then the first backup is kept).
CREATE TABLE bak_stock_20261223_2241 AS SELECT * FROM stock;
CREATE TABLE bak_allocation_20261223_2241 AS SELECT * FROM daily_stock_allocation;
CREATE TABLE bak_stock_history_20261223_2241 AS SELECT * FROM stock_History;
CREATE TABLE bak_self_allocations_20261223_2241 AS SELECT * FROM app_self_allocations;
CREATE TABLE bak_misc_damage_20261223_2241 AS SELECT * FROM miscellaneous_damage;
CREATE TABLE bak_app_damage_20261223_2241 AS SELECT * FROM app_damage_reports;
-- What today's damage and loss added to the damaged / loss counts of each product.
CREATE TABLE bak_reset_damage_20261223_2241 AS
SELECT s.stock_id, LEAST(COALESCE(s.Damage_Qty, 0), COALESCE(x.damaged, 0)) AS damaged, LEAST(COALESCE(s.Loss_Qty, 0), COALESCE(x.loss, 0)) AS loss
FROM stock s
JOIN (SELECT MIN(stock_id) AS stock_id FROM stock WHERE isActive = 1 GROUP BY product_id) f ON f.stock_id = s.stock_id
JOIN (SELECT product_id, SUM(damaged) AS damaged, SUM(loss) AS loss
      FROM (SELECT product_id, damaged_count AS damaged, loss_count AS loss FROM sales WHERE isActive = 1 AND sale_date = DATE(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE))
            UNION ALL SELECT product_id, quantity, 0 FROM miscellaneous_damage WHERE isActive = 1 AND DATE(addedDate) = DATE(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE))) t
      GROUP BY product_id) x ON x.product_id = s.product_id;

START TRANSACTION;
SET @now := DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE);
-- How the Stock Ledger labels these lines.
SET @app_request := UUID(), @app_action := 'Stock reset to counted list', @app_user := NULL, @app_ref := 'stock reset 20261223_2241';

DROP TEMPORARY TABLE IF EXISTS stock_before_tmp;
CREATE TEMPORARY TABLE stock_before_tmp AS SELECT stock_id, quantity AS old_quantity FROM stock WHERE isActive = 1;

-- 1. Delete every allocation not yet sold (the same as deleting it on the screen).
UPDATE daily_stock_allocation SET isActive = 0 WHERE converted_to_sales = 0 AND isActive = 1 AND @ok = 1;
-- 2. Delete the unsold "Take stock" entries from the phones (days not settled).
UPDATE app_self_allocations r SET r.status = 'cancelled', r.updated_at = @now, r.admin_note = 'stock reset 20261223_2241'
WHERE @ok = 1 AND r.status IN ('pending', 'verified')
  AND NOT EXISTS (SELECT 1 FROM app_day_settlements x WHERE x.staff_id = r.staff_id AND x.settle_date = r.alloc_date AND x.invoice_count > 0);
-- 3a. Remove today's damage and loss: the counts, the damage entries and the reports from the phones. Bills are not edited.
UPDATE stock s JOIN bak_reset_damage_20261223_2241 x ON x.stock_id = s.stock_id
SET s.Damage_Qty = COALESCE(s.Damage_Qty, 0) - x.damaged, s.Loss_Qty = COALESCE(s.Loss_Qty, 0) - x.loss
WHERE @ok = 1;
UPDATE miscellaneous_damage SET isActive = 0 WHERE @ok = 1 AND isActive = 1 AND DATE(addedDate) = DATE(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE));
DELETE FROM app_damage_reports WHERE @ok = 1 AND report_date = DATE(@now);
-- 3b. New stock. Older damaged pieces stay recorded separately, so they are added back into quantity. Not in the list = 0.
UPDATE stock s LEFT JOIN stock_reset_map m ON m.stock_id = s.stock_id
SET s.quantity = COALESCE(m.new_stock, 0) + COALESCE(s.Damage_Qty, 0)
WHERE s.isActive = 1 AND @ok = 1;
-- 4. One line per changed product in Stock History.
INSERT INTO stock_History (stock_Id, Qty, stock_type, AddedDate, AddedBy, CreditOrDebit, ReferenceInvoiceOrSale)
SELECT b.stock_id, s.quantity - b.old_quantity, 'correction', DATE(@now), 0,
       IF(s.quantity < b.old_quantity, 'debit', 'Credit'), 'stock reset 20261223_2241'
FROM stock_before_tmp b JOIN stock s ON s.stock_id = b.stock_id
WHERE s.quantity <> b.old_quantity AND @ok = 1;
-- 5. Note the time of the reset and the counted stock.
INSERT INTO stock_reset (reset_at, product_id, stock_count, batch, last_sale_id, last_purchase_id, last_return_id)
SELECT @now, s.product_id, SUM(COALESCE(m.new_stock, 0)), 'stock reset 20261223_2241',
       (SELECT COALESCE(MAX(sale_id), 0) FROM sales), (SELECT COALESCE(MAX(id), 0) FROM purchase),
       (SELECT COALESCE(MAX(direct_sale_return_id), 0) FROM direct_sale_return)
FROM stock s LEFT JOIN stock_reset_map m ON m.stock_id = s.stock_id
WHERE s.isActive = 1 AND @ok = 1 GROUP BY s.product_id;

SELECT 'CHECK (wrong_products and open_allocations must be 0)' AS '';
SELECT COUNT(*) AS products,
       SUM((s.quantity - COALESCE((SELECT SUM(d.allocated_quantity) FROM daily_stock_allocation d WHERE d.product_id = s.product_id AND d.converted_to_sales = 0 AND d.isActive = 1), 0) - COALESCE(s.Damage_Qty, 0)) <> COALESCE(m.new_stock, 0)) AS wrong_products,
       SUM(s.quantity - COALESCE((SELECT SUM(d.allocated_quantity) FROM daily_stock_allocation d WHERE d.product_id = s.product_id AND d.converted_to_sales = 0 AND d.isActive = 1), 0) - COALESCE(s.Damage_Qty, 0)) AS total_stock,
       (SELECT COUNT(*) FROM daily_stock_allocation WHERE converted_to_sales = 0 AND isActive = 1) AS open_allocations,
       @now AS reset_time
FROM stock s LEFT JOIN stock_reset_map m ON m.stock_id = s.stock_id WHERE s.isActive = 1;
SET @app_request := NULL, @app_action := NULL, @app_ref := NULL;
SELECT IF(@ok, 'If wrong_products and open_allocations are 0, type:  COMMIT;   otherwise type:  ROLLBACK;', 'STOPPED - type:  ROLLBACK;') AS next_step;
