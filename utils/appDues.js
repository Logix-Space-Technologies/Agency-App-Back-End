const { getISTTimestamp } = require("./dateUtils");
const { deletedByAdmin } = require("./appInvoiceStatus");
require("./appWaive"); // makes sure the waive-off table exists: the dues sums below read it

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

// SQL for "unpaid part of an invoice": what was left on credit minus what was collected later.
const OUTSTANDING_SQL = `GREATEST(0, i.credit_amount - COALESCE(c.collected, 0))`;
// "collected" here is money received plus credit the office waived off, so a waived bill carries no dues.
const COLLECTED_JOIN = `LEFT JOIN (
    SELECT invoice_id, SUM(amount) AS collected FROM (
      SELECT invoice_id, amount FROM app_payment_allocations
      UNION ALL
      SELECT invoice_id, amount FROM app_waive_offs WHERE kind = 'shop_dues' AND reversed = 0
    ) cx GROUP BY invoice_id
  ) c ON c.invoice_id = i.app_invoice_id`;

// A booked bill can also be paid straight in the office (View Credit Customers), which only the books know. So a settled
// bill never owes more than the books say it does; a bill deleted from the books owes nothing.
// rows: { status, final_sale_tracking_id, [key] }.
const capByBooks = async (db, rows, key) => {
  const settled = (r) => r.status === "settled" && r.final_sale_tracking_id;
  const tracking = [...new Set(rows.filter(settled).map((r) => r.final_sale_tracking_id))];
  const books = new Map();
  for (let k = 0; k < tracking.length; k += 1000) {
    const [found] = await db.query(
      "SELECT sale_tracking_Id, TotalAmount, AmountPaid, isActive FROM final_sale WHERE sale_tracking_Id IN (?)",
      [tracking.slice(k, k + 1000)]
    );
    for (const f of found) {
      books.set(String(f.sale_tracking_Id), Number(f.isActive) === 1 ? money(Number(f.TotalAmount) - Number(f.AmountPaid)) : 0);
    }
  }
  const out = [];
  for (const r of rows) {
    let left = settled(r) ? books.get(String(r.final_sale_tracking_id)) : undefined;
    if (left !== undefined) left = money(left + Number(r.add_back || 0)); // add_back: money the books already have but the view leaves out (unsettled day)
    const owed = left === undefined ? money(r[key]) : money(Math.max(0, Math.min(Number(r[key]), left)));
    if (owed > 0.004) out.push({ ...r, [key]: owed });
  }
  return out;
};

// Unpaid invoices of one shop, oldest first. Rejected and office-deleted invoices carry no dues.
const outstandingInvoices = async (db, shopId, excludeInvoiceId = 0) => {
  const [rows] = await db.query(
    `SELECT i.app_invoice_id, i.invoice_no, DATE_FORMAT(i.invoice_date, '%Y-%m-%d') AS invoice_date,
            i.total_amount, i.credit_amount, i.status, i.final_sale_tracking_id, COALESCE(c.collected, 0) AS collected,
            ${OUTSTANDING_SQL} AS outstanding
     FROM app_invoices i ${COLLECTED_JOIN}
     WHERE i.shop_id = ? AND i.app_invoice_id <> ? AND i.status <> 'rejected' AND NOT ${deletedByAdmin("i")}
       AND ${OUTSTANDING_SQL} > 0.004
     ORDER BY i.invoice_date, i.app_invoice_id`,
    [shopId, excludeInvoiceId]
  );
  return (await capByBooks(db, rows, "outstanding")).map(({ final_sale_tracking_id, ...r }) => ({ ...r, collected: money(r.collected) }));
};

// Total dues for many shops at once: { shop_id: { dues, invoices, oldest } }.
const duesByShop = async (db, shopIds) => {
  const map = {};
  for (const r of await openCreditInvoices(db, { shopIds })) {
    const e = map[r.shop_id] || (map[r.shop_id] = { dues: 0, invoices: 0, oldest: r.ymd });
    e.dues = money(e.dues + r.owed);
    e.invoices += 1;
    if (r.ymd < e.oldest) e.oldest = r.ymd;
  }
  return map;
};

