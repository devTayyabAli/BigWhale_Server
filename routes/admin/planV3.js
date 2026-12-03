const express = require("express");
const router = express.Router();
const adminMiddleware = require("../../middleware/adminAuth");
const PlanV3Controller = require("../../controllers/admin/planV3.controller");

router.use(adminMiddleware);

router.get("/settings", PlanV3Controller.getSettings);
router.put("/settings", PlanV3Controller.updateSettings);
router.get("/settings/history", PlanV3Controller.getHistory);

router.get("/user/:userId", PlanV3Controller.getUserPlanV3);
router.post("/user/:userId/retry-joining", PlanV3Controller.retryJoiningStake);
router.post("/user/:userId/reward-days", PlanV3Controller.addRewardDays);
router.post("/grants/:grantId/cancel", PlanV3Controller.cancelGrant);
router.get("/joining-issues", PlanV3Controller.getJoiningIssues);
router.get("/payout-report", PlanV3Controller.getPayoutReport);

module.exports = router;
