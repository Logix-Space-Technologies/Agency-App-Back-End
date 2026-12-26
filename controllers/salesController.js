const { config } = require("dotenv");
const pool = require("../config/db");
const { trackingIdsForRoutes } = require("../utils/routeSales");

const { v4: uuidv4 } = require("uuid");
const { getISTTimestamp, getISTDate, isTooOld, MAX_BACKDATE_DAYS } = require('../utils/dateUtils');
const { logUserActivity } = require("../utils/logUserActivity");
const { periodRanges } = require("../utils/periodRanges");
const { getStockReset, isBeforeReset, saleIsBeforeReset } = require("../utils/stockReset");

exports.fetchDailyDataForPrint = async (req, res) => {
  const { marketing_staff_id, date } = req.body;

  try {
    // Step 1: Get final sale data
    const [finalSalerows] = await pool.query(
      "SELECT `id`, `sale_tracking_Id`, `TotalAmount`, `UserId`, `DateofTransaction`, `isSettled`, `AmountPaid`, `FuelExpenses`, `VehcileServiceExpenses`, `OtherExpenses`, `name` FROM `final_sale` JOIN `users` ON `final_sale`.`addedBy` = `users`.`user_id`  WHERE `UserId` = ? AND `DateofTransaction` = ?",
      [marketing_staff_id, date]
    );

    // Check if sale data exists
    if (finalSalerows.length === 0) {
      return res.json({
        success: false,
        message: "No final sale found for given staff and date.",
      });
    }

    const saleTrackingId = finalSalerows[0].sale_tracking_Id; // Assume first record for simplicity

    // Step 2: Get product sale data
    const [productData] = await pool.query(
      `SELECT 
                s.sale_id, 
                s.sale_type, 
                s.marketing_staff_id, 
                p.product_name, 
                s.price_id, 
                s.quantity_sold, 
                s.amount_received, 
                s.is_credit, 
                s.sale_tracking_Id, 
                s.sale_date, 
                s.damaged_count, 
                s.is_settled, 
                s.loss_count, 
                s.isActive
            FROM 
                sales s
            JOIN 
                products p ON s.product_id = p.product_id
            WHERE 
                s.marketing_staff_id = ? AND s.sale_date = ?`,
      [marketing_staff_id, date]
    );

    // Step 3: Get payment breakdown (using sale_tracking_Id from above)
    const [transactionData] = await pool.query(
      "SELECT SUM(`amount`) AS total, SUM(`UPI`) AS upi, SUM(`Cash`) AS cash, SUM(`Card`) AS card FROM `sales_credit_history` WHERE `sale_tracking_Id` = ?",
      [saleTrackingId]
    );

    res.json({
      success: true,
      saledata: finalSalerows,
      details: productData,
      payments: transactionData[0] || {}, // handle no data scenario
    });
  } catch (error) {
    console.error("Error fetching daily data for print:", error);
    res.status(500).json({ success: false, message: "Failed to fetch data" });
  }
};

