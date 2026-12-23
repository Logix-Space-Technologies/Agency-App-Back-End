const pool = require("../config/db");
const { logUserActivity } = require("../utils/logUserActivity");
const { getISTTimestamp, getISTDate } = require("../utils/dateUtils");
const { postInvoiceTx, trackingId, nextNgstNumber } = require("../utils/appSettle");
const { dayInfo, trayBalances } = require("./appDayController");
const { OUTSTANDING_SQL, COLLECTED_JOIN } = require("../utils/appDues");
const { deletedByAdmin } = require("../utils/appInvoiceStatus");
const { CURRENT_STOCK_SQL } = require("../utils/appStock");
const { assertFreeStock } = require("../utils/stockGuard");
const { getStockReset, isBeforeReset, saleIsBeforeReset } = require("../utils/stockReset");
const { coverWaitingRequests } = require("../utils/appCover");
const { ensureTable: ensureDuesHandovers, coveredUpTo, heldPayments } = require("../utils/appDuesHeld");
const { versionsFor } = require("../utils/appVersionSeen");
const { editPendingInvoice } = require("../utils/appInvoiceEdit");
ensureDuesHandovers().catch(() => {});

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const int = (v) => Math.max(0, Math.floor(Number(v) || 0));
const fail = (status, message) => Object.assign(new Error(message), { status });

// Everything the office needs to check one salesperson's day: the invoices still waiting, what was
// allocated to them, and what the phone says was sold, product by product.
const loadDay = async (db, staffId, date, lock = false) => {
  const suffix = lock ? " FOR UPDATE" : "";
  const [invoices] = await db.query(
    `SELECT i.app_invoice_id, i.invoice_no, s.shop_name, i.total_amount, i.cash_amount, i.upi_amount, i.card_amount,
            i.credit_amount, i.price_flag, DATE_FORMAT(i.created_at, '%H:%i') AS created_time,
            COALESCE((SELECT SUM(a.amount) FROM app_payment_allocations a WHERE a.invoice_id = i.app_invoice_id), 0) AS collected_later
     FROM app_invoices i JOIN app_shops s ON s.shop_id = i.shop_id
     WHERE i.staff_id = ? AND i.invoice_date = ? AND i.status = 'pending'
     ORDER BY i.app_invoice_id${suffix}`,
    [staffId, date]
  );
  // What shops paid later against these bills, by method (a payment is split across its cash, UPI and card in proportion).
  const laterBy = new Map();
  if (invoices.length) {
    const [later] = await db.query(
      `SELECT a.invoice_id,
              SUM(a.amount * p.cash_amount / NULLIF(p.total_amount, 0)) AS cash,
              SUM(a.amount * p.upi_amount / NULLIF(p.total_amount, 0)) AS upi,
              SUM(a.amount * p.card_amount / NULLIF(p.total_amount, 0)) AS card
       FROM app_payment_allocations a JOIN app_payments p ON p.payment_id = a.payment_id
       WHERE a.invoice_id IN (?) GROUP BY a.invoice_id`,
      [invoices.map((i) => i.app_invoice_id)]
    );
    later.forEach((l) => laterBy.set(l.invoice_id, l));
  }
  // Bills that look like the same bill made twice: same shop, same products and quantities, same day, same salesperson.
  // Only a flag for the office (it can reject the extra one); a real repeat sale is still allowed.
  if (invoices.length) {
    const [lines] = await db.query(
      `SELECT i.app_invoice_id, i.invoice_no, i.shop_id, it.product_id, SUM(it.quantity) AS qty
       FROM app_invoices i JOIN app_invoice_items it ON it.app_invoice_id = i.app_invoice_id
       WHERE i.staff_id = ? AND i.invoice_date = ? AND i.status <> 'rejected' AND NOT ${deletedByAdmin("i")}
       GROUP BY i.app_invoice_id, i.invoice_no, i.shop_id, it.product_id`,
      [staffId, date]
    );
    const sig = new Map(); // invoice id -> { no, text }
    for (const l of lines) {
      const e = sig.get(l.app_invoice_id) || { no: l.invoice_no, shop: l.shop_id, parts: [] };
      e.parts.push(`${l.product_id}x${Number(l.qty)}`);
      sig.set(l.app_invoice_id, e);
    }
    const groups = new Map();
    for (const [id, e] of sig) {
      const key = `${e.shop}|${e.parts.sort().join(",")}`;
      groups.set(key, [...(groups.get(key) || []), { id, no: e.no }]);
    }
    for (const i of invoices) {
      const e = sig.get(i.app_invoice_id);
      const same = e ? (groups.get(`${e.shop}|${e.parts.join(",")}`) || []).filter((x) => x.id !== i.app_invoice_id) : [];
      i.possible_duplicate_of = same.map((x) => x.no);
    }
  }
  invoices.forEach((i) => {
    const l = laterBy.get(i.app_invoice_id) || {};
    i.later_cash = money(l.cash); i.later_upi = money(l.upi); i.later_card = money(l.card);
  });
  const [sold] = await db.query(
    `SELECT it.product_id, SUM(it.quantity) AS sold, SUM(it.line_total) AS amount,
            SUM(CASE WHEN it.sold_price = 0 THEN it.quantity ELSE 0 END) AS free
     FROM app_invoice_items it JOIN app_invoices i ON i.app_invoice_id = it.app_invoice_id
     WHERE i.staff_id = ? AND i.invoice_date = ? AND i.status = 'pending'
     GROUP BY it.product_id`,
    [staffId, date]
  );
  const [allocs] = await db.query(
    `SELECT daily_stock_id, product_id, allocated_quantity, DATE_FORMAT(date, '%Y-%m-%d') AS alloc_date
     FROM daily_stock_allocation
     WHERE marketing_staff_id = ? AND converted_to_sales = 0 AND isActive = 1 AND allocated_quantity > 0 AND date = ?
     ORDER BY date, daily_stock_id${suffix}`,
    [staffId, date]
  );
  // What the salesperson took themselves with Take stock that day, and the part of it the office has not verified yet.
  // After an earlier settlement of the same day the leftover went back to the store, so their own count is not compared again.
  const [[{ n: settledBefore }]] = await db.query(
    "SELECT COUNT(*) AS n FROM app_day_settlements WHERE staff_id = ? AND settle_date = ? AND invoice_count > 0",
    [staffId, date]
  );
  const [mine] = settledBefore > 0 ? [[]] : await db.query(
    `SELECT it.product_id, SUM(it.requested_qty) AS self_taken,
            SUM(CASE WHEN r.status = 'pending' THEN GREATEST(0, it.requested_qty - COALESCE(it.approved_qty, 0)) ELSE 0 END) AS waiting
     FROM app_self_allocation_items it JOIN app_self_allocations r ON r.request_id = it.request_id
     WHERE r.staff_id = ? AND r.alloc_date = ? AND r.status IN ('verified', 'pending')
     GROUP BY it.product_id`,
    [staffId, date]
  );
  const [[{ older }]] = await db.query(
    "SELECT COUNT(*) AS older FROM app_invoices WHERE staff_id = ? AND invoice_date < ? AND status = 'pending'",
    [staffId, date]
  );

  const byProduct = new Map();
  const row = (id) => {
    if (!byProduct.has(id)) byProduct.set(id, { product_id: id, allocated: 0, sold: 0, free: 0, amount: 0, self_taken: 0, waiting: 0, alloc_rows: [] });
    return byProduct.get(id);
  };
  for (const a of allocs) {
    const r = row(a.product_id);
    r.allocated += Number(a.allocated_quantity);
    r.alloc_rows.push({ daily_stock_id: a.daily_stock_id, allocated_quantity: Number(a.allocated_quantity), date: a.alloc_date });
  }
  for (const s of sold) {
    const r = row(s.product_id);
    r.sold = Number(s.sold); // every piece that left the stock: charged ones and free replacements
    r.free = Number(s.free);
    r.amount = money(s.amount);
  }
  for (const m of mine) {
    const r = row(m.product_id);
    r.self_taken = Number(m.self_taken);
    r.waiting = Number(m.waiting);
  }
  // Pieces on bills made before a stock reset are already inside the counted stock. They need no allocation and no free
  // stock: they are shown as allocated, so the day settles without asking the store for them again.
  const reset = await getStockReset(db);
  if (reset) {
    const [counted] = await db.query(
      `SELECT it.product_id, SUM(it.quantity) AS q, SUM(CASE WHEN it.sold_price = 0 THEN it.quantity ELSE 0 END) AS free
       FROM app_invoice_items it JOIN app_invoices i ON i.app_invoice_id = it.app_invoice_id
       WHERE i.staff_id = ? AND i.invoice_date = ? AND i.status = 'pending'
         AND (i.invoice_date < ? OR (i.invoice_date = ? AND i.created_at < ?))
       GROUP BY it.product_id`,
      [staffId, date, reset.date, reset.date, reset.at]
    );
    for (const c of counted) {
      const r = row(c.product_id);
      r.counted = Number(c.q);
      r.counted_free = Number(c.free);
      r.allocated += r.counted;
    }
  }
  const ids = [...byProduct.keys()];
  const names = new Map();
  if (ids.length) {
    const [p] = await db.query("SELECT product_id, product_name FROM products WHERE product_id IN (?)", [ids]);
    p.forEach((x) => names.set(x.product_id, x.product_name));
  }
  // Latest marketing price on that day, to put a value on balance, damage and loss for products with no sale.
  const listPrice = new Map();
  if (ids.length) {
    const [pr] = await db.query(
      `SELECT product_id, marketing_selling_price FROM product_prices
       WHERE product_id IN (?) AND isActive = 1 AND effective_date <= ? ORDER BY effective_date, price_id`,
      [ids, date]
    );
    pr.forEach((x) => listPrice.set(x.product_id, Number(x.marketing_selling_price) || 0));
  }
  const products = [...byProduct.values()]
    .map((r) => ({
      ...r,
      product_name: names.get(r.product_id) || `Product ${r.product_id}`,
      avg_price: r.sold - r.free > 0 ? money(r.amount / (r.sold - r.free)) : 0,
      // Price used to value balance, damage and loss: what it sold for, else the current marketing price.
      unit_price: r.sold - r.free > 0 ? money(r.amount / (r.sold - r.free)) : money(listPrice.get(r.product_id) || 0),
      expected_balance: Math.max(0, r.allocated - r.sold),
      // The office only has to add allocation when the sale is higher than its own allocation. It then brings the allocation up to
      // the higher of what the salesperson took (they may have arranged some stock from outside) and what they sold.
      over_sold: r.sold > r.allocated,
      to_add: r.sold > r.allocated ? Math.max(r.sold, r.self_taken) - r.allocated : 0,
      not_allocated: r.allocated === 0 && r.sold > 0,
    }))
    // In the order the stock was allocated (the Map keeps it). Products with no allocation (sold from outside, or only taken
    // by the salesperson) come after, by name.
    .sort((a, b) => (a.allocated > 0 ? 0 : 1) - (b.allocated > 0 ? 0 : 1) || (a.allocated > 0 ? 0 : a.product_name.localeCompare(b.product_name)));

  const sum = (key) => money(invoices.reduce((t, i) => t + Number(i[key]), 0));
  return {
    invoices, products, olderPending: older,
    totals: {
      total: sum("total_amount"), cash: sum("cash_amount"), upi: sum("upi_amount"), card: sum("card_amount"), credit: sum("credit_amount"),
      // Paid by the shops after the bill was made (phone "collect dues"): shown beside the credit, which is stored as billed.
      later_cash: sum("later_cash"), later_upi: sum("later_upi"), later_card: sum("later_card"),
      collected_later: money(invoices.reduce((t, i) => t + Math.min(Number(i.credit_amount), Number(i.collected_later)), 0)),
    },
  };
};

