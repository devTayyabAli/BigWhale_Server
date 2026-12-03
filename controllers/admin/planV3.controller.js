/**
 * Admin controls for Plan V3 values (joining stake, daily income %,
 * earning days per joining). Rules live in services/planV3.js.
 */

const planV3 = require("../../services/planV3");
const { PLAN_V3 } = require("../../config/constants");

const ok  = (res, data, message = "OK") => res.status(200).json({ success: true, message, data });
const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });

const getSettings = async (req, res) => {
  try {
    const config = await planV3.getPlanV3Config();
    return ok(res, { config, limits: PLAN_V3.LIMITS, planEnabled: PLAN_V3.ENABLED });
  } catch (err) {
    console.error("admin.planV3.getSettings:", err?.message);
    return bad(res, "Failed to load plan settings", 500);
  }
};

const updateSettings = async (req, res) => {
  try {
    const { config, changes, error } = await planV3.updatePlanV3Config(req.body || {}, req.user);
    if (error) return bad(res, error);
    const message = changes.length ? "Plan settings updated" : "No changes";
    return ok(res, { config, changes, limits: PLAN_V3.LIMITS, planEnabled: PLAN_V3.ENABLED }, message);
  } catch (err) {
    console.error("admin.planV3.updateSettings:", err?.message);
    return bad(res, "Failed to update plan settings", 500);
  }
};

const getHistory = async (req, res) => {
  try {
    return ok(res, await planV3.getPlanV3History());
  } catch (err) {
    console.error("admin.planV3.getHistory:", err?.message);
    return bad(res, "Failed to load change history", 500);
  }
};

module.exports = { getSettings, updateSettings, getHistory };

// ── Plan V3 member tools ──────────────────────────────────────────────────────

const { ObjectId } = require("mongoose").Types;
const User = require("../../models/user.model");
const Grant = require("../../models/planV3RewardGrant.model");
const Payout = require("../../models/planV3RewardPayout.model");
const Withdrawal = require("../../models/withdrawal.model");
const CronLog = require("../../models/cronLogs.model");
const rewardDays = require("../../services/planV3RewardDays");
const capping = require("../../services/planV3Capping");
const planV3Withdrawal = require("../../services/planV3Withdrawal");
const planV3Joining = require("../../services/planV3Joining");
const { momentTimezone } = require("../../helpers/moment");

const adminAudit = (title, detail) =>
  CronLog.create({ title, error: detail }).catch((e) => console.error("planV3 admin audit failed:", e?.message));

const validId = (id, res) => {
  if (!ObjectId.isValid(String(id))) {
    bad(res, "Invalid user id");
    return false;
  }
  return true;
};

/** Everything about one member in Plan V3. */
const getUserPlanV3 = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!validId(userId, res)) return;
    const user = await User.findById(userId)
      .select("email userName walletAddress planV3Joining legacyLockedBalance userRankId")
      .lean();
    if (!user) return bad(res, "User not found", 404);

    const [days, cap, withdrawal, grants, payouts, withdrawals] = await Promise.all([
      rewardDays.getRewardDaysSummary(userId),
      capping.getCappingStatus(userId),
      planV3Withdrawal.getWithdrawalInfo(userId),
      Grant.find({ sponsorId: userId }).sort({ createdAt: -1 }).limit(50).populate("joinerId", "email userName").lean(),
      Payout.find({ sponsorId: userId }).sort({ payDay: -1 }).limit(30).lean(),
      Withdrawal.find({ userId, kind: PLAN_V3.WITHDRAWAL_KIND }).sort({ createdAt: -1 }).limit(30).lean(),
    ]);
    return ok(res, { user, days, capping: cap, withdrawal, grants, payouts, withdrawals });
  } catch (err) {
    console.error("admin.planV3.getUserPlanV3:", err?.message);
    return bad(res, "Failed to load member", 500);
  }
};

/** Members whose joining stake is not done: registered but not staked yet, or (old flow) underpaid / failed / pending. */
const getJoiningIssues = async (req, res) => {
  try {
    const all = ["awaiting_stake", "underpaid", "failed", "pending"];
    const status = all.includes(req.query.status) ? [req.query.status] : all;
    const users = await User.find({ "planV3Joining.status": { $in: status } })
      .select("email userName walletAddress planV3Joining createdAt")
      .sort({ "planV3Joining.updatedAt": -1 })
      .limit(200)
      .lean();
    return ok(res, users);
  } catch (err) {
    console.error("admin.planV3.getJoiningIssues:", err?.message);
    return bad(res, "Failed to load joining issues", 500);
  }
};