exports.cashReport = async (req, res) => {
  try {
    let { fromDate, toDate } = req.body;

    if (!fromDate) {
      return res
        .status(400)
        .json({ success: false, message: "fromDate is required" });
    }

    // If toDate is not given, treat it as a single-day range
    const startDateTime = fromDate + " 00:00:00";
    const endDateTime = (toDate || fromDate) + " 23:59:59";

    // Payments belonging to a deleted invoice (final_sale.isActive = 0) are
    // excluded below, so deleting and re-entering an invoice doesn't count its
    // cash twice.
    // Money actually received in this window, broken down by method.
    // sales_credit_history is populated by every real payment event in the
    // system — new marketing/direct sale payments (addSalesFromDailyAllocation,
    // addDirectSales) and later credit repayments (incCredit) alike — each
    // row tagged with creditedDate = the actual date the money was received.
    // This is the single, complete, correct source for "cash collected today".
    //
    // Deliberately NOT also summing `sales.amount_received WHERE is_credit = 0`
    // here (as a previous version of this report did): that combination is
    // broken two ways — (1) sales.sale_date is the delivery date, not the
    // payment date, so it doesn't answer "how much cash came in today"; and
    // (2) addDirectSales hardcodes is_credit = 0 for every item regardless of
    // whether it was actually paid, so that query silently included unpaid/
    // credit sale value as if it were cash received. Both combined caused the
    // report to overstate cash whenever a direct/wholesale sale was on credit.
    const [creditHistory] = await pool.query(
      `
            SELECT
                SUM(sch.UPI) AS totalUPI,
                SUM(sch.Cash) AS totalCash,
                SUM(sch.Card) AS totalCard
            FROM sales_credit_history sch
            WHERE sch.isActive = 1
              AND sch.creditedDate BETWEEN ? AND ?
              AND NOT EXISTS (
                SELECT 1 FROM final_sale f
                WHERE f.sale_tracking_Id = sch.sale_tracking_Id AND f.isActive = 0
              )
        `,
      [startDateTime, endDateTime]
    );

    const totalUPI = Number(creditHistory[0].totalUPI) || 0;
    const totalCash = Number(creditHistory[0].totalCash) || 0;
    const totalCard = Number(creditHistory[0].totalCard) || 0;

    // Line-by-line drill-down: every individual payment event behind the
    // totals above, with enough context to trace it back to a sale.
    // - sale_type comes from `sales` (all rows for one sale_tracking_Id share
    //   the same sale_type, set once per transaction).
    // - party_name resolves to the marketing staff name for marketing sales,
    //   or the customer name for direct/wholesale sales — final_sale.UserId
    //   points at `users` for one and `Customers` for the other depending on
    //   sale_type, so both are LEFT JOINed and COALESCE picks whichever matches.
    // - dates are formatted server-side (DATE_FORMAT) rather than left as JS
    //   Date objects, for the same reason documented in utils/reconstructStock.js:
    //   converting a DATETIME via .toISOString() on an IST server silently
    //   shifts it by a day.
    const [transactionRows] = await pool.query(
      `
            SELECT
                sch.sales_credit_history_id AS id,
                DATE_FORMAT(sch.creditedDate, '%Y-%m-%d %H:%i:%s') AS creditedDate,
                sch.amount,
                sch.UPI,
                sch.Cash,
                sch.Card,
                fs.invoiceNumber,
                fs.TotalAmount,
                fs.AmountPaid,
                DATE_FORMAT(fs.DateofTransaction, '%Y-%m-%d') AS saleDate,
                st.sale_type,
                COALESCE(u.name, c.Name) AS partyName,
                ai.app_invoice_id AS appInvoiceId,
                ai.staff_id AS appStaffId,
                DATE_FORMAT(ai.invoice_date, '%Y-%m-%d') AS appBillDate,
                au.name AS appStaffName
            FROM sales_credit_history sch
            LEFT JOIN final_sale fs ON fs.sale_tracking_Id = sch.sale_tracking_Id
            LEFT JOIN app_invoices ai ON ai.final_sale_tracking_id = sch.sale_tracking_Id
            LEFT JOIN users au ON au.user_id = ai.staff_id
            LEFT JOIN (
                SELECT sale_tracking_Id, MIN(sale_type) AS sale_type
                FROM sales
                GROUP BY sale_tracking_Id
            ) st ON st.sale_tracking_Id = sch.sale_tracking_Id
            LEFT JOIN users u ON u.user_id = fs.UserId AND st.sale_type = 'marketing'
            LEFT JOIN Customers c ON c.id = fs.UserId AND st.sale_type IS NOT NULL AND st.sale_type != 'marketing'
            WHERE sch.isActive = 1
              AND sch.creditedDate BETWEEN ? AND ?
              AND NOT EXISTS (
                SELECT 1 FROM final_sale f
                WHERE f.sale_tracking_Id = sch.sale_tracking_Id AND f.isActive = 0
              )
            ORDER BY sch.creditedDate ASC
        `,
      [startDateTime, endDateTime]
    );

    // The phone app books every shop bill as its own sale, so a day's collections would list hundreds of shop bills.
    // Those are rolled into one line per salesperson per day instead: the day's sale (with its day invoice number) for money
    // taken at billing, and one line for old dues collected later. Web marketing invoices and direct sales stay as they are.
    const appRows = transactionRows.filter((t) => t.appInvoiceId);
    const settlementByDay = new Map();
    if (appRows.length) {
      const days = appRows.map((t) => t.appBillDate).sort();
      const [settlements] = await pool.query(
        `SELECT staff_id, DATE_FORMAT(settle_date, '%Y-%m-%d') AS day, total_amount, invoice_count, details
         FROM app_day_settlements WHERE invoice_count > 0 AND settle_date BETWEEN ? AND ?`,
        [days[0], days[days.length - 1]]
      );
      for (const d of settlements) {
        const key = `${d.staff_id}|${d.day}`;
        const e = settlementByDay.get(key) || { total: 0, bills: 0, invoices: [] };
        e.total += Number(d.total_amount) || 0;
        e.bills += Number(d.invoice_count) || 0;
        try {
          const no = JSON.parse(d.details || "{}").invoice_no;
          if (no) e.invoices.push(no);
        } catch (e2) { /* a settlement without readable details just has no invoice number */ }
        settlementByDay.set(key, e);
      }
    }
    const grouped = new Map();
    const transactions = [];
    for (const t of transactionRows) {
      if (!t.appInvoiceId) {
        transactions.push({ ...t, invoiceTotal: t.TotalAmount === null ? null : Number(t.TotalAmount) });
        continue;
      }
      const payDay = t.creditedDate.slice(0, 10);
      const atBilling = payDay === t.appBillDate;
      const key = `${t.appStaffId}|${payDay}|${atBilling ? "sale" : "dues"}`;
      let g = grouped.get(key);
      if (!g) {
        const day = atBilling ? settlementByDay.get(`${t.appStaffId}|${payDay}`) : null;
        g = {
          id: `app-${key}`,
          creditedDate: t.creditedDate,
          amount: 0, UPI: 0, Cash: 0, Card: 0,
          invoiceNumber: day && day.invoices.length ? day.invoices.join(", ") : null,
          invoiceTotal: day ? day.total : null,
          sale_type: atBilling ? "mobile_app_sales" : "mobile_app_dues_collected",
          partyName: t.appStaffName,
          grouped: true,
          bills: 0,
          dayBills: day ? day.bills : 0,
          trackingSeen: new Set(),
        };
        grouped.set(key, g);
        transactions.push(g);
      }
      g.amount += Number(t.amount) || 0;
      g.UPI += Number(t.UPI) || 0;
      g.Cash += Number(t.Cash) || 0;
      g.Card += Number(t.Card) || 0;
      if (t.creditedDate > g.creditedDate) g.creditedDate = t.creditedDate;
      g.trackingSeen.add(t.appInvoiceId);
      g.bills = g.trackingSeen.size;
    }
    for (const g of grouped.values()) {
      if (g.dayBills) g.bills = g.dayBills; // the day's whole bill count, not only the bills that had money on them
      delete g.trackingSeen;
      delete g.dayBills;
    }
    transactions.sort((a, b) => (a.creditedDate < b.creditedDate ? -1 : a.creditedDate > b.creditedDate ? 1 : 0));

    // Money paid OUT in the same window: salary, expense vouchers and supplier
    // payments (the same sources the Cash Flow page uses). Purchase bills are
    // not counted; stock bought on credit only costs cash when it is settled.
    const dayFrom = fromDate;
    const dayTo = toDate || fromDate;

    const [salaryRows] = await pool.query(
      `SELECT DATE_FORMAT(s.AddedDate, '%Y-%m-%d') AS date, s.Amount AS amount,
              CONCAT('Salary - ', COALESCE(u.name, 'Staff')) AS description
       FROM Salary s
       LEFT JOIN users u ON u.user_id = s.UserId
       WHERE s.AddedDate BETWEEN ? AND ?`,
      [dayFrom, dayTo]
    );

    const [voucherRows] = await pool.query(
      `SELECT DATE_FORMAT(v.expense_date, '%Y-%m-%d') AS date, v.amount AS amount,
              CONCAT('Expense - ', COALESCE(c.expense_category_name, 'Voucher'),
                     IF(v.description IS NULL OR v.description = '', '', CONCAT(' (', v.description, ')'))) AS description
       FROM misc_expense_vouchers v
       LEFT JOIN expense_categories c ON c.expense_category_id = v.expense_category_id
       WHERE v.isActive = 1 AND v.expense_date BETWEEN ? AND ?`,
      [dayFrom, dayTo]
    );

    const [purchaseRows] = await pool.query(
      `SELECT DATE_FORMAT(ps.transaction_date, '%Y-%m-%d %H:%i:%s') AS date, ps.total_amount AS amount,
              CONCAT('Supplier payment - ', COALESCE(sp.supplier_name, 'Supplier'),
                     IF(ps.remarks IS NULL OR ps.remarks = '', '', CONCAT(' (', ps.remarks, ')')),
                     ' [Cash ', COALESCE(ps.cash_amount, 0), ', UPI ', COALESCE(ps.upi_amount, 0),
                     ', Card ', COALESCE(ps.card_amount, 0), ', Cheque ', COALESCE(ps.cheque_amount, 0), ']') AS description
       FROM purchase_settlement ps
       LEFT JOIN suppliers sp ON sp.supplier_id = ps.supplier_id
       WHERE ps.isActive = 1 AND DATE(ps.transaction_date) BETWEEN ? AND ?`,
      [dayFrom, dayTo]
    );

    const sumOf = (rows) => rows.reduce((t, r) => t + (Number(r.amount) || 0), 0);
    const tag = (rows, type) => rows.map((r) => ({ ...r, type, amount: Number(r.amount) || 0 }));
    const payouts = {
      totalSalary: sumOf(salaryRows),
      totalExpenses: sumOf(voucherRows),
      totalPurchase: sumOf(purchaseRows),
      items: [
        ...tag(salaryRows, "Salary"),
        ...tag(voucherRows, "Expense"),
        ...tag(purchaseRows, "Purchase"),
      ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
    };
    payouts.total = payouts.totalSalary + payouts.totalExpenses + payouts.totalPurchase;

    const report = {
      fromCreditHistory: {
        totalUPI,
        totalCash,
        totalCard,
      },
      totalCashReceived: totalUPI + totalCash + totalCard,
      payouts,
      netCash: totalUPI + totalCash + totalCard - payouts.total,
      transactions,
    };

    res.status(200).json({ success: true, report });
  } catch (error) {
    console.error("Error generating cash report:", error);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

exports.incCredit = async (req, res) => {
  try {
    const { allocation_id, marketing_staff_id, payment } = req.body;
    const { cash, card, gpay } = payment;

    // Calculate total payment amount
    const totalAmount = cash + card + gpay;

    // 1. Update the final_sale table
    const updateQuery = `
            UPDATE final_sale 
            SET AmountPaid = AmountPaid + ? 
            WHERE id = ?
        `;

    await pool.query(updateQuery, [totalAmount, allocation_id]);

    // 2. Insert into sales_credit_history
    const insertQuery = `
            INSERT INTO sales_credit_history 
            (sale_tracking_Id, amount, creditedDate, isActive, UPI, Cash, Card) 
            VALUES (?, ?, NOW(), 1, ?, ?, ?)
        `;

    // Get sale_tracking_Id from final_sale
    const [saleData] = await pool.query(
      `
            SELECT sale_tracking_Id 
            FROM final_sale 
            WHERE id = ?
        `,
      [allocation_id]
    );

    if (!saleData || !saleData.length) {
      return res.status(404).json({ error: "Sale record not found" });
    }

    const saleTrackingId = saleData[0].sale_tracking_Id;

    await pool.query(insertQuery, [
      saleTrackingId,
      totalAmount,
      gpay, // UPI/GPay amount
      cash,
      card,
    ]);

    res.status(200).json({
      success: true,
      message: "Payment successfully recorded",
      allocation_id,
      total_payment: totalAmount,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Database error" });
  }
};

// Lets an admin correct/fill in a sale's Fuel/Vehicle/Other expenses after
// the fact (e.g. a marketing staff settlement where the fuel cost wasn't
// known yet at settlement time). Final Amount and Credit are computed live
// from these columns everywhere they're displayed, so a plain update here
// is all that's needed - nothing else to recalculate.
exports.updateSaleExpenses = async (req, res) => {
  try {
    const { allocation_id, fuelExpenses, vehicleExpenses, otherExpenses } = req.body;

    if (!allocation_id) {
      return res.status(400).json({ error: "allocation_id is required" });
    }

    const [result] = await pool.query(
      `UPDATE final_sale
       SET FuelExpenses = ?, VehcileServiceExpenses = ?, OtherExpenses = ?
       WHERE id = ?`,
      [fuelExpenses || 0, vehicleExpenses || 0, otherExpenses || 0, allocation_id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Sale record not found" });
    }

    res.json({ message: "Expenses updated successfully" });
  } catch (error) {
    console.error("Error in updateSaleExpenses:", error);
    res.status(500).json({ error: "Database error" });
  }
};

// Corrects an already-settled sale line (quantity sold / damaged / loss / amount
// received) from /view-ind-dsa. Since stock and stock_History were already
// adjusted at settlement time, only the DELTA between old and new values is
// applied to stock, and a new stock_History adjustment row is written so the
// original sale entry stays intact for audit purposes. final_sale.TotalAmount
// and isSettled are recomputed from the sales rows rather than patched, so
// they can't drift if this is called more than once.
const { assertInStock, assertFreeStock, stockRefusal } = require("../utils/stockGuard");

exports.updateSaleItem = async (req, res) => {
  let connection;
  try {
    const {
      sale_id,
      dsa_id,
      quantity_sold,
      amount_received,
      damaged_count = 0,
      loss_count = 0,
      user_id = "",
    } = req.body;

    if (!sale_id) {
      return res.status(400).json({ error: "sale_id is required" });
    }

    connection = await pool.getConnection();
    await connection.beginTransaction();

    const [existingRows] = await connection.execute(
      `SELECT sale_id, product_id, price_id, quantity_sold, amount_received, damaged_count, loss_count, sale_tracking_id,
              DATE_FORMAT(sale_date, '%Y-%m-%d') AS sale_day
       FROM sales WHERE sale_id = ? AND isActive = 1 FOR UPDATE`,
      [sale_id]
    );

    if (existingRows.length === 0) {
      await connection.rollback();
      return res.status(404).json({ error: "Sale item not found" });
    }

    const existing = existingRows[0];
    const newQty = parseFloat(quantity_sold ?? existing.quantity_sold);
    const newAmount = parseFloat(amount_received ?? existing.amount_received);
    const newDamaged = parseFloat(damaged_count ?? existing.damaged_count) || 0;
    const newLoss = parseFloat(loss_count ?? existing.loss_count) || 0;

    const deltaQty = newQty - parseFloat(existing.quantity_sold);
    const deltaDamaged = newDamaged - parseFloat(existing.damaged_count);
    const deltaLoss = newLoss - parseFloat(existing.loss_count);

    await connection.execute(
      `UPDATE sales
       SET quantity_sold = ?, amount_received = ?, damaged_count = ?, loss_count = ?
       WHERE sale_id = ?`,
      [newQty, newAmount, newDamaged, newLoss, sale_id]
    );

    // A sale from before a stock reset is corrected in the books only; its pieces never move stock.
    const counted = await saleIsBeforeReset(connection, existing.sale_tracking_id, existing.sale_day);
    if (!counted) {
      if (deltaQty !== 0 || deltaDamaged !== 0 || deltaLoss !== 0) {
        if (dsa_id) {
          if (deltaQty > 0) await assertInStock(connection, [{ product_id: existing.product_id, quantity: deltaQty }]);
        } else {
          await assertFreeStock(connection, [{ product_id: existing.product_id, quantity: deltaQty + deltaDamaged }]);
        }
        await connection.execute(
          `UPDATE stock
           SET quantity = quantity - ?, Damage_Qty = Damage_Qty + ?, Loss_Qty = Loss_Qty + ?
           WHERE product_id = ? AND isActive = 1`,
          [deltaQty, deltaDamaged, deltaLoss, existing.product_id]
        );

        const [stockIdResult] = await connection.execute(
          "SELECT `stock_id` FROM `stock` WHERE `product_id` = ? AND `price_id` = ? AND `isActive` = 1",
          [existing.product_id, existing.price_id]
        );

        if (stockIdResult.length > 0 && deltaQty !== 0) {
          const addedBy = user_id || (req.user ? req.user.id : 0);
          await connection.execute(
            "INSERT INTO `stock_History`(`stock_Id`, `Qty`, `stock_type`, `AddedDate`, `AddedBy`, `CreditOrDebit`, `ReferenceInvoiceOrSale`) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [
              stockIdResult[0].stock_id,
              -deltaQty,
              "sale_edit",
              getISTDate(),
              addedBy,
              deltaQty > 0 ? "debit" : "credit",
              existing.sale_tracking_id,
            ]
          );
        }
      }

      if (dsa_id && deltaQty !== 0) {
        await connection.execute(
          `UPDATE daily_stock_allocation SET allocated_quantity = allocated_quantity - ? WHERE daily_stock_id = ?`,
          [deltaQty, dsa_id]
        );
      }
    }

    const [[{ totalAmount } = { totalAmount: 0 }]] = await connection.execute(
      `SELECT COALESCE(SUM(amount_received), 0) AS totalAmount FROM sales WHERE sale_tracking_id = ? AND isActive = 1`,
      [existing.sale_tracking_id]
    );

    const [finalSaleRows] = await connection.execute(
      `SELECT id, AmountPaid, FuelExpenses, VehcileServiceExpenses, OtherExpenses FROM final_sale WHERE sale_tracking_Id = ? AND isActive = 1 FOR UPDATE`,
      [existing.sale_tracking_id]
    );

    if (finalSaleRows.length > 0) {
      const fs = finalSaleRows[0];
      const totalDeductions =
        parseFloat(fs.FuelExpenses || 0) +
        parseFloat(fs.VehcileServiceExpenses || 0) +
        parseFloat(fs.OtherExpenses || 0);
      const isSettled =
        parseFloat(fs.AmountPaid || 0) >= totalAmount - totalDeductions ? 1 : 0;
      const isCredit = parseFloat(fs.AmountPaid || 0) < newAmount ? 1 : 0;

      await connection.execute(
        `UPDATE final_sale SET TotalAmount = ?, isSettled = ? WHERE id = ?`,
        [totalAmount, isSettled, fs.id]
      );
      await connection.execute(
        `UPDATE sales SET is_credit = ? WHERE sale_id = ?`,
        [isCredit, sale_id]
      );
    }

    await logUserActivity({
      req,
      user_id,
      action: `Sale item edited - sale_id ${sale_id}`,
      reference_type: "sale_item",
      reference_id: sale_id,
    });

    await connection.commit();
    res.json({ message: "Sale item updated successfully" });
  } catch (error) {
    if (connection) await connection.rollback();
    if (stockRefusal(res, error)) return;
    console.error("Error in updateSaleItem:", error);
    res.status(500).json({ error: "Database error" });
  } finally {
    if (connection) connection.release();
  }
};

exports.fecthAllCreditReportCustomers = async (req, res) => {
  const { customer_id, startDate, endDate, page = 1, limit = 15 } = req.body;

  //console.log(req.body);
  const offset = (page - 1) * limit;
    
  try {
        let dateFilter = "";
        const params = [customer_id];

        if (startDate && endDate) {
          dateFilter = " AND fs.DateofTransaction BETWEEN ? AND ? ";
          params.push(startDate, endDate);
        }

      //count
      const [countResult] = await pool.query(
      `
      SELECT COUNT(*) AS total
      FROM final_sale fs
      JOIN (
        SELECT DISTINCT sale_tracking_Id
        FROM sales
        WHERE sale_type != 'marketing'
      ) s ON fs.sale_tracking_Id = s.sale_tracking_Id
      WHERE fs.UserId = ?
        AND fs.isActive = 1
        AND ((fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses)) - fs.AmountPaid) <> 0
        ${dateFilter}
      `,
      params
    );

    const totalRecords = countResult[0].total;
    const totalPages = Math.ceil(totalRecords / limit);    
    
    //ResulTData
    const [rows] = await pool.query(
      `
    SELECT 
    fs.id, 
    fs.invoiceNumber,
    s.sale_type, 
    CASE 
        WHEN s.sale_type = 'marketing' THEN u.name 
        ELSE c.Name 
    END AS name,
    fs.sale_tracking_Id, 
    fs.TotalAmount, 
    fs.UserId, 
    fs.DateofTransaction, 
    fs.isSettled, 
    fs.AmountPaid, 
    fs.FuelExpenses, 
    fs.VehcileServiceExpenses, 
    fs.OtherExpenses,
    (fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses)) AS finalAmount,
    (fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses)) - fs.AmountPaid AS credit
FROM 
    final_sale fs
JOIN 
    (
        SELECT sale_tracking_Id, MIN(sale_type) AS sale_type
        FROM sales
        GROUP BY sale_tracking_Id
    ) s ON fs.sale_tracking_Id = s.sale_tracking_Id AND s.sale_type != 'marketing' AND fs.isActive = 1 
LEFT JOIN 
    users u ON u.user_id = fs.UserId
LEFT JOIN 
    Customers c ON c.id = fs.UserId
WHERE 
    fs.UserId = ? AND fs.isActive = 1 
    AND (
        ((fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses)) - fs.AmountPaid) > 0
        OR ((fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses)) - fs.AmountPaid) < 0
    )
        ${dateFilter}
         ORDER BY fs.DateofTransaction DESC
         LIMIT ? OFFSET ?
        `,
       [...params, Number(limit), Number(offset)]
    );
    //credit summary
    let creditDateFilter = "";
    const creditParams = [customer_id];

    if (startDate && endDate) {
      creditDateFilter = " AND fs.DateofTransaction BETWEEN ? AND ? ";
      creditParams.push(startDate, endDate);
    }
    const [creditInfo] = await pool.query(
      `
SELECT 
    fs.UserId AS UserId,
    SUM(fs.TotalAmount) AS TotalAmount,
    SUM(fs.AmountPaid) AS TotalPaid,
    SUM((fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses)) - fs.AmountPaid) AS Credit
FROM 
    final_sale fs
JOIN 
    (
        SELECT DISTINCT sale_tracking_Id
        FROM sales
        WHERE sale_type != 'marketing'
    ) s ON fs.sale_tracking_Id = s.sale_tracking_Id
WHERE 
    fs.UserId = ? AND fs.isActive = 1 
    AND (
        ((fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses)) - fs.AmountPaid) <> 0
    )
        ${creditDateFilter}
GROUP BY 
    fs.UserId
        `,
      creditParams
    );

    res.json({
      success: true,
      data: rows,
      creditInfo : creditInfo,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        totalRecords,
        totalPages
      }
    });
  } catch (error) {
    console.error("Error fetching credit report:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch credit report" });
  }
};

// Customers who still owe money, highest dues first, with the credit still unpaid on the bills of today, this
// week, this month and this year. The same bills and the same dues as the per-customer credit view below.
// `q` narrows both the cards and the list to customers whose name, place or mobile matches.
exports.fetchCreditCustomers = async (req, res) => {
  try {
    const q = String(req.body.q || "").trim().slice(0, 100);
    // extra: list the customers who paid MORE than they owe (their credit is below zero), most overpaid first,
    // so a wrongly entered payment can be found and corrected.
    const extra = req.body.extra === true;
    const sort = extra ? (req.body.sort === "due_asc" ? "DESC" : "ASC") : req.body.sort === "due_asc" ? "ASC" : "DESC";
    const OWES = extra ? "< -0.004" : "> 0.004";
    const limit = Math.min(Math.max(Number(req.body.limit) || 15, 1), 100);
    const page = Math.max(Number(req.body.page) || 1, 1);
    const offset = (page - 1) * limit;
    const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));

    // What a customer owes is every bill's credit added up, extra payments offsetting shortages, exactly as the bills
    // screen of that customer does. Only customers who owe money overall are listed.
    const CREDIT = "((fs.TotalAmount - (COALESCE(fs.FuelExpenses, 0) + COALESCE(fs.VehcileServiceExpenses, 0) + COALESCE(fs.OtherExpenses, 0))) - fs.AmountPaid)";
    const FROM = `FROM final_sale fs
      JOIN (SELECT sale_tracking_Id, MIN(sale_type) AS sale_type FROM sales GROUP BY sale_tracking_Id) s
        ON fs.sale_tracking_Id = s.sale_tracking_Id AND s.sale_type != 'marketing'
      JOIN Customers c ON c.id = fs.UserId`;
    const conds = ["fs.isActive = 1", `ABS(${CREDIT}) > 0.004`];
    const params = [];
    if (q) {
      conds.push("(c.Name LIKE ? OR c.Place LIKE ? OR c.Mobile LIKE ?)");
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    const where = conds.join(" AND ");
    const rangeConds = [...conds];
    const rangeParams = [...params];
    if (isDay(req.body.startDate) && isDay(req.body.endDate)) {
      rangeConds.push("DATE(fs.DateofTransaction) BETWEEN ? AND ?");
      rangeParams.push(req.body.startDate, req.body.endDate);
    }
    const rangeWhere = rangeConds.join(" AND ");
    const money = (v) => Math.round((Number(v) || 0) * 100) / 100;

    // Customers who owe overall; the period cards add up their bills of each period.
    const per = periodRanges(getISTDate());
    const periodSums = Object.entries({ today: per.today, week: per.week, month: per.month, year: per.year });
    const [[cards]] = await pool.query(
      `SELECT ${periodSums.map(([k]) => `COALESCE(SUM(CASE WHEN DATE(fs.DateofTransaction) BETWEEN ? AND ? THEN ${CREDIT} END), 0) AS ${k}_amount,
              COALESCE(SUM(DATE(fs.DateofTransaction) BETWEEN ? AND ?), 0) AS ${k}_bills`).join(",\n              ")}
       ${FROM}
       JOIN (SELECT fs.UserId AS owing_id ${FROM} WHERE ${where} GROUP BY fs.UserId HAVING SUM(${CREDIT}) ${OWES}) ow ON ow.owing_id = fs.UserId
       WHERE ${where}`,
      [...periodSums.flatMap(([, r]) => [r[0], r[1], r[0], r[1]]), ...params, ...params]
    );
    const period = (k) => ({ amount: money(cards[`${k}_amount`]), bills: Number(cards[`${k}_bills`]) });

    // Who owes within the chosen dates: the list, and the total outstanding.
    const OWING = `SELECT fs.UserId AS customer_id, c.Name AS name, c.Place AS place, c.Mobile AS mobile,
              COUNT(*) AS bills, SUM(${CREDIT}) AS due,
              SUM(fs.TotalAmount - (COALESCE(fs.FuelExpenses, 0) + COALESCE(fs.VehcileServiceExpenses, 0) + COALESCE(fs.OtherExpenses, 0))) AS billed,
              DATE_FORMAT(MIN(fs.DateofTransaction), '%Y-%m-%d') AS oldest, DATE_FORMAT(MAX(fs.DateofTransaction), '%Y-%m-%d') AS latest
       ${FROM} WHERE ${rangeWhere}
       GROUP BY fs.UserId, c.Name, c.Place, c.Mobile
       HAVING SUM(${CREDIT}) ${OWES}`;
    const [[all]] = await pool.query(
      `SELECT COALESCE(SUM(t.due), 0) AS outstanding, COALESCE(SUM(t.bills), 0) AS bills, COUNT(*) AS customers FROM (${OWING}) t`,
      rangeParams
    );
    const [rows] = await pool.query(`SELECT t.* FROM (${OWING}) t ORDER BY t.due ${sort}, t.name LIMIT ? OFFSET ?`, [...rangeParams, limit, offset]);

    res.json({
      success: true,
      cards: {
        outstanding: { amount: money(all.outstanding), bills: Number(all.bills), customers: Number(all.customers) },
        today: period("today"), week: period("week"), month: period("month"), year: period("year"),
      },
      customers: rows.map((r) => ({ ...r, due: money(r.due), billed: money(r.billed), bills: Number(r.bills) })),
      total: Number(all.customers), page, limit,
    });
  } catch (error) {
    console.error("Error fetching credit customers:", error);
    res.status(500).json({ success: false, message: "Failed to load the credit customers" });
  }
};

// One credit line per settled mobile-app day: the shortage in what was handed over, less what was paid afterwards from
// View Credit (kept in the settlement record) and what was waived off. What shops have not paid is part of the
// salesperson's total too, but listed shop by shop (all bills, settled or not), not on the day's line.
const appDayCreditRows = async (staffId, startDate, endDate, includeAll = false) => {
  const { officeCreditOfDay } = require("../utils/appWaive");
  const waivedDay = await require("../utils/appWaive").waivedShortByDay(pool);
  const conds = ["d.invoice_count > 0"];
  const params = [];
  if (staffId) { conds.push("d.staff_id = ?"); params.push(staffId); } // no salesperson: every one of them
  if (startDate && endDate) { conds.push("d.settle_date BETWEEN ? AND ?"); params.push(startDate, endDate); }
  const [days] = await pool.query(
    `SELECT d.settlement_id, d.staff_id, u.name AS staff_name, DATE_FORMAT(d.settle_date, '%Y-%m-%d') AS settle_date, d.details
     FROM app_day_settlements d LEFT JOIN users u ON u.user_id = d.staff_id WHERE ${conds.join(" AND ")} ORDER BY d.settlement_id DESC`,
    params
  );
  const parsed = [];
  for (const d of days) {
    let det = null;
    try { det = typeof d.details === "string" ? JSON.parse(d.details) : d.details; } catch (e) { det = null; }
    if (!det || det.undone || !det.handover) continue;
    parsed.push({ d, det });
  }
  const tracking = parsed.flatMap((x) => (x.det.invoices || []).map((i) => i.tracking_id)).filter(Boolean);
  const unpaid = {};
  if (tracking.length) {
    const [fs] = await pool.query(
      "SELECT sale_tracking_Id, TotalAmount, AmountPaid FROM final_sale WHERE sale_tracking_Id IN (?) AND isActive = 1",
      [tracking]
    );
    for (const f of fs) unpaid[f.sale_tracking_Id] = Math.max(0, Number(f.TotalAmount) - Number(f.AmountPaid));
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  const out = [];
  for (const { d, det } of parsed) {
    const h = det.handover;
    const shopUnpaid = (det.invoices || []).reduce((t, i) => t + (unpaid[i.tracking_id] || 0), 0);
    const waivedOff = waivedDay[d.settlement_id] || 0;
    const credit = officeCreditOfDay(det, waivedOff);
    if (!includeAll && Math.abs(credit) < 0.01) continue; // includeAll: View Credit's bill list shows the days with nothing owed too
    const ex = h.expenses || {};
    const finalAmount = r2(Number(h.net_payable)); // what had to be handed to the office
    const total = r2(finalAmount + Number(ex.total || 0));
    out.push({
      id: d.settlement_id, sale_type: "app_day", name: d.staff_name, sale_tracking_Id: null,
      invoiceNumber: det.invoice_no || null,
      TotalAmount: total, UserId: d.staff_id, DateofTransaction: d.settle_date, isSettled: 0,
      AmountPaid: r2(finalAmount - credit - waivedOff),
      FuelExpenses: Number(ex.fuel || 0), VehcileServiceExpenses: Number(ex.vehicle_service || 0), OtherExpenses: Number(ex.other || 0),
      finalAmount, credit,
      // shortage is the credit itself; shopUnpaid is information only (collected from the shops, not part of credit).
      shortage: credit, shopUnpaid: r2(shopUnpaid), waived_off: r2(waivedOff),
    });
  }
  return out;
};

// Every mobile-app day where the salesperson owes the office (or paid extra), read compactly (only the few figures
// needed, not the whole settlement record) so this stays quick as settlements pile up. Falls back to the full read if
// the database cannot do JSON paths.
const appDayCreditAll = async () => {
  const { officeCredit, waivedShortByDay } = require("../utils/appWaive");
  const asValue = (v) => {
    if (v === null || v === undefined) return null;
    if (typeof v === "string") { try { return JSON.parse(v); } catch (e) { return null; } }
    return v;
  };
  const sum = (list) => (Array.isArray(list) ? list : []).reduce((t, v) => t + (Number(v) || 0), 0);
  try {
    const [days] = await pool.query(
      `SELECT d.settlement_id, d.staff_id, u.name AS staff_name, DATE_FORMAT(d.settle_date, '%Y-%m-%d') AS settle_date,
              JSON_EXTRACT(d.details, '$.undone') AS undone,
              JSON_EXTRACT(d.details, '$.handover.net_payable') AS net_payable,
              JSON_EXTRACT(d.details, '$.handover.received.total') AS received,
              JSON_EXTRACT(d.details, '$.credit_payments[*].total') AS later
       FROM app_day_settlements d LEFT JOIN users u ON u.user_id = d.staff_id
       WHERE d.invoice_count > 0 AND d.details IS NOT NULL`
    );
    const waivedDay = await waivedShortByDay(pool);
    const out = [];
    for (const d of days) {
      const net = asValue(d.net_payable), received = asValue(d.received);
      if (asValue(d.undone) || net === null || received === null) continue;
      const credit = officeCredit({
        net, received, later: sum(asValue(d.later)), waived: waivedDay[d.settlement_id] || 0,
      });
      if (Math.abs(credit) < 0.01) continue;
      out.push({ staff_id: d.staff_id, name: d.staff_name, date: d.settle_date, credit, app: true, shortage: credit });
    }
    return out;
  } catch (error) {
    console.warn("appDayCreditAll: reading the compact way failed, reading full records:", error.message);
    const rows = await appDayCreditRows(null);
    return rows.map((r) => ({ staff_id: r.UserId, name: r.name, date: r.DateofTransaction, credit: r.credit, app: true, shortage: r.shortage }));
  }
};

// Every salesperson's credit, highest dues first: unpaid marketing bills, the open shortage of mobile-app days and what
// shops still owe on their app bills (the same sources as View Credit for one salesperson). Those at zero and those below zero (paid extra) are listed too; the totals and the cards of today, this week, this month and this year count only those who owe.
// `q` matches the name; the date range narrows the list and the outstanding total.
exports.fetchCreditStaff = async (req, res) => {
  try {
    const q = String(req.body.q || "").trim().toLowerCase().slice(0, 100);
    const asc = req.body.sort === "due_asc";
    const limit = Math.min(Math.max(Number(req.body.limit) || 15, 1), 100);
    const page = Math.max(Number(req.body.page) || 1, 1);
    const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
    const hasRange = isDay(req.body.startDate) && isDay(req.body.endDate);
    const money = (v) => Math.round((Number(v) || 0) * 100) / 100;

    // A day's credit can be negative (he paid more than he should have). The bills screen adds everything up, so extra
    // payments offset shortages; the overview must do the same or its totals would not match the bills screen.
    const CREDIT = "((fs.TotalAmount - (COALESCE(fs.FuelExpenses, 0) + COALESCE(fs.VehcileServiceExpenses, 0) + COALESCE(fs.OtherExpenses, 0))) - fs.AmountPaid)";
    const [marketing] = await pool.query(
      `SELECT fs.UserId AS staff_id, u.name AS name, DATE_FORMAT(fs.DateofTransaction, '%Y-%m-%d') AS date, ${CREDIT} AS credit
       FROM final_sale fs
       JOIN (SELECT sale_tracking_Id, MIN(sale_type) AS sale_type FROM sales GROUP BY sale_tracking_Id) s
         ON fs.sale_tracking_Id = s.sale_tracking_Id AND s.sale_type = 'marketing'
       JOIN users u ON u.user_id = fs.UserId
       WHERE fs.isActive = 1 AND ABS(${CREDIT}) > 0.004`
    );
    const appDays = await appDayCreditAll();
    const shopBills = await require("../utils/appDues").openCreditInvoices(pool, { settledOnly: true });
    const ids = [...new Set(shopBills.map((r) => r.staff_id))];
    const [people] = ids.length ? await pool.query("SELECT user_id, name FROM users WHERE user_id IN (?)", [ids]) : [[]];
    const nameOf = new Map(people.map((u) => [u.user_id, u.name]));
    const shopRows = shopBills.map((r) => ({ staff_id: r.staff_id, name: nameOf.get(r.staff_id), date: r.ymd, credit: r.owed, shop: true }));
    // Money taken from shops and not yet given to the office stays in the total (the shop's credit dropped when it paid).
    const held = await require("./appWaiveController").heldCash(pool, null);
    const heldIds = [...new Set(held.payments.map((p) => p.staff_id))];
    const [heldPeople] = heldIds.length ? await pool.query("SELECT user_id, name FROM users WHERE user_id IN (?)", [heldIds]) : [[]];
    const heldName = new Map(heldPeople.map((u) => [u.user_id, u.name]));
    const heldRows = held.payments.map((p) => ({ staff_id: p.staff_id, name: heldName.get(p.staff_id), date: p.paid_date, credit: p.total, held: true }));
    const matching = [...marketing, ...appDays, ...shopRows.filter((r) => r.name), ...heldRows.filter((r) => r.name)]
      .map((r) => ({ ...r, credit: Number(r.credit) }))
      .filter((r) => Math.abs(r.credit) > 0.004 && (!q || String(r.name || "").toLowerCase().includes(q)));

    const per = periodRanges(getISTDate());
    const within = (r, [from, to]) => r.date >= from && r.date <= to;
    const netOf = (rows) => {
      const m = new Map();
      for (const r of rows) m.set(r.staff_id, (m.get(r.staff_id) || 0) + r.credit);
      return m;
    };
    // Only people who owe money overall are listed (extra payments are netted against shortages).
    const owing = new Set([...netOf(matching)].filter(([, net]) => net > 0.004).map(([id]) => id));
    const items = matching.filter((r) => owing.has(r.staff_id));
    const sumFor = (range) => {
      const rows = items.filter((r) => within(r, range));
      return { amount: money(rows.reduce((t, r) => t + r.credit, 0)), bills: rows.length };
    };
    // A date range lists the credit within that range.
    const range = hasRange ? [req.body.startDate, req.body.endDate] : null;
    const inRange = range ? matching.filter((r) => within(r, range)) : matching;

    const byStaff = new Map();
    for (const r of inRange) {
      if (!byStaff.has(r.staff_id)) byStaff.set(r.staff_id, { staff_id: r.staff_id, name: r.name, bills: 0, due: 0, oldest: r.date, latest: r.date, app_days: 0, app_short: 0, shop_credit: 0, held: 0 });
      const s = byStaff.get(r.staff_id);
      s.bills += 1; s.due += r.credit;
      if (r.app) { s.app_days += 1; s.app_short += r.shortage || 0; }
      if (r.shop) s.shop_credit += r.credit;
      if (r.held) s.held += r.credit;
      if (r.date < s.oldest) s.oldest = r.date;
      if (r.date > s.latest) s.latest = r.date;
    }
    // Those with nothing open any more (cleared or waived off) are listed with zero.
    const cleared = (await require("../utils/appWaive").creditStaffIds(pool, range)).filter((id) => !byStaff.has(id));
    if (cleared.length) {
      const [users] = await pool.query("SELECT user_id, name FROM users WHERE user_id IN (?)", [cleared]);
      for (const u of users) {
        if (q && !String(u.name || "").toLowerCase().includes(q)) continue;
        byStaff.set(u.user_id, { staff_id: u.user_id, name: u.name, bills: 0, due: 0, oldest: null, latest: null, app_days: 0, app_short: 0, shop_credit: 0, held: 0 });
      }
    }
    const list = [...byStaff.values()]
      .map((s) => ({ ...s, due: money(s.due), app_short: money(s.app_short), shop_credit: money(s.shop_credit), held: money(s.held), bills: money(s.due - s.app_short - s.shop_credit - s.held) })) // bills: marketing bills (and any paid extra), the rest of "Short to the office" on the person's page
      .sort((a, b) => (asc ? a.due - b.due : b.due - a.due) || String(a.name).localeCompare(String(b.name)));

    const owingList = list.filter((s) => s.due > 0.004);
    res.json({
      success: true,
      cards: {
        outstanding: { amount: money(owingList.reduce((t, s) => t + s.due, 0)), bills: owingList.reduce((t, s) => t + s.bills, 0), staff: owingList.length },
        today: sumFor(per.today), week: sumFor(per.week), month: sumFor(per.month), year: sumFor(per.year),
      },
      staff: list.slice((page - 1) * limit, page * limit),
      total: list.length, page, limit,
    });
  } catch (error) {
    console.error("Error fetching credit staff:", error);
    res.status(500).json({ success: false, message: "Failed to load the credit staff" });
  }
};

// One row per settled mobile-app day in the period where what the salesperson handed over was less than what he should
// have (collected on the phone, less expenses). The row carries only that shortage minus later payments.
const appDayShortageRows = async (fromDate, toDate) => {
  const [days] = await pool.query(
    `SELECT d.settlement_id, d.staff_id, u.name AS staff_name, DATE_FORMAT(d.settle_date, '%Y-%m-%d') AS settle_date, d.details
     FROM app_day_settlements d LEFT JOIN users u ON u.user_id = d.staff_id
     WHERE d.invoice_count > 0 AND d.settle_date BETWEEN ? AND ?
     ORDER BY d.settlement_id DESC`,
    [fromDate, toDate]
  );
  const r2 = (n) => Math.round(n * 100) / 100;
  const out = [];
  const waivedDay = await require("../utils/appWaive").waivedShortByDay(pool);
  for (const d of days) {
    let det = null;
    try { det = typeof d.details === "string" ? JSON.parse(d.details) : d.details; } catch (e) { det = null; }
    if (!det || det.undone || !det.handover || !det.handover.received) continue;
    const shouldPay = Number(det.handover.net_payable) || 0;
    const received = Number(det.handover.received.total) || 0;
    const later = (det.credit_payments || []).reduce((t, p) => t + Number(p.total || 0), 0) + (waivedDay[d.settlement_id] || 0);
    const credit = r2(shouldPay - received - later);
    if (credit < 0.01) continue;
    out.push({
      id: `appday-${d.settlement_id}`, sale_type: "app_day", name: d.staff_name, sale_tracking_Id: null,
      invoiceNumber: det.invoice_no || null,
      TotalAmount: r2(shouldPay), UserId: d.staff_id, DateofTransaction: d.settle_date, isSettled: 0,
      AmountPaid: r2(received + later),
      FuelExpenses: 0, VehcileServiceExpenses: 0, OtherExpenses: 0,
      credit,
    });
  }
  return out;
};

// Takes a payment from a salesman against the shortage of one mobile-app day (View Credit). Not a sale: the books
// already counted what the phone collected, so this only reduces what he owes.
exports.payAppDayCredit = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { settlement_id, marketing_staff_id, payment = {} } = req.body;
    const cash = Number(payment.cash) || 0, upi = Number(payment.gpay) || Number(payment.upi) || 0, card = Number(payment.card) || 0;
    if (cash < 0 || upi < 0 || card < 0 || cash + upi + card <= 0) return res.status(400).json({ message: "Enter the amount received" });
    await conn.beginTransaction();
    const [[row]] = await conn.query("SELECT staff_id, details FROM app_day_settlements WHERE settlement_id = ? FOR UPDATE", [Number(settlement_id)]);
    if (!row) { await conn.rollback(); return res.status(404).json({ message: "Settlement not found" }); }
    if (marketing_staff_id && Number(marketing_staff_id) !== Number(row.staff_id)) { await conn.rollback(); return res.status(400).json({ message: "This settlement belongs to another salesperson" }); }
    const det = typeof row.details === "string" ? JSON.parse(row.details) : row.details;
    if (det.undone) { await conn.rollback(); return res.status(400).json({ message: "This settlement was undone" }); }
    det.credit_payments = det.credit_payments || [];
    det.credit_payments.push({
      cash, upi, card, total: Math.round((cash + upi + card) * 100) / 100,
      at: new Date().toISOString(), by: req.body.userId || null,
    });
    await conn.query("UPDATE app_day_settlements SET details = ? WHERE settlement_id = ?", [JSON.stringify(det), Number(settlement_id)]);
    await conn.commit();
    res.json({ message: "Payment recorded" });
  } catch (error) {
    await conn.rollback();
    console.error("payAppDayCredit error:", error);
    res.status(500).json({ message: "Could not record the payment" });
  } finally {
    conn.release();
  }
};

exports.fecthAllCreditReportUser = async (req, res) => {
  const { marketing_staff_id, startDate, endDate, page = 1, limit = 15 } = req.body;

  const offset = (page - 1) * limit;
  try {
    let dateFilter = "";
    const params = [marketing_staff_id];
    if (startDate && endDate) {
      dateFilter = " AND fs.DateofTransaction BETWEEN ? AND ? ";
      params.push(startDate, endDate);
    }

    //count 
    
    /* ---------- TOTAL COUNT ---------- */
    const [countResult] = await pool.query(
      `
SELECT COUNT(*) AS total
FROM final_sale fs
JOIN (
    SELECT DISTINCT sale_tracking_Id
    FROM sales
    WHERE sale_type = 'marketing'
) s ON fs.sale_tracking_Id = s.sale_tracking_Id
WHERE fs.UserId = ?
  AND fs.isActive = 1
  AND (
      ((fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses)) - fs.AmountPaid) <> 0
  )
${dateFilter}
`,
      params
    );

    const totalRecords = countResult[0].total;
    
    //resultSet
    const [rows] = await pool.query(
      `
    SELECT 
    fs.id, 
    fs.invoiceNumber,
    s.sale_type, 
    CASE 
        WHEN s.sale_type = 'marketing' THEN u.name 
        ELSE c.Name 
    END AS name,
    fs.sale_tracking_Id, 
    fs.TotalAmount, 
    fs.UserId, 
    fs.DateofTransaction, 
    fs.isSettled, 
    fs.AmountPaid, 
    fs.FuelExpenses, 
    fs.VehcileServiceExpenses, 
    fs.OtherExpenses,
    (fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses)) AS finalAmount,
    (fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses)) - fs.AmountPaid AS credit
FROM 
    final_sale fs
JOIN 
    (
        SELECT sale_tracking_Id, MIN(sale_type) AS sale_type
        FROM sales
        GROUP BY sale_tracking_Id
    ) s ON fs.sale_tracking_Id = s.sale_tracking_Id AND s.sale_type = 'marketing'
LEFT JOIN 
    users u ON u.user_id = fs.UserId
LEFT JOIN 
    Customers c ON c.id = fs.UserId
WHERE 
    fs.UserId = ? AND fs.isActive = 1 
        ${dateFilter}
        ORDER BY fs.DateofTransaction DESC
        `,
      params
    );
    //crditINfo
    const creditParams = [marketing_staff_id];
    let creditDateFilter = "";

    if (startDate && endDate) {
      creditDateFilter = " AND fs.DateofTransaction BETWEEN ? AND ? ";
      creditParams.push(startDate, endDate);
    }
    const [creditInfo] = await pool.query(
      `
SELECT 
    fs.UserId AS UserId,
    SUM(fs.TotalAmount) AS TotalAmount,
    SUM(fs.AmountPaid) AS TotalPaid,
    SUM((fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses)) - fs.AmountPaid) AS Credit
FROM 
    final_sale fs
JOIN 
    (
        SELECT DISTINCT sale_tracking_Id
        FROM sales
        WHERE sale_type = 'marketing'
    ) s ON fs.sale_tracking_Id = s.sale_tracking_Id
WHERE 
    fs.UserId = ? AND fs.isActive = 1 
    AND (
        ((fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses)) - fs.AmountPaid) <> 0
    )
    ${creditDateFilter}
GROUP BY 
    fs.UserId
        `,
      creditParams
    );

 // Mobile-app days: what the salesman still has to hand over after each settlement (short), less what he paid later.
    const appRowsAll = await appDayCreditRows(marketing_staff_id, startDate, endDate, true); // every settled day, also those with nothing owed
    const appRows = appRowsAll.filter((r) => Math.abs(r.credit) >= 0.01); // the totals count only days with credit
    // Waive-offs are not payments: the bill's paid figure leaves them out and shows them on their own.
    const trackings = rows.map((r) => r.sale_tracking_Id).filter(Boolean);
    const waivedBy = {};
    if (trackings.length) {
      try {
        const [wr] = await pool.query(
          "SELECT tracking, SUM(amount) AS amt FROM app_waive_offs WHERE kind IN ('marketing_credit','stock_charged') AND reversed = 0 AND tracking IN (?) GROUP BY tracking",
          [trackings]
        );
        for (const w of wr) waivedBy[w.tracking] = Number(w.amt);
      } catch (e) { /* no waive-offs yet */ }
    }
    for (const r of rows) {
      const w = waivedBy[r.sale_tracking_Id] || 0;
      r.waived_off = w;
      if (w) r.AmountPaid = Number(r.AmountPaid) - w;
    }
    const creditRows = rows.filter((r) => Math.abs(Number(r.credit)) > 0.004); // bills with nothing owed are listed but do not change the totals
    const all = [...creditRows, ...appRows];
    // Empty marketing entries (nothing billed, nothing paid) are left out of the list; days and bills with a figure stay, owed or not.
    const listed = [...rows.filter((r) => Math.abs(Number(r.TotalAmount)) > 0.004 || Math.abs(Number(r.AmountPaid)) > 0.004 || Math.abs(Number(r.credit)) > 0.004), ...appRowsAll].sort((x, y) => new Date(y.DateofTransaction) - new Date(x.DateofTransaction));
    const pageRows = listed.slice(offset, offset + Number(limit));
    const info = creditInfo[0]
      ? { ...creditInfo[0] }
      : { UserId: marketing_staff_id, TotalAmount: 0, TotalPaid: 0, Credit: 0 };
    info.TotalPaid = Number(info.TotalPaid || 0) - creditRows.reduce((t, r) => t + (r.waived_off || 0), 0);
    for (const r of appRows) {
      info.TotalAmount = Number(info.TotalAmount || 0) + r.TotalAmount;
      info.TotalPaid = Number(info.TotalPaid || 0) + r.AmountPaid;
      info.Credit = Number(info.Credit || 0) + r.credit;
    }
    // Credit = what is unpaid on some days and bills, less what was paid extra on others (same rows as the list).
    info.Unpaid = all.reduce((t, r) => t + Math.max(0, Number(r.credit) || 0), 0);
    info.PaidExtra = all.reduce((t, r) => t + Math.max(0, -(Number(r.credit) || 0)), 0);
    for (const k of ["TotalAmount", "TotalPaid", "Credit", "Unpaid", "PaidExtra"]) {
      const v = Math.round(Number(info[k] || 0) * 100) / 100;
      info[k] = v === 0 ? 0 : v; // never "-0.00"
    }
    // The money of the shops they billed is theirs to collect and hand over: it is added to the total, shop by shop.
    // A date filter goes by bill date.
    const inRange = (day) => !(startDate && endDate) || (day >= startDate && day <= endDate);
    const shop = await require("./appWaiveController").shopCredit(pool, Number(marketing_staff_id), inRange);
    info.Shops = shop.shops.map(({ staff_id, ...s }) => s);
    info.ShopCredit = shop.total;
    // Taken from shops, not yet given to the office: the total does not drop when the shop pays the salesperson.
    info.HeldCash = (await require("./appWaiveController").heldCash(pool, Number(marketing_staff_id), inRange)).total;
    info.TotalCredit = Math.round((info.Credit + info.ShopCredit + info.HeldCash) * 100) / 100 || 0;
    // Everything waived off for the period, also on days and bills that are cleared and no longer listed.
    info.TotalWaived = 0;
    try {
      const range = startDate && endDate ? [startDate, endDate] : null;
      const [[w]] = await pool.query(
        `SELECT COALESCE(SUM(w.amount), 0) AS amt FROM app_waive_offs w
         LEFT JOIN app_day_settlements d ON d.settlement_id = w.settlement_id
         LEFT JOIN final_sale f ON w.settlement_id IS NULL AND f.sale_tracking_Id = w.tracking COLLATE utf8mb4_general_ci AND f.isActive = 1
         LEFT JOIN app_invoices i ON i.app_invoice_id = w.invoice_id
         WHERE w.staff_id = ? AND w.reversed = 0
           ${range ? "AND COALESCE(d.settle_date, i.invoice_date, f.DateofTransaction) BETWEEN ? AND ?" : ""}`,
        [marketing_staff_id, ...(range || [])]
      );
      info.TotalWaived = Number(w.amt);
    } catch (e) { console.warn("view credit waived figure:", e.message); }
    // The summary is shown even when nothing is owed any more, so a cleared credit reads as zero.
    const creditInfoAll = [info];
    const totalRecordsAll = listed.length;

    res.json({
      success: true,
      data: pageRows,
      creditInfo: creditInfoAll,
      pagination: {
        totalRecords: totalRecordsAll,
        totalPages: Math.ceil(totalRecordsAll / limit),
        currentPage: page,
        limit
      }
    });
  } catch (error) {
    console.error("Error fetching credit report:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch credit report" });
  }
};