exports.loadDay = loadDay;

// What the salesperson should hand over for the day: payments taken on their invoices plus any old dues
// they collected that day (with a bill or on their own), by method.
const expectedHandover = async (db, staffId, date, totals) => {
  // A second settlement on the same day only counts what came in after the first one, so nothing is counted twice.
  const [[last]] = await db.query(
    `SELECT DATE_FORMAT(MAX(settled_at), '%Y-%m-%d %H:%i:%s') AS at
     FROM app_day_settlements WHERE staff_id = ? AND settle_date = ? AND invoice_count > 0`,
    [staffId, date]
  );
  // Money already received with "Receive dues cash" is not counted again.
  const covered = await coveredUpTo(db, staffId);
  const [[d]] = await db.query(
    `SELECT COALESCE(SUM(cash_amount), 0) AS cash, COALESCE(SUM(upi_amount), 0) AS upi, COALESCE(SUM(card_amount), 0) AS card
     FROM app_payments WHERE staff_id = ? AND DATE(created_at) = ? AND payment_id > ? ${last && last.at ? "AND created_at > ?" : ""}`,
    last && last.at ? [staffId, date, covered, last.at] : [staffId, date, covered]
  );
  const cash = money(totals.cash + Number(d.cash));
  const upi = money(totals.upi + Number(d.upi));
  const card = money(totals.card + Number(d.card));
  return { cash, upi, card, total: money(cash + upi + card), dues_cash: Number(d.cash), dues_upi: Number(d.upi), dues_card: Number(d.card) };
};
exports.expectedHandover = expectedHandover;

// Shops that still owe this salesperson money for bills made before [date]: what is still unpaid on those
// bills, shop by shop (the salesperson's to collect).
const pendingOldDues = async (db, staffId, date) => {
  // Only bills with credit can still be owed, and only this salesperson's payments matter, so the sum of what was collected
  // is limited to them (the full table was being added up on every open).
  const [rows] = await db.query(
    `SELECT s.shop_name, COUNT(*) AS bills, DATE_FORMAT(MIN(i.invoice_date), '%Y-%m-%d') AS oldest,
            SUM(${OUTSTANDING_SQL}) AS due
     FROM app_invoices i
     LEFT JOIN (
       SELECT invoice_id, SUM(amount) AS collected FROM (
         SELECT a.invoice_id, a.amount FROM app_payment_allocations a JOIN app_invoices x ON x.app_invoice_id = a.invoice_id
           WHERE x.staff_id = ? AND x.credit_amount > 0
         UNION ALL
         SELECT w.invoice_id, w.amount FROM app_waive_offs w JOIN app_invoices x ON x.app_invoice_id = w.invoice_id
           WHERE w.kind = 'shop_dues' AND w.reversed = 0 AND x.staff_id = ? AND x.credit_amount > 0
       ) cx GROUP BY invoice_id
     ) c ON c.invoice_id = i.app_invoice_id
     JOIN app_shops s ON s.shop_id = i.shop_id
     WHERE i.staff_id = ? AND i.invoice_date < ? AND i.status <> 'rejected' AND i.credit_amount > 0.004 AND NOT ${deletedByAdmin("i")}
       AND ${OUTSTANDING_SQL} > 0.004
     GROUP BY s.shop_id, s.shop_name ORDER BY due DESC`,
    [staffId, staffId, staffId, date]
  );
  const list = rows.map((r) => ({ shop_name: r.shop_name, bills: Number(r.bills), oldest: r.oldest, due: money(r.due) }));
  return { rows: list, total: money(list.reduce((t, r) => t + r.due, 0)) };
};

// Payments the salesperson took that day against bills of earlier days (old dues), shop by shop.
// Counted the same way as expectedHandover: after an earlier settlement of the same day only newer payments.
const oldDuesList = async (db, staffId, date, window) => {
  // `window` = { after, upTo } rebuilds the list of a day that was settled before it was saved with the settlement.
  let after;
  if (window) {
    after = window.after;
  } else {
    const [[last]] = await db.query(
      `SELECT DATE_FORMAT(MAX(settled_at), '%Y-%m-%d %H:%i:%s') AS at
       FROM app_day_settlements WHERE staff_id = ? AND settle_date = ? AND invoice_count > 0`,
      [staffId, date]
    );
    after = last && last.at;
  }
  const upTo = window && window.upTo;
  const covered = window ? 0 : await coveredUpTo(db, staffId);
  const [rows] = await db.query(
    `SELECT p.payment_id, DATE_FORMAT(p.created_at, '%H:%i') AS paid_at, s.shop_name, i.invoice_no,
            DATE_FORMAT(i.invoice_date, '%Y-%m-%d') AS bill_date, a.amount, p.cash_amount, p.upi_amount, p.card_amount
     FROM app_payment_allocations a
     JOIN app_payments p ON p.payment_id = a.payment_id
     JOIN app_invoices i ON i.app_invoice_id = a.invoice_id
     JOIN app_shops s ON s.shop_id = p.shop_id
     WHERE p.staff_id = ? AND DATE(p.created_at) = ? AND p.payment_id > ? ${after ? "AND p.created_at > ?" : ""} ${upTo ? "AND p.created_at <= ?" : ""} AND i.invoice_date <> ?
     ORDER BY p.payment_id, i.invoice_date`,
    [staffId, date, covered, ...(after ? [after] : []), ...(upTo ? [upTo] : []), date]
  );
  return rows.map((r) => ({
    shop_name: r.shop_name, invoice_no: r.invoice_no, bill_date: r.bill_date, paid_at: r.paid_at, amount: money(r.amount),
    // A payment mixing methods is split in proportion, so the cash, UPI and card of the list add up to the money received.
    ...["cash", "upi", "card"].reduce((o, k) => {
      const tot = Number(r.cash_amount) + Number(r.upi_amount) + Number(r.card_amount);
      o[k] = tot > 0 ? money((Number(r.amount) * Number(r[`${k}_amount`])) / tot) : 0;
      return o;
    }, {}),
    method: [Number(r.cash_amount) > 0 && "Cash", Number(r.upi_amount) > 0 && "UPI", Number(r.card_amount) > 0 && "Card"].filter(Boolean).join(" + "),
  }));
};

// Damage the salesperson reported from the phone for this day: { product_id: qty }.
const reportedDamage = async (db, staffId, date) => {
  const [rows] = await db.query(
    "SELECT product_id, damaged_qty FROM app_damage_reports WHERE staff_id = ? AND report_date = ?",
    [staffId, date]
  );
  const map = {};
  rows.forEach((r) => { map[r.product_id] = Number(r.damaged_qty); });
  return map;
};
exports.reportedDamage = reportedDamage;

