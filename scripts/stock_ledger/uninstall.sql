-- Stops the ledger. The lines already written are kept.
DROP TRIGGER IF EXISTS trg_ledger_stock_ai;
DROP TRIGGER IF EXISTS trg_ledger_stock_au;
DROP TRIGGER IF EXISTS trg_ledger_stock_ad;
DROP TRIGGER IF EXISTS trg_ledger_alloc_ai;
DROP TRIGGER IF EXISTS trg_ledger_alloc_au;
DROP TRIGGER IF EXISTS trg_ledger_alloc_ad;
DELETE FROM menu_items WHERE href = '/stock-ledger';
