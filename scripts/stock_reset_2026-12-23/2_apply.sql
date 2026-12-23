-- STOCK RESET 23-12-2026, STEP 2: apply. Run 1_check.sql first.
-- Run inside the mysql prompt with:  source <this file>;   then type COMMIT;  (or ROLLBACK; to cancel).
-- Nothing changes if any check fails. Do not run while anyone is billing.

SET @ok := (
  (SELECT COUNT(*) FROM stock_reset_list) = 414
  AND NOT EXISTS (SELECT 1 FROM stock_reset_map WHERE stock_id IS NULL)
  AND NOT EXISTS (SELECT 1 FROM stock_reset_map GROUP BY no HAVING COUNT(*) > 1)
  AND NOT EXISTS (SELECT 1 FROM app_invoices WHERE status = 'pending')
  AND NOT EXISTS (SELECT 1 FROM stock_History WHERE ReferenceInvoiceOrSale = 'stock reset 2026-12-23')
);
SELECT IF(@ok, 'CHECKS OK - applying', 'STOPPED - nothing will change. Run 1_check.sql and look at A, B and E.') AS result;

-- Backups (these give an error if they already exist; then the first backup is kept).
CREATE TABLE bak_stock_20261223 AS SELECT * FROM stock;
CREATE TABLE bak_allocation_20261223 AS SELECT * FROM daily_stock_allocation;
CREATE TABLE bak_stock_history_20261223 AS SELECT * FROM stock_History;
CREATE TABLE bak_self_allocations_20261223 AS SELECT * FROM app_self_allocations;

START TRANSACTION;

DROP TEMPORARY TABLE IF EXISTS stock_before_tmp;
CREATE TEMPORARY TABLE stock_before_tmp AS SELECT stock_id, quantity AS old_quantity FROM stock WHERE isActive = 1;

-- 1. Remove every allocation not yet sold (the same as deleting it on the screen).
UPDATE daily_stock_allocation SET isActive = 0 WHERE converted_to_sales = 0 AND isActive = 1 AND @ok = 1;
-- 2. Cancel stock taken on phones: requests never verified, and today's verified ones not yet settled.
UPDATE app_self_allocations r SET r.status = 'cancelled', r.updated_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE), r.admin_note = 'stock reset 23-12-2026'
WHERE @ok = 1 AND (r.status = 'pending' OR (r.status = 'verified' AND r.alloc_date >= DATE(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE))
  AND NOT EXISTS (SELECT 1 FROM app_day_settlements x WHERE x.staff_id = r.staff_id AND x.settle_date = r.alloc_date AND x.invoice_count > 0)));
-- 3. New stock. Damaged pieces stay recorded separately, so they are added back into quantity. Not in the list = 0.
UPDATE stock s LEFT JOIN stock_reset_map m ON m.stock_id = s.stock_id
SET s.quantity = COALESCE(m.new_stock, 0) + COALESCE(s.Damage_Qty, 0)
WHERE s.isActive = 1 AND @ok = 1;
-- 4. One line per changed product in Stock History.
INSERT INTO stock_History (stock_Id, Qty, stock_type, AddedDate, AddedBy, CreditOrDebit, ReferenceInvoiceOrSale)
SELECT b.stock_id, s.quantity - b.old_quantity, 'correction', DATE(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE)), 0,
       IF(s.quantity < b.old_quantity, 'debit', 'Credit'), 'stock reset 2026-12-23'
FROM stock_before_tmp b JOIN stock s ON s.stock_id = b.stock_id
WHERE s.quantity <> b.old_quantity AND @ok = 1;

SELECT 'CHECK (wrong_products must be 0)' AS '';
SELECT COUNT(*) AS products,
       SUM((s.quantity - COALESCE((SELECT SUM(d.allocated_quantity) FROM daily_stock_allocation d WHERE d.product_id = s.product_id AND d.converted_to_sales = 0 AND d.isActive = 1), 0) - COALESCE(s.Damage_Qty, 0)) <> COALESCE(m.new_stock, 0)) AS wrong_products,
       SUM(s.quantity - COALESCE((SELECT SUM(d.allocated_quantity) FROM daily_stock_allocation d WHERE d.product_id = s.product_id AND d.converted_to_sales = 0 AND d.isActive = 1), 0) - COALESCE(s.Damage_Qty, 0)) AS total_stock
FROM stock s LEFT JOIN stock_reset_map m ON m.stock_id = s.stock_id WHERE s.isActive = 1;
SELECT IF(@ok, 'If wrong_products is 0, type:  COMMIT;   otherwise type:  ROLLBACK;', 'STOPPED - type:  ROLLBACK;') AS next_step;