// The routes behind a day's bills: for each route the salesperson is assigned to or sold on, how many shops it has,
// how many of them were billed in these invoices, and how many were not. Shop counts are as they are when it is
// read; the settlement saves them so a printed statement keeps showing what was true that day.
const routeInfo = async (db, staffId, date, invoiceIds) => {
  const ids = (invoiceIds || []).filter(Boolean);
  const sold = new Map();
  if (ids.length) {
    const [rows] = await db.query(
      `SELECT COALESCE(i.route_id, s.route_id) AS route_id, COUNT(DISTINCT i.shop_id) AS shops_sold, COUNT(*) AS invoices,
              COALESCE(SUM(i.total_amount), 0) AS sale
       FROM app_invoices i JOIN app_shops s ON s.shop_id = i.shop_id
       WHERE i.app_invoice_id IN (?) GROUP BY COALESCE(i.route_id, s.route_id)`,
      [ids]
    );
    rows.forEach((r) => sold.set(r.route_id, r));
  }
  const [assigned] = await db.query(
    "SELECT sr.route_id FROM app_staff_routes sr JOIN app_routes r ON r.route_id = sr.route_id WHERE sr.staff_id = ? AND sr.isActive = 1 AND r.isActive = 1",
    [staffId]
  );
  const assignedIds = new Set(assigned.map((a) => a.route_id));
  const routeIds = [...new Set([...assignedIds, ...sold.keys()])].filter((x) => x !== null && x !== undefined);
  if (!routeIds.length) return { routes: [], totals: { routes: 0, shops_total: 0, shops_sold: 0, shops_not_sold: 0, invoices: 0, sale: 0, new_shops: 0, routes_not_visited: 0 } };

  const [names] = await db.query("SELECT route_id, route_name FROM app_routes WHERE route_id IN (?)", [routeIds]);
  const [counts] = await db.query(
    `SELECT route_id, COUNT(*) AS shops_total, COALESCE(SUM(DATE(created_at) = ?), 0) AS new_shops
     FROM app_shops WHERE route_id IN (?) AND isActive = 1 GROUP BY route_id`,
    [date, routeIds]
  );
  const nameBy = new Map(names.map((n) => [n.route_id, n.route_name]));
  const countBy = new Map(counts.map((n) => [n.route_id, n]));
  const routes = routeIds
    .map((id) => {
      const s = sold.get(id) || {};
      const total = Number((countBy.get(id) || {}).shops_total) || 0;
      const shopsSold = Number(s.shops_sold) || 0;
      return {
        route_id: id, route_name: nameBy.get(id) || `Route ${id}`, assigned: assignedIds.has(id),
        shops_total: total, shops_sold: shopsSold, shops_not_sold: Math.max(0, total - shopsSold),
        invoices: Number(s.invoices) || 0, sale: money(s.sale), new_shops: Number((countBy.get(id) || {}).new_shops) || 0,
      };
    })
    // Routes that sold first, then the other assigned ones.
    .sort((a, b) => (b.invoices > 0) - (a.invoices > 0) || a.route_name.localeCompare(b.route_name, undefined, { numeric: true }));
  // The totals cover the routes that were actually worked; assigned routes with no bill are listed but kept out of them.
  const worked = routes.filter((r) => r.invoices > 0);
  const sum = (k) => worked.reduce((t, r) => t + r[k], 0);
  return {
    routes,
    totals: {
      routes: worked.length, shops_total: sum("shops_total"), shops_sold: sum("shops_sold"), shops_not_sold: sum("shops_not_sold"),
      invoices: sum("invoices"), sale: money(sum("sale")), new_shops: sum("new_shops"), routes_not_visited: routes.length - worked.length,
    },
  };
};

exports.routeInfo = routeInfo;

exports.previewDay = async (req, res) => {
  try {
    const staffId = Number(req.body.staff_id);
    const date = req.body.date;
    if (!staffId || !isDate(date)) return res.status(400).json({ message: "Choose a salesperson and a date" });
    const [staff] = await pool.query("SELECT user_id, name FROM users WHERE user_id = ?", [staffId]);
    if (!staff[0]) return res.status(404).json({ message: "Salesperson not found" });
    const day = await loadDay(pool, staffId, date);
    // The rest only needs the day's totals and invoice ids, so it is read all at once instead of one after the other.
    const [reported, handover, info, versions, oldDues, pendingOld, routes] = await Promise.all([
      reportedDamage(pool, staffId, date),
      expectedHandover(pool, staffId, date, day.totals),
      dayInfo(pool, staffId, date),
      versionsFor(pool, [staffId]),
      oldDuesList(pool, staffId, date),
      pendingOldDues(pool, staffId, date),
      routeInfo(pool, staffId, date, day.invoices.map((i) => i.app_invoice_id)),
    ]);
    day.products = day.products.map((p) => ({ ...p, reported_damage: reported[p.product_id] || 0 }));
    // Fuel already counted in an earlier settlement of the same day is not offered again.
    info.fuel = info.fuel.filter((f) => !f.settlement_id);
    info.fuel_total = money(info.fuel.reduce((t, f) => t + f.amount, 0));
    const appVersion = versions.get(staffId) || null;
    res.json({ staff: staff[0], date, ...day, handover, app_version: appVersion, old_dues_list: oldDues, pending_old_dues: pendingOld, vehicle: info, route_info: routes });
  } catch (error) {
    console.error("previewDay error:", error);
    res.status(500).json({ message: "Could not load the day" });
  }
};

// Adds exactly the allocation a day is missing. The shortage is worked out here, inside a lock, at the moment of the
// click, so pressing it twice (or from a screen that is out of date) never adds more than is still missing.
exports.topUpAllocation = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const staffId = Number(req.body.staff_id);
    const date = req.body.date;
    const adminId = req.body.userId || null;
    if (!staffId || !isDate(date)) throw fail(400, "Choose a salesperson and a date");
    await connection.beginTransaction();
    const day = await loadDay(connection, staffId, date, true); // locks the allocation rows of the day
    const missing = day.products.filter((p) => p.over_sold && p.to_add > 0);
    if (!missing.length) {
      await connection.commit();
      return res.json({ message: "Nothing is missing. The allocation already covers what was sold.", added: [], warnings: [] });
    }
    const now = getISTTimestamp();
    const added = [];
    const warnings = [];
    for (const p of missing) {
      // An allocation takes stock out of the free stock: it is refused when the store does not have that much free.
      await assertFreeStock(connection, [{ product_id: p.product_id, quantity: p.to_add }]);
      await connection.query(
        `INSERT INTO daily_stock_allocation (marketing_staff_id, product_id, allocated_quantity, date, addedDate, isActive, converted_to_sales, addedBy, created)
         VALUES (?, ?, ?, ?, now(), 1, 0, ?, ?)`,
        [staffId, p.product_id, p.to_add, date, adminId, now]
      );
      added.push({ product_id: p.product_id, product_name: p.product_name, quantity: p.to_add });
    }
    await coverWaitingRequests(connection, staffId, date, added.map((a) => ({ product_id: a.product_id, quantity: a.quantity })));
    await connection.commit();
    await logUserActivity({
      req, user_id: adminId, action: `Allocation topped up for staff ${staffId} on ${date}: ${added.map((a) => `${a.product_name} +${a.quantity}`).join(", ")}`.slice(0, 250),
      reference_type: "daily_stock_allocation_batch", reference_id: `${staffId}|${date}`,
    });
    res.json({ message: `Allocation added: ${added.map((a) => `${a.product_name} +${a.quantity}`).join(", ")}`, added, warnings });
  } catch (error) {
    await connection.rollback();
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("topUpAllocation error:", error);
    res.status(500).json({ message: "Could not add the allocation" });
  } finally {
    connection.release();
  }
};

