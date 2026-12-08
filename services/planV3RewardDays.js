/**
 * planV3RewardDays.js
 *
 * Plan V3 reward days.
 *
 *  • When a new member's joining stake is confirmed, two grants of reward
 *    days are made (default 5 days × 10 BW = 50 BW each): one for their
 *    sponsor and one for the new member themself. The new member can only
 *    withdraw after their own first direct (planV3Withdrawal). Values come
 *    from the admin Plan Settings at that moment and are stored on the grant.
 *  • Every sponsor gets the full days, including members who joined before
 *    Plan V3 (the old 10 BW cap for them was dropped on 2026-12-08;
 *    scripts/planV3UpgradeLegacyGrants.js tops up grants made under it).
 *  • Grants are paid one reward day per calendar day, oldest grant first.
 *    Two joinings give 10 days in a row; the daily amount does not double.
 *  • A grant starts paying the calendar day after the joining.
 *
 * Double-pay protection: a payout row is inserted first under a unique
 * (sponsorId, payDay) index, so a second run on the same day fails on the
 * index. daysPaid is then recounted from the payout rows, so a crash
 * between the two writes can never skip or repeat a day.
 */

const User = require("../models/user.model");
const Grant = require("../models/planV3RewardGrant.model");
const Payout = require("../models/planV3RewardPayout.model");
const CronLog = require("../models/cronLogs.model");
const { getPlanV3Config, dailyRewardFor } = require("./planV3");
const { momentTimezone } = require("../helpers/moment");
const { PLAN_V3, STAKE_TYPE } = require("../config/constants");
const { ObjectId } = require("mongoose").Types;

const DAY_FORMAT = "YYYY-MM-DD";
const round6 = (n) => Number(Number(n).toFixed(6));

const today = () => momentTimezone().format(DAY_FORMAT);
const tomorrow = () => momentTimezone().add(1, "day").format(DAY_FORMAT);

const isDuplicateKey = (err) => err?.code === 11000;

// Production runs with autoIndex off (config/db.js), so the unique indexes
// that stop double grants / double payouts are built here, once, before any
// grant or payout is written. If they cannot be built, nothing is paid.
let indexesReady = null;
const ensureIndexes = () => {
  if (!indexesReady) {
    indexesReady = Promise.all([
      // The first version allowed one grant per joining stake; the joiner's own
      // grant needs a second one. Drop that old index if a test run built it.
      Grant.collection.dropIndex("joiningStakeId_1").catch(() => {}),
    ])
      .then(() => Promise.all([Grant.createIndexes(), Payout.createIndexes()]))
      .catch((err) => {
      indexesReady = null;
      throw new Error(`Plan V3 reward indexes not ready: ${err?.message}`);
    });
  }
  return indexesReady;
};

/**
 * Days and daily amount for a new grant. Legacy sponsors are capped at
 * LEGACY_MAX_REWARD_PER_JOINING in total.
 */
const grantTerms = (stakeAmount, percentage, daysPerJoining, isLegacySponsor) => {
  const fullDaily = dailyRewardFor(stakeAmount, percentage);
  if (!isLegacySponsor) return { dailyAmount: fullDaily, daysTotal: daysPerJoining };

  const cap = PLAN_V3.LEGACY_MAX_REWARD_PER_JOINING;
  const dailyAmount = round6(Math.min(fullDaily, cap));
  const daysTotal = Math.max(1, Math.min(daysPerJoining, Math.floor(cap / dailyAmount)));
  return { dailyAmount, daysTotal };
};

/**
 * Give the sponsor reward days for a confirmed joining stake.
 * Safe to call again for the same stake: one grant per joining stake.
 */
const onJoiningStakeConfirmed = async (stake) => {
  if (!PLAN_V3.ENABLED || stake?.stakeType !== STAKE_TYPE.PLAN_V3_JOINING) return null;
  await ensureIndexes();

  const joinerId = stake.userId?._id || stake.userId;
  const joiner = await User.findById(joinerId).select("_id referredBy").lean();
  if (!joiner) return null;
  const config = await getPlanV3Config();

  const give = async (receiverId, type, isLegacySponsor) => {
    const { dailyAmount, daysTotal } = grantTerms(
      stake.amount,
      config.dailyRewardPercentage,
      config.daysPerJoining,
      isLegacySponsor
    );
    if (!(dailyAmount > 0) || !(daysTotal > 0)) return null;
    try {
      return await Grant.create({
        sponsorId: receiverId,
        type,
        joinerId,
        joiningStakeId: stake._id,
        joiningStakeAmount: stake.amount,
        dailyRewardPercentage: config.dailyRewardPercentage,
        dailyAmount,
        daysTotal,
        isLegacySponsor,
        startDay: tomorrow(),
      });
    } catch (err) {
      if (isDuplicateKey(err)) return null; // already given for this joining
      throw err;
    }
  };

  // The new member's own days (a new member is never a legacy member).
  const self = await give(joiner._id, "self", false);

  // Client rule (2026-12-08): every sponsor, old or new, gets the full days.
  let sponsor = null;
  if (joiner.referredBy) {
    const s = await User.findById(joiner.referredBy).select("_id").lean();
    if (s) sponsor = await give(s._id, "sponsor", false);
  }
  return { self, sponsor };
};

