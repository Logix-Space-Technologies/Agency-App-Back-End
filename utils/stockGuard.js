// No sale may take more than the system has in stock. Every path that sells (phone invoices at day settlement, direct
// and marketing sales, edits that raise a quantity) asks here first, inside its own transaction.
// Allocations to a salesperson are a reservation: they may not take more than is free (not already allocated).
const fail = (status, message) => Object.assign(new Error(message), { status });

const wanted = (needs) => {
  const m = new Map();
  for (const n of needs || []) {
    const id = Number(n.product_id);
    const q = Number(n.quantity);
    if (!id || !(q > 0)) continue;
    m.set(id, (m.get(id) || 0) + q);
  }
  return [...m.entries()].sort((a, b) => a[0] - b[0]); // same order everywhere, so two sales never lock each other
};

// Sellable stock of a product: what is in stock, less what is damaged. Locks the stock row until the transaction ends.
const sellable = async (conn, productId) => {
  const [rows] = await conn.query(
    `SELECT s.stock_id, s.quantity, COALESCE(s.Damage_Qty, 0) AS damaged, p.product_name
     FROM stock s JOIN products p ON p.product_id = s.product_id
     WHERE s.product_id = ? AND s.isActive = 1 FOR UPDATE`,
    [productId]
  );
  const have = rows.reduce((t, r) => t + Number(r.quantity) - Number(r.damaged), 0);
  let name = rows[0] && rows[0].product_name;
  if (!name) {
    const [[p]] = await conn.query("SELECT product_name FROM products WHERE product_id = ?", [productId]);
    name = p ? p.product_name : `Product ${productId}`;
  }
  return { have, name, found: rows.length > 0 };
};

const shown = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

// needs: [{ product_id, quantity }]. Throws a 400 error that names the product when the stock is short.
const assertInStock = async (conn, needs) => {
  for (const [productId, need] of wanted(needs)) {
    const s = await sellable(conn, productId);
    if (!s.found) throw fail(400, `${s.name}: there is no stock record, so it cannot be sold. Add the purchase first.`);
    if (s.have + 0.0001 < need) {
      throw fail(400, `Not enough stock of ${s.name}: ${shown(Math.max(0, s.have))} in stock, ${shown(need)} needed. Add the purchase or correct the stock first.`);
    }
  }
};

// For allocations: sellable stock less what is already allocated and not yet sold.
const assertFreeStock = async (conn, needs) => {
  for (const [productId, need] of wanted(needs)) {
    const s = await sellable(conn, productId);
    const [[r]] = await conn.query(
      `SELECT COALESCE(SUM(allocated_quantity), 0) AS reserved FROM daily_stock_allocation
       WHERE product_id = ? AND converted_to_sales = 0 AND isActive = 1 AND allocated_quantity > 0`,
      [productId]
    );
    const free = s.have - Number(r.reserved);
    if (!s.found || free + 0.0001 < need) {
      throw fail(400, `Not enough free stock of ${s.name}: ${shown(Math.max(0, free))} free (${shown(Math.max(0, s.have))} in stock, ${shown(Number(r.reserved))} already allocated), ${shown(need)} needed. Add the purchase or correct the stock first.`);
    }
  }
};

// For an express catch block: answers the request when the error is a stock refusal.
const stockRefusal = (res, error) => {
  if (!error || !error.status) return false;
  res.status(error.status).json({ message: error.message, error: error.message });
  return true;
};

module.exports = { assertInStock, assertFreeStock, stockRefusal };