// Takes an item that was NOT allocated to the salesperson (billed by mistake, or no stock behind it) off every waiting bill of the day.
// Each bill's total drops by the removed lines; the drop comes off the credit first, then off cash, UPI and card (money the shop
// paid for something it did not get). A bill left with nothing is rejected. With dry_run it only reports what would change.
exports.removeUnallocatedItem = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const staffId = Number(req.body.staff_id);
    const productId = Number(req.body.product_id);
    const date = req.body.date;
    const adminId = req.body.userId || null;
    const dryRun = req.body.dry_run === true;
    const reason = String(req.body.reason || "").trim().slice(0, 300) || "Item not allocated, removed at settlement";
    if (!staffId || !productId || !isDate(date)) throw fail(400, "Choose a salesperson, a date and an item");
    await connection.beginTransaction();
    const day = await loadDay(connection, staffId, date, true);
    const prod = day.products.find((p) => p.product_id === productId);
    if (!prod || !prod.not_allocated) throw fail(400, "Only an item that was not allocated can be removed here. Refresh the page.");

    const [lines] = await connection.query(
      `SELECT it.item_id, it.app_invoice_id, it.quantity, it.line_total
       FROM app_invoice_items it JOIN app_invoices i ON i.app_invoice_id = it.app_invoice_id
       WHERE i.staff_id = ? AND i.invoice_date = ? AND i.status = 'pending' AND it.product_id = ?`,
      [staffId, date, productId]
    );
    const byInvoice = new Map();
    for (const l of lines) {
      const e = byInvoice.get(l.app_invoice_id) || { qty: 0, amount: 0 };
      e.qty += Number(l.quantity); e.amount = money(e.amount + Number(l.line_total));
      byInvoice.set(l.app_invoice_id, e);
    }
    if (!byInvoice.size) throw fail(400, "That item is not on any waiting bill.");

    const plan = [];
    for (const inv of day.invoices) {
      const e = byInvoice.get(inv.app_invoice_id);
      if (!e) continue;
      const [items] = await connection.query("SELECT product_id, quantity, sold_price FROM app_invoice_items WHERE app_invoice_id = ?", [inv.app_invoice_id]);
      const keep = items.filter((x) => Number(x.product_id) !== productId);
      const oldTotal = money(inv.total_amount);
      const newTotal = money(oldTotal - e.amount);
      // Money taken for the removed lines: the unpaid part goes first, then cash, UPI and card in that order.
      let cut = money(Math.max(0, e.amount - Math.max(0, Number(inv.credit_amount))));
      const pay = { cash: Number(inv.cash_amount), upi: Number(inv.upi_amount), card: Number(inv.card_amount) };
      for (const k of ["cash", "upi", "card"]) { const t = Math.min(pay[k], cut); pay[k] = money(pay[k] - t); cut = money(cut - t); }
      plan.push({
        app_invoice_id: inv.app_invoice_id, invoice_no: inv.invoice_no, shop_name: inv.shop_name, quantity: e.qty, amount: e.amount,
        old_total: oldTotal, new_total: newTotal, old_credit: money(inv.credit_amount), new_credit: money(newTotal - pay.cash - pay.upi - pay.card),
        refund: money(Number(inv.cash_amount) + Number(inv.upi_amount) + Number(inv.card_amount) - pay.cash - pay.upi - pay.card),
        reject: keep.length === 0, keep, pay,
      });
    }
    const outPlan = plan.map(({ keep, pay, ...rest }) => rest);
    if (dryRun) {
      await connection.rollback();
      return res.json({ product_name: prod.product_name, plan: outPlan });
    }

    for (const b of plan) {
      if (b.reject) {
        const [[{ later }]] = await connection.query("SELECT COALESCE(SUM(amount), 0) AS later FROM app_payment_allocations WHERE invoice_id = ?", [b.app_invoice_id]);
        if (Number(later) > 0) throw fail(400, `Bill ${b.invoice_no} has only this item, and Rs. ${money(later)} was collected against it later. Cancel that collection first.`);
        await connection.query(
          "UPDATE app_invoices SET status = 'rejected', reject_reason = ?, settled_by = ?, settled_at = ? WHERE app_invoice_id = ? AND status = 'pending'",
          [`${prod.product_name} not allocated: bill had only this item (${reason})`.slice(0, 500), adminId, getISTTimestamp(), b.app_invoice_id]
        );
      } else {
        try {
          await editPendingInvoice(connection, {
            invoiceId: b.app_invoice_id,
            items: b.keep.map((x) => ({ product_id: x.product_id, quantity: x.quantity, price: x.sold_price, free: Number(x.sold_price) === 0 })),
            payment: b.pay,
          });
        } catch (e) {
          if (e.status) throw fail(e.status, `Bill ${b.invoice_no}: ${e.message}`);
          throw e;
        }
      }
    }
    await connection.commit();
    const text = plan.map((b) => `${b.invoice_no} ${b.reject ? "rejected" : `${b.old_total}→${b.new_total}`}`).join(", ");
    await logUserActivity({
      req, user_id: adminId,
      action: `Not-allocated item removed at settlement: ${prod.product_name} (staff ${staffId}, ${date}). ${text}. ${reason}`.slice(0, 480),
      reference_type: "app_settlement_item_removed", reference_id: `${staffId}|${date}|${productId}`,
    });
    const removed = money(plan.reduce((t, b) => t + b.amount, 0));
    res.json({ message: `${prod.product_name} removed from ${plan.length} bill(s), Rs. ${removed} less in today's sale.`, plan: outPlan });
  } catch (error) {
    await connection.rollback();
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("removeUnallocatedItem error:", error);
    res.status(500).json({ message: "Could not remove the item" });
  } finally {
    connection.release();
  }
};