exports.fecthAllCreditReport = async (req, res) => {
  try {
    const { fromDate, toDate } = req.body.params || {};

    if (!fromDate) {
      return res
        .status(400)
        .json({ success: false, message: "fromDate is required." });
    }

    const dateToUse = toDate || fromDate;
    const [rows] = await pool.query(
      `
            SELECT 
    fs.id, 
    s.sale_type, 
    CASE 
        WHEN s.sale_type = 'marketing' THEN u.name 
        ELSE c.Name 
    END AS name,
    fs.sale_tracking_Id,
    fs.invoiceNumber, 
    fs.TotalAmount, 
    fs.UserId, 
    fs.DateofTransaction, 
    fs.isSettled, 
    fs.AmountPaid, 
    fs.FuelExpenses, 
    fs.VehcileServiceExpenses, 
    fs.OtherExpenses,
    (fs.TotalAmount - fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses) - fs.AmountPaid AS credit
FROM 
    final_sale fs
JOIN 
    (
        SELECT sale_tracking_Id, MIN(sale_type) AS sale_type
        FROM sales
        GROUP BY sale_tracking_Id
    ) s ON fs.sale_tracking_Id = s.sale_tracking_Id
LEFT JOIN 
    users u ON u.user_id = fs.UserId AND s.sale_type = 'marketing'
LEFT JOIN 
    Customers c ON c.id = fs.UserId AND s.sale_type != 'marketing'
WHERE 
    fs.DateofTransaction BETWEEN ? AND ? AND fs.isSettled=0 AND fs.isActive = 1 

        `,
      [fromDate, dateToUse]
    );

    // Mobile-app days where the salesperson handed over less than he should have: that shortage is his credit to the
    // office. Only the shortage is listed here (the shops' unpaid bills of the day are already in the rows above as
    // the shops' own credit), less whatever he paid afterwards in View Credit.
    const shortages = await appDayShortageRows(fromDate, dateToUse);
    const all = [...rows, ...shortages].sort((x, y) => new Date(y.DateofTransaction) - new Date(x.DateofTransaction));

    res.json({ success: true, data: all });
  } catch (error) {
    console.error("Error fetching credit report:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch credit report" });
  }
};