/** Recount a grant's paid days from its payout rows and close it when done. */
const syncGrant = async (grantId) => {
  const grant = await Grant.findById(grantId).select("daysTotal status").lean();
  if (!grant) return;
  const daysPaid = await Payout.countDocuments({ grantId });
  const done = daysPaid >= grant.daysTotal;
  await Grant.updateOne(
    { _id: grantId },
    {
      $set: {
        daysPaid,
        ...(done && grant.status === "active" && { status: "completed", completedAt: new Date() }),
      },
    }
  );
};

/**
 * Pay one reward day to one sponsor, if due.
 * Returns "paid" | "not_due" | "already_paid" | "capped".
 * A capped sponsor's days wait (are not used up) until they stake again;
 * a day that would cross the cap is paid only up to the cap.
 */
const payOneDay = async (sponsorId, day) => {
  const grant = await Grant.findOne({ sponsorId, status: "active", startDay: { $lte: day } })
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  if (!grant) return "not_due";

  const paidSoFar = await Payout.countDocuments({ grantId: grant._id });
  if (paidSoFar >= grant.daysTotal) {
    await syncGrant(grant._id);
    return "not_due";
  }

  const cap = await require("./planV3Capping").getCappingStatus(sponsorId);
  if (cap.capped) return "capped";
  const amount = round6(Math.min(grant.dailyAmount, cap.remaining));

  try {
    await Payout.create({
      sponsorId,
      grantId: grant._id,
      joinerId: grant.joinerId,
      amount,
      payDay: day,
      dayNumber: paidSoFar + 1,
    });
  } catch (err) {
    if (isDuplicateKey(err)) return "already_paid";
    throw err;
  }

  await syncGrant(grant._id);
  return "paid";
};

/** Daily cron: pay every sponsor with an active grant one reward day. */
const payDailyRewards = async () => {
  if (!PLAN_V3.ENABLED) return { sponsors: 0, paid: 0 };
  await ensureIndexes();

  const day = today();
  const sponsorIds = await Grant.distinct("sponsorId", { status: "active", startDay: { $lte: day } });
  let paid = 0;
  let errors = 0;

  for (const sponsorId of sponsorIds) {
    try {
      if ((await payOneDay(sponsorId, day)) === "paid") paid++;
    } catch (err) {
      errors++;
      await CronLog.create({
        title: "planV3DailyReward",
        error: `sponsor ${sponsorId}: ${err?.message}`,
      }).catch(() => {});
    }
  }
  return { sponsors: sponsorIds.length, paid, errors, day };
};

/** What a member sees: remaining days, today's amount, totals. */
const getRewardDaysSummary = async (userId) => {
  const sponsorId = new ObjectId(String(userId));
  const grants = await Grant.find({ sponsorId, status: "active" })
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  const [paidAgg] = await Payout.aggregate([
    { $match: { sponsorId } },
    { $group: { _id: null, total: { $sum: "$amount" }, days: { $sum: 1 } } },
  ]);

  const remainingDays = grants.reduce((n, g) => n + Math.max(0, g.daysTotal - g.daysPaid), 0);
  const remainingAmount = round6(
    grants.reduce((n, g) => n + Math.max(0, g.daysTotal - g.daysPaid) * g.dailyAmount, 0)
  );
  const lastPayout = await Payout.findOne({ sponsorId }).sort({ payDay: -1 }).lean();

  return {
    remainingDays,
    remainingAmount,
    nextDailyAmount: grants[0]?.dailyAmount || 0,
    activeJoinings: grants.length,
    totalEarned: round6(paidAgg?.total || 0),
    daysEarned: paidAgg?.days || 0,
    paidToday: lastPayout?.payDay === today(),
  };
};

/** Total Plan V3 reward income a member has earned (for the withdrawal balance). */
const getTotalRewardIncome = async (userId) => {
  const [agg] = await Payout.aggregate([
    { $match: { sponsorId: new ObjectId(String(userId)) } },
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]);
  return round6(agg?.total || 0);
};

module.exports = {
  grantTerms,
  onJoiningStakeConfirmed,
  payOneDay,
  payDailyRewards,
  getRewardDaysSummary,
  getTotalRewardIncome,
  ensureIndexes,
};