exports.settleDay = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const staffId = Number(req.body.staff_id);
    const date = req.body.date;
    const adminId = req.body.userId || null;
    const entered = new Map((Array.isArray(req.body.items) ? req.body.items : []).map((i) => [Number(i.product_id), i]));
    if (!staffId || !isDate(date)) throw fail(400, "Choose a salesperson and a date");

    await connection.beginTransaction();
    const day = await loadDay(connection, staffId, date, true);
    if (day.invoices.length === 0) throw fail(400, "There are no pending invoices for this day");

    // The office can look at the day any time, but settles it only after the salesperson asks from the app.
    const [[req0]] = await connection.query(
      "SELECT DATE_FORMAT(settle_requested_at, '%Y-%m-%d %H:%i:%s') AS settle_requested_at FROM app_day_info WHERE staff_id = ? AND info_date = ? FOR UPDATE",
      [staffId, date]
    ).then(([rows]) => [[rows[0] || {}]]);
    if (!req0.settle_requested_at) {
      throw fail(400, "This day cannot be settled yet. The salesperson has to tap Request settlement in the app and enter the closing KM first.");
    }

    // Stock must be allocated before it is sold: the office adds the missing allocation first.
    const short = day.products.filter((p) => p.over_sold);
    if (short.length) {
      throw fail(
        400,
        `Allocate the missing stock first, then settle: ${short
          .map((p) => `${p.product_name} (office allocated ${p.allocated}, salesperson took ${p.self_taken} and sold ${p.sold}, ${p.to_add} more needed${p.waiting > 0 ? ", stock request still waiting" : ""})`)
          .join("; ")}. Verify the stock request or add the allocation for this salesperson and date, then load the day again.`
      );
    }

    // Balance and damage come from the office; loss is whatever is left of the allocation.
    // What the salesperson collected, less the expenses they paid, is what they should hand over.
    const expected = await expectedHandover(connection, staffId, date, day.totals);
    const oldDues = await oldDuesList(connection, staffId, date);
    const pendingOld = await pendingOldDues(connection, staffId, date);
    const exp = req.body.expenses || {};
    const expenses = { fuel: money(exp.fuel), vehicle_service: money(exp.vehicle_service), other: money(exp.other) };
    for (const k of Object.keys(expenses)) {
      if (!Number.isFinite(expenses[k]) || expenses[k] < 0) throw fail(400, "Expenses must be zero or more");
    }
    expenses.total = money(expenses.fuel + expenses.vehicle_service + expenses.other);
    const reported = await reportedDamage(connection, staffId, date);
    // Balance and damage are counted by the office. What is left over is either missing stock (loss) or, when the salesperson
    // holds more than expected, extra stock. Missing stock can be charged to the salesperson as an extra sale at a price;
    // extra stock in hand lowers what was sold (and the amount) by that many pieces.
    const lines = day.products.map((p) => {
      const gap = p.allocated - p.sold; // what should be left with the salesperson
      const input = entered.get(p.product_id) || {};
      let damaged = int(input.damaged);
      let balance = input.balance === undefined || input.balance === "" ? Math.max(0, gap - damaged) : int(input.balance);
      let loss = 0, charged = 0, excess = 0;
      const price = money(Number(input.price) > 0 ? input.price : p.unit_price);
      if (gap <= 0) {
        balance = 0; damaged = 0; // nothing left to return; any shortage is already in the sold column
      } else {
        loss = gap - balance - damaged;
        if (loss < 0) {
          excess = -loss;
          loss = 0;
          if (input.accept_excess !== true) {
            throw fail(400, `${p.product_name}: balance (${balance}) and damaged (${damaged}) are more than what is left (${gap}). Tick "count extra stock" to reduce the sale by ${excess}.`);
          }
          if (excess > p.sold - (p.free || 0)) {
            throw fail(400, `${p.product_name}: only ${p.sold - (p.free || 0)} were sold on the phone, so at most that many can be taken off.`);
          }
        } else if (loss > 0 && input.charge === true) {
          charged = loss;
          loss = 0;
        }
        if ((charged > 0 || excess > 0) && !(price > 0)) throw fail(400, `${p.product_name}: enter a price for the adjustment`);
      }
      return { ...p, balance, damaged, loss, charged, excess, adj_price: price, charged_amount: money(charged * price), excess_amount: money(excess * price) };
    });
    const extraCharge = money(lines.reduce((t, l) => t + l.charged_amount, 0));
    const reduction = money(lines.reduce((t, l) => t + l.excess_amount, 0));

    const netPayable = money(expected.total - expenses.total - reduction);

    // Payment breakdown: starts as the same cash, UPI and card they collected (cash is reduced by the expenses).
    const got = req.body.received || {};
    const pick = (v, fallback) => (v === undefined || v === null || v === "" ? fallback : Number(v));
    const received = {
      cash: pick(got.cash, Math.max(0, money(expected.cash - expenses.total))),
      upi: pick(got.upi, expected.upi),
      card: pick(got.card, expected.card),
    };
    for (const k of ["cash", "upi", "card"]) {
      if (!Number.isFinite(received[k]) || received[k] < 0) throw fail(400, "The received amounts must be zero or more");
      received[k] = money(received[k]);
    }
    received.total = money(received.cash + received.upi + received.card);
    const handover = { expected, expenses, net_payable: netPayable, received, difference: money(received.total - netPayable) };
    const vehicle = await dayInfo(connection, staffId, date);
    const openFuel = vehicle.fuel.filter((f) => !f.settlement_id);

    const now = getISTTimestamp();
    const [settle] = await connection.query(
      `INSERT INTO app_day_settlements (staff_id, settle_date, settled_by, settled_at, invoice_count, total_amount,
                                        cash_amount, upi_amount, card_amount, credit_amount)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [staffId, date, adminId, now, day.invoices.length, day.totals.total, day.totals.cash, day.totals.upi, day.totals.card, day.totals.credit]
    );
    const settlementId = settle.insertId;
    // The request is used up; a later sale on the same day needs a new one.
    await connection.query("UPDATE app_day_info SET settle_requested_at = NULL WHERE staff_id = ? AND info_date = ?", [staffId, date]);
    // The fuel bills from the phone belong to this settlement now (Undo frees them again).
    await connection.query(
      "UPDATE app_fuel_entries SET settlement_id = ? WHERE staff_id = ? AND fuel_date = ? AND settlement_id IS NULL",
      [settlementId, staffId, date]
    );

    // 1. Post every invoice of the day to the books (sale, payments, stock for what was sold).
    const posted = [];
    for (const inv of day.invoices) {
      const r = await postInvoiceTx(connection, inv.app_invoice_id, adminId, { checkAllocation: false });
      posted.push({ invoice_id: inv.app_invoice_id, tracking_id: r.tracking, invoice_no: inv.invoice_no, books_no: r.invoiceNumber, shop_name: inv.shop_name,
        total: Number(inv.total_amount), cash: Number(inv.cash_amount), upi: Number(inv.upi_amount),
        card: Number(inv.card_amount), credit: Number(inv.credit_amount),
        later_cash: inv.later_cash, later_upi: inv.later_upi, later_card: inv.later_card });
    }

    // Expenses the salesperson paid go in as ordinary expense vouchers, so Cash Flow and the Cash Report see them.
    const categoryFor = async (kind, label) => {
      const [found] = await connection.query(
        "SELECT expense_category_id FROM expense_categories WHERE expense_category_name LIKE ? ORDER BY expense_category_id LIMIT 1",
        [`%${kind}%`]
      );
      if (found[0]) return found[0].expense_category_id;
      const [created] = await connection.query("INSERT INTO expense_categories (expense_category_name) VALUES (?)", [label]);
      return created.insertId;
    };
    const voucherIds = [];
    for (const [key, kind, label] of [["fuel", "fuel", "Fuel"], ["vehicle_service", "vehicle", "Vehicle Service"], ["other", "other", "Other Expenses"]]) {
      if (expenses[key] > 0) {
        const categoryId = await categoryFor(kind, label);
        const [voucher] = await connection.query(
          `INSERT INTO misc_expense_vouchers (expense_category_id, description, amount, gst_amount, expense_date, payment_method, addedBy, created, isActive)
           VALUES (?, ?, ?, 0, ?, 'cash', ?, ?, 1)`,
          [categoryId, `${label} - day settlement ${settlementId} (${staffId})`, expenses[key], date, adminId, now]
        );
        voucherIds.push(voucher.insertId);
      }
    }

    // 2. Damaged and lost stock, the same way the marketing settlement records it.
    // Free replacements are damage too: the shop gave a damaged piece back and got a good one, so the good piece
    // leaves the stock as damage (no sale line) and the damaged quantity of the day includes it.
    const withShortage = lines.filter((l) => l.damaged > 0 || l.loss > 0 || l.free > 0 || l.charged > 0);
    // Stock: pieces charged to the salesperson are sold (they leave the stock); extra stock in hand comes back.
    const stockDelta = [];
    for (const l of lines.filter((x) => x.damaged > 0 || x.loss > 0 || x.free > 0 || x.charged > 0 || x.excess > 0)) {
      const delta = l.excess - l.charged;
      await connection.query(
        "UPDATE stock SET quantity = quantity + ?, Damage_Qty = Damage_Qty + ?, Loss_Qty = Loss_Qty + ? WHERE product_id = ? AND isActive = 1",
        [delta, l.damaged + (l.free || 0) - (l.counted_free || 0), l.loss, l.product_id]
      );
      if (delta !== 0) stockDelta.push({ product_id: l.product_id, delta });
    }
    let dsTracking = null;
    if (withShortage.length) {
      // The day's own record: damage and loss rows sit under it. Pieces charged to the salesperson are an extra sale on it,
      // unpaid, so they show in his credit until he pays.
      const tracking = trackingId();
      dsTracking = tracking;
      await connection.query(
        `INSERT INTO final_sale (sale_tracking_Id, invoiceNumber, TotalAmount, UserId, DateofTransaction, addedDate,
                                 isSettled, AmountPaid, isGstBilling, created, addedBy, isActive)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 1)`,
        [tracking, `DS-${settlementId}`, extraCharge, staffId, date, getISTDate(), extraCharge > 0 ? 0 : 1, now, adminId]
      );
      for (const l of withShortage) {
        const [price] = await connection.query(
          `SELECT price_id FROM product_prices WHERE product_id = ? AND isActive = 1 AND effective_date <= ?
           ORDER BY effective_date DESC LIMIT 1`,
          [l.product_id, date]
        );
        await connection.query(
          `INSERT INTO sales (sale_type, marketing_staff_id, product_id, price_id, quantity_sold, amount_received,
                              is_credit, sale_tracking_Id, sale_date, damaged_count, is_settled, loss_count, is_price_changed, isActive)
           VALUES ('marketing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1)`,
          [staffId, l.product_id, price[0] ? price[0].price_id : null, l.charged, l.charged_amount, l.charged > 0 ? 1 : 0, tracking, date,
           l.damaged + (l.free || 0), l.charged > 0 ? 0 : 1, l.loss]
        );
        if (l.charged > 0) {
          const [stockRows] = await connection.query("SELECT stock_id FROM stock WHERE product_id = ? AND isActive = 1", [l.product_id]);
          if (stockRows[0]) {
            await connection.query(
              `INSERT INTO stock_History (stock_Id, Qty, stock_type, AddedDate, AddedBy, CreditOrDebit, ReferenceInvoiceOrSale)
               VALUES (?, ?, 'sale', ?, ?, 'debit', ?)`,
              [stockRows[0].stock_id, -l.charged, getISTDate(), adminId || 0, tracking]
            );
          }
        }
      }
    }

    // 3. Close the allocation: what was sold comes off the oldest allocation first, like a normal settlement.
    for (const l of lines) {
      let remaining = l.sold - (l.counted || 0);
      for (const a of l.alloc_rows) {
        const take = Math.min(a.allocated_quantity, remaining);
        remaining -= take;
        await connection.query(
          "UPDATE daily_stock_allocation SET converted_to_sales = 1, allocated_quantity = ? WHERE daily_stock_id = ?",
          [a.allocated_quantity - take, a.daily_stock_id]
        );
      }
    }

    const [[staff]] = await connection.query("SELECT name FROM users WHERE user_id = ?", [staffId]);
    const [[admin]] = adminId ? await connection.query("SELECT name FROM users WHERE user_id = ?", [adminId]) : [[{ name: "Admin" }]];
    // The day as one combined sale gets its own invoice number, like a marketing settlement.
    const dayInvoiceNo = await nextNgstNumber(connection);
    const details = {
      settlement_id: settlementId, invoice_no: dayInvoiceNo, staff_id: staffId, staff_name: staff ? staff.name : "", date,
      settled_at: now, settled_by: admin ? admin.name : "Admin", notes: req.body.notes || "",
      totals: { ...day.totals, extra_sale: extraCharge, less_sale: reduction },
      handover: { ...handover, extra_charge: extraCharge, reduction },
      vehicle: { name: vehicle.vehicle_name, reg_no: vehicle.vehicle_reg, start_km: vehicle.start_km, end_km: vehicle.end_km, km_run: vehicle.km_run, trays_taken: vehicle.trays_taken, trays_returned: vehicle.trays_returned, trays_carried: vehicle.trays_carried, trays_in_hand: vehicle.trays_in_hand },
      fuel_bills: openFuel.map((f) => ({ bill_no: f.bill_no, amount: f.amount })),
      items: lines.map((l) => ({
        product_id: l.product_id, product_name: l.product_name, allocated: l.allocated, sold: l.sold, free: l.free || 0,
        balance: l.balance, damaged: l.damaged, loss: l.loss, amount: l.amount, price: l.avg_price,
        charged_qty: l.charged, charged_amount: l.charged_amount, excess_qty: l.excess, excess_amount: l.excess_amount, adj_price: l.adj_price,
        over_sold: l.over_sold, not_allocated: l.not_allocated,
        reported_damage: reported[l.product_id] || 0,
      })),
      invoices: posted,
      old_dues_list: oldDues,
      pending_old_dues: pendingOld,
      route_info: await routeInfo(connection, staffId, date, day.invoices.map((i) => i.app_invoice_id)),
      // Everything Undo needs to put the day back exactly as it was.
      undo: {
        ds_tracking: dsTracking,
        stock_delta: stockDelta,
        counted_free: Object.fromEntries(lines.filter((l) => l.counted_free > 0).map((l) => [l.product_id, l.counted_free])),
        settle_requested_at: req0.settle_requested_at,
        voucher_ids: voucherIds,
        alloc_before: lines.flatMap((l) => l.alloc_rows.map((a) => ({ daily_stock_id: a.daily_stock_id, allocated_quantity: a.allocated_quantity }))),
      },
    };
    await connection.query("UPDATE app_day_settlements SET details = ? WHERE settlement_id = ?", [JSON.stringify(details), settlementId]);
    // The phone's damage report has now been used.
    await connection.query("DELETE FROM app_damage_reports WHERE staff_id = ? AND report_date = ?", [staffId, date]);
    await connection.commit();

    await logUserActivity({
      req, user_id: adminId,
      action: `Day settlement ${settlementId} for ${details.staff_name} on ${date}: ${posted.length} invoice(s), Rs. ${day.totals.total}, expenses Rs. ${expenses.total}, received Rs. ${received.total} of net Rs. ${netPayable}`,
      reference_type: "app_day_settlement", reference_id: settlementId,
    });
    res.json({ message: `Settled ${posted.length} invoice(s)`, settlement: details });
  } catch (error) {
    await connection.rollback();
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("settleDay error:", error);
    res.status(500).json({ message: `Could not settle the day: ${error.message}` });
  } finally {
    connection.release();
  }
};


