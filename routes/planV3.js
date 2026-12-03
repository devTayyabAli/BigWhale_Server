const express = require("express");
const router = express.Router();
const checkIfAuthenticated = require("../middleware/checkIfAuthenticated");
const { getRewardDaysSummary } = require("../services/planV3RewardDays");
const { getWithdrawalInfo } = require("../services/planV3Withdrawal");
const { getCappingStatus } = require("../services/planV3Capping");

/** Logged-in member: remaining reward days, today's amount, totals. */
router.get("/reward-days", checkIfAuthenticated, async (req, res) => {
  try {
    const data = await getRewardDaysSummary(req.user._id);
    return res.status(200).json({ success: true, message: "OK", data });
  } catch (err) {
    console.error("planV3 reward-days:", err?.message);
    return res.status(500).json({ success: false, message: "Failed to load reward days" });
  }
});

/** Logged-in member: rank, share %, available Plan V3 income, locked old balance. */
router.get("/withdrawal-info", checkIfAuthenticated, async (req, res) => {
  try {
    const data = await getWithdrawalInfo(req.user._id);
    return res.status(200).json({ success: true, message: "OK", data });
  } catch (err) {
    console.error("planV3 withdrawal-info:", err?.message);
    return res.status(500).json({ success: false, message: "Failed to load withdrawal info" });
  }
});

/** Logged-in member: earning cap (staked, capacity, earned, remaining, capped). */
router.get("/capping", checkIfAuthenticated, async (req, res) => {
  try {
    const data = await getCappingStatus(req.user._id);
    return res.status(200).json({ success: true, message: "OK", data });
  } catch (err) {
    console.error("planV3 capping:", err?.message);
    return res.status(500).json({ success: false, message: "Failed to load earning cap" });
  }
});

module.exports = router;
