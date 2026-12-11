const express = require("express");
const router = express.Router();
const c = require("../controllers/appAdminController");
const d = require("../controllers/appSettlementController");
const e = require("../controllers/appDayController");
const corr = require("../controllers/appCorrectionController");
const waive = require("../controllers/appWaiveController");
const clr = require("../controllers/appClearCreditController");

router.post("/routes", c.listRoutes);
router.post("/routes/save", c.saveRoute);
router.post("/routes/delete", c.deleteRoute);

router.post("/staff", c.listStaff);
router.post("/staff/routes", c.setStaffRoutes);

router.post("/shops", c.listShops);
router.post("/shops/dues-report", c.duesReport);
router.post("/shops/not-visited", c.notVisitedShops);
router.post("/credits/overview", waive.overview);
router.post("/credits/staff", waive.staffCredits);
router.post("/credits/waive", waive.waive);
router.post("/credits/reverse", waive.reverse);
router.post("/credits/history", waive.history);
router.post("/credits/statement", waive.statement);
router.post("/credits/clear/preview", clr.preview);
router.post("/credits/clear/apply", clr.apply);
router.post("/credits/clear/list", clr.list);
router.post("/credits/clear/shop-report", clr.shopReport);
router.post("/credits/clear/revoke", clr.revoke);
router.post("/shops/save", c.saveShop);
router.post("/shops/delete", c.deleteShop);

router.post("/logs", c.listLogs);
router.post("/logs/purge", c.purgeLogs);

router.post("/invoices", c.listInvoices);
router.post("/invoices/detail", c.invoiceDetail);
router.post("/invoices/products", c.invoiceProducts);
router.post("/invoices/update", c.updateInvoice);
router.post("/invoices/settle", c.settleInvoices);
router.post("/invoices/reject", c.rejectInvoice);
router.post("/invoices/delete", corr.deleteBill);
router.post("/invoices/change-item", corr.changeItem);
router.post("/corrections", corr.list);
router.post("/corrections/count", corr.openCount);
router.post("/corrections/dismiss", corr.dismiss);

router.post("/vehicles", e.listVehicles);
router.post("/vehicles/km", e.vehicleKmLog);
router.post("/vehicles/fuel", e.fuelBills);
router.post("/vehicles/save", e.saveVehicle);
router.post("/vehicles/delete", e.deleteVehicle);

router.post("/self-allocations", e.listSelfAllocations);
router.post("/self-allocations/verify", e.verifySelfAllocation);
router.post("/self-allocations/reject", e.rejectSelfAllocation);

router.post("/settlement/overview", d.overview);
router.post("/settlement/preview", d.previewDay);
router.post("/settlement/settle", d.settleDay);
router.post("/settlement/allocate", d.topUpAllocation);
router.post("/settlement/remove-item", d.removeUnallocatedItem);
router.post("/settlement/list", d.listSettlements);
router.post("/settlement/detail", d.settlementDetail);
router.post("/settlement/undo", d.undoDay);
router.post("/settlement/dues-held", d.duesHeld);
router.post("/settlement/dues-receive", d.receiveDues);
router.post("/settlement/dues-receive-undo", d.undoReceiveDues);

module.exports = router;