// One line per salesperson for a date: stock given, sold on the phone, damage reported, balance and whether
// the day is settled. Lets the office see everybody at a glance before opening one person to settle.
exports.overview = async (req, res) => {
  try {
    const date = req.body.date;
    if (!isDate(date)) return res.status(400).json({ message: "Choose a date" });
    const [alloc] = await pool.query(
      `SELECT marketing_staff_id AS staff_id, SUM(allocated_quantity) AS allocated
       FROM daily_stock_allocation
       WHERE converted_to_sales = 0 AND isActive = 1 AND allocated_quantity > 0 AND date = ?
       GROUP BY marketing_staff_id`,
      [date]
    );
    const [inv] = await pool.query(
      `SELECT staff_id, COUNT(*) AS invoices, SUM(total_amount) AS total
       FROM app_invoices WHERE invoice_date = ? AND status = 'pending' GROUP BY staff_id`,
      [date]
    );
    const [sold] = await pool.query(
      `SELECT i.staff_id, SUM(it.quantity) AS sold
       FROM app_invoice_items it JOIN app_invoices i ON i.app_invoice_id = it.app_invoice_id
       WHERE i.invoice_date = ? AND i.status = 'pending' GROUP BY i.staff_id`,
      [date]
    );
    const [dmg] = await pool.query(
      "SELECT staff_id, SUM(damaged_qty) AS damaged FROM app_damage_reports WHERE report_date = ? GROUP BY staff_id",
      [date]
    );
    const [done] = await pool.query(
      `SELECT staff_id, MAX(settlement_id) AS settlement_id, COUNT(*) AS times, SUM(total_amount) AS total
       FROM app_day_settlements WHERE settle_date = ? AND invoice_count > 0 GROUP BY staff_id`,
      [date]
    );

    // Per product: the office has to add allocation when the sale is higher than its own allocation.
    const [allocP] = await pool.query(
      `SELECT marketing_staff_id AS staff_id, product_id, SUM(allocated_quantity) AS q FROM daily_stock_allocation
       WHERE converted_to_sales = 0 AND isActive = 1 AND allocated_quantity > 0 AND date = ? GROUP BY marketing_staff_id, product_id`,
      [date]
    );
    const [soldP] = await pool.query(
      `SELECT i.staff_id, it.product_id, SUM(it.quantity) AS q
       FROM app_invoice_items it JOIN app_invoices i ON i.app_invoice_id = it.app_invoice_id
       WHERE i.invoice_date = ? AND i.status = 'pending' GROUP BY i.staff_id, it.product_id`,
      [date]
    );
    const perProduct = new Map();
    const cell = (s, p) => { const k = `${s}:${p}`; if (!perProduct.has(k)) perProduct.set(k, { staff_id: s, alloc: 0, sold: 0 }); return perProduct.get(k); };
    allocP.forEach((a) => { cell(a.staff_id, a.product_id).alloc = Number(a.q); });
    soldP.forEach((a) => { cell(a.staff_id, a.product_id).sold = Number(a.q); });
    const overStaff = new Set([...perProduct.values()].filter((c) => c.sold > c.alloc).map((c) => c.staff_id));

    const [reqd] = await pool.query(
      "SELECT i.staff_id, i.end_km, i.start_km, v.name AS vehicle_name, v.reg_no AS vehicle_reg, DATE_FORMAT(i.settle_requested_at, '%H:%i') AS at FROM app_day_info i LEFT JOIN app_vehicles v ON v.vehicle_id = i.vehicle_id WHERE i.info_date = ? AND i.settle_requested_at IS NOT NULL",
      [date]
    );

    const byStaff = new Map();
    const row = (id) => {
      if (!byStaff.has(id)) byStaff.set(id, { staff_id: id, requested: false, requested_at: null, end_km: null, allocated: 0, sold: 0, damaged: 0, invoices: 0, pending_total: 0, settled: false, settlement_id: null, settled_total: 0 });
      return byStaff.get(id);
    };
    alloc.forEach((a) => { row(a.staff_id).allocated = Number(a.allocated); });
    inv.forEach((a) => { const r = row(a.staff_id); r.invoices = a.invoices; r.pending_total = money(a.total); });
    sold.forEach((a) => { row(a.staff_id).sold = Number(a.sold); });
    dmg.forEach((a) => { row(a.staff_id).damaged = Number(a.damaged); });
    reqd.forEach((a) => { const r = row(a.staff_id); r.requested = true; r.requested_at = a.at; r.end_km = a.end_km === null ? null : Number(a.end_km); r.km_run = a.end_km !== null && a.start_km !== null && Number(a.end_km) >= Number(a.start_km) ? Math.round((Number(a.end_km) - Number(a.start_km)) * 10) / 10 : null; r.vehicle = a.vehicle_name ? `${a.vehicle_name} ${a.vehicle_reg}` : null; });
    done.forEach((a) => { const r = row(a.staff_id); r.settled = true; r.settlement_id = a.settlement_id; r.settled_total = money(a.total); });
    // Trays: the day's taken and returned, and what each salesperson holds, carried forward from earlier days.
    // Whoever holds trays is listed even when they did not work that day.
    const trays = await trayBalances(pool, date);
    trays.forEach((t, staffId) => {
      if (!byStaff.has(staffId)) return;
      const r = byStaff.get(staffId);
      if (t.last_date === date) { r.trays_taken = t.taken; r.trays_returned = t.returned; }
      r.trays_carried = t.carried;
      r.trays_in_hand = t.in_hand;
    });

    const holders = [...trays].filter(([, t]) => t.in_hand > 0);
    const ids = [...new Set([...byStaff.keys(), ...holders.map(([id]) => id)])];
    const names = new Map();
    if (ids.length) {
      const [u] = await pool.query("SELECT user_id, name FROM users WHERE user_id IN (?)", [ids]);
      u.forEach((x) => names.set(x.user_id, x.name));
    }
    const versions = await versionsFor(pool, ids);
    const staff = [...byStaff.values()]
      .map((r) => ({
        ...r,
        app_outdated: !!(versions.get(r.staff_id) && versions.get(r.staff_id).outdated),
        app_version: versions.get(r.staff_id) ? { version: versions.get(r.staff_id).version, build: versions.get(r.staff_id).build, last_seen: versions.get(r.staff_id).last_seen, latest_version: versions.get(r.staff_id).latest_version } : null,
        staff_name: names.get(r.staff_id) || `#${r.staff_id}`,
        left: Math.max(0, r.allocated - r.sold),
        balance: Math.max(0, r.allocated - r.sold) - r.damaged,
        over_sold: overStaff.has(r.staff_id),
        status: r.invoices > 0 ? "pending" : r.settled ? "settled" : r.allocated > 0 ? "allocated" : "none",
      }))
      .sort((a, b) => a.staff_name.localeCompare(b.staff_name));
    const traysHeld = holders
      .map(([id, t]) => ({ staff_id: id, staff_name: names.get(id) || `#${id}`, in_hand: t.in_hand, last_date: t.last_date }))
      .sort((a, b) => b.in_hand - a.in_hand || a.staff_name.localeCompare(b.staff_name));
    res.json({ date, staff, trays_held: traysHeld });
  } catch (error) {
    console.error("overview error:", error);
    res.status(500).json({ message: "Could not load the overview" });
  }
};


