// Which posted sales belong to some routes. A route is a set of shops, so a sale belongs to a route when it was billed
// to a shop on it: a phone bill carries its shop, an office sale carries the customer a shop is linked to. Sales tied to
// no shop (other office customers, a salesperson's damage / loss / shortage entries) belong to no route.
const trackingIdsForRoutes = async (db, routeIds, fromDate, toDate) => {
  const [bills] = await db.query(
    `SELECT i.final_sale_tracking_id AS t, sh.route_id FROM app_invoices i JOIN app_shops sh ON sh.shop_id = i.shop_id
     WHERE i.final_sale_tracking_id IS NOT NULL AND i.invoice_date BETWEEN ? AND ?`,
    [fromDate, toDate]
  );
  const [office] = await db.query(
    `SELECT DISTINCT x.sale_tracking_Id AS t FROM sales x
     JOIN final_sale fs ON fs.sale_tracking_Id = x.sale_tracking_Id
     JOIN app_shops sh ON sh.customer_id = fs.UserId
     WHERE x.sale_date BETWEEN ? AND ? AND x.isActive = 1 AND x.sale_type <> 'marketing' AND sh.route_id IN (?)`,
    [fromDate, toDate, routeIds]
  );
  const wanted = new Set(routeIds.map(Number));
  const phone = new Set(bills.map((b) => String(b.t)));
  return [
    ...bills.filter((b) => wanted.has(Number(b.route_id))).map((b) => String(b.t)),
    // A phone bill is placed by its own shop only, not again by its customer.
    ...office.map((o) => String(o.t)).filter((t) => !phone.has(t)),
  ];
};

module.exports = { trackingIdsForRoutes };