// Every unpaid credit invoice, newest data for reports: [{ shop_id, ym, owed, ... }].
// The "deleted by the office" check looks into final_sale once per invoice, which is slow when run over
// every invoice in the system. So first take only the few invoices that still owe money, then ask
// final_sale about just those.
// settledOnly: leave out bills of days not settled yet (View Credit counts a bill only once its day is settled).
const openCreditInvoices = async (db, { shopIds = null, routeId = null, staffId = null, settledOnly = false } = {}) => {
  const where = [];
  const params = [];
  if (shopIds) { if (!shopIds.length) return []; where.push("i.shop_id IN (?)"); params.push(shopIds); }
  if (routeId) { where.push("i.shop_id IN (SELECT shop_id FROM app_shops WHERE route_id = ?)"); params.push(routeId); }
  if (staffId) { where.push("i.staff_id = ?"); params.push(staffId); }
  if (settledOnly) where.push("i.status = 'settled'");
  // View Credit leaves out what happened on a day that is not settled yet: money a shop paid the salesperson on such a day
  // does not lower the shop's credit until the day is settled (it is not in his hand either), so the total stays whole.
  let collectedJoin = COLLECTED_JOIN;
  let joinParams = [];
  let pairParams = [];
  let clearedUpTo = "1000-01-01";
  if (settledOnly) {
    const [open] = await db.query("SELECT DISTINCT staff_id, DATE_FORMAT(invoice_date, '%Y-%m-%d') AS d FROM app_invoices WHERE status = 'pending'");
    if (open.length) {
      // Bills on or before the last "clear old credit" day are left alone: that clearing already counted what was paid by then.
      let cutoff = "1000-01-01";
      try {
        const [[c]] = await db.query("SELECT DATE_FORMAT(MAX(cutoff_date), '%Y-%m-%d') AS d FROM app_credit_clearances WHERE reversed = 0");
        if (c && c.d) cutoff = c.d;
      } catch (e) { if (e.code !== "ER_NO_SUCH_TABLE") throw e; }
      pairParams = open.flatMap((r) => [r.staff_id, r.d]);
      clearedUpTo = cutoff;
      collectedJoin = `LEFT JOIN (
    SELECT invoice_id, SUM(amount) AS collected FROM (
      SELECT a.invoice_id, a.amount FROM app_payment_allocations a LEFT JOIN app_payments p ON p.payment_id = a.payment_id
        LEFT JOIN app_invoices ai ON ai.app_invoice_id = a.invoice_id
      WHERE p.payment_id IS NULL OR ai.invoice_date <= ? OR a.invoice_id IN (SELECT invoice_id FROM app_waive_offs WHERE kind = 'shop_dues' AND reversed = 0 AND invoice_id IS NOT NULL)
         OR NOT (${open.map(() => "(p.staff_id = ? AND DATE(p.created_at) = ?)").join(" OR ")})
      UNION ALL
      SELECT invoice_id, amount FROM app_waive_offs WHERE kind = 'shop_dues' AND reversed = 0
    ) cx GROUP BY invoice_id
  ) c ON c.invoice_id = i.app_invoice_id`;
      joinParams = [cutoff, ...pairParams];
    }
  }
  const [rows] = await db.query(
    `SELECT i.app_invoice_id, i.shop_id, i.staff_id, i.status, i.final_sale_tracking_id,
            DATE_FORMAT(i.invoice_date, '%Y-%m') AS ym, DATE_FORMAT(i.invoice_date, '%Y-%m-%d') AS ymd, ${OUTSTANDING_SQL} AS owed
     FROM app_invoices i ${collectedJoin}
     WHERE i.status <> 'rejected' AND i.credit_amount > 0 AND ${OUTSTANDING_SQL} > 0.004
       ${where.length ? "AND " + where.join(" AND ") : ""}`,
    [...joinParams, ...params]
  );
  if (settledOnly && pairParams.length && rows.length) {
    // The books were already raised by those payments (a payment on a settled bill is posted at once); give that back.
    // Bills already waived off (cleared) keep their payments: leaving them out would bring a cleared bill back.
    const [back] = await db.query(
      `SELECT a.invoice_id, SUM(a.amount) AS amt FROM app_payment_allocations a JOIN app_payments p ON p.payment_id = a.payment_id
       JOIN app_invoices ai ON ai.app_invoice_id = a.invoice_id
       WHERE (${Array(pairParams.length / 2).fill("(p.staff_id = ? AND DATE(p.created_at) = ?)").join(" OR ")})
         AND ai.invoice_date > ?
         AND a.invoice_id NOT IN (SELECT invoice_id FROM app_waive_offs WHERE kind = 'shop_dues' AND reversed = 0 AND invoice_id IS NOT NULL)
       GROUP BY a.invoice_id`,
      [...pairParams, clearedUpTo]
    );
    const addBack = new Map(back.map((b) => [b.invoice_id, Number(b.amt)]));
    for (const r of rows) r.add_back = addBack.get(r.app_invoice_id) || 0;
  }
  return capByBooks(db, rows, "owed");
};