// Puts a settled day back exactly as it was: stock, damage and loss, allocation, expenses and the books.
// The invoices go back to "pending" so they can be corrected and the day settled again.
exports.undoDay = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const settlementId = Number(req.body.settlement_id);
    const adminId = req.body.userId || null;
    await connection.beginTransaction();
    const [rows] = await connection.query("SELECT * FROM app_day_settlements WHERE settlement_id = ? FOR UPDATE", [settlementId]);
    const row = rows[0];
    if (!row || !row.details) throw fail(404, "Settlement not found");
    const d = JSON.parse(row.details);
    if (d.undone) throw fail(400, "This settlement was already undone");
    if ((d.credit_payments || []).length) throw fail(400, "Money was already collected from the salesperson against this settlement in View Credit. Cancel that first, or ask the developer.");
    if (!d.undo) throw fail(400, "This settlement was made before Undo existed. Ask for it to be corrected by hand.");

    const [[{ later }]] = await connection.query(
      "SELECT COUNT(*) AS later FROM app_day_settlements WHERE staff_id = ? AND settlement_id > ? AND invoice_count > 0",
      [row.staff_id, settlementId]
    );
    if (later > 0) throw fail(400, "A later day for this salesperson is settled. Undo that one first.");

    // Sales returns made against these sales cannot be reversed from here.
    for (const inv of d.invoices) {
      try {
        const [ret] = await connection.query("SELECT 1 FROM direct_sale_return WHERE sale_tracking_Id = ? LIMIT 1", [inv.tracking_id]);
        if (ret.length) throw fail(400, `Invoice ${inv.books_no} has a sales return. Remove the return first.`);
      } catch (e) {
        if (e.status) throw e; // a database without the returns table has nothing to block on
      }
    }

    // A day from before a stock reset gets no stock or allocation back: the count replaced both.
    const countedDay = isBeforeReset(await getStockReset(connection), d.date, d.settled_at);

    // 1. The invoices: stock comes back, the sale and its payments leave the books, the invoice is pending again.
    let skippedDeleted = 0;
    for (const inv of d.invoices) {
      // An invoice the office deleted from Search Sales already put its stock back and stays deleted.
      const [[gone]] = await connection.query("SELECT COUNT(*) AS n FROM final_sale WHERE sale_tracking_Id = ? AND isActive = 0", [inv.tracking_id]);
      if (gone.n > 0) { skippedDeleted += 1; continue; }
      const [lines] = await connection.query(
        "SELECT product_id, quantity_sold FROM sales WHERE sale_tracking_Id = ? AND isActive = 1",
        [inv.tracking_id]
      );
      const counted = await saleIsBeforeReset(connection, inv.tracking_id, d.date);
      for (const l of counted ? [] : lines) {
        await connection.query("UPDATE stock SET quantity = quantity + ? WHERE product_id = ? AND isActive = 1", [l.quantity_sold, l.product_id]);
      }
      await connection.query("UPDATE sales SET isActive = 0 WHERE sale_tracking_Id = ?", [inv.tracking_id]);
      await connection.query("DELETE FROM stock_History WHERE ReferenceInvoiceOrSale = ?", [inv.tracking_id]);
      await connection.query("UPDATE sales_credit_history SET isActive = 0 WHERE sale_tracking_Id = ?", [inv.tracking_id]);
      await connection.query("UPDATE final_sale SET isActive = 0 WHERE sale_tracking_Id = ?", [inv.tracking_id]);
      await connection.query(
        `UPDATE app_invoices SET status = 'pending', settled_by = NULL, settled_at = NULL, final_sale_tracking_id = NULL,
                system_invoice_number = NULL WHERE app_invoice_id = ?`,
        [inv.invoice_id]
      );
      // Money collected later against this invoice is posted again when the day is settled again.
      await connection.query("UPDATE app_payment_allocations SET posted = 0 WHERE invoice_id = ?", [inv.invoice_id]);
    }

    // 2. Damage and loss go back into usable stock (only what is still recorded: the office may have deleted
    //    that record already, which put it back), and the record that carried them is removed.
    if (d.undo.ds_tracking && !countedDay) {
      const [shortage] = await connection.query(
        "SELECT product_id, damaged_count, loss_count FROM sales WHERE sale_tracking_Id = ? AND isActive = 1",
        [d.undo.ds_tracking]
      );
      for (const i of shortage) {
        if (i.damaged_count > 0 || i.loss_count > 0) {
          await connection.query(
            "UPDATE stock SET Damage_Qty = GREATEST(0, Damage_Qty - ?), Loss_Qty = GREATEST(0, Loss_Qty - ?) WHERE product_id = ? AND isActive = 1",
            [i.damaged_count - ((d.undo.counted_free || {})[i.product_id] || 0), i.loss_count, i.product_id]
          );
        }
      }
    }
    if (d.undo.ds_tracking) {
      await connection.query("UPDATE sales SET isActive = 0 WHERE sale_tracking_Id = ?", [d.undo.ds_tracking]);
      await connection.query("UPDATE final_sale SET isActive = 0 WHERE sale_tracking_Id = ?", [d.undo.ds_tracking]);
      await connection.query("DELETE FROM stock_History WHERE ReferenceInvoiceOrSale = ?", [d.undo.ds_tracking]);
    }
    // Pieces charged to the salesperson go back into stock; extra stock taken back in is taken out again.
    for (const m of countedDay ? [] : d.undo.stock_delta || []) {
      await connection.query("UPDATE stock SET quantity = quantity - ? WHERE product_id = ? AND isActive = 1", [m.delta, m.product_id]);
    }

    // 3. The allocation is open again with its original quantities.
    for (const a of countedDay ? [] : d.undo.alloc_before) {
      await connection.query(
        "UPDATE daily_stock_allocation SET allocated_quantity = ?, converted_to_sales = 0 WHERE daily_stock_id = ?",
        [a.allocated_quantity, a.daily_stock_id]
      );
    }

    await connection.query("UPDATE app_fuel_entries SET settlement_id = NULL WHERE settlement_id = ?", [settlementId]);
    // The salesperson's settlement request is open again, so the day can be settled again after corrections.
    if (d.undo.settle_requested_at) {
      await connection.query("UPDATE app_day_info SET settle_requested_at = ? WHERE staff_id = ? AND info_date = ?", [
        d.undo.settle_requested_at, row.staff_id, d.date,
      ]);
    }

    // 4. Expenses entered with the settlement.
    if (d.undo.voucher_ids.length) {
      await connection.query("UPDATE misc_expense_vouchers SET isActive = 0 WHERE voucher_id IN (?)", [d.undo.voucher_ids]);
    }

    // 5. The damage the salesperson reported on the phone is there again for the next settlement.
    const now = getISTTimestamp();
    for (const i of d.items) {
      if (i.reported_damage > 0) {
        await connection.query(
          `INSERT INTO app_damage_reports (staff_id, report_date, product_id, damaged_qty, updated_at) VALUES (?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE damaged_qty = VALUES(damaged_qty), updated_at = VALUES(updated_at)`,
          [row.staff_id, d.date, i.product_id, i.reported_damage, now]
        );
      }
    }

    d.undone = { at: now, by: adminId };
    await connection.query("UPDATE app_day_settlements SET details = ?, invoice_count = 0 WHERE settlement_id = ?", [JSON.stringify(d), settlementId]);
    await connection.commit();

    await logUserActivity({
      req, user_id: adminId,
      action: `Day settlement ${settlementId} for ${d.staff_name} on ${d.date} undone: ${d.invoices.length} invoice(s) back to pending`,
      reference_type: "app_day_settlement", reference_id: settlementId,
    });
    const back = d.invoices.length - skippedDeleted;
    res.json({ message: `Settlement ${settlementId} undone. ${back} invoice(s) are pending again${skippedDeleted ? ` (${skippedDeleted} deleted earlier stay deleted)` : ""}.` });
  } catch (error) {
    await connection.rollback();
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("undoDay error:", error);
    res.status(500).json({ message: `Could not undo the settlement: ${error.message}` });
  } finally {
    connection.release();
  }
};

exports.listSettlements = async (req, res) => {
  try {
    const { from, to, staff_id } = req.body;
    const conditions = ["1 = 1"];
    const params = [];
    if (isDate(from)) { conditions.push("d.settle_date >= ?"); params.push(from); }
    if (isDate(to)) { conditions.push("d.settle_date <= ?"); params.push(to); }
    if (staff_id) { conditions.push("d.staff_id = ?"); params.push(Number(staff_id)); }
    const [rows] = await pool.query(
      `SELECT d.details, d.settlement_id, d.staff_id, u.name AS staff_name, DATE_FORMAT(d.settle_date, '%Y-%m-%d') AS settle_date,
              DATE_FORMAT(d.settled_at, '%Y-%m-%d %H:%i:%s') AS settled_at, d.invoice_count, d.total_amount,
              d.cash_amount, d.upi_amount, d.card_amount, d.credit_amount
       FROM app_day_settlements d LEFT JOIN users u ON u.user_id = d.staff_id
       WHERE ${conditions.join(" AND ")} ORDER BY d.settlement_id DESC LIMIT 100`,
      params
    );
    res.json({
      settlements: rows.map(({ details, ...r }) => {
        let det = null;
        try { det = details ? JSON.parse(details) : null; } catch (e) { det = null; }
        const h = det ? det.handover : null;
        // Credit left with the shops is the salesperson's to collect, so what is not paid to the office is a shortage.
        const t = (det && det.totals) || {};
        const creditLeft = Math.max(0, Number(t.credit || 0) - Number(t.collected_later || 0));
        const balance = h ? money(Number(h.net_payable) + creditLeft - Number(h.received.total)) : null;
        return { ...r, received_total: h ? h.received.total : null, difference: h ? h.difference : null, balance, undone: !!(det && det.undone) };
      }),
    });
  } catch (error) {
    console.error("listSettlements error:", error);
    res.status(500).json({ message: "Could not load settlements" });
  }
};

