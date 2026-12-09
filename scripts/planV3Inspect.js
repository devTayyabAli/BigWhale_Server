/**
 * Plan V3 — read-only check of one member. Changes nothing.
 *
 *   node scripts/planV3Inspect.js <userName | email | wallet | userId>
 */
require("dotenv").config();
const mongoose = require("mongoose");
const User = require("../models/user.model");
const Stake = require("../models/stake.model");
const Rank = require("../models/rank.model");
const Grant = require("../models/planV3RewardGrant.model");
const Payout = require("../models/planV3RewardPayout.model");
const Withdrawal = require("../models/withdrawal.model");
const CronLog = require("../models/cronLogs.model");
const { getWithdrawalInfo } = require("../services/planV3Withdrawal");
const { getRewardDaysSummary } = require("../services/planV3RewardDays");
const { getCappingStatus } = require("../services/planV3Capping");
const { PLAN_V3 } = require("../config/constants");

const q = process.argv[2];

const run = async () => {
  if (!q) {
    console.error("Usage: node scripts/planV3Inspect.js <userName | email | wallet | userId>");
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_DATABASE_BASE_URI, { serverSelectionTimeoutMS: 10000 });
  console.log(`PLAN_V3 env: ${process.env.PLAN_V3} (enabled: ${PLAN_V3.ENABLED})`);

  const or = [{ userName: q }, { email: q }, { walletAddress: new RegExp(`^${q}$`, "i") }];
  if (mongoose.Types.ObjectId.isValid(q)) or.push({ _id: q });
  const user = await User.findOne({ $or: or }).lean();
  if (!user) {
    console.log("User not found");
    return mongoose.disconnect();
  }

  console.log("\nUser:", {
    id: String(user._id),
    userName: user.userName,
    status: user.status,
    userRankId: user.userRankId,
    referredBy: user.referredBy ? String(user.referredBy) : null,
    planV3Joining: user.planV3Joining,
    legacyLockedBalance: user.legacyLockedBalance,
    createdAt: user.createdAt,
  });

  const directs = await User.find({ referredBy: user._id }).select("_id status").lean();
  const directIds = directs.map((d) => d._id);
  const stakedDirects = (await Stake.distinct("userId", {
    userId: { $in: directIds },
    status: { $in: ["active", "inactive"] },
    transactionId: { $ne: null },
  })).length;
  console.log(`\nDirects: ${directs.length} registered, ${stakedDirects} staked`);

  const ranks = await Rank.find().select("starKey directTeam").sort({ starKey: 1 }).lean();
  console.log("Rank targets:", ranks.map((r) => `${r.starKey}:${r.directTeam}`).join("  "));

  const stakes = await Stake.find({ userId: user._id })
    .select("amount status stakeType isLegacyLocked transactionId createdAt")
    .sort({ createdAt: -1 })
    .limit(10)
    .lean();
  console.log("\nLast stakes:");
  for (const s of stakes) {
    console.log(`  ${s.createdAt?.toISOString()} ${s.amount} BW ${s.status} ${s.stakeType || "legacy"}${s.isLegacyLocked ? " locked" : ""}${s.transactionId ? "" : " (no tx)"}`);
  }

  const grants = await Grant.find({ sponsorId: user._id }).sort({ createdAt: 1 }).lean();
  console.log("\nGrants:");
  for (const g of grants) {
    console.log(`  ${g.createdAt?.toISOString()} ${g.type} ${g.daysPaid}/${g.daysTotal} days × ${g.dailyAmount} BW ${g.status}${g.isLegacySponsor ? " legacy" : ""} start ${g.startDay}`);
  }
  console.log("Payouts:", await Payout.countDocuments({ sponsorId: user._id }));

  console.log("\nReward days summary:", await getRewardDaysSummary(user._id).catch((e) => `ERROR ${e.message}`));
  console.log("Capping:", await getCappingStatus(user._id).catch((e) => `ERROR ${e.message}`));

  const ws = await Withdrawal.find({ userId: user._id }).sort({ createdAt: -1 }).limit(5).populate("transactionId").lean();
  console.log("\nLast withdrawals:");
  for (const w of ws) {
    console.log(`  ${w.createdAt?.toISOString()} kind=${w.kind || "-"} status=${w.status} gross=${w.grossAmount ?? "-"} toMember=${w.amount} pool=${w.salaryPoolAmount ?? "-"} pct=${w.payoutPercentage ?? "-"} tx=${w.transactionId?.txHash || "none"} txStatus=${w.transactionId?.status || "-"}`);
  }
  console.log("Withdrawal info:", await getWithdrawalInfo(user._id).catch((e) => `ERROR ${e.message}`));

  const logs = await CronLog.find({ title: /planV3Withdrawal/ }).sort({ createdAt: -1 }).limit(5).lean();
  console.log("\nLast Plan V3 withdrawal logs:");
  for (const l of logs) console.log(`  ${l.createdAt?.toISOString()} ${l.title}: ${String(l.error || "").slice(0, 300)}`);

  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("Failed:", err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