/** Retry a failed joining stake (paid members only; underpaid is never staked). */
const retryJoiningStake = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!validId(userId, res)) return;
    const user = await User.findById(userId).select("planV3Joining").lean();
    if (user?.planV3Joining?.status !== "failed") {
      return bad(res, "Only a failed joining stake can be retried.");
    }
    await User.updateOne(
      { _id: userId, "planV3Joining.status": "failed" },
      { $set: { "planV3Joining.status": "pending", "planV3Joining.attempts": 0, "planV3Joining.updatedAt": new Date() } }
    );
    await adminAudit("planV3AdminRetryJoining", `${req.user?.email} retried joining stake for ${userId}`);
    await planV3Joining.ensureJoiningStake(userId).catch(() => {});
    const fresh = await User.findById(userId).select("planV3Joining").lean();
    return ok(res, fresh?.planV3Joining, "Joining stake retry started");
  } catch (err) {
    console.error("admin.planV3.retryJoiningStake:", err?.message);
    return bad(res, "Failed to retry joining stake", 500);
  }
};

/**
 * Give a member extra earning days (a manual grant). Uses the current daily
 * amount unless one is given. Always audited with a reason.
 */
const addRewardDays = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!validId(userId, res)) return;
    const days = Number(req.body?.days);
    const reason = String(req.body?.reason || "").trim();
    if (!Number.isInteger(days) || days < 1 || days > 365) return bad(res, "Days must be a whole number from 1 to 365.");
    if (reason.length < 3) return bad(res, "A reason (at least 3 characters) is required.");
    const user = await User.findById(userId).select("_id").lean();
    if (!user) return bad(res, "User not found", 404);

    const config = await planV3.getPlanV3Config();
    const dailyAmount = req.body?.dailyAmount !== undefined ? Number(req.body.dailyAmount) : config.dailyReward;
    if (!(dailyAmount > 0) || dailyAmount > 10000) return bad(res, "Daily amount must be above 0 and at most 10000 BW.");

    const grant = await Grant.create({
      sponsorId: user._id,
      type: "admin",
      joinerId: user._id,
      joiningStakeId: new ObjectId(), // manual grant: not tied to a joining stake
      joiningStakeAmount: 0,
      dailyRewardPercentage: 0,
      dailyAmount,
      daysTotal: days,
      startDay: momentTimezone().add(1, "day").format("YYYY-MM-DD"),
    });
    await adminAudit(
      "planV3AdminAddDays",
      `${req.user?.email} gave ${userId} ${days} days × ${dailyAmount} BW (grant ${grant._id}). Reason: ${reason}`
    );
    return ok(res, grant, "Earning days added");
  } catch (err) {
    console.error("admin.planV3.addRewardDays:", err?.message);
    return bad(res, "Failed to add earning days", 500);
  }
};

/** Stop a grant's remaining days. Days already paid stay paid. */
const cancelGrant = async (req, res) => {
  try {
    const { grantId } = req.params;
    if (!ObjectId.isValid(String(grantId))) return bad(res, "Invalid grant id");
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 3) return bad(res, "A reason (at least 3 characters) is required.");
    const grant = await Grant.findOneAndUpdate(
      { _id: grantId, status: "active" },
      { $set: { status: "cancelled", completedAt: new Date() } },
      { new: true }
    );
    if (!grant) return bad(res, "Only an active grant can be cancelled.");
    await adminAudit(
      "planV3AdminCancelGrant",
      `${req.user?.email} cancelled grant ${grantId} of ${grant.sponsorId} (${grant.daysTotal - grant.daysPaid} days left). Reason: ${reason}`
    );
    return ok(res, grant, "Remaining days cancelled");
  } catch (err) {
    console.error("admin.planV3.cancelGrant:", err?.message);
    return bad(res, "Failed to cancel grant", 500);
  }
};

/** Daily payout totals for the last N days (default 30). */
const getPayoutReport = async (req, res) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const from = momentTimezone().subtract(days - 1, "day").format("YYYY-MM-DD");
    const rows = await Payout.aggregate([
      { $match: { payDay: { $gte: from } } },
      { $group: { _id: "$payDay", total: { $sum: "$amount" }, payouts: { $sum: 1 }, sponsors: { $addToSet: "$sponsorId" } } },
      { $project: { _id: 0, day: "$_id", total: 1, payouts: 1, sponsors: { $size: "$sponsors" } } },
      { $sort: { day: -1 } },
    ]);
    const [activeGrants, pendingWithdrawals] = await Promise.all([
      Grant.countDocuments({ status: "active" }),
      Withdrawal.countDocuments({ kind: PLAN_V3.WITHDRAWAL_KIND, status: "pending" }),
    ]);
    return ok(res, { rows, activeGrants, pendingWithdrawals });
  } catch (err) {
    console.error("admin.planV3.getPayoutReport:", err?.message);
    return bad(res, "Failed to load payout report", 500);
  }
};

module.exports.getUserPlanV3 = getUserPlanV3;
module.exports.getJoiningIssues = getJoiningIssues;
module.exports.retryJoiningStake = retryJoiningStake;
module.exports.addRewardDays = addRewardDays;
module.exports.cancelGrant = cancelGrant;
module.exports.getPayoutReport = getPayoutReport;