// Fills in what a settlement saved before some figures existed does not carry: the shop-wise old dues of the day, the
// routes and shop counts (as of today for those), and what shops still owe from earlier days (always as of today).
// Used for the office print and for the statement the salesperson gets on the phone, so both show the same.
const enrichSettlement = async (settlement, staffId, settleDate, settledAt, settlementId) => {
  if (!settlement || !settlement.handover) return settlement;
  if (settlement.old_dues_list === undefined) {
    const [[prev]] = await pool.query(
      `SELECT DATE_FORMAT(MAX(settled_at), '%Y-%m-%d %H:%i:%s') AS at FROM app_day_settlements
       WHERE staff_id = ? AND settle_date = ? AND invoice_count > 0 AND settlement_id < ?`,
      [staffId, settleDate, Number(settlementId)]
    );
    settlement.old_dues_list = await oldDuesList(pool, staffId, settleDate, { after: prev && prev.at, upTo: settledAt });
  }
  if (settlement.route_info === undefined) {
    const invoiceIds = (settlement.invoices || []).map((i) => i.invoice_id);
    settlement.route_info = { ...(await routeInfo(pool, staffId, settleDate, invoiceIds)), as_of_now: true };
  }
  settlement.pending_old_dues = { ...(await pendingOldDues(pool, staffId, settleDate)), as_of_now: true };
  // Days settled before trays were carried forward get their in-hand figures worked out from the tray entries.
  const v = settlement.vehicle;
  if (v && v.trays_in_hand === undefined && ((v.trays_taken ?? null) !== null || (v.trays_returned ?? null) !== null)) {
    const t = (await trayBalances(pool, settleDate, staffId)).get(Number(staffId));
    if (t) Object.assign(v, { trays_carried: t.carried, trays_in_hand: t.in_hand });
  }
  return settlement;
};
exports.enrichSettlement = enrichSettlement;

exports.settlementDetail = async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT details, staff_id, DATE_FORMAT(settle_date, '%Y-%m-%d') AS settle_date,
              DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s') AS settled_at
       FROM app_day_settlements WHERE settlement_id = ?`,
      [Number(req.body.settlement_id)]
    );
    if (!rows[0] || !rows[0].details) return res.status(404).json({ message: "Settlement not found" });
    const settlement = typeof rows[0].details === "string" ? JSON.parse(rows[0].details) : rows[0].details;
    await enrichSettlement(settlement, rows[0].staff_id, rows[0].settle_date, rows[0].settled_at, req.body.settlement_id);
    res.json({ settlement });
  } catch (error) {
    console.error("settlementDetail error:", error);
    res.status(500).json({ message: "Could not load the settlement" });
  }
};


// ---- Dues cash still with the salesperson ----
// Money taken from shops that no day settlement has counted yet (see utils/appDuesHeld.js).
exports.duesHeld = async (req, res) => {
  try {
    await ensureDuesHandovers();
    const rows = await heldPayments(pool, req.body.staff_id ? Number(req.body.staff_id) : null);
    const today = getISTDate();
    const byStaff = new Map();
    for (const r of rows) {
      const e = byStaff.get(r.staff_id) || { staff_id: r.staff_id, cash: 0, upi: 0, card: 0, total: 0, count: 0, oldest: r.paid_date, up_to_payment_id: 0, overdue: 0, payments: [] };
      e.cash = money(e.cash + r.cash); e.upi = money(e.upi + r.upi); e.card = money(e.card + r.card); e.total = money(e.total + r.total);
      e.count += 1; e.up_to_payment_id = Math.max(e.up_to_payment_id, r.payment_id);
      if (r.paid_date < today) e.overdue = money(e.overdue + r.total);
      e.payments.push(r);
      byStaff.set(r.staff_id, e);
    }
    const ids = [...byStaff.keys()];
    const names = new Map();
    if (ids.length) {
      const [u] = await pool.query("SELECT user_id, name FROM users WHERE user_id IN (?)", [ids]);
      u.forEach((x) => names.set(x.user_id, x.name));
    }
    const staff = [...byStaff.values()].map((e) => ({ ...e, staff_name: names.get(e.staff_id) || `#${e.staff_id}` })).sort((a, b) => b.total - a.total);
    const [recent] = await pool.query(
      `SELECT h.handover_id, h.staff_id, u.name AS staff_name, DATE_FORMAT(h.created_at, '%Y-%m-%d %H:%i') AS at, h.payment_count,
              h.expected_cash + h.expected_upi + h.expected_card AS expected, h.received_cash + h.received_upi + h.received_card AS received,
              h.difference, h.reason, h.undone
       FROM app_dues_handovers h LEFT JOIN users u ON u.user_id = h.staff_id
       ${req.body.staff_id ? "WHERE h.staff_id = ?" : ""} ORDER BY h.handover_id DESC LIMIT 20`,
      req.body.staff_id ? [Number(req.body.staff_id)] : []
    );
    res.json({ today, staff, total: money(staff.reduce((t, s) => t + s.total, 0)), recent });
  } catch (error) {
    console.error("duesHeld error:", error);
    res.status(500).json({ message: "Could not load the dues cash held by salespeople" });
  }
};

// The office takes the money the salesperson collected from shops. What was typed as received is compared with what the
// phone says; a short amount needs a reason and stays on record. Only payments up to the id the office saw are covered.
exports.receiveDues = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const staffId = Number(req.body.staff_id);
    const upTo = Number(req.body.up_to_payment_id);
    const adminId = req.body.userId || null;
    const reason = String(req.body.reason || "").trim();
    if (!staffId || !upTo) throw fail(400, "Choose a salesperson");
    await ensureDuesHandovers();
    await connection.beginTransaction();
    await connection.query("SELECT user_id FROM users WHERE user_id = ? FOR UPDATE", [staffId]);
    const held = (await heldPayments(connection, staffId)).filter((p) => p.payment_id <= upTo);
    if (!held.length) throw fail(400, "Nothing is waiting to be received for this salesperson. Reload the page.");
    const sum = (k) => money(held.reduce((t, p) => t + p[k], 0));
    const exp = { cash: sum("cash"), upi: sum("upi"), card: sum("card") };
    const got = req.body.received || {};
    const pick = (v, fallback) => (v === undefined || v === null || v === "" ? fallback : Number(v));
    const rec = { cash: pick(got.cash, exp.cash), upi: pick(got.upi, exp.upi), card: pick(got.card, exp.card) };
    for (const k of Object.keys(rec)) {
      if (!Number.isFinite(rec[k]) || rec[k] < 0) throw fail(400, "The received amounts must be zero or more");
      rec[k] = money(rec[k]);
    }
    const expTotal = money(exp.cash + exp.upi + exp.card);
    const recTotal = money(rec.cash + rec.upi + rec.card);
    const difference = money(recTotal - expTotal);
    if (Math.abs(difference) > 0.004 && reason.length < 3) throw fail(400, "The amount received is different from what was collected. Write the reason.");
    const maxId = Math.max(...held.map((p) => p.payment_id));
    const now = getISTTimestamp();
    const [ins] = await connection.query(
      `INSERT INTO app_dues_handovers (staff_id, up_to_payment_id, expected_cash, expected_upi, expected_card, received_cash, received_upi, received_card,
                                       difference, payment_count, reason, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [staffId, maxId, exp.cash, exp.upi, exp.card, rec.cash, rec.upi, rec.card, difference, held.length, reason || null, adminId, now]
    );
    await connection.commit();
    await logUserActivity({
      req, user_id: adminId,
      action: `DUES CASH RECEIVED from staff ${staffId}: Rs.${recTotal} of Rs.${expTotal} collected from shops (${held.length} payment(s))${difference ? `, difference Rs.${difference}. ${reason}` : ""}`.slice(0, 245),
      reference_type: "app_dues_handover", reference_id: ins.insertId,
    });
    res.json({ message: difference < 0 ? `Received Rs. ${recTotal}. Rs. ${-difference} short is on record.` : `Received Rs. ${recTotal}.`, handover_id: ins.insertId, expected: expTotal, received: recTotal, difference });
  } catch (error) {
    await connection.rollback();
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("receiveDues error:", error);
    res.status(500).json({ message: "Could not record the dues cash" });
  } finally {
    connection.release();
  }
};

// A wrong entry is undone; the payments are with the salesperson again.
exports.undoReceiveDues = async (req, res) => {
  try {
    const id = Number(req.body.handover_id);
    await ensureDuesHandovers();
    const [r] = await pool.query("UPDATE app_dues_handovers SET undone = 1, undone_by = ?, undone_at = ? WHERE handover_id = ? AND undone = 0", [req.body.userId || null, getISTTimestamp(), id]);
    if (!r.affectedRows) return res.status(400).json({ message: "This entry was not found or is already undone" });
    await logUserActivity({ req, user_id: req.body.userId || null, action: `DUES CASH entry ${id} undone`, reference_type: "app_dues_handover", reference_id: id });
    res.json({ message: "Undone. The money is shown as held by the salesperson again." });
  } catch (error) {
    console.error("undoReceiveDues error:", error);
    res.status(500).json({ message: "Could not undo" });
  }
};