exports.fecthAllCustomers = async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT `id`, `Name`, `Place`, `Mobile`, `EmailId` FROM `Customers` WHERE `isActive` = 1"
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    console.error("Error fetching customers:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch customers" });
  }
};

exports.fecthLatestPrices = async (req, res) => {
  try {
    const [rows] = await pool.query(`
            SELECT 
                price_id, 
                product_id, 
                purchase_price, 
                commision_rate, 
                marketing_selling_price, 
                direct_selling_price, 
                whole_sale_price, 
                effective_date, 
                 cgst_percentage, 
                 sgst_percentage,
                  igst_percentage,
                 cess_percentage

                isActive 
            FROM product_prices 
            WHERE isActive = 1
        `);
    res.json({ success: true, data: rows });
  } catch (error) {
    console.error("Error fetching product prices:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch product prices" });
  }
};

exports.addDirectSales = async (req, res) => {
  let connection;
  try {
    const { agency_id, employee_id, customer, products, totalAmount, saleType,payment_breakdown = {}, } =
      req.body;

    if (!agency_id || !Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ message: "Missing or invalid input" });
    }

    if (!customer || typeof customer !== "object") {
      return res.status(400).json({ message: "Customer details are required" });
    }

    const { cash = 0, card = 0, upi = 0 } = payment_breakdown;


    const { id, name, place, mobile, email, date, amount_paying_now, gst_number } = customer;
    if (date && isTooOld(date)) {
      return res.status(400).json({ message: `Sale date cannot be more than ${MAX_BACKDATE_DAYS} days in the past.` });
    }
    const sale_type = req.body.saleType;
    const current_date = new Date();
    const added_date = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Kolkata",  // GMT+5:30
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(current_date);

    // Convert amount_paying_now to number and handle empty/undefined cases
    const amountPayingNow = parseFloat(amount_paying_now || 0);

    const isSettledItem =
      parseFloat(amount_paying_now) >= parseFloat(totalAmount) ? 1 : 0;

    connection = await pool.getConnection();
    await connection.beginTransaction();

    // // 1. Insert or fetch customer
    // const [existingCustomer] = await connection.execute(
    //   `SELECT id FROM Customers WHERE Mobile = ?`,
    //   [mobile]
    // );
    // if (!customer?.invoiceNumber) {
    //   throw new Error("Invoice number missing");
    // }

    // Lock the counter row
    const [counterRows] = await connection.execute(
          "SELECT * FROM invoive_number_counter WHERE isActive = 1 FOR UPDATE"
        );

        if (!counterRows.length) {
          await connection.rollback();
          throw new Error("Invoice counter row missing");
        }

        const counter = counterRows[0];

        let invoiceNumber = "";
        let newCounter;

        const isGstBilling = !!customer?.gst_number;

        if (isGstBilling) {
          newCounter = (counter.GST_counter || 0) + 1;
          const formatted = String(newCounter).padStart(5, "0");

          invoiceNumber = `${counter.GST_prefix}${formatted}${counter.GST_suffix}`;

          await connection.execute(
            `UPDATE invoive_number_counter 
            SET GST_counter = ?, modified = ? 
            WHERE isActive = 1`,
            [newCounter, getISTTimestamp()]
          );
        } else {
          newCounter = (counter.NGST_counter || 0) + 1;
          const formatted = String(newCounter).padStart(5, "0");

          invoiceNumber = `${counter.NGST_prefix}${formatted}${counter.NGST_suffix}`;

          await connection.execute(
            `UPDATE invoive_number_counter 
            SET NGST_counter = ?, modified = ? 
            WHERE isActive = 1`,
            [newCounter, getISTTimestamp()]
          );
        }

    
    const [rows] = await connection.execute(
      "SELECT 1 FROM final_sale WHERE invoiceNumber = ? LIMIT 1",
      [invoiceNumber]
    );

    if (rows.length) {
      await connection.rollback();
      return res.status(400).json({ message: "Invoice number already exists" });
    }
    const gstValue = customer?.gst_number != null ? customer.gst_number : null;
    let customer_id;
    if(id){
      customer_id = id;
      const [customerUpdate] = await connection.execute(
        "UPDATE `Customers` SET `GstNumber`= ?  WHERE `id` = ?",
        [gstValue, customer_id]
      );  
    } else {
      const [customerResult] = await connection.execute(
        `INSERT INTO Customers (Name, Place, Mobile, EmailId, GstNumber, WalletAmount, addedBy, isActive)
                 VALUES (?, ?, ?, ?, ?, 0, ?, 1)`,
        [name, place, mobile, email, gstValue, employee_id]
      );
      customer_id = customerResult.insertId;
      await logUserActivity({
        req,
        user_id :employee_id,
        action: `Customer with name ${name} is added`,
        reference_type: "customer",
        reference_id: customer_id,
      });
    }
    const sale_tracking_id = generateUniqueSaleTrackingId();
    //const isGstBilling = !!customer?.gst_number;

     const [insertResult]  = await connection.execute(
      `INSERT INTO final_sale ( sale_tracking_Id, invoiceNumber, TotalAmount, UserId, DateofTransaction, addedDate, isSettled, AmountPaid, isGstBilling, created, addedBy, isActive)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        sale_tracking_id,
        invoiceNumber,
        totalAmount,
        customer_id,
        date,
        added_date,
        isSettledItem,
        amountPayingNow,
        isGstBilling,
        getISTTimestamp(),
        employee_id
      ]
    );

    // Counter was already fetched and locked earlier in the transaction
    // Update the counter based on billing type
    if (isGstBilling) {
      // GST Billing → increment GST_counter
      const newGstCounter = (counter.GST_counter || 0) + 1;

      await connection.execute(
        `UPDATE invoive_number_counter 
        SET GST_counter = ?, modified = ?
        WHERE isActive = 1`,
        [newGstCounter, getISTTimestamp()]
      );

    } else {
      // Non-GST Billing → increment NGST_counter
      const newNgstCounter = (counter.NGST_counter || 0) + 1;

      await connection.execute(
        `UPDATE invoive_number_counter
        SET NGST_counter = ?, modified = ?
        WHERE isActive = 1`,
        [newNgstCounter, getISTTimestamp()]
      );
    }
  //  commented on removing dynamic invoice number 
  //   const insertedId = insertResult.insertId;

  // // 2. UPDATE invoiceNumber
  //   const [updateResult] = await connection.execute(
  //     `UPDATE final_sale
  //     SET invoiceNumber = CONCAT(
  //         'SK',
  //         DATE_FORMAT(DateofTransaction, '%Y%m'),
  //         LPAD(id, 5, '0')
  //     )
  //     WHERE id = ?`,
  //     [insertedId]
  //   );

  //   if (updateResult.affectedRows === 0) {
  //   throw new Error("Invoice number update failed for ID " + insertedId);
  // }

  // const [finalSaleRecord] = await connection.execute(
  //     `SELECT invoiceNumber FROM final_sale WHERE sale_tracking_Id = ?`,
  //     [sale_tracking_id]
  //   );

     if (parseFloat(amountPayingNow) > 0) {
      await connection.execute(
        `INSERT INTO sales_credit_history (UPI, Cash, Card, sale_tracking_Id, amount, creditedDate, isActive)
                 VALUES (?,?,?,?, ?, now(), ?)`,
        [upi, cash, card, sale_tracking_id, amountPayingNow, 1]
      );
    }

    console.log("sales_credit_history Completed  !!! ");

    // await connection.execute(
    //   `INSERT INTO sales_credit_history (sale_tracking_Id, amount, creditedDate,isActive)
    //          VALUES (?, ?, ?, ?)`,
    //   [sale_tracking_id, amountPayingNow, date, 1]
    // );

    for (const item of products) {
      const { product_id, quantity,damaged_quantity,selling_price,isPriceChanged, price_id = null } = item;

      const [priceRows] = await connection.execute(
        `SELECT price_id, direct_selling_price, whole_sale_price
                 FROM product_prices
                 WHERE product_id = ? AND isActive = 1 AND effective_date <= ?
                 ORDER BY effective_date DESC LIMIT 1`,
        [product_id, date]
      );

      if (priceRows.length === 0) {
        console.warn(`No price found for product_id ${product_id}`);
        continue;
      }

      var marketing_selling_price = 0;

      //console.log(priceRows[0]);

      if (sale_type == "direct") {
        marketing_selling_price = priceRows[0].direct_selling_price;
      } else {
        marketing_selling_price = priceRows[0].whole_sale_price;
      }

      // 3. Calculate total amount
      //const amount__ = quantity * marketing_selling_price;
       const amount__ = (quantity * selling_price) - (damaged_quantity* selling_price);

      console.log(amount__);

      const price_id_ = priceRows[0].price_id;

      // Insert into `sales`
      const [salesResult] = await connection.execute(
        `INSERT INTO sales (
                    sale_type, marketing_staff_id, product_id, price_id, quantity_sold, amount_received, 
                    is_credit, sale_tracking_Id, sale_date, damaged_count, is_settled, loss_count,is_price_changed, isActive
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,?)`,
        [
          sale_type,
          employee_id,
          product_id,
          price_id_,
          quantity,
          amount__, // amount_received
          0, // is_credit
          sale_tracking_id, // sale_tracking_Id
          date,
          damaged_quantity, // damaged_count
          isSettledItem, // is_settled
          0, // loss_count
          isPriceChanged, // selling price edited or not
          1, // isActive
        ]
      );

      const sale_id = salesResult.insertId;

      console.log(sale_id);

      // Update stock: a sale cannot take more than the system has (damaged pieces come back, so only the rest leaves)
      // A sale dated before a stock reset was already out of the store when it was counted.
      const counted = isBeforeReset(await getStockReset(connection), date, null);
      if (!counted) {
        await assertFreeStock(connection, [{ product_id, quantity: Number(quantity) }]);
        await connection.execute(
          `UPDATE stock SET quantity = quantity + ? - ?, Damage_Qty= Damage_Qty + ? WHERE  product_id = ?`,
          [damaged_quantity, quantity, damaged_quantity, product_id]
        );
      }


      const [stockIdResult] = await connection.execute(
        "SELECT `stock_id` FROM `stock` WHERE `product_id` = ? AND `isActive` = 1",
        [product_id]
      );

      if (!counted && stockIdResult.length > 0) {
        const stock_Id = stockIdResult[0].stock_id;
        //const addedDate = new Date();
        const addedBy = req.user ? req.user.id : 0;
        const creditOrDebit = "debit";
        const referenceInvoiceOrSale = sale_tracking_id;

        await connection.execute(
          "INSERT INTO `stock_History`(`stock_Id`, `Qty`, `stock_type`, `AddedDate`, `AddedBy`, `CreditOrDebit`, `ReferenceInvoiceOrSale`) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [
            stock_Id,
            -quantity,
            "sale",
            added_date,
            addedBy,
            creditOrDebit,
            referenceInvoiceOrSale,
          ]
        );
      } else {
        console.warn(
          `No active stock found for product_id: ${product_id} and price_id: ${price_id_} to record in stock history.`
        );
      }
    }
    await logUserActivity({
        req,
        user_id :employee_id,
        action: `Sale created for the customer ${name}`,
        reference_type: "sale",
        reference_id: sale_tracking_id,
      });
    await connection.commit();
    //connection.release();

    res
      .status(201)
      //commented on removing dynamic invoice number
      //.json({ message: "Direct sales recorded with customer info",finalSaleRecord:finalSaleRecord });
      .json({ message: "Direct sales recorded with customer info"});
  } catch (err) {
      if (err.code === "ER_DUP_ENTRY") {
        await connection.rollback();
      return res.status(400).json({
        message: "Invoice number already exists. Please refresh and try again."
      });
    }
    await connection.rollback();
    //connection.release();
    if (stockRefusal(res, err)) return;
    console.error("Error processing direct sale:", err);
    res.status(500).json({ message: "Internal server error" });
  } finally {
    if (connection) connection.release();
  }
};

exports.getSaleDetails = async (req, res) => {
  try {
    const { sale_tracking_id } = req.params;
    if (!sale_tracking_id) {
      return res.status(400).json({ error: "Sale Tracking ID is required." });
    }

    const [salesDetails] = await pool.query(
      `
            SELECT
                s.sale_id,
                s.sale_type,
                u.name AS marketing_staff_name,
                p.product_name,
                p.product_id,
                pp.marketing_selling_price AS product_price,
                s.quantity_sold,
                s.amount_received,
                s.is_credit,
                s.sale_tracking_Id,
                s.sale_date,
                s.damaged_count,
                s.is_settled AS item_settled,
                s.loss_count,
                sch.amount AS credit_amount,
                sch.creditedDate AS credit_date
            FROM
                sales s
            JOIN
                users u ON s.marketing_staff_id = u.user_id
            JOIN
                products p ON s.product_id = p.product_id
            JOIN
                product_prices pp ON s.price_id = pp.price_id
            LEFT JOIN
                sales_credit_history sch ON s.sale_tracking_Id = sch.sale_tracking_Id AND sch.isActive = 1
            WHERE
                s.sale_tracking_Id = ?
            `,
      [sale_tracking_id]
    );

    if (salesDetails.length === 0) {
      return res.status(404).json({ message: "Sale details not found." });
    }

    res.json(salesDetails);
  } catch (error) {
    console.error("Error fetching sale details:", error);
    res.status(500).json({ error: "Database error" });
  }
};

// Fetch allocated quantity and price for product sale calculation
exports.getProductSaleMeta = async (req, res) => {
  try {
    const { product_id, marketing_staff_id, sale_date } = req.body;

    if (!product_id || !marketing_staff_id || !sale_date) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    // 1. Fetch allocated quantity
    const [allocationRows] = await pool.query(
      `SELECT allocated_quantity 
             FROM daily_stock_allocation 
             WHERE product_id = ? AND marketing_staff_id = ? AND date = ? AND isActive = 1`,
      [product_id, marketing_staff_id, sale_date]
    );

    if (allocationRows.length === 0) {
      return res.status(404).json({ error: "No allocation found" });
    }

    const allocated_quantity = allocationRows[0].allocated_quantity;

    // 2. Fetch latest active marketing_selling_price
    const [priceRows] = await pool.query(
      `SELECT marketing_selling_price 
             FROM product_prices 
             WHERE product_id = ? AND isActive = 1 AND effective_date <= ?
             ORDER BY effective_date DESC LIMIT 1`,
      [product_id, sale_date]
    );

    if (priceRows.length === 0) {
      return res.status(404).json({ error: "No price data found" });
    }

    const marketing_selling_price = priceRows[0].marketing_selling_price;

    // 3. Calculate total amount
    const amount = allocated_quantity * marketing_selling_price;

    console.log("Allocated Qty:", allocated_quantity);
    console.log("Selling Price:", marketing_selling_price);
    console.log("Amount:", amount);

    res.json({
      allocated_quantity,
      marketing_selling_price,
      amount,
    });
  } catch (error) {
    console.error("Error in getProductSaleMeta:", error);
    res.status(500).json({ error: "Database error" });
  }
};

//view all
exports.getAllSales = async (req, res) => {
  try {
    const [sales] = await pool.query(
      "SELECT sale_id, sale_type, marketing_staff_id, product_id, price_id, quantity_sold, amount_received, is_credit, sale_date, damaged_count, is_settled, loss_count FROM sales WHERE isActive = 1"
    );
    res.json(sales);
  } catch (error) {
    console.error(error);

    res.status(500).json({ error: "Database error" });
  }
};

