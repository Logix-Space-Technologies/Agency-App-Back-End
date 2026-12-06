const pool = require('../config/db');
const { getISTTimestamp, isTooOld, MAX_BACKDATE_DAYS } = require('../utils/dateUtils');
const { logUserActivity } = require("../utils/logUserActivity");
const { coverWaitingRequests } = require("../utils/appCover");
const { assertFreeStock, stockRefusal } = require("../utils/stockGuard");

// Every never-converted daily_stock_allocation row for one product - the
// exact thing that gets summed into "Outstanding Staff Allocation" on the
// Stock History Day Summary. Surfaced so staff can see *which* allocations
// (including any stale placeholder accounts) make up that number, instead
// of it being an opaque total.
exports.getOutstandingAllocationsByProduct = async (req, res) => {
  try {
    const { product_id } = req.body;
    if (!product_id) {
      return res.status(400).json({ error: "product_id is required" });
    }

    const [rows] = await pool.query(
      `SELECT
         dsa.daily_stock_id,
         dsa.marketing_staff_id,
         u.name AS staff_name,
         dsa.date,
         dsa.allocated_quantity
       FROM daily_stock_allocation dsa
       LEFT JOIN users u ON u.user_id = dsa.marketing_staff_id
       WHERE dsa.product_id = ?
         AND dsa.isActive = 1
         AND dsa.converted_to_sales = 0
       ORDER BY dsa.date DESC`,
      [product_id]
    );

    res.json({ data: rows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Database error" });
  }
};


//view all
exports.getAllocationByStaffAndDate = async (req, res) => {

    const { staff_id, date } = req.body;

    if (!staff_id || !date) {
        return res.status(400).json({ message: "staff_id and date are required" });
    }

    try {
        const [rows] = await pool.query(`
            SELECT 
                dsa.daily_stock_id,
                dsa.marketing_staff_id,
                dsa.product_id,
                dsa.allocated_quantity,
                dsa.date,
                dsa.isActive AS allocation_isActive,
                dsa.converted_to_sales,
                
                p.product_name,
                p.category_id,
                p.brand_id,
                p.mrp,
                p.description,
                p.expiry_date,
                p.product_image,
                p.isActive AS product_isActive,

                u.name AS staff_name,
                u.profile_avathar,
                u.role,
                u.phone,
                u.email,
                u.Place_Of_Allocation,
                u.isActive AS user_isActive

            FROM daily_stock_allocation dsa
            JOIN products p ON dsa.product_id = p.product_id
            JOIN users u ON dsa.marketing_staff_id = u.user_id
            WHERE dsa.marketing_staff_id = ? AND dsa.date = ? 
        `, [staff_id, date]);

        res.status(200).json(rows);
    } catch (error) {
        console.error('Error fetching staff allocation:', error);
        res.status(500).json({ message: "Internal server error" });
    }
};




// exports.getAllocationByProductAndDate = async (req, res) => {
//     const { product_id, date } = req.body;

//     if (!product_id || !date) {
//         return res.status(400).json({ message: "product_id and date are required" });
//     }

//     try {
//         const [rows] = await pool.query(`
//             SELECT 
//                 dsa.daily_stock_id,
//                 dsa.marketing_staff_id,
//                 dsa.product_id,
//                 dsa.allocated_quantity,
//                 dsa.date,
//                 dsa.isActive AS allocation_isActive,
//                 dsa.converted_to_sales,

//                 p.product_name,
//                 p.category_id,
//                 p.brand_id,
//                 p.mrp,
//                 p.description,
//                 p.expiry_date,
//                 p.product_image,
//                 p.isActive AS product_isActive,

//                 u.name AS staff_name,
//                 u.profile_avathar,
//                 u.role,
//                 u.phone,
//                 u.email,
//                 u.Place_Of_Allocation,
//                 u.isActive AS user_isActive

//             FROM daily_stock_allocation dsa
//             JOIN products p ON dsa.product_id = p.product_id
//             JOIN users u ON dsa.marketing_staff_id = u.user_id
//             WHERE dsa.product_id = ? AND dsa.date = ?
//         `, [product_id, date]);

//         res.status(200).json(rows);
//     } catch (error) {
//         console.error('Error fetching product allocation:', error);
//         res.status(500).json({ message: "Internal server error" });
//     }
// };

exports.getAllocationByProductAndDate = async (req, res) => {
    const { product_id, date } = req.body;

    if (!product_id || !date) {
        return res.status(400).json({ message: "product_id and date are required" });
    }

    try {
        // 1. Allocation details
        const [allocations] = await pool.query(`
            SELECT 
                dsa.daily_stock_id,
                dsa.marketing_staff_id,
                dsa.product_id,
                dsa.allocated_quantity,
                dsa.date,
                dsa.isActive AS allocation_isActive,
                dsa.converted_to_sales,

                p.product_name,
                p.category_id,
                p.brand_id,
                p.mrp,
                p.description,
                p.expiry_date,
                p.product_image,
                p.isActive AS product_isActive,

                u.name AS staff_name,
                u.profile_avathar,
                u.role,
                u.phone,
                u.email,
                u.Place_Of_Allocation,
                u.isActive AS user_isActive

            FROM daily_stock_allocation dsa
            JOIN products p ON dsa.product_id = p.product_id
            JOIN users u ON dsa.marketing_staff_id = u.user_id
            WHERE dsa.product_id = ? AND dsa.date = ? AND dsa.converted_to_sales = 0 AND dsa.isActive = 1 
        `, [product_id, date]);

        // 2. Sales details
        const [sales] = await pool.query(`
            SELECT 
                s.sale_id,
                s.sale_type,
                s.marketing_staff_id,
                s.product_id,
                s.price_id,
                s.quantity_sold,
                s.amount_received,
                s.is_credit,
                s.sale_tracking_Id,
                s.sale_date,
                s.damaged_count,
                s.loss_count,
                s.is_settled,
                s.isActive,

                u.name AS staff_name,
                u.phone,
                u.email

            FROM sales s
            LEFT JOIN users u ON s.marketing_staff_id = u.user_id
            WHERE s.isActive=1 AND  s.product_id = ? AND s.sale_date = ? 
        `, [product_id, date]);

        // 3. Summary totals
        const total_allocated_quantity = allocations.reduce((sum, row) => sum + row.allocated_quantity, 0);
        const total_sold_quantity = sales.reduce((sum, row) => sum + row.quantity_sold, 0);

        // 4. Final response
        res.status(200).json({
            allocations,
            sales,
            summary: {
                total_allocated_quantity,
                total_sold_quantity
            }
        });

    } catch (error) {
        console.error('Error fetching allocation and sales data:', error);
        res.status(500).json({ message: "Internal server error" });
    }
};


//view all
exports.viewAllDailyStockAllocation = async (req, res) => {
    try {
        const [DSA] = await pool.query('SELECT `daily_stock_id`, `marketing_staff_id`, `product_id`, `allocated_quantity`, `date`, `converted_to_sales` FROM `daily_stock_allocation` WHERE isActive = 1');
        res.json(DSA);
    } catch (error) {
        console.error(error);

        res.status(500).json({ error: 'Database error' });

    }
}

//add dsa
exports.addDailyStockAllocation = async (req, res) => {
    let connection;
    try {
      const { marketing_staff_id, saleDate, allocations, addedBy} = req.body;

      if (!marketing_staff_id) {
        return res.status(400).json({ error: "marketing staff id required" });
      }
      if (!saleDate) {
        return res.status(400).json({ error: "Sale date required" });
      }
      if (isTooOld(saleDate)) {
        return res.status(400).json({ error: `Date cannot be more than ${MAX_BACKDATE_DAYS} days in the past.` });
      }
      if (!Array.isArray(allocations) || allocations.length === 0) {
        return res.status(400).json({ error: "allocations are required" });
      }
      for (const alloc of allocations) {
        if (!alloc.product_id || !alloc.allocated_quantity) {
          return res.status(400).json({ error: "product_id and allocated_quantity required in each allocation" });
        }
      }

      connection = await pool.getConnection();
      await connection.beginTransaction();

      // A row identical to one added seconds ago is a double click: ignore it quietly.
      const skipped = [];
      for (const alloc of allocations) {
        const [[again]] = await connection.query(
          `SELECT COUNT(*) AS n FROM daily_stock_allocation
           WHERE marketing_staff_id = ? AND product_id = ? AND allocated_quantity = ? AND date = ? AND isActive = 1
             AND created >= DATE_SUB(?, INTERVAL 20 SECOND)`,
          [marketing_staff_id, alloc.product_id, alloc.allocated_quantity, saleDate, getISTTimestamp()]
        );
        if (again.n > 0) skipped.push(alloc.product_id);
      }

      // The same item already allocated to this person for this date, at any earlier time: ask before adding more.
      if (req.body.confirmExisting !== true) {
        const wanted = allocations.filter((a) => !skipped.includes(a.product_id)).map((a) => Number(a.product_id));
        if (wanted.length) {
          const [existing] = await connection.query(
            `SELECT d.product_id, p.product_name, SUM(d.allocated_quantity) AS quantity
             FROM daily_stock_allocation d JOIN products p ON p.product_id = d.product_id
             WHERE d.marketing_staff_id = ? AND d.date = ? AND d.isActive = 1 AND d.converted_to_sales = 0
               AND d.allocated_quantity > 0 AND d.product_id IN (?)
             GROUP BY d.product_id, p.product_name`,
            [marketing_staff_id, saleDate, wanted]
          );
          if (existing.length) {
            await connection.rollback();
            connection.release();
            connection = null;
            return res.status(409).json({
              code: "ALLOCATION_EXISTS",
              error: "This item is already allocated to this salesperson for this date.",
              existing: existing.map((e) => ({ product_id: e.product_id, product_name: e.product_name, quantity: Number(e.quantity) })),
            });
          }
        }
      }

      // An allocation takes stock out of the free stock, so there has to be that much free.
      await assertFreeStock(connection, allocations.filter((a) => !skipped.includes(a.product_id)).map((a) => ({ product_id: a.product_id, quantity: a.allocated_quantity })));

      for (const alloc of allocations) {
        const { product_id, allocated_quantity } = alloc;
        if (skipped.includes(product_id)) continue;

        await connection.execute(
          'INSERT INTO `daily_stock_allocation` (`marketing_staff_id`, `product_id`, `allocated_quantity`, `date`, `addedDate`,  `isActive`, `converted_to_sales`, `addedBy`, `created`) VALUES (?, ?, ?, ? ,now(), 1, 0, ?, ?)',
          [marketing_staff_id, product_id, allocated_quantity, saleDate, addedBy, getISTTimestamp()]
        );
      }

      await coverWaitingRequests(connection, marketing_staff_id, saleDate,
        allocations.filter((a) => !skipped.includes(a.product_id)).map((a) => ({ product_id: a.product_id, quantity: a.allocated_quantity })));
      await connection.commit();
      connection.release();
      connection = null;

        await logUserActivity({
        req,
        user_id : addedBy,
        action: `Daily stock allocation added - ${marketing_staff_id}`,
        reference_type: "daily_stock_allocation_batch",
        reference_id: `${marketing_staff_id}|${saleDate}`,
        });

      res.json({ message: skipped.length ? 'daily stock allocations added (a repeated row was ignored)' : 'daily stock allocations added successfully', skipped });
    } catch (error) {
      if (connection) await connection.rollback();
      if (stockRefusal(res, error)) return;
      console.error(error);
      res.status(500).json({ error: 'Database error' });
    } finally {
      if (connection) connection.release();
    }
  };
  
  

//search

exports.searchDailyStockAllocation = async (req, res) => {
    try {
        const { date } = req.body;
        if (!date) return res.status(400).json({ error: " Date  required" });
        const [result] = await pool.query('SELECT `daily_stock_id`, `marketing_staff_id`, `product_id`, `allocated_quantity`, `date` FROM `daily_stock_allocation`  WHERE `date` = ? AND `isActive` = 1',[date]);
        res.json(result);

    }catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Database error' });
    }
}

// search Individual
// exports.searchDailyStockAllocationIndividual = async (req, res) => {
//     try {
//         const { date,marketing_staff_id } = req.body;
//         if (!date) return res.status(400).json({ error: " Date  required" });
        
//         const [result] = await pool.query('SELECT `daily_stock_id`, `marketing_staff_id`, d.`product_id`, p.product_name, p.mrp, ppp.marketing_selling_price,ppp.direct_selling_price,ppp.whole_sale_price ,`allocated_quantity`, `date`,d.`isActive`, d.`converted_to_sales` FROM `daily_stock_allocation` d JOIN products p on p.product_id=d.product_id JOIN product_prices ppp on ppp.product_id=p.product_id  WHERE d.`date` = ? and d.marketing_staff_id=? AND d.`isActive` = 1 and ppp.isActive=1',[date,marketing_staff_id]);
//         res.json(result);

//     }catch (error) {
//         console.error(error);
//         res.status(500).json({ error: 'Database error' });
//     }
// }


// search Individual / Summary
exports.searchDailyStockAllocationIndividual = async (req, res) => {
  try {
    const { date, marketing_staff_id } = req.body;

    if (!date) {
      return res.status(400).json({ error: "Date required" });
    }

    // CASE 1: Date + Staff selected
    if (marketing_staff_id) {

      const [result] = await pool.query(
        `
        SELECT
          d.daily_stock_id,
          d.marketing_staff_id,
          d.product_id,
          p.product_name,
          p.mrp,
          ppp.marketing_selling_price,
          ppp.direct_selling_price,
          ppp.whole_sale_price,
          d.allocated_quantity,
          d.date,
          d.isActive,
          d.converted_to_sales
        FROM daily_stock_allocation d
        JOIN products p
          ON p.product_id = d.product_id
        JOIN product_prices ppp
          ON ppp.product_id = p.product_id
        WHERE
          d.date = ?
          AND d.marketing_staff_id = ?
          AND d.isActive = 1
          AND ppp.isActive = 1
        `,
        [date, marketing_staff_id]
      );

      // Attach the resulting sale/settlement info for rows already converted to a sale,
      // so the frontend can offer edit/print for "Sold" rows. There is no stored FK from
      // daily_stock_allocation to sales/final_sale, so we match by staff + product + date.
      const [saleRows] = await pool.query(
        `
        SELECT
          s.sale_id,
          s.product_id,
          s.quantity_sold,
          s.amount_received,
          s.damaged_count,
          s.loss_count,
          s.is_credit,
          s.sale_tracking_id,
          fs.id AS final_sale_id,
          fs.invoiceNumber,
          fs.TotalAmount,
          fs.AmountPaid,
          fs.FuelExpenses,
          fs.VehcileServiceExpenses,
          fs.OtherExpenses,
          fs.isSettled
        FROM sales s
        JOIN final_sale fs ON fs.sale_tracking_Id = s.sale_tracking_id
        WHERE s.marketing_staff_id = ?
          AND DATE(s.sale_date) = ?
          AND s.sale_type = 'marketing'
          AND s.isActive = 1
          AND fs.isActive = 1
        `,
        [marketing_staff_id, date]
      );

      const saleByProduct = {};
      for (const row of saleRows) {
        saleByProduct[row.product_id] = row;
      }

      const enrichedResult = result.map((row) => {
        const sale = saleByProduct[row.product_id];
        if (!sale) return row;
        return {
          ...row,
          sale_id: sale.sale_id,
          sale_tracking_id: sale.sale_tracking_id,
          final_sale_id: sale.final_sale_id,
          invoiceNumber: sale.invoiceNumber,
          quantity_sold: sale.quantity_sold,
          amount_received: sale.amount_received,
          damaged_count: sale.damaged_count,
          loss_count: sale.loss_count,
          is_credit: sale.is_credit,
          TotalAmount: sale.TotalAmount,
          AmountPaid: sale.AmountPaid,
          FuelExpenses: sale.FuelExpenses,
          VehcileServiceExpenses: sale.VehcileServiceExpenses,
          OtherExpenses: sale.OtherExpenses,
          isSettled: sale.isSettled,
        };
      });

      return res.json({
        type: "details",
        data: enrichedResult
      });
    }

    // CASE 2: Only Date selected
    const [summary] = await pool.query(
      `
      SELECT
        u.user_id,
        u.name,
        d.marketing_staff_id,
        COUNT(d.daily_stock_id) AS total_allocations,
        SUM(
          CASE 
            WHEN d.converted_to_sales = 1 THEN 1
            ELSE 0
          END
        ) AS sold_count,
        SUM(
          CASE 
            WHEN d.converted_to_sales = 0 THEN 1
            ELSE 0
          END
        ) AS pending_count
      FROM daily_stock_allocation d
      JOIN users u
        ON u.user_id = d.marketing_staff_id
      WHERE
        d.date = ?
        AND d.isActive = 1
      GROUP BY d.marketing_staff_id
      ORDER BY u.name ASC
      `,
      [date]
    );

    return res.json({
      type: "summary",
      data: summary
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Database error" });
  }
};
// Soft-deletes allocation rows for one staff+date that were left at Qty 0,
// marked sold, with no sales row at all (a settlement mistake). Rows that
// have any active sale - even a 0-quantity or damage-only one - are kept, so
// Edit/Print for real sales is never affected. Stock is untouched: settled
// allocations never counted toward outstanding stock.
exports.cleanupEmptyAllocations = async (req, res) => {
  try {
    const { marketing_staff_id, date, loggedInUserId } = req.body;
    if (!marketing_staff_id || !date) {
      return res.status(400).json({ error: "marketing_staff_id and date are required" });
    }

    const [result] = await pool.query(
      `UPDATE daily_stock_allocation d
       SET d.isActive = 0
       WHERE d.marketing_staff_id = ? AND d.date = ?
         AND d.isActive = 1 AND d.converted_to_sales = 1 AND d.allocated_quantity = 0
         AND NOT EXISTS (
           SELECT 1 FROM sales s
           WHERE s.marketing_staff_id = d.marketing_staff_id
             AND s.product_id = d.product_id
             AND DATE(s.sale_date) = d.date
             AND s.sale_type = 'marketing' AND s.isActive = 1
         )`,
      [marketing_staff_id, date]
    );

    if (result.affectedRows > 0) {
      await logUserActivity({
        req,
        user_id: loggedInUserId,
        action: `Cleaned up ${result.affectedRows} empty allocation row(s) - ${marketing_staff_id} on ${date}`,
        reference_type: "daily_stock_allocation_batch",
        reference_id: `${marketing_staff_id}|${date}`,
      });
    }

    res.json({ removed: result.affectedRows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Database error" });
  }
};

// delete
exports.deleteDailyStockAllocation = async (req,res)=>{
    try{
        const { dailyStockId, productId, allocatedQuantity, loggedInUserId} = req.body;
        if (!dailyStockId) return res.status(400).json({ error: "Daily stock id is required" });

        if (!productId) return res.status(400).json({ error: "Product id is required" });

        // 0 is valid here: rows left at Qty 0 by a mistaken settlement still need removing.
        if (allocatedQuantity === undefined || allocatedQuantity === null || allocatedQuantity === "" || isNaN(allocatedQuantity)) return res.status(400).json({ error: "Allocated quantity is required and must be a number" });

        const [result] = await pool.query('UPDATE `daily_stock_allocation` SET `isActive` = 0 WHERE `daily_stock_id` = ? AND `product_id` = ?', [dailyStockId, productId]);
        
        if (result.affectedRows === 0 ) {
            return res.status(404).json({ error: 'Record not found or already deleted' });
        }
        // No stock update needed here: allocated_quantity is only a virtual
        // reservation against stock.quantity (see viewAllStocks / addSalesFromDailyAllocation),
        // it was never physically subtracted, so nothing needs to be added back.
        await logUserActivity({
            req,
            user_id :loggedInUserId,
            action: `Allocation data deleted - ${dailyStockId} (daily stock id)`,
            reference_type: "daily_stock_allocation",
            reference_id: dailyStockId,
        });
      res.json({
        message:"Daily stock allocation deleted successfully",
        dailyStockId,
        productId,
        allocatedQuantity,
      });

    }catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Database error' });
    }
}