// Adds a collected amount to the office sale behind a settled invoice, the same way the web's
// credit collection does: raise AmountPaid and write a payment history row.
const postAllocation = async (db, allocation, trackingId) => {
  const amount = Number(allocation.amount);
  await db.query(
    // isSettled first: MySQL reads the assignments left to right, so it must see AmountPaid before this payment.
    `UPDATE final_sale SET isSettled = IF(AmountPaid + ? >= TotalAmount - 0.005, 1, isSettled),
            AmountPaid = AmountPaid + ?
     WHERE sale_tracking_Id = ? AND isActive = 1`,
    [amount, amount, trackingId]
  );
  await db.query(
    `INSERT INTO sales_credit_history (UPI, Cash, Card, sale_tracking_Id, amount, creditedDate, isActive)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
    [allocation.upi_amount, allocation.cash_amount, allocation.card_amount, trackingId, Math.round(amount), allocation.created_at_text]
  );
  await db.query("UPDATE app_payment_allocations SET posted = 1 WHERE allocation_id = ?", [allocation.allocation_id]);
};

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

// Takes money from a shop and spreads it over its unpaid invoices, oldest first.
// Must run inside a transaction. Allocations on invoices already booked in the office system are
// posted straight away; the rest are posted when the invoice is settled.
const collectDues = async (conn, { shopId, staffId, payment, withInvoiceId = null, clientUuid = null, allowExcess = false }) => {
  const cash = money(payment.cash), upi = money(payment.upi), card = money(payment.card);
  if (cash < 0 || upi < 0 || card < 0) throw badRequest("Payment cannot be negative");
  const total = money(cash + upi + card);
  if (total <= 0) return { total: 0, allocations: [] };

  // Lock this shop's invoices so two phones cannot spend the same dues.
  await conn.query("SELECT app_invoice_id FROM app_invoices WHERE shop_id = ? FOR UPDATE", [shopId]);
  const open = await outstandingInvoices(conn, shopId, withInvoiceId || 0);
  const dues = money(open.reduce((t, o) => t + o.outstanding, 0));
  // More than the shop owes is refused unless the phone sent allow_excess, which it does only after the salesperson
  // has seen the warning and chosen to continue. The extra goes onto the shop's latest bill, which then shows as overpaid,
  // exactly like the same choice in the office web page.
  let excessTarget = null;
  if (total > dues + 0.005) {
    if (!allowExcess) {
      throw badRequest(dues > 0
        ? `This shop owes only Rs. ${dues.toFixed(2)}. Reduce the old dues amount.`
        : "This shop has no old dues to collect.");
    }
    if (open.length) excessTarget = open[open.length - 1];
    else {
      const [latest] = await conn.query(
        `SELECT i.app_invoice_id, i.invoice_no, i.status FROM app_invoices i
         WHERE i.shop_id = ? AND i.status <> 'rejected' AND NOT ${deletedByAdmin("i")}
         ORDER BY i.invoice_date DESC, i.app_invoice_id DESC LIMIT 1`,
        [shopId]
      );
      if (!latest[0]) throw badRequest("This shop has no bill to put the extra amount on.");
      excessTarget = latest[0];
    }
  }

  const now = getISTTimestamp();
  const [paid] = await conn.query(
    `INSERT INTO app_payments (shop_id, staff_id, client_uuid, with_invoice_id, cash_amount, upi_amount, card_amount, total_amount, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [shopId, staffId, clientUuid, withInvoiceId, cash, upi, card, total, now]
  );

  // Hand out cash first, then UPI, then card, to the oldest invoice first.
  const pool = { cash, upi, card };
  const take = (kind, need) => {
    const got = Math.min(pool[kind], need);
    pool[kind] = money(pool[kind] - got);
    return got;
  };
  let left = total;
  const allocations = [];
  for (const inv of open) {
    if (left <= 0.004) break;
    let need = Math.min(inv.outstanding, left);
    const c = take("cash", need); need = money(need - c);
    const u = take("upi", need); need = money(need - u);
    const k = take("card", need);
    const amount = money(c + u + k);
    if (amount <= 0) continue;
    left = money(left - amount);

    const [res] = await conn.query(
      `INSERT INTO app_payment_allocations (payment_id, invoice_id, amount, cash_amount, upi_amount, card_amount, posted, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      [paid.insertId, inv.app_invoice_id, amount, c, u, k, now]
    );
    const allocation = { allocation_id: res.insertId, amount, cash_amount: c, upi_amount: u, card_amount: k, created_at_text: now };
    if (inv.status === "settled") {
      const [t] = await conn.query("SELECT final_sale_tracking_id FROM app_invoices WHERE app_invoice_id = ?", [inv.app_invoice_id]);
      if (t[0] && t[0].final_sale_tracking_id) await postAllocation(conn, allocation, t[0].final_sale_tracking_id);
    }
    allocations.push({ invoice_id: inv.app_invoice_id, invoice_no: inv.invoice_no, amount });
  }
  if (excessTarget && left > 0.004) {
    const [res] = await conn.query(
      `INSERT INTO app_payment_allocations (payment_id, invoice_id, amount, cash_amount, upi_amount, card_amount, posted, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      [paid.insertId, excessTarget.app_invoice_id, left, pool.cash, pool.upi, pool.card, now]
    );
    const allocation = { allocation_id: res.insertId, amount: left, cash_amount: pool.cash, upi_amount: pool.upi, card_amount: pool.card, created_at_text: now };
    if (excessTarget.status === "settled") {
      const [t] = await conn.query("SELECT final_sale_tracking_id FROM app_invoices WHERE app_invoice_id = ?", [excessTarget.app_invoice_id]);
      if (t[0] && t[0].final_sale_tracking_id) await postAllocation(conn, allocation, t[0].final_sale_tracking_id);
    }
    allocations.push({ invoice_id: excessTarget.app_invoice_id, invoice_no: excessTarget.invoice_no, amount: left, excess: true });
    left = 0;
  }
  return { payment_id: paid.insertId, total, allocations };
};

module.exports = { outstandingInvoices, duesByShop, openCreditInvoices, collectDues, postAllocation, money, OUTSTANDING_SQL, COLLECTED_JOIN };