// Convert daily stock allocation to sales
// const { v4: uuidv4 } = require('uuid');
// Add Sales
exports.addSalesFromDailyAllocation = async (req, res) => {
  let connection;
  try {
    const {
      sale_type = "marketing",
      marketing_staff_id,
      sale_date = new Date(),
      products = [],
      amount_paid = 0,
      expenses = {}, // Destructure expenses
      payment_breakdown = {}, // Destructure payment breakdown
      user_id = ""
    } = req.body;

    //console.log(req.body);

    // You can now access these like:
    const { fuel = 0, vehicle_service = 0, other = 0 } = expenses;
    const { cash = 0, card = 0, upi = 0 } = payment_breakdown;

    // GET CONNECTION
    connection = await pool.getConnection();
    await connection.beginTransaction();

    if (
      !marketing_staff_id ||
      !Array.isArray(products) ||
      products.length === 0
    ) {
      await connection.rollback();
      return res.status(400).json({ error: "Required fields are missing" });
    }

    const [stockAllocations] = await connection.execute(
      `SELECT daily_stock_id, product_id, allocated_quantity
             FROM daily_stock_allocation
             WHERE marketing_staff_id = ? AND converted_to_sales = 0 AND isActive = 1  FOR UPDATE`,
      [marketing_staff_id]
    );

    const allocationMap = {};
    for (const stock of stockAllocations) {
      allocationMap[stock.product_id] = stock;
    }

    const salesResults = [];

    const sale_tracking_id = generateUniqueSaleTrackingId();
    let totalAmountReceivedForSale = 0;
    const totalDeductions1 =
      parseFloat(fuel) + parseFloat(other) + parseFloat(vehicle_service);
    console.log("Products - 0");
    console.log(products[0].amount_received);

    const isSettledItem1 =
      amount_paid >= products[0].amount_received - totalDeductions1 ? 1 : 0;


    console.log({
      fuel,
      vehicle_service,
      other,
      sale_tracking_id,
      totalAmount: 0,
      marketing_staff_id,
      sale_date,
      isSettledItem1,
      amount_paid,
    });

      const current_date = new Date();
      const addedDate = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",  // GMT+5:30
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(current_date);

      const [counterRows] = await connection.execute(
        `SELECT NGST_prefix, NGST_counter, NGST_suffix
        FROM invoive_number_counter
        WHERE isActive = 1 FOR UPDATE`
      );

      if (counterRows.length === 0) {
        throw new Error("Invoice counter not initialized");
      }

      const counterData = counterRows[0];

      const newCounter = counterData.NGST_counter + 1;

      const invoiceNumber = `${counterData.NGST_prefix}${String(newCounter).padStart(5, '0')}${counterData.NGST_suffix}`;

      await connection.execute(
        `UPDATE invoive_number_counter 
        SET NGST_counter = ?, modified = ?
        WHERE isActive = 1`,
        [newCounter, getISTTimestamp()]
      );

    const [insertResult] = await connection.execute(
      `INSERT INTO final_sale ( FuelExpenses, VehcileServiceExpenses, OtherExpenses, sale_tracking_Id, TotalAmount, UserId, DateofTransaction, addedDate, 
             isSettled, AmountPaid, created, addedBy, invoiceNumber)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        fuel,
        vehicle_service,
        other,
        sale_tracking_id,
        0,
        marketing_staff_id,
        sale_date,
        addedDate,
        isSettledItem1,
        amount_paid,
        getISTTimestamp(),
        user_id,
        invoiceNumber
      ]
    );

    console.log("Final Sale Completed !!! ");

    if (parseFloat(amount_paid) > 0) {
      await connection.execute(
        `INSERT INTO sales_credit_history (UPI, Cash, Card, sale_tracking_Id, amount, creditedDate, isActive)
                 VALUES (?,?,?,?, ?, now(), ?)`,
        [upi, cash, card, sale_tracking_id, amount_paid, 1]
      );
    }

    console.log("sales_credit_history Completed  !!! ");

    for (const item of products) {
      console.log("Product loop  !!! ");
      console.log(item);

      const {
        product_id,
        dsa_id,
        quantity_sold = 0,
        amount_received = 0,
        damaged_count = 0,
        loss_count = 0,
      } = item;

      totalAmountReceivedForSale += parseFloat(amount_received);

      console.log("total AmountReceived For Sale" + totalAmountReceivedForSale);

      if (!allocationMap[product_id]) {
        console.log("No Product");
        console.warn(`No active allocation found for product_id ${product_id}`);
        continue;
      }

      console.log("quantity_sold" + quantity_sold);
      console.log(
        "quantity Allocated " + allocationMap[product_id].allocated_quantity
      );

      // if (quantity_sold > allocationMap[product_id].allocated_quantity) {
      //     console.log("quantity allocated     error " )

      //     return res.status(400).json({
      //         error: `Sold quantity (${quantity_sold}) exceeds allocated quantity (${allocationMap[product_id].allocated_quantity}) for product ID ${product_id}`
      //     });
      // }


      const [priceRows] = await connection.execute(
        `SELECT price_id
                 FROM product_prices
                 WHERE product_id = ? AND isActive = 1 AND effective_date <= ?
                 ORDER BY effective_date DESC LIMIT 1`,
        [product_id, sale_date]
      );

      //console.log("product_prices fetch slect");

      if (priceRows.length === 0) {
        console.warn(`No price found for product_id ${product_id}`);
        continue;
      }

      const price_id = priceRows[0].price_id;

      // const totalDeductions = parseFloat(fuel) + parseFloat(other) + parseFloat(vehicle_service);

      // console.log("Deductions"+totalDeductions)
      // console.log("amount Received" + amount_received)
      // console.log("amount Total" + amount_paid)
      // const isSettledItem = amount_paid >= (amount_received - totalDeductions) ? 1 : 0;

      // console.log("Is Settled? " + isSettledItem);

      //const isSettledItem = parseFloat(amount_paid) >= parseFloat(amount_received) - (fuel+other+vehicle_service) ? 1 : 0;
      const isCredit =
        parseFloat(amount_paid) < parseFloat(amount_received) ? 1 : 0;

      //console.log("Enter Into Sales !!! ");
      const [insertResult] = await connection.execute(
        `INSERT INTO sales
                 (sale_type, marketing_staff_id, product_id, price_id, quantity_sold, amount_received, is_credit, sale_date, damaged_count, is_settled, loss_count, sale_tracking_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sale_type,
          marketing_staff_id,
          product_id,
          price_id,
          quantity_sold,
          amount_received,
          isCredit,
          sale_date,
          damaged_count,
          0,
          loss_count,
          sale_tracking_id,
        ]
      );

      const newSaleId = insertResult.insertId;
      console.log("New sale created with ID:", newSaleId);

      // A sale dated before a stock reset was already out of the store when it was counted.
      if (!isBeforeReset(await getStockReset(connection), String(sale_date), null)) {
        const own = allocationMap[product_id] ? Number(allocationMap[product_id].allocated_quantity) : 0;
        await assertInStock(connection, [{ product_id, quantity: quantity_sold }]);
        await assertFreeStock(connection, [{ product_id, quantity: Number(quantity_sold) + (Number(damaged_count) || 0) + (Number(loss_count) || 0) - own }]);
        await connection.execute(
          `UPDATE stock
                   SET quantity = quantity - ? , Damage_Qty=Damage_Qty + ? , Loss_Qty = Loss_Qty + ?
                   WHERE product_id = ? AND isActive = 1`,
          [quantity_sold, damaged_count, loss_count, product_id]
        );

        const [stockIdResult] = await connection.execute(
          "SELECT `stock_id` FROM `stock` WHERE `product_id` = ? AND `price_id` = ? AND `isActive` = 1",
          [product_id, price_id]
        );

        if (stockIdResult.length > 0) {
          const stock_Id = stockIdResult[0].stock_id;
          //const addedDate = new Date();
          const addedBy = req.user ? req.user.id : 0;
          const creditOrDebit = "debit";
          const referenceInvoiceOrSale = newSaleId;

          await connection.execute(
            "INSERT INTO `stock_History`(`stock_Id`, `Qty`, `stock_type`, `AddedDate`, `AddedBy`, `CreditOrDebit`, `ReferenceInvoiceOrSale`) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [
              stock_Id,
              -quantity_sold,
              "sale",
              addedDate,
              addedBy,
              creditOrDebit,
              sale_tracking_id,
            ]
          );
        } else {
          console.warn(
            `No active stock found for product_id: ${product_id} and price_id: ${price_id} to record in stock history.`
          );
        }
      }

      await connection.execute(
        `UPDATE daily_stock_allocation SET converted_to_sales = 1 , allocated_quantity = allocated_quantity-?  WHERE daily_stock_id = ?`,
        [quantity_sold, dsa_id]
      );

      salesResults.push({
        sale_id: newSaleId,
        product_id,
        quantity_sold,
        amount_received,
        sale_tracking_id,
      });
    }

    await connection.execute(
      `UPDATE final_sale
             SET TotalAmount = ?
             WHERE sale_tracking_Id = ?`,
      [totalAmountReceivedForSale, sale_tracking_id]
    );

    const [finalSaleRecord] = await connection.execute(
      `SELECT id, AmountPaid, TotalAmount, invoiceNumber FROM final_sale WHERE sale_tracking_Id = ?`,
      [sale_tracking_id]
    );

    if (finalSaleRecord.length > 0) {
      // const { AmountPaid, TotalAmount } = finalSaleRecord[0];
      // const totalDeductions = parseFloat(fuel) + parseFloat(other) + parseFloat(vehicle_service);
      // console.log("Deductions"+totalDeductions)
      // console.log("amount Received" + amount_received)
      // console.log("amount Total" + amount_paid)
      // const isSettledItemNew = amount_paid >= (amount_received - totalDeductions) ? 1 : 0;
    }
          await logUserActivity({
          req,
          user_id : user_id,
          action : `Sale created - ${marketing_staff_id}`,
          reference_type: "sale",
          reference_id: sale_tracking_id,
        });
        await connection.commit();
    res.json({ message: "Sales added successfully", sales: salesResults,finalSaleRecord: finalSaleRecord });
  } catch (error) {
    if (connection) await connection.rollback();
    if (stockRefusal(res, error)) return;
    console.error("Error in addSales:", error);
    res.status(500).json({ error: "Database error" });
  } finally {
    if (connection) connection.release();
  }
};

function generateUniqueSaleTrackingId() {
  const characters =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let saleId = "";
  for (let i = 0; i < 10; i++) {
    saleId += characters.charAt(Math.floor(Math.random() * characters.length));
  }
  return saleId;
}

