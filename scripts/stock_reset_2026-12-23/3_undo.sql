-- STOCK RESET 23-12-2026: undo, only if the client wants the old stock back.
-- Run inside the mysql prompt:  source <this file>;   then COMMIT;
-- Sales and purchases made after the reset are kept: only the reset's own difference is taken back.
START TRANSACTION;

UPDATE stock s JOIN stock_History h ON h.stock_Id = s.stock_id AND h.ReferenceInvoiceOrSale = 'stock reset 2026-12-23'
SET s.quantity = s.quantity - h.Qty;

UPDATE daily_stock_allocation d JOIN bak_allocation_20261223 b ON b.daily_stock_id = d.daily_stock_id
SET d.isActive = 1
WHERE b.isActive = 1 AND b.converted_to_sales = 0 AND d.isActive = 0;

UPDATE app_self_allocations r JOIN bak_self_allocations_20261223 b ON b.request_id = r.request_id
SET r.status = b.status, r.updated_at = b.updated_at, r.admin_note = b.admin_note
WHERE r.admin_note = 'stock reset 23-12-2026';

DELETE FROM stock_History WHERE ReferenceInvoiceOrSale = 'stock reset 2026-12-23';

SELECT 'Type COMMIT; to keep the old stock back, or ROLLBACK;' AS next_step;
