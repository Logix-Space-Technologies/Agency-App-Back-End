-- STOCK RESET 20261223_2241: undo, only if the client wants the old stock back.
-- Run inside the mysql prompt:  source <this file>;   then COMMIT;
-- Sales and purchases made after the reset are kept: only the reset's own difference is taken back.
START TRANSACTION;
SET @app_request := UUID(), @app_action := 'Stock reset undone', @app_user := NULL, @app_ref := 'stock reset 20261223_2241';

UPDATE stock s JOIN stock_History h ON h.stock_Id = s.stock_id AND h.ReferenceInvoiceOrSale = 'stock reset 20261223_2241'
SET s.quantity = s.quantity - h.Qty;

UPDATE daily_stock_allocation d JOIN bak_allocation_20261223_2241 b ON b.daily_stock_id = d.daily_stock_id
SET d.isActive = 1
WHERE b.isActive = 1 AND b.converted_to_sales = 0 AND d.isActive = 0;

UPDATE app_self_allocations r JOIN bak_self_allocations_20261223_2241 b ON b.request_id = r.request_id
SET r.status = b.status, r.updated_at = b.updated_at, r.admin_note = b.admin_note
WHERE r.admin_note = 'stock reset 20261223_2241';

-- Today's damage and loss go back too.
UPDATE stock s JOIN bak_reset_damage_20261223_2241 x ON x.stock_id = s.stock_id
SET s.Damage_Qty = s.Damage_Qty + x.damaged, s.Loss_Qty = s.Loss_Qty + x.loss
WHERE EXISTS (SELECT 1 FROM stock_reset WHERE batch = 'stock reset 20261223_2241');
UPDATE miscellaneous_damage d JOIN bak_misc_damage_20261223_2241 b ON b.id = d.id
SET d.isActive = 1 WHERE b.isActive = 1 AND d.isActive = 0;
INSERT IGNORE INTO app_damage_reports SELECT * FROM bak_app_damage_20261223_2241
WHERE report_date = (SELECT DATE(MAX(reset_at)) FROM stock_reset WHERE batch = 'stock reset 20261223_2241');

DELETE FROM stock_History WHERE ReferenceInvoiceOrSale = 'stock reset 20261223_2241';
DELETE FROM stock_reset WHERE batch = 'stock reset 20261223_2241';

SET @app_request := NULL, @app_action := NULL, @app_ref := NULL;
SELECT 'Type COMMIT; to keep the old stock back, or ROLLBACK;' AS next_step;