//add sales
exports.addSales = async (req, res) => {
  let connection;
  try {
    const {
      sale_type,
      marketing_staff_id,
      product_id,
      price_id,
      quantity_sold,
      amount_received,
      is_credit,
      sale_date,
      damaged_count,
      is_settled,
      loss_count,
    } = req.body;

    if (!product_id || !price_id || quantity_sold === undefined) {
      return res.status(400).json({ error: "Required fields are missing" });
    }

    connection = await pool.getConnection();
    await connection.beginTransaction();

    // Insert sale
    const [saleResult] = await connection.execute(
      `INSERT INTO sales (sale_type, marketing_staff_id, product_id, price_id, quantity_sold,
             amount_received, is_credit, sale_date, damaged_count, is_settled, loss_count)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sale_type,
        marketing_staff_id,
        product_id,
        price_id,
        quantity_sold,
        amount_received,
        is_credit,
        sale_date,
        damaged_count,
        is_settled,
        loss_count,
      ]
    );

    const newSaleId = saleResult.insertId;

    // Update stock (not for a sale dated before a stock reset: the count already left it out)
    const counted = isBeforeReset(await getStockReset(connection), String(sale_date), null);
    if (!counted) {
      await assertFreeStock(connection, [{ product_id, quantity: quantity_sold }]);
      const [stockUpdateResult] = await connection.execute(
        "UPDATE stock SET quantity = quantity - ? WHERE product_id = ? AND price_id = ? AND `isActive`=1",
        [quantity_sold, product_id, price_id]
      );

      if (stockUpdateResult.affectedRows === 0) {
        await connection.rollback();
        return res
          .status(404)
          .json({ error: "Stock not found for the given product and price." });
      }
    }

    // Get stock ID for history
    const [stockIdResult] = await connection.execute(
      "SELECT `stock_id` FROM `stock` WHERE `product_id` = ? AND `price_id` = ? AND `isActive` = 1",
      [product_id, price_id]
    );

    if (!counted && stockIdResult.length > 0) {
      const stock_Id = stockIdResult[0].stock_id;

      const addedDate = new Date();
      const addedBy = req.user ? req.user.id : null;
      const creditOrDebit = "debit";
      const referenceInvoiceOrSale = newSaleId;

      await connection.execute(
        "INSERT INTO `stock_History`(`stock_Id`, `Qty`, `stock_type`, `AddedDate`, `AddedBy`, `CreditOrDebit`, `ReferenceInvoiceOrSale`) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
          stock_Id,
          -quantity_sold,
          "sale",
          addedDate,
          addedBy,
          creditOrDebit,
          referenceInvoiceOrSale,
        ]
      );
    } else {
      console.warn(
        `No active stock found for product_id: ${product_id} and price_id: ${price_id} to record in stock history.`
      );
    }

    await connection.commit();

    res.json({
      message: "Sale and stock updated successfully",
      sale_id: newSaleId,
    });
  } catch (error) {
    if (connection) await connection.rollback();
    if (stockRefusal(res, error)) return;
    console.error("Error in addSales:", error);
    res.status(500).json({ error: "Database error" });
  } finally {
    if (connection) connection.release();
  }
};

// search
// Gives a mobile-app day settlement its invoice number (next in the non-GST series) if it has none yet.
const ensureDayInvoiceNo = async (settlementId) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[row]] = await conn.query("SELECT details FROM app_day_settlements WHERE settlement_id = ? FOR UPDATE", [settlementId]);
    const det = typeof row.details === "string" ? JSON.parse(row.details) : row.details;
    if (!det.invoice_no) {
      const { nextNgstNumber } = require("../utils/appSettle");
      det.invoice_no = await nextNgstNumber(conn);
      await conn.query("UPDATE app_day_settlements SET details = ? WHERE settlement_id = ?", [JSON.stringify(det), settlementId]);
    }
    await conn.commit();
    return det.invoice_no;
  } catch (e) {
    await conn.rollback();
    console.error("ensureDayInvoiceNo error:", e);
    return null;
  } finally {
    conn.release();
  }
};

// The date in India (YYYY-MM-DD) of a stored UTC timestamp.
const istDay = (at) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(at));

exports.searchSales = async (req, res) => {
  try {
    const { sale_date, from_date, to_date, user_type, user_id, include_shops } = req.body;
    // Mobile-app days show as one combined row per salesperson (like a marketing settlement). The shop-wise sales stay in the
    // books for GST and shop dues; they are listed only when asked for, or when searching by a shop.
    const combine = user_type !== "customer" && !include_shops;

     let subquery =  "";
     let nameField = "";
      if (user_type === "marketing") {
            subquery = `LEFT JOIN users u ON s.sale_type = 'marketing' AND f.UserId = u.user_id
                        LEFT JOIN Customers c ON s.sale_type != 'marketing' AND f.UserId = c.id`;
            nameField = `CASE WHEN s.sale_type = 'marketing' THEN u.name ELSE c.Name END AS name`;
      }
       else if (user_type === "customer") {
            subquery = `LEFT JOIN Customers c ON s.sale_type != 'marketing' AND f.UserId = c.id`;
            nameField = "c.Name AS name";
      }
       else if (user_type === "all") {
            subquery = `LEFT JOIN users u ON s.sale_type = 'marketing' AND f.UserId = u.user_id
                        LEFT JOIN Customers c ON s.sale_type != 'marketing' AND f.UserId = c.id`;
            nameField = `CASE WHEN s.sale_type = 'marketing' THEN u.name ELSE c.Name END AS name`;
      }


    let query = `
      SELECT
        f.id,
        f.sale_tracking_Id,
        f.invoiceNumber,
        f.TotalAmount,
        ${nameField},
        f.DateofTransaction,
        f.isSettled,
        f.AmountPaid,
        f.FuelExpenses,
        f.VehcileServiceExpenses,
        f.OtherExpenses,
        f.isGstBilling,
        s.sale_type,
        au.name AS sold_by
      FROM final_sale f
      JOIN (
        SELECT sale_tracking_Id, MAX(sale_type) AS sale_type
        FROM sales
        GROUP BY sale_tracking_Id
      ) s ON f.sale_tracking_Id = s.sale_tracking_Id ${subquery}
      LEFT JOIN app_invoices ai ON ai.final_sale_tracking_id = f.sale_tracking_Id
      LEFT JOIN users au ON au.user_id = ai.staff_id
      WHERE f.isActive = 1
    `;
    if (combine) {
      query += ` AND ai.app_invoice_id IS NULL
                 AND NOT (f.TotalAmount = 0 AND f.invoiceNumber LIKE 'DS-%'
                          AND EXISTS (SELECT 1 FROM app_day_settlements ds WHERE ds.settlement_id = SUBSTRING(f.invoiceNumber, 4)))`;
    }

    const queryParams = [];

    // --- Date or Range filter ---
    if (sale_date) {
      query += ` AND DATE(f.DateofTransaction) = ?`;
      queryParams.push(sale_date);
    } else if (from_date && to_date) {
      query += ` AND DATE(f.DateofTransaction) BETWEEN ? AND ?`;
      queryParams.push(from_date, to_date);
    } else {
      return res.status(400).json({ error: "Please provide a sale date or a date range." });
    }

    // --- Optional User Filter ---
    if (user_type && user_type !== "all" && user_id && user_id !== "all") {
      if (user_type === "marketing") {
        // A salesperson's own marketing sales, plus the shop sales they made on the mobile app (booked to the shop).
        query += ` AND ((s.sale_type = 'marketing' AND u.user_id = ?) OR ai.staff_id = ?)`;
        queryParams.push(user_id, user_id);
      } else if (user_type === "customer") {
        query += ` AND s.sale_type != 'marketing' AND c.id = ?`;
        queryParams.push(user_id);
      }
    }
    query += ` ORDER BY f.created DESC`;

    const [result] = await pool.query(query, queryParams);

    if (combine) {
      const conds = ["d.invoice_count > 0"];
      const params = [];
      if (sale_date) { conds.push("d.settle_date = ?"); params.push(sale_date); }
      else { conds.push("d.settle_date BETWEEN ? AND ?"); params.push(from_date, to_date); }
      if (user_type === "marketing" && user_id && user_id !== "all") { conds.push("d.staff_id = ?"); params.push(user_id); }
      const [days] = await pool.query(
        `SELECT d.settlement_id, d.staff_id, u.name AS staff_name, DATE_FORMAT(d.settle_date, '%Y-%m-%d') AS settle_date, d.details
         FROM app_day_settlements d LEFT JOIN users u ON u.user_id = d.staff_id
         WHERE ${conds.join(" AND ")} ORDER BY d.settlement_id DESC`,
        params
      );
      const combined = [];
      for (const d of days) {
        let det = null;
        try { det = typeof d.details === "string" ? JSON.parse(d.details) : d.details; } catch (e) { det = null; }
        if (!det || det.undone) continue;
        // Days settled before the combined invoice number existed get theirs the first time they are listed.
        if (!det.invoice_no) det.invoice_no = await ensureDayInvoiceNo(d.settlement_id);
        const tracking = (det.invoices || []).map((i) => i.tracking_id).filter(Boolean);
        let paid = 0, settled = 1;
        if (tracking.length) {
          const [[f]] = await pool.query(
            "SELECT COALESCE(SUM(AmountPaid), 0) AS paid, MIN(isSettled) AS settled FROM final_sale WHERE sale_tracking_Id IN (?) AND isActive = 1",
            [tracking]
          );
          paid = Number(f.paid); settled = Number(f.settled) || 0;
        }
        const ex = (det.handover && det.handover.expenses) || {};
        // Amount Paid is what reached the office that day: the money handed over at settlement, plus any shortage paid
        // the same day (View Credit). What shops paid is kept apart for the pending-credit figures.
        const received = det.handover && det.handover.received;
        const sameDay = (det.credit_payments || [])
          .filter((p) => p.at && istDay(p.at) === d.settle_date)
          .reduce((t, p) => t + Number(p.total || 0), 0);
        const toAdmin = received ? Math.round((Number(received.total || 0) + sameDay) * 100) / 100 : paid;
        combined.push({
          id: d.settlement_id, settlement_id: d.settlement_id, sale_tracking_Id: null,
          invoiceNumber: det.invoice_no || `Day Settlement ${d.settlement_id}`, TotalAmount: Number(det.totals.total), name: d.staff_name,
          DateofTransaction: d.settle_date, isSettled: settled, AmountPaid: toAdmin, ShopPaid: paid,
          FuelExpenses: Number(ex.fuel || 0), VehcileServiceExpenses: Number(ex.vehicle_service || 0), OtherExpenses: Number(ex.other || 0),
          isGstBilling: 0, sale_type: "app_day", invoice_count: (det.invoices || []).length, sold_by: null,
        });
      }
      return res.json([...combined, ...result]);
    }
    res.json(result);
  } catch (error) {
    console.error("Error searching sales:", error);
    res.status(500).json({ error: "Database error" });
  }
};

//delete
exports.deleteSales = async (req, res) => {
  try {
    const { sale_id } = req.body;
    if (!sale_id)
      return res.status(400).json({ error: "sales id is required" });

    const [result] = await pool.query(
      "UPDATE sales SET isActive = 0 WHERE sale_id= ?",
      [sale_id]
    );
    if (result.affectedRows === 0)
      return res.status(400).json({ error: "sales id not found" });
    res.json({ message: "sales id deleted successfully" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Database error" });
  }
};

//view all allocation by date
exports.fetchFinalSaleListBySearchValue = async (req, res) => {
  try {
    const { date, user } = req.body;
    // console.log(req.body);
    const queryParams = [];
    let query =
      "SELECT FS.id, FS.sale_tracking_Id, U.name, FS.DateofTransaction, FS.invoiceNumber, FS.TotalAmount, FS.isSettled " +
      "FROM `final_sale` as FS " +
      "JOIN `sales` as S ON FS.`sale_tracking_Id` = S.sale_tracking_Id " +
      "JOIN `users` as U ON FS.`UserId` = U.`user_id` " +
      "WHERE" +
      " ";
    if (date) {
      query +=
        "FS.DateofTransaction= ? AND S.sale_type='marketing' AND FS.isActive = 1 " +
        "GROUP BY FS.sale_tracking_Id, FS.id, U.name, FS.TotalAmount, FS.isSettled ORDER BY U.name ASC";
      queryParams.push(date);
    } else if (user) {
      query +=
        "U.name= ? AND S.sale_type='marketing' AND FS.isActive = 1 " +
        "GROUP BY FS.sale_tracking_Id, FS.id, U.name, FS.TotalAmount, FS.isSettled ORDER BY FS.DateofTransaction DESC";
      queryParams.push(user);
    }

    const [sales] = await pool.query(query, queryParams);
    res.json(sales);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Database error" });
  }
};

//fetch data for with allocation ID - final sale -ID
// Marketing sale receipts also show what was handed out and what came back.
// daily_stock_allocation has no FK to sales, so rows are matched by staff +
// date + product. On a settled allocation row, allocated_quantity is the
// leftover after quantity_sold (damaged/loss are NOT subtracted from it), so
// the original allocation is leftover + sold, and the balance still with the
// staff is allocation - sold - damaged - loss.
async function addAllocationBalances(details, saleId) {
  if (!details.length) return details;
  const [[fs]] = await pool.query(
    "SELECT UserId, DATE_FORMAT(DateofTransaction, '%Y-%m-%d') AS d FROM final_sale WHERE id = ?",
    [saleId]
  );
  if (!fs) return details;
  const [rows] = await pool.query(
    `SELECT product_id, SUM(allocated_quantity) AS leftover
     FROM daily_stock_allocation
     WHERE marketing_staff_id = ? AND date = ? AND isActive = 1
     GROUP BY product_id`,
    [fs.UserId, fs.d]
  );
  const leftoverByProduct = {};
  for (const r of rows) leftoverByProduct[r.product_id] = Number(r.leftover) || 0;

  return details.map((d) => {
    const sold = Number(d.quantity_sold) || 0;
    const damaged = Number(d.damaged_count) || 0;
    const loss = Number(d.loss_count) || 0;
    const allocated = (leftoverByProduct[d.product_id] || 0) + sold;
    return {
      ...d,
      allocated_quantity: allocated,
      balance_available: Math.max(0, allocated - sold - damaged - loss),
    };
  });
}

exports.fetchSalesDataForPrintByID = async (req, res) => {
  try {
    let { allocationID } = req.body;
    // Step 1: Get final sale data
    const [finalSalerows] = await pool.query(
      "SELECT `id`, `sale_tracking_Id`, `TotalAmount`, `UserId`, `DateofTransaction`, `isSettled`, `AmountPaid`, `FuelExpenses`, `VehcileServiceExpenses`, `OtherExpenses`, `invoiceNumber`, COALESCE(`users`.`name`, 'Admin') as addedBy  FROM `final_sale` LEFT JOIN `users` ON `final_sale`.`addedBy` = `users`.`user_id` WHERE   `id` = ? AND `final_sale`.`isActive` = 1",
      [allocationID]
    );

    // Check if sale data exists
    if (finalSalerows.length === 0) {
      return res.json({
        success: false,
        message: "No final sale found for given date.",
      });
    }

    const saleTrackingId = finalSalerows[0].sale_tracking_Id; // Assume first record for simplicity

    // Step 2: Get product sale data
    const [productData] = await pool.query(
      `SELECT 
                s.sale_id, 
                s.sale_type, 
                s.marketing_staff_id, 
                p.product_name,
                p.product_id,
                pp.marketing_selling_price, 
                s.quantity_sold, 
                s.amount_received, 
                s.is_credit, 
                s.sale_tracking_Id, 
                s.sale_date, 
                s.damaged_count, 
                s.is_settled, 
                s.loss_count, 
                s.isActive,
                fs.id  AS final_sale_id,
                u.name
            FROM 
                sales s
            JOIN 
                products p ON s.product_id = p.product_id
            JOIN 
                product_prices pp ON pp.price_id = s.price_id    
            JOIN
                final_sale fs ON s.sale_tracking_Id = fs.sale_tracking_Id
            JOIN 
                users u ON s.marketing_staff_id = u.user_id        
            WHERE 
                 fs.id = ?  AND s.isActive = 1 AND fs.isActive = 1`,
      [allocationID]
    );

    // Step 3: Get payment breakdown (using sale_tracking_Id from above)
    const [transactionData] = await pool.query(
      "SELECT SUM(`amount`) AS total, SUM(`UPI`) AS upi, SUM(`Cash`) AS cash, SUM(`Card`) AS card FROM `sales_credit_history` WHERE `sale_tracking_Id` = ?",
      [saleTrackingId]
    );

    res.json({
      success: true,
      saledata: finalSalerows,
      details: await addAllocationBalances(productData, allocationID),
      payments: transactionData[0] || {}, // handle no data scenario
    });
  } catch (error) {
    console.error("Error fetching daily data:", error);
    res.status(500).json({ success: false, message: "Failed to fetch data" });
  }
};

//view all allocation by date
exports.fetchDirectSaleListByDate = async (req, res) => {
  try {
    const { date, user } = req.body;
    console.log(`Searching for date: ${date}`);
    console.log(`Searching for user: ${user}`);
    const queryParams = [];
    if (date) {
      // 1. First check raw data exists
      const [testCount] = await pool.query(
        `SELECT COUNT(*) as count FROM final_sale WHERE DateofTransaction = ?`,
        [date]
      );
      console.log(`Raw records for ${date}:`, testCount[0].count);

      // 2. Check join conditions
      const [joinTest] = await pool.query(
        `SELECT 
         FS.id as fs_id, 
         FS.sale_tracking_Id,
         FS.DateofTransaction, 
         S.sale_tracking_Id as s_tracking_id,
         S.sale_type,
         C.Name
       FROM final_sale FS
       LEFT JOIN sales S ON FS.sale_tracking_Id = S.sale_tracking_Id
       LEFT JOIN Customers C ON FS.UserId = C.id
       WHERE FS.DateofTransaction = ? AND FS.isActive = 1
       LIMIT 5`,
        [date]
      );
      console.log("Join test samples:", joinTest);
    }
    // 3. Run modified main query

    let query = `SELECT 
    FS.id, 
    FS.sale_tracking_Id,
    FS.invoiceNumber,
    FS.DateofTransaction,  
    C.Name, 
    FS.TotalAmount, 
    FS.isSettled,
    S.sale_type
FROM sales S
JOIN final_sale FS ON S.sale_tracking_Id = FS.sale_tracking_Id
LEFT JOIN Customers C ON FS.UserId = C.id
WHERE`;

    if (date) {
      query += ` DATE(FS.DateofTransaction) = ?
    AND S.sale_type != 'marketing' AND FS.isActive = 1
GROUP BY FS.sale_tracking_Id, FS.id, C.Name, FS.TotalAmount, FS.isSettled, S.sale_type  ORDER BY C.Name ASC`;
      queryParams.push(date);
    } else if (user) {
      query += `  C.Name = ?
    AND S.sale_type != 'marketing' AND FS.isActive = 1
GROUP BY FS.sale_tracking_Id, FS.id, C.Name, FS.TotalAmount, FS.isSettled, S.sale_type ORDER BY FS.DateofTransaction DESC`;
      queryParams.push(user);
    }

    const [sales] = await pool.query(query, queryParams);

    //     const [sales] = await pool.query(
    //       `SELECT
    //     FS.id,
    //     FS.sale_tracking_Id,
    //     C.Name,
    //     FS.TotalAmount,
    //     FS.isSettled,
    //     S.sale_type
    // FROM sales S
    // JOIN final_sale FS ON S.sale_tracking_Id = FS.sale_tracking_Id
    // LEFT JOIN Customers C ON FS.UserId = C.id
    // WHERE DATE(FS.DateofTransaction) = ?
    //     AND S.sale_type != 'marketing'
    // GROUP BY FS.sale_tracking_Id, FS.id, C.Name, FS.TotalAmount, FS.isSettled, S.sale_type`,
    //       [date]
    //     );

    console.log(`Found ${sales.length} records`);
    res.json(sales);
  } catch (error) {
    console.error("Error in fetchDirectSaleListByDate:", error);
    res.status(500).json({ error: "Database error", details: error.message });
  }
};

exports.fetchDirectSalesDataForPrintByID = async (req, res) => {
  try {
    let { allocationID } = req.body;
    console.log(allocationID);
    // Step 1: Get final sale data
    const [finalSalerows] = await pool.query(
      "SELECT FS.`id`, `sale_tracking_Id`, `TotalAmount`, `UserId`,  DATE_FORMAT(FS.DateofTransaction, '%Y-%m-%d') AS DateofTransaction, `isSettled`, `AmountPaid`, isGstBilling, customerGstNumber, C.Name, C.Place, C.Mobile, C.GstNumber, invoiceNumber, COALESCE(U.name, 'Admin') AS AddedBy FROM final_sale FS JOIN Customers C ON FS.UserId = C.id LEFT JOIN users U ON FS.addedBy = U.user_id WHERE  FS.`id` = ? AND FS.isActive = 1",
      [allocationID]
    );

    // Check if sale data exists
    if (finalSalerows.length === 0) {
      return res.json({
        success: false,
        message: "No final sale found for given date.",
      });
    }

    const saleTrackingId = finalSalerows[0].sale_tracking_Id; // Assume first record for simplicity

    // Step 2: Get product sale data
    const [productData] = await pool.query(
      `SELECT 
                s.sale_id, 
                s.sale_type, 
                s.marketing_staff_id,
                p.product_id, 
                p.product_name,
                p.mrp,
                COALESCE(NULLIF(TRIM(p.hsn_code), ''), '') AS hsn_code,
                pp.marketing_selling_price,
                pp.direct_selling_price,
                pp.whole_sale_price,
                pp.cgst_percentage,
                pp.sgst_percentage,
                pp.igst_percentage,
                pp.cess_percentage, 
                s.quantity_sold, 
                s.amount_received, 
                s.is_credit, 
                s.sale_tracking_Id, 
                s.sale_date, 
                s.damaged_count, 
                s.is_settled, 
                s.loss_count, 
                s.isActive
            FROM 
                sales s
            JOIN 
                products p ON s.product_id = p.product_id
            JOIN 
                product_prices pp ON pp.price_id = s.price_id    
            JOIN
                final_sale fs ON s.sale_tracking_Id = fs.sale_tracking_Id   
            WHERE 
                 fs.id = ? AND s.isActive = 1 AND fs.isActive = 1`,
      [allocationID]
    );

    // Step 3: Get payment breakdown (using sale_tracking_Id from above)
    const [transactionData] = await pool.query(
      "SELECT SUM(`amount`) AS total, SUM(`UPI`) AS upi, SUM(`Cash`) AS cash, SUM(`Card`) AS card FROM `sales_credit_history` WHERE `sale_tracking_Id` = ?",
      [saleTrackingId]
    );

    // Step 3: Get return data if any (using sale_tracking_Id from above)
    const [returnData] = await pool.query(
    `SELECT 
    dsr.direct_sale_return_id,
    dsr.sale_tracking_Id,
    dsr.invoice_no,
    dsr.product_id,
    p.product_name,
    dsr.returned_quantity,
    dsr.return_amount,
    dsr.damaged_refund_quantity,
    dsr.damaged_refund_amount,
    dsr.damaged_replacement_quantity,
    dsr.date,
    dsr.added_by
    FROM direct_sale_return dsr
    JOIN products p 
    ON dsr.product_id = p.product_id WHERE sale_tracking_Id = ?`,
      [saleTrackingId]
    );


    res.json({
      success: true,
      saledata: finalSalerows,
      details: productData,
      payments: transactionData[0] || {}, // handle no data scenario
      returnData
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Database error" });
  }
};

exports.submitAllProductReturns = async (req, res) => {
  const { items } = req.body;
  let connection;
  let returnData = [];
  let returnTableQuery = "";
  let queryParams = [];
  let amtToBeToReduced = 0;
  let qtyToBeToReduced = 0;



  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();

    if (items && items.length) {
      let invoice = items[0]?.invoice_no;
      [returnData] = await connection.query(
        `SELECT * FROM  direct_sale_return  WHERE invoice_no = ?`,
        [invoice]
      );
    }

    if (returnData && returnData.length > 0) {
      returnTableQuery = `UPDATE direct_sale_return SET 
      returned_quantity = returned_quantity + ?, return_amount = return_amount +?,
      damaged_refund_quantity = damaged_refund_quantity +?, damaged_refund_amount = damaged_refund_amount +?,
      damaged_replacement_quantity = damaged_replacement_quantity + ?,
      date = NOW(),added_by=? WHERE product_id = ? AND invoice_no = ?`;
    } else {
      returnTableQuery = `INSERT INTO direct_sale_return (
          invoice_no,
          product_id,
          returned_quantity,
          return_amount,
          damaged_refund_quantity,
          damaged_refund_amount,
          damaged_replacement_quantity,
          date,
          added_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?,NOW(), ?)`;
    }

    for (const item of items) {
      const {
        invoice_no,
        product_id,
        returned_quantity,
        damaged_refund_quantity,
        damaged_replacement_quantity,
        return_amount,
        damaged_refund_amount,
        added_by,
      } = item;

      queryParams= [];

      if (
        returned_quantity > 0 ||
        damaged_refund_quantity > 0 ||
        damaged_replacement_quantity > 0
      ) {
        if (returnData && returnData.length > 0) {
          queryParams.push(returned_quantity,
            return_amount,
            damaged_refund_quantity,
            damaged_refund_amount,
            damaged_replacement_quantity,
            added_by,product_id, invoice_no);
        } else {
          queryParams.push(
            invoice_no,
            product_id,
            returned_quantity,
            return_amount,
            damaged_refund_quantity,
            damaged_refund_amount,
            damaged_replacement_quantity,
            added_by
          );
        }
      
        await connection.execute(returnTableQuery, queryParams);

        // await connection.execute(
        //   `INSERT INTO direct_sale_return (
        //   invoice_no,
        //   product_id,
        //   returned_quantity,
        //   return_amount,
        //   damaged_refund_quantity,
        //   damaged_refund_amount,
        //   damaged_replacement_quantity,
        //   date,
        //   added_by
        // ) VALUES (?, ?, ?, ?, ?, ?, ?,NOW(), ?)`,
        //   [
        //     invoice_no,
        //     product_id,
        //     returned_quantity,
        //     return_amount,
        //     damaged_refund_quantity,
        //     damaged_refund_amount,
        //     damaged_replacement_quantity,
        //     added_by,
        //   ]
        // );
      }

      if (returned_quantity > 0) {
        await connection.execute(
          `UPDATE stock SET quantity = quantity + ? WHERE product_id = ?`,
          [returned_quantity, product_id]
        );
      }
      // The replacement piece given to the customer comes out of good stock, so there has to be one.
      if (damaged_replacement_quantity > 0) await assertFreeStock(connection, [{ product_id, quantity: damaged_replacement_quantity }]);
      if (damaged_refund_quantity > 0 || damaged_replacement_quantity > 0) {
        let damaged_count =
          damaged_refund_quantity + damaged_replacement_quantity;
        // The damaged unit physically re-enters the warehouse when the
        // customer returns it, at the same time it's marked unsellable -
        // quantity and Damage_Qty must move together here (net zero effect
        // on available stock), otherwise available stock is overstated as
        // lost even though nothing sellable actually left.
        await connection.execute(
          `UPDATE stock SET quantity = quantity + ?, Damage_Qty = Damage_Qty + ? WHERE product_id = ?`,
          [damaged_count, damaged_count, product_id]
        );
      }
      if (damaged_replacement_quantity > 0) {
        // A new good unit is handed to the customer as the replacement, on
        // top of the quantity added back above for the damaged unit they
        // returned - this is what actually reduces available stock.
        await connection.execute(
          `UPDATE stock SET quantity = quantity - ? WHERE product_id = ?`,
          [damaged_replacement_quantity, product_id]
        );
      }
      // if eturn quantity > 0 or damage_refund_qty >0 , reduce the total mt from sale table-amt recived.
       if (returned_quantity > 0 || damaged_refund_quantity > 0 ) {
        qtyToBeToReduced =  (returned_quantity ?? 0) + (damaged_refund_quantity ?? 0);
        amtToBeToReduced =   (return_amount ?? 0) + (damaged_refund_amount ?? 0);
        await connection.execute(
          `UPDATE sales SET quantity_sold = quantity_sold - ?, amount_received = amount_received - ? WHERE product_id = ? AND sale_tracking_Id= ?`,
          [qtyToBeToReduced, amtToBeToReduced, product_id, invoice_no]
        );
        await connection.execute(
          `UPDATE final_sale SET TotalAmount = TotalAmount - ? WHERE  sale_tracking_Id= ?`,
          [amtToBeToReduced, invoice_no]
        );

       }
    }
    await connection.commit();
    res
      .status(200)  
      .json({ message: "Returns and stock updated successfully." });
  } catch (error) {
    if (connection) await connection.rollback();
    if (stockRefusal(res, error)) return;
    console.log(error);
    res.status(500).json({ error: "Database error" });
  } finally {
    if (connection) connection.release();
  }
};


  exports.getSaleDetailsForReturn = async (req, res) => {
    try {
      const { sale_tracking_id, type } = req.params;
      //console.log(req.params);
      if (!sale_tracking_id) {
        return res.status(400).json({ error: "Sale Tracking ID is required." });
      }
      if (!type) {
        return res.status(400).json({ error: "Sale Type is required." });
      }

      const [salesDetails] = await pool.query(
        `
              SELECT
                  s.sale_id,
                  s.sale_type,
                  u.name AS marketing_staff_name,
                  p.product_name,
                  p.product_id,
                  p.hsn_code,
                  pp.direct_selling_price AS product_price,
                  s.quantity_sold,
                  s.amount_received,
                  s.is_credit,
                  s.sale_tracking_Id,
                  s.sale_date,
                  s.damaged_count,
                  s.is_settled AS item_settled,
                  s.loss_count,
                  sch.amount AS credit_amount,
                  sch.creditedDate AS credit_date,

                  IFNULL(dsr.returned_quantity,0) AS return_qty,
                  IFNULL(dsr.return_amount,0) AS return_amount,
                  (s.quantity_sold - IFNULL(dsr.returned_quantity,0)) AS remaining_qty
              FROM
                  sales s
              JOIN
                  users u ON s.marketing_staff_id = u.user_id
              JOIN
                  products p ON s.product_id = p.product_id
              JOIN
                  product_prices pp ON s.price_id = pp.price_id
              LEFT JOIN
                  sales_credit_history sch ON s.sale_tracking_Id = sch.sale_tracking_Id AND sch.isActive = 1
              LEFT JOIN 
                  direct_sale_return dsr ON s.product_id = dsr.product_id 
                  AND s.sale_tracking_Id = dsr.sale_tracking_Id
                  WHERE
                  s.sale_tracking_Id = ? AND  s.sale_type != ?
              `,
        [sale_tracking_id, type]
      );
      console.log(salesDetails);
      if (salesDetails.length === 0) {
        return res.status(404).json({ message: "Sale details not found." });
      }

      res.json(salesDetails);
    } catch (error) {
      console.error("Error fetching sale details:", error);
      res.status(500).json({ error: "Database error" });
    }
  };



// Sales posted by the mobile app's Day Settlement (and the damage record that goes with them) must be
// removed with "Undo day" so stock, damage, loss, allocation and expenses all go back together.
// The office may delete any sale, including the ones made by the mobile app's Day Settlement. Stock comes back the
// same way as for any other sale. The zero-value "DS-n" record that carries a day's damage and loss also puts
// that damage and loss back into usable stock when it is deleted. Returns true for that record.
const isDayShortageRecord = async (conn, trackingId) => {
  try {
    const [ds] = await conn.query("SELECT 1 FROM final_sale WHERE sale_tracking_Id = ? AND invoiceNumber LIKE 'DS-%' LIMIT 1", [trackingId]);
    return ds.length > 0;
  } catch (e) {
    return false;
  }
};

// Damage and loss that one deleted line had recorded go back into stock.
const putBackDamageAndLoss = async (conn, productId, damaged, loss) => {
  if (!(damaged > 0) && !(loss > 0)) return;
  await conn.execute(
    "UPDATE `stock` SET Damage_Qty = GREATEST(0, Damage_Qty - ?), Loss_Qty = GREATEST(0, Loss_Qty - ?) WHERE `product_id` = ? AND isActive = 1",
    [damaged || 0, loss || 0, productId]
  );
};

exports.deleteDirectSaleProduct = async (req, res) => {
  let connection;
  try {
    //console.log(req.body);
    const { product_id, sale_id, sale_tracking_id, loggedInUserId } = req.body;
    if (!product_id)  return res.status(400).json({ error: "Product ID is required." });  
    if (!sale_id) return res.status(400).json({ error: "Sale ID is required." });
    if (!sale_tracking_id) return res.status(400).json({ error: "Sale Tracking ID  ID is required." });
    connection = await pool.getConnection();
    
    await connection.beginTransaction();
    const dayRecord = await isDayShortageRecord(connection, sale_tracking_id);
    const counted = await saleIsBeforeReset(connection, sale_tracking_id);

    const [result] =  await connection.execute(
          "UPDATE `sales` SET `isActive` = 0 WHERE `product_id`= ? AND `sale_tracking_Id`=?",
          [product_id, sale_tracking_id]
        );
    if (result.affectedRows === 0){
        await connection.rollback();
        return res.status(400).json({ error: "Sales data not updated" });
    }else{
      const [product] =  await connection.execute(
          "SELECT quantity_sold, amount_received, damaged_count, loss_count from `sales` WHERE `product_id`= ? AND `sale_tracking_Id`=? AND `isActive` = 0",
          [product_id, sale_tracking_id]
        );
        const { quantity_sold, amount_received, damaged_count, loss_count } = product[0] ?? {};
        // A sale from before a stock reset leaves the books only; its pieces never come back into stock.
        if (!counted) {
          if (dayRecord) await putBackDamageAndLoss(connection, product_id, damaged_count, loss_count);
          await connection.execute(
              "UPDATE `stock` SET quantity = quantity +  ? WHERE `product_id` = ?",
              [quantity_sold, product_id]
          );
        }
        const [finalSaleUpdate] =  await connection.execute(
            "UPDATE `final_sale` SET TotalAmount = TotalAmount - ? WHERE `sale_tracking_Id`= ?",
            [amount_received, sale_tracking_id]
        );
        //Stock ID from stock table 
        const [stockRows] = await connection.execute(
        "SELECT `stock_id` FROM `stock` WHERE `product_id` = ? AND isActive = 1",
        [product_id]
      ); 
        // Check if stock exists
        if (stockRows.length === 0) {
          await connection.rollback();
          return res.status(400).json({ error: "Stock not found for this product" });
        }

        const stockId = stockRows[0].stock_id;
        //Delete stock history
        await connection.execute(
          "DELETE FROM `stock_History` WHERE `ReferenceInvoiceOrSale` = ? AND `stock_Id` = ?",
          [sale_tracking_id, stockId]
        );

        const [count] =  await connection.execute(
          "SELECT COUNT(*) AS productCount FROM `sales` WHERE `sale_tracking_Id`= ? AND isActive = 1",
          [sale_tracking_id]
        );
        const{ productCount } =  count[0];
        //console.log(productCount);
        if(productCount === 0 ){
        const [finalSaleUpdate] =  await connection.execute(
            "UPDATE `final_sale` SET isActive = 0 WHERE `sale_tracking_Id`= ?",
            [sale_tracking_id]
        );
        await connection.execute(
            "UPDATE `sales_credit_history` SET isActive = 0 WHERE `sale_tracking_Id`= ?",
            [sale_tracking_id]
        );
        }
        await logUserActivity({
        req,
        user_id :loggedInUserId,
        action: `Product deleted from sales data - ${sale_tracking_id} (Sale tracking ID), ${product_id} (Product ID)`,
        reference_type: "sale",
        reference_id: sale_tracking_id,
      });
      // Commit the transaction
      await connection.commit();
      return res.status(200).json({ message: "Product deleted successfully." , productCount });    
    }
     } catch (error) {
        if (connection) await connection.rollback();
        console.error("Error in deleting sale", error);
        res.status(500).json({ error: "Database error" });
      } finally {
        if (connection) connection.release();
      }

  };    



exports.deleteAllDirectSaleProducts = async (req, res) => {
  let connection;
  try {
    const { sale_tracking_id, loggedInUserId} = req.body;
    if (!sale_tracking_id) {
      return res.status(400).json({ error: "Sale Tracking ID is required." });
    }
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const dayRecord = await isDayShortageRecord(connection, sale_tracking_id);
    const counted = await saleIsBeforeReset(connection, sale_tracking_id);

    //Update final_sale
    const [result] = await connection.execute(
      "UPDATE `final_sale` SET `isActive` = 0 WHERE `sale_tracking_Id` = ? AND `isActive` = 1",
      [sale_tracking_id]
    );

    if (result.affectedRows === 0) {
      await connection.rollback();
      return res.status(400).json({ error: "Sales data not updated" });
    }else{
    const [products] = await connection.execute(
      "SELECT `product_id`, `quantity_sold`, `damaged_count`, `loss_count` FROM `sales` WHERE `sale_tracking_Id` = ? AND isActive = 1",
      [sale_tracking_id]
    );

    if (products.length === 0) {
      await connection.rollback();
      return res.status(400).json({ error: "No active products found" });
    }
    //Delete stock history
    await connection.execute(
      "DELETE FROM `stock_History` WHERE `ReferenceInvoiceOrSale` = ?",
      [sale_tracking_id]
    );
    // The invoice's payments leave the cash report along with the invoice
    await connection.execute(
      "UPDATE `sales_credit_history` SET isActive = 0 WHERE `sale_tracking_Id` = ?",
      [sale_tracking_id]
    );
    //Update all products
    await Promise.all(
      products.map(({ product_id, quantity_sold, damaged_count, loss_count }) =>
        (async () => {
          if (dayRecord && !counted) await putBackDamageAndLoss(connection, product_id, damaged_count, loss_count);
          // Update sales
          await connection.execute(
            "UPDATE `sales` SET `isActive` = 0 WHERE `sale_tracking_Id` = ? AND `product_id` = ?",
            [sale_tracking_id, product_id]
          );

          // Update stock
          if (!counted) await connection.execute(
            "UPDATE `stock` SET quantity = quantity + ? WHERE `product_id` = ?",
            [quantity_sold, product_id]
          );
        })()
      )
    );
        await logUserActivity({
        req,
        user_id :loggedInUserId,
        action: `All Products deleted from sales entry - ${sale_tracking_id} (Sale tracking ID)`,
        reference_type: "sale",
        reference_id: sale_tracking_id,
      });
      await connection.commit();
     return res.status(200).json({ message: "All products deleted successfully." });
  } 
  } catch (error) {
    if (connection) await connection.rollback();
    console.error("Error deleting sale details:", error);
    res.status(500).json({ error: "Database error" });
  } finally {
    if (connection) connection.release();
  }
}; 



  // exports.  deleteAllDirectSaleProducts = async (req, res) => {
  // try {
  //   console.log(req.body);
  //   const {sale_tracking_id } = req.body;
    
  //   if (!sale_tracking_id) return res.status(400).json({ error: "Sale Tracking ID  ID is required." });

  //    const [result] =  await pool.query(
  //          "UPDATE `final_sale` set `TotalAmount`= 0, `isActive` = 0   WHERE `sale_tracking_Id`= ? AND `isSettled`=0 AND `isActive`=1",
  //         [sale_tracking_id]
  //        );
  //    if (result.affectedRows === 0)  return res.status(400).json({ error: "Sales data not updated" });
  //    else{
  //      const [products] =  await pool.query(
  //          "SELECT `product_id`, `quantity_sold`, `amount_received`, `sale_tracking_Id`  FROM `sales` WHERE `sale_tracking_Id` = ? AND isActive =1 ",
  //          [sale_tracking_id]
  //        );
  //       if (products.length === 0)  return res.status(400).json({ error: "No active products found" });
  //       // Step 3: Update each product individually
  //       for (const { product_id, quantity_sold } of products) {
  //         const [saleUpdate] =  await pool.query(
  //           "UPDATE `sales` SET `quantity_sold` = 0, amount_received = 0, `isActive` = 0 WHERE `sale_tracking_Id` = ? AND `product_id` = ?",
  //           [sale_tracking_id, product_id])

  //         const [stockUpdate] =  await pool.query(
  //             "UPDATE `stock` SET quantity = quantity + ? WHERE `product_id` = ?",
  //             [quantity_sold, product_id]
  //           );
  //         }
  //         return res.status(200).json({ message: "All product deleted successfully." });  
  //     }       
  //    }catch (error) {
  //   console.error("Error fetching sale details:", error);
  //   res.status(500).json({ error: "Database error" });
  //     }

  // };    

// Staff / product choices on the statistics page: one id, a list of ids, or "all" / nothing (= everyone). Returns the ids to filter by.
const idList = (v) =>
  (Array.isArray(v) ? v : [v])
    .filter((x) => x !== undefined && x !== null && x !== "" && x !== "all" && x !== "all_product")
    .map(Number)
    .filter(Number.isFinite);
const chosenStaff = (b) => idList(b.selectedUsers !== undefined ? b.selectedUsers : b.selectedUser);
const chosenProducts = (b) => idList(b.selectedProducts !== undefined ? b.selectedProducts : b.selectedProduct);
// The SQL condition for the chosen routes; nothing when no route is chosen.
const routeCondition = async (b, fromDate, toDate, column) => {
  const routeIds = idList(b.selectedRoutes);
  if (!routeIds.length) return { sql: [], params: [] };
  const ids = await trackingIdsForRoutes(pool, routeIds, fromDate, toDate);
  return ids.length ? { sql: [`${column} IN (?)`], params: [ids] } : { sql: ["1 = 0"], params: [] };
};

// Statistics page: one call returns everything the page shows (totals, comparison with the previous period,
// day-wise, product-wise, staff-wise, weekday, brand, category and sale-type figures) for the chosen
// dates, staff and product. The old keys (salesQtyDetails, productSold, userWiseSales) are still returned.
const dayMs = 24 * 60 * 60 * 1000;
const toIso = (ms) => new Date(ms).toISOString().slice(0, 10);
const num = (v) => Number(v) || 0;
const round2 = (v) => Math.round(num(v) * 100) / 100;

exports.viewSalesData = async (req, res) => {
  try {
    const { startDate, endDate } = req.body;
    if (!startDate) {
      return res.status(400).json({ error: "Start date is required." });
    }
    if (!endDate) {
      return res.status(400).json({ error: "End date is required." });
    }
    const startMs = Date.parse(`${startDate}T00:00:00Z`);
    const endMs = Date.parse(`${endDate}T00:00:00Z`);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) {
      return res.status(400).json({ error: "Enter a valid date range." });
    }
    const spanDays = Math.round((endMs - startMs) / dayMs) + 1;
    if (spanDays > 366) {
      return res.status(400).json({ error: "Date range should not exceed one year." });
    }
    // The period of the same length just before this one, to show up / down against.
    const prevStart = toIso(startMs - spanDays * dayMs);
    const prevEnd = toIso(startMs - dayMs);

    const filters = [];
    const filterParams = [];
    const staffIds = chosenStaff(req.body);
    const productIds = chosenProducts(req.body);
    if (staffIds.length) {
      filters.push("s.marketing_staff_id IN (?)");
      filterParams.push(staffIds);
    }
    if (productIds.length) {
      filters.push("s.product_id IN (?)");
      filterParams.push(productIds);
    }
    const route = await routeCondition(req.body, prevStart, endDate, "s.sale_tracking_Id");
    filters.push(...route.sql);
    filterParams.push(...route.params);
    const where = ["s.sale_date BETWEEN ? AND ?", "s.isActive = 1", ...filters].join(" AND ");
    const params = (from, to) => [from, to, ...filterParams];

    const totalsSql = `
      SELECT COALESCE(SUM(s.quantity_sold), 0) AS quantity, COALESCE(SUM(s.amount_received), 0) AS amount,
             COUNT(DISTINCT s.sale_tracking_Id) AS bills, COUNT(DISTINCT s.sale_date) AS days,
             COALESCE(SUM(s.damaged_count), 0) AS damaged,
             COUNT(DISTINCT s.marketing_staff_id) AS staff, COUNT(DISTINCT s.product_id) AS products
      FROM sales s WHERE ${where}`;
    const grouped = (select, join, group, order) => `
      SELECT ${select}, COALESCE(SUM(s.quantity_sold), 0) AS totalQuantitySold, COALESCE(SUM(s.amount_received), 0) AS totalAmount,
             COUNT(DISTINCT s.sale_tracking_Id) AS bills
      FROM sales s ${join} WHERE ${where} GROUP BY ${group} ORDER BY ${order}`;

    const [
      [[cur]],
      [[prev]],
      [days],
      [products],
      [staff],
      [weekdays],
      [brands],
      [categories],
      [saleTypes],
    ] = await Promise.all([
      pool.query(totalsSql, params(startDate, endDate)),
      pool.query(totalsSql, params(prevStart, prevEnd)),
      pool.query(
        grouped("DATE_FORMAT(s.sale_date, '%Y-%m-%d') AS saleDate", "", "DATE_FORMAT(s.sale_date, '%Y-%m-%d')", "saleDate"),
        params(startDate, endDate)
      ),
      pool.query(
        `SELECT p.product_id, p.product_name, COALESCE(SUM(s.quantity_sold), 0) AS totalQuantitySold,
                COALESCE(SUM(s.amount_received), 0) AS totalAmount, COUNT(DISTINCT s.sale_tracking_Id) AS bills,
                COUNT(DISTINCT s.marketing_staff_id) AS staff
         FROM sales s INNER JOIN products p ON p.product_id = s.product_id
         WHERE ${where} GROUP BY p.product_id, p.product_name ORDER BY totalQuantitySold DESC`,
        params(startDate, endDate)
      ),
      pool.query(
        `SELECT u.user_id, u.name AS userName, COALESCE(SUM(s.quantity_sold), 0) AS totalQuantitySold,
                COALESCE(SUM(s.amount_received), 0) AS totalAmount, COUNT(DISTINCT s.sale_tracking_Id) AS bills,
                COUNT(DISTINCT s.sale_date) AS days, COUNT(DISTINCT s.product_id) AS products
         FROM sales s INNER JOIN users u ON u.user_id = s.marketing_staff_id
         WHERE ${where} GROUP BY u.user_id, u.name ORDER BY totalQuantitySold DESC`,
        params(startDate, endDate)
      ),
      pool.query(
        `SELECT DAYOFWEEK(s.sale_date) AS dow, COALESCE(SUM(s.quantity_sold), 0) AS totalQuantitySold,
                COALESCE(SUM(s.amount_received), 0) AS totalAmount, COUNT(DISTINCT s.sale_date) AS days
         FROM sales s WHERE ${where} GROUP BY DAYOFWEEK(s.sale_date) ORDER BY dow`,
        params(startDate, endDate)
      ),
      pool.query(
        `SELECT b.brand_id AS id, b.brand_name AS name, COALESCE(SUM(s.quantity_sold), 0) AS totalQuantitySold,
                COALESCE(SUM(s.amount_received), 0) AS totalAmount
         FROM sales s INNER JOIN products p ON p.product_id = s.product_id INNER JOIN brands b ON b.brand_id = p.brand_id
         WHERE ${where} GROUP BY b.brand_id, b.brand_name ORDER BY totalQuantitySold DESC`,
        params(startDate, endDate)
      ),
      pool.query(
        `SELECT c.category_id AS id, c.category_name AS name, COALESCE(SUM(s.quantity_sold), 0) AS totalQuantitySold,
                COALESCE(SUM(s.amount_received), 0) AS totalAmount
         FROM sales s INNER JOIN products p ON p.product_id = s.product_id INNER JOIN categories c ON c.category_id = p.category_id
         WHERE ${where} GROUP BY c.category_id, c.category_name ORDER BY totalQuantitySold DESC`,
        params(startDate, endDate)
      ),
      pool.query(
        `SELECT s.sale_type AS name, COALESCE(SUM(s.quantity_sold), 0) AS totalQuantitySold,
                COALESCE(SUM(s.amount_received), 0) AS totalAmount, COUNT(DISTINCT s.sale_tracking_Id) AS bills
         FROM sales s WHERE ${where} GROUP BY s.sale_type ORDER BY totalQuantitySold DESC`,
        params(startDate, endDate)
      ),
    ]);

    const totals = (r) => ({
      quantity: num(r.quantity),
      amount: round2(r.amount),
      bills: num(r.bills),
      days: num(r.days),
      damaged: num(r.damaged),
      staff: num(r.staff),
      products: num(r.products),
    });
    const summary = totals(cur);
    summary.avgPerDay = spanDays ? round2(summary.quantity / spanDays) : 0;
    summary.avgPerActiveDay = summary.days ? round2(summary.quantity / summary.days) : 0;
    summary.avgBillValue = summary.bills ? round2(summary.amount / summary.bills) : 0;

    return res.json({
      range: { startDate, endDate, days: spanDays, previousStart: prevStart, previousEnd: prevEnd },
      summary,
      previous: totals(prev),
      salesQtyDetails: days,
      productSold: products,
      userWiseSales: staff,
      weekdays,
      brands,
      categories,
      saleTypes,
    });
  } catch (error) {
    console.error("Error fetching sale quantity details:", error);
    res.status(500).json({ error: "Database error" });
  }
};


// 1. Fetch Sales Quantity Details
exports.getSalesQtyDetailsForPrint = async (req, res) => {
  try {
    const { startDate, endDate } = req.body;
    if (!startDate || !endDate) {
      return res.status(400).json({ error: "Start and end dates are required." });
    }
    const staffIds = chosenStaff(req.body);
    const productIds = chosenProducts(req.body);

    let query = `
      SELECT DATE_FORMAT(sale_date, '%Y-%m-%d') AS saleDate,
            COALESCE(SUM(quantity_sold), 0) AS totalQuantitySold
      FROM sales
      WHERE sale_date BETWEEN ? AND ? 
        AND isActive = 1
    `;
    let params = [startDate, endDate];

    if (staffIds.length) {
      query += " AND marketing_staff_id IN (?)";
      params.push(staffIds);
    }

    if (productIds.length) {
      query += " AND product_id IN (?)";
      params.push(productIds);
    }

    const route = await routeCondition(req.body, startDate, endDate, "sale_tracking_Id");
    route.sql.forEach((c) => (query += ` AND ${c}`));
    params.push(...route.params);

    query += `
      GROUP BY DATE_FORMAT(sale_date, '%Y-%m-%d')
      ORDER BY saleDate
    `;

    const [salesQtyDetails] = await pool.query(query, params);

    if (salesQtyDetails.length === 0) {
      return res.status(404).json({ message: "Sale details not found." });
    }

    return res.json({ salesQtyDetails });
  } catch (error) {
    console.error("Error fetching sales quantity details:", error);
    res.status(500).json({ error: "Database error" });
  }
};


// 2. Fetch Products Sold (for the chosen staff, all staff when none is chosen)
exports.getProductwiseDetailsForPrint = async (req, res) => {
  try {
    const { startDate, endDate } = req.body;
    if (!startDate || !endDate) {
      return res.status(400).json({ error: "Start and end dates are required." });
    }
    const staffIds = chosenStaff(req.body);
    const productIds = chosenProducts(req.body);
    const route = await routeCondition(req.body, startDate, endDate, "s.sale_tracking_Id");

    const [productSold] = await pool.query(
      `SELECT p.product_id, p.product_name, SUM(s.quantity_sold) AS totalQuantitySold
       FROM sales s
       INNER JOIN products p ON s.product_id = p.product_id
       WHERE s.sale_date BETWEEN ? AND ?
         AND s.isActive = 1
         ${staffIds.length ? "AND s.marketing_staff_id IN (?)" : ""}
         ${productIds.length ? "AND s.product_id IN (?)" : ""}
         ${route.sql.map((c) => `AND ${c}`).join(" ")}
       GROUP BY p.product_id, p.product_name
       ORDER BY totalQuantitySold DESC`,
      [startDate, endDate, ...(staffIds.length ? [staffIds] : []), ...(productIds.length ? [productIds] : []), ...route.params]
    );

    if (productSold.length === 0) {
      return res.status(404).json({ message: "No sales found in this period." });
    }

    return res.json({ productSold });
  } catch (error) {
    console.error("Error fetching product sales:", error);
    res.status(500).json({ error: "Database error" });
  }
};


// 3. Fetch User-Wise Sales (for the chosen products, all products when none is chosen)
exports.getUserwiseDetailsForPrint = async (req, res) => {
  try {
    const { startDate, endDate } = req.body;
    if (!startDate || !endDate) {
      return res.status(400).json({ error: "Start and end dates are required." });
    }
    const staffIds = chosenStaff(req.body);
    const productIds = chosenProducts(req.body);
    const route = await routeCondition(req.body, startDate, endDate, "s.sale_tracking_Id");

    const [userWiseSales] = await pool.query(
      `SELECT u.user_id, u.name AS userName, SUM(s.quantity_sold) AS totalQuantitySold
       FROM sales s
       INNER JOIN users u ON s.marketing_staff_id = u.user_id
       WHERE s.sale_date BETWEEN ? AND ?
         AND s.isActive = 1
         ${staffIds.length ? "AND s.marketing_staff_id IN (?)" : ""}
         ${productIds.length ? "AND s.product_id IN (?)" : ""}
         ${route.sql.map((c) => `AND ${c}`).join(" ")}
       GROUP BY u.user_id, u.name
       ORDER BY totalQuantitySold DESC`,
      [startDate, endDate, ...(staffIds.length ? [staffIds] : []), ...(productIds.length ? [productIds] : []), ...route.params]
    );

    if (userWiseSales.length === 0) {
      return res.status(404).json({ message: "No user sales found in this period." });
    }

    return res.json({ userWiseSales });
  } catch (error) {
    console.error("Error fetching user-wise sales:", error);
    res.status(500).json({ error: "Database error" });
  }
};

exports.checkInvoiceExists = async (req, res) => {
  try {
   const { invoiceNumber} = req.body;
    const [rows] = await pool.query(
      `
      SELECT invoiceNumber 
      FROM final_sale 
      WHERE invoiceNumber = ?
      LIMIT 1
      `,
      [invoiceNumber]
    );
    console.log(rows)
    if (rows.length > 0) {
      return res.json({ exists: true });
    } else {
      return res.json({ exists: false });
    }

  } catch (err) {
    console.error("Error checking invoice:", err);
    res.status(500).json({ error: "Database error" });

  }

  
};

exports.getLastInvoiceNum = async (req, res) => {
  try {

   const [[nonGst]] = await pool.query(
      `
      SELECT invoiceNumber 
      FROM final_sale 
      WHERE isGstBilling = 0 
      ORDER BY id DESC 
      LIMIT 1
      `
    );

    const [[gst]] = await pool.query(
      `
      SELECT invoiceNumber 
      FROM final_sale 
      WHERE isGstBilling = 1 
      ORDER BY id DESC 
      LIMIT 1
      `
    );
     return res.json( {
      lastNonGstInvoice: nonGst ? nonGst.invoiceNumber : null,
      lastGstInvoice: gst ? gst.invoiceNumber : null
    });

  } catch (err) {
    console.error("Error checking invoice:", err);
    res.status(500).json({ error: "Database error" });

  }

  
};

exports.fetchCustomerCreditAmount = async (req, res) => {
  const { customerId } = req.body;

  if (!customerId) {
    return res
      .status(400)
      .json({ success: false, message: "customerId is required." });
  }

  try {
    const [rows] = await pool.query(
      `
      SELECT 
          c.id AS customerId,
          c.Name AS customerName,
          SUM(
              (fs.TotalAmount - (fs.FuelExpenses + fs.VehcileServiceExpenses + fs.OtherExpenses))
              - fs.AmountPaid
          ) AS totalCredit
      FROM final_sale fs
      JOIN (
          SELECT sale_tracking_Id, MIN(sale_type) AS sale_type
          FROM sales
          GROUP BY sale_tracking_Id
      ) s ON fs.sale_tracking_Id = s.sale_tracking_Id
      JOIN Customers c ON c.id = fs.UserId
      WHERE 
          fs.isActive = 1
          AND s.sale_type != 'marketing'
          AND c.id = ?
      GROUP BY c.id
      `,
      [customerId]
    );

    res.json({
      success: true,
      data: rows[0] || {
        customerId,
        customerName: null,
        totalCredit: 0,
      },
    });
  } catch (error) {
    console.error("Error fetching customer credit:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch customer credit amount",
    });
  }
};



