const pool = require("../config/db");
const { ledgerStart } = require("../utils/stockLedger");

const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));

// What each request path means, in the words the office uses.
const ACTIONS = [
  ["/settlement/undo", "Day settlement undone"],
  ["/settlement/settle", "Day settlement"],
  ["/settlement/allocate", "Allocation added at settlement"],
  ["/invoices/delete", "Phone bill deleted"],
  ["/invoices/change-item", "Phone bill item changed"],
  ["/self-allocations/verify", "Take stock approved"],
  ["/api/dsa/add", "Stock allocated"],
  ["/api/dsa/del", "Allocation removed"],
  ["/api/dsa/cleanupEmpty", "Allocation clean-up"],
  ["/api/sales/direct", "Office sale"],
  ["/api/sales/create_sales_from_dsa", "Marketing settlement"],
  ["/api/sales/add", "Sale added"],
  ["/api/sales/updateSaleItem", "Sale line edited"],
  ["/api/sales/admin-edit/save", "Invoice edited"],
  ["/api/sales/submitReturn", "Sales return"],
  ["/api/sales/submitProductReturn", "Sales return"],
  ["/api/sales/deleteDirectSaleProduct", "Sale item deleted"],
  ["/api/sales/deleteAllDirectSaleProducts", "Sale deleted"],
  ["/api/purchase/deletePurchase", "Purchase deleted"],
  ["/api/purchase", "Purchase"],
  ["/api/products/addMiscDamaged", "Damage entry"],
  ["/api/productprice", "Price change"],
  ["/api/stock", "Stock entry"],
];
const actionName = (action) => {
  if (!action) return "Changed directly in the database";
  if (!/^[A-Z]+ \//.test(action)) return action;
  const hit = ACTIONS.find(([path]) => action.includes(path));
  return hit ? hit[1] : action;
};

// "customer=Shop; saleDate=2026-12-23" -> "Shop · for 23-12-2026". Salesperson ids are left out: they have their own column.
const REF_LABELS = { customer: "", invoiceNumber: "Invoice ", sale_tracking_id: "Sale ", app_invoice_id: "Phone bill #", settlement_id: "Settlement #",
  purchase_id: "Purchase #", correction_id: "Correction #", handover_id: "Handover #", dailyStockId: "Allocation #", date: "for ", saleDate: "for ", reason: "" };
const reference = (ref) =>
  String(ref || "")
    .split("; ")
    .map((part) => {
      const at = part.indexOf("=");
      const key = part.slice(0, at);
      if (at < 0) return part;
      if (!(key in REF_LABELS)) return "";
      const value = part.slice(at + 1);
      return REF_LABELS[key] + (isDate(value) ? value.split("-").reverse().join("-") : value);
    })
    .filter(Boolean)
    .join(" · ");

const names = async (sql, ids) => {
  if (!ids.length) return new Map();
  const [rows] = await pool.query(sql, [ids]);
  return new Map(rows.map((r) => [String(r.id), r.name]));
};

// Passbook of one product: every change between two dates, with the balance after it.
const passbook = async (productId, fromDate, toDate) => {
  const [[before]] = await pool.query(
    `SELECT COALESCE(SUM(total_change), 0) AS total, COALESCE(SUM(staff_change), 0) AS staff, COALESCE(SUM(damaged_change), 0) AS damaged
     FROM stock_ledger WHERE product_id = ? AND (at < ? OR (source = 'opening' AND at < DATE_ADD(?, INTERVAL 1 DAY)))`,
    [productId, fromDate, toDate]
  );
  // The lines one request wrote (a sale and the allocation it closed) are one entry.
  const [rows] = await pool.query(
    `SELECT MIN(id) AS id, DATE_FORMAT(MIN(at), '%Y-%m-%d %H:%i:%s') AS at, action, user_id, MAX(ref) AS ref,
            SUM(total_change) AS total, SUM(staff_change) AS staff, SUM(damaged_change) AS damaged,
            GROUP_CONCAT(DISTINCT staff_id) AS staff_ids
     FROM stock_ledger WHERE product_id = ? AND source <> 'opening' AND at >= ? AND at < DATE_ADD(?, INTERVAL 1 DAY)
     GROUP BY COALESCE(request_id, CONCAT('line-', id)), action, user_id
     ORDER BY MIN(id)`,
    [productId, fromDate, toDate]
  );
  const ids = [...new Set(rows.flatMap((r) => [r.user_id, ...String(r.staff_ids || "").split(",")]).filter(Boolean))];
  const users = await names("SELECT user_id AS id, name FROM users WHERE user_id IN (?)", ids);
  let total = Number(before.total);
  let staff = Number(before.staff);
  let damaged = Number(before.damaged);
  const opening = { total, staff, damaged, free: total - staff };
  const lines = rows.map((r) => {
    total += Number(r.total);
    staff += Number(r.staff);
    damaged += Number(r.damaged);
    return {
      id: r.id, at: r.at, action: actionName(r.action), ref: reference(r.ref),
      by: r.user_id ? users.get(String(r.user_id)) || `#${r.user_id}` : "",
      salesperson: String(r.staff_ids || "").split(",").filter(Boolean).map((id) => users.get(id) || `#${id}`).join(", "),
      free_change: Number(r.total) - Number(r.staff), staff_change: Number(r.staff), total_change: Number(r.total), damaged_change: Number(r.damaged),
      free: total - staff, staff, damaged,
    };
  });
  return { opening, closing: { total, staff, damaged, free: total - staff }, lines };
};

// All products between two dates: opening, what came in, what went out, closing.
const summary = async (fromDate, toDate) => {
  const [rows] = await pool.query(
    `SELECT l.product_id, p.product_name,
            SUM(IF(l.at < ? OR l.source = 'opening', l.total_change - l.staff_change, 0)) AS opening,
            SUM(IF(l.at >= ? AND l.source <> 'opening' AND l.total_change - l.staff_change > 0, l.total_change - l.staff_change, 0)) AS came_in,
            SUM(IF(l.at >= ? AND l.source <> 'opening' AND l.total_change - l.staff_change < 0, l.staff_change - l.total_change, 0)) AS went_out,
            SUM(l.total_change - l.staff_change) AS closing,
            SUM(l.staff_change) AS with_staff
     FROM (
       -- The lines one request wrote are netted first: a settlement moves pieces from "with salesperson" to "sold",
       -- which must not show as stock coming in and going out again.
       SELECT product_id, MIN(at) AS at, IF(source = 'opening', 'opening', '') AS source,
              SUM(total_change) AS total_change, SUM(staff_change) AS staff_change
       FROM stock_ledger WHERE at < DATE_ADD(?, INTERVAL 1 DAY)
       GROUP BY product_id, COALESCE(request_id, CONCAT('line-', id)), IF(source = 'opening', 'opening', '')
     ) l JOIN products p ON p.product_id = l.product_id
     GROUP BY l.product_id, p.product_name
     ORDER BY p.product_name`,
    [fromDate, fromDate, fromDate, toDate]
  );
  return rows.map((r) => ({
    product_id: r.product_id, product_name: r.product_name, opening: Number(r.opening), came_in: Number(r.came_in),
    went_out: Number(r.went_out), closing: Number(r.closing), with_staff: Number(r.with_staff),
  }));
};

// Products whose ledger does not add up to the stock table. Empty means every piece is accounted for.
const mismatches = async () => {
  const [rows] = await pool.query(
    `SELECT x.product_id, p.product_name, SUM(x.ledger_total) AS ledger_total, SUM(x.total) AS total,
            SUM(x.ledger_staff) AS ledger_staff, SUM(x.staff) AS staff
     FROM (
       SELECT product_id, total_change AS ledger_total, staff_change AS ledger_staff, 0 AS total, 0 AS staff FROM stock_ledger
       UNION ALL
       SELECT product_id, 0, 0, IF(IFNULL(isActive,0)=1, IFNULL(quantity,0) - IFNULL(Damage_Qty,0), 0), 0 FROM stock
       UNION ALL
       SELECT product_id, 0, 0, 0, IF(IFNULL(isActive,0)=1 AND IFNULL(converted_to_sales,0)=0, IFNULL(allocated_quantity,0), 0) FROM daily_stock_allocation
     ) x LEFT JOIN products p ON p.product_id = x.product_id
     GROUP BY x.product_id, p.product_name
     HAVING SUM(x.ledger_total) <> SUM(x.total) OR SUM(x.ledger_staff) <> SUM(x.staff)`
  );
  return rows;
};

exports.getLedger = async (req, res) => {
  try {
    const { product_id, fromDate, toDate } = req.body;
    if (!isDate(fromDate) || !isDate(toDate) || fromDate > toDate) return res.status(400).json({ error: "Choose the from and to dates" });
    const started = await ledgerStart(pool);
    if (!started) return res.json({ installed: false });
    // The printed report asks for one product after another; the check over every product was already shown on screen.
    const wrong = req.body.skipCheck ? [] : await mismatches();
    const data = product_id ? await passbook(Number(product_id), fromDate, toDate) : { products: await summary(fromDate, toDate) };
    res.json({ installed: true, started, mismatches: wrong, ...data });
  } catch (error) {
    console.error("getLedger error:", error);
    res.status(500).json({ error: "Database error" });
  }
};