//fetch data for with allocation ID - final sale -ID
exports.fetchSalesDataByIDSaleTrackingID = async (req, res) => {
  try {
    let { saleTrackingId } = req.body;
    // Step 1: Get final sale data
    const [finalSalerows] = await pool.query(
      "SELECT `id`, `sale_tracking_Id`, `TotalAmount`, `UserId`, `DateofTransaction`, `isSettled`, `AmountPaid`, `FuelExpenses`, `VehcileServiceExpenses`, `OtherExpenses`, `invoiceNumber`, COALESCE(`users`.`name`, 'Admin') as addedBy  FROM `final_sale` LEFT JOIN `users` ON `final_sale`.`addedBy` = `users`.`user_id` WHERE   `sale_tracking_Id` = ? AND `final_sale`.`isActive` = 1",
      [saleTrackingId]
    );

    // Check if sale data exists
    if (finalSalerows.length === 0) {
      return res.json({
        success: false,
        message: "No final sale found for given date.",
      });
    }

   // const saleTrackingId = finalSalerows[0].sale_tracking_Id; // Assume first record for simplicity

    // Step 2: Get product sale data
    const [productData] = await pool.query(
      `SELECT 
                s.sale_id, 
                s.sale_type, 
                s.marketing_staff_id, 
                p.product_name,
                p.product_id,
                pp.marketing_selling_price, 
                s.quantity_sold, 
                s.amount_received, 
                s.is_credit, 
                s.sale_tracking_Id, 
                s.sale_date, 
                s.damaged_count, 
                s.is_settled, 
                s.loss_count, 
                s.isActive,
                fs.id  AS final_sale_id,
                u.name
            FROM 
                sales s
            JOIN 
                products p ON s.product_id = p.product_id
            JOIN 
                product_prices pp ON pp.price_id = s.price_id    
            JOIN
                final_sale fs ON s.sale_tracking_Id = fs.sale_tracking_Id
            JOIN 
                users u ON s.marketing_staff_id = u.user_id        
            WHERE 
                 fs.sale_tracking_Id = ?  AND s.isActive = 1 AND fs.isActive = 1`,
      [saleTrackingId]
    );

    // Step 3: Get payment breakdown (using sale_tracking_Id from above)
    const [transactionData] = await pool.query(
      "SELECT SUM(`amount`) AS total, SUM(`UPI`) AS upi, SUM(`Cash`) AS cash, SUM(`Card`) AS card FROM `sales_credit_history` WHERE `sale_tracking_Id` = ?",
      [saleTrackingId]
    );

        // Step 4: Find sale type
    const saleType = productData.length > 0 ? productData[0].sale_type : null;

    // Step 5: Get UserId from final_sale
    const userId = finalSalerows[0].UserId;
    let userDetails = {};

    if (saleType && saleType !== "marketing") {
      // Fetch from customers table
      const [customerRows] = await pool.query(
        "SELECT Name FROM Customers WHERE id = ?",
        [userId]
      );

      userDetails.name = customerRows[0]?.Name || {};

    } else {
      // Fetch from users table
      const [userRows] = await pool.query(
        "SELECT name FROM users WHERE user_id = ?",
        [userId]
      );

      userDetails.name = userRows[0]?.name || {};
    }

    res.json({
      success: true,
      saledata: finalSalerows,
      details: productData,
      payments: transactionData[0] || {},
      saleType: saleType,
      userDetails: userDetails
    });
  } catch (error) {
    console.error("Error fetching daily data:", error);
    res.status(500).json({ success: false, message: "Failed to fetch data" });
  }
};



exports.submitProductReturn = async (req, res) => {
  const { items } = req.body;
  if (!Array.isArray(items)) {
    return res.status(400).json({ error: "Items must be an array" });
  }
  const now = getISTTimestamp();
  let connection;

  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();

    for (const item of items) {

      const saleTrackingId = item.saleTrackingId || null;
      const product_id = item.product_id || null;
      const returned_quantity = Number(item.returned_quantity || 0);
      const return_amount = Number(item.return_amount || 0);
      const added_by = item.added_by || null;

      if (!saleTrackingId || !product_id) {
        console.log("Skipping invalid item:", item);
        continue;
      }

      if (returned_quantity <= 0) continue;
      
      // Get sold quantity
      const [saleData] = await connection.execute(
        `SELECT quantity_sold 
        FROM sales 
        WHERE sale_tracking_Id = ? AND product_id = ?`,
        [saleTrackingId, product_id]
      );

      const quantity_sold = saleData[0]?.quantity_sold || 0;

      // Get already returned
      const [existingReturn] = await connection.execute(
        `SELECT returned_quantity 
        FROM direct_sale_return
        WHERE sale_tracking_Id = ? AND product_id = ?`,
        [saleTrackingId, product_id]
      );

      // const alreadyReturned = existingReturn[0]?.returned_quantity || 0;

      // const remainingQty = quantity_sold - alreadyReturned;

      // if (returned_quantity > remainingQty) {

      //   await connection.rollback();

      //   return res.status(400).json({
      //     error: `Return quantity exceeds remaining quantity. Remaining: ${remainingQty}`
      //   });

      // }

      const [existing] = await connection.execute(
        `SELECT direct_sale_return_id FROM direct_sale_return
         WHERE product_id = ? AND sale_tracking_Id = ?`,
        [product_id, saleTrackingId]
      );

      if (existing.length > 0) {

        await connection.execute(
          `UPDATE direct_sale_return SET
           returned_quantity =  ?,
           return_amount =  ?,
           date = ?
           ,
           added_by = ?
           WHERE product_id = ? AND sale_tracking_Id = ?`,
          [returned_quantity, return_amount, now, added_by, product_id, saleTrackingId]
        );

      } else {

        await connection.execute(
          `INSERT INTO direct_sale_return (
            sale_tracking_Id,
            product_id,
            returned_quantity,
            return_amount,
            date,
            added_by
          ) VALUES (?, ?, ?, ?, NOW(), ?)`,
          [saleTrackingId, product_id, returned_quantity, return_amount, added_by]
        );

      }

      await connection.execute(
        `UPDATE stock SET quantity = quantity + ? WHERE product_id = ?`,
        [returned_quantity, product_id]
      );
    }

    await connection.commit();

    res.status(200).json({
      message: "Returns and stock updated successfully."
    });

  } catch (error) {

    if (connection) await connection.rollback();
    console.error(error);

    res.status(500).json({ error: "Database error" });

  } finally {

    if (connection) connection.release();

  }
};

exports.getGSTInvoiceNumber = async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT * FROM invoive_number_counter WHERE isActive = 1"
    );

    if (!rows.length) {
      return res.status(404).json({ error: "Counter row not found" });
    }
    const data = rows[0];

    const newCounter = data.GST_counter + 1;
    const formattedCounter = String(newCounter).padStart(5, "0");

    const gstInvoiceNumber = `${data.GST_prefix}${formattedCounter}${data.GST_suffix}`;

    res.json({ gstInvoiceNumber });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Database error" });
  }
};

exports.getNGSTInvoiceNumber = async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT * FROM invoive_number_counter WHERE isActive = 1"
    );

    if (!rows.length) {
      return res.status(404).json({ error: "Counter row not found" });
    }
    const data = rows[0];

    const newCounter = data.NGST_counter + 1;
    const formattedCounter = String(newCounter).padStart(5, "0");

    const ngstInvoiceNumber = `${data.NGST_prefix}${formattedCounter}${data.NGST_suffix}`;

    res.json({ ngstInvoiceNumber });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Database error" });
  }
};