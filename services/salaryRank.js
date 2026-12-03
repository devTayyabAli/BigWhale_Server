/**
 * salaryRank.js
 *
 * Salary Rank Distribution Service
 *
 * How it works:
 *  On every withdrawal, FAST_TRACK.SALARY_POOL_PERCENTAGE of the amount forms
 *  the salary pool. Each Rank document stores the TOTAL pool share a holder of
 *  that rank earns (what the Rank Status banner shows):
 *    Rank 1 → 10%   Rank 2 → 20%   Rank 3 → 30%   Rank 4 → 42.5%
 *    Rank 5 → 57.5% Rank 6 → 75%   Rank 7 → 100%
 *  A holder of rank N also qualifies for every lower rank, so each rank's own
 *  slice of the pool is the step from the previous rank:
 *    10, 10, 10, 12.5, 15, 17.5, 25   (total = 100% of the pool)
 *
 *  Ranks with eligible holders receive their slice in full. The slices total
 *  100%, so the pool is never overpaid; if an admin edit pushes the total
 *  above 100% every achieved rank is scaled down proportionally.
 *    e.g. only Rank 1 & 2 achieved → 10% + 10% of the pool is paid out
 *         all 7 achieved → the whole pool is paid out
 *
 *  If multiple users hold the same rank they SPLIT that rank's pool equally.
 *
 *  Pool money that is not paid out (unachieved ranks / cap remainder) is
 *  logged as "unachieved" — to be credited to the company/liquidity wallet.
 *
 *  Distribution is fire-and-forget; failures are logged but never
 *  block or roll back the underlying withdrawal.
 */

const Rank            = require("../models/rank.model");
const User            = require("../models/user.model");
const Stake           = require("../models/stake.model");
const UserOtherReward = require("../models/userOtherReward.model");
const UserStakeReward = require("../models/userStakingReward.model");
const fastTrack       = require("./fastTrack");
const { OTHER_REWARD, DEFAULT_STATUS, SETTING, STAKE_TYPE, FAST_TRACK, PLAN_V3 } = require("../config/constants");
const { getSettingsWithKeys } = require("../helpers/setting");

/**
 * Side-effect-free eligibility check for a salary rank holder.
 *  1. Must be "staked": active stake OR fast-track stake paid within the
 *     re-stake grace window (fastTrack.hasQualifyingStake).
 *  2. Legacy capping: only LEGACY active stakes build the cap, and only
 *     legacy staking rewards count against it. Fast-track-only holders have
 *     cappingAmount = 0 → never capped.
 */
const isHolderEligible = async (holderId, cappingSettings) => {
  // Plan V3: one earning cap (2000% by default) for reward days + salary.
  if (PLAN_V3.ENABLED) {
    const cap = await require("./planV3Capping").getCappingStatus(holderId);
    return !cap.capped;
  }
  const staked = await fastTrack.hasQualifyingStake(holderId);
  if (!staked) {
    console.log(`distributeSalaryRankReward: userId=${holderId} skipped — no qualifying stake.`);
    return false;
  }

  const holderUser = await User.findById(holderId)
    .select("userRankId lastCappingReachedAt")
    .lean();

  const cappingFormula = holderUser?.userRankId === null
    ? (Number(cappingSettings[SETTING.NORMAL_CAPPING]) || 2)
    : (Number(cappingSettings[SETTING.MARKET_CAPPING])  || 3);

  const [stakeAgg, fastTrackStakeIds] = await Promise.all([
    Stake.aggregate([
      {
        $match: {
          userId: holderId,
          status: DEFAULT_STATUS.ACTIVE,
          stakeType: { $ne: STAKE_TYPE.FAST_TRACK_2X },
        },
      },
      { $group: { _id: null, total: { $sum: { $ifNull: ["$amount", 0] } } } },
    ]),
    Stake.distinct("_id", { userId: holderId, stakeType: STAKE_TYPE.FAST_TRACK_2X }),
  ]);

  const totalLegacyStake = stakeAgg.length > 0 ? stakeAgg[0].total : 0;
  const cappingAmount    = totalLegacyStake * cappingFormula;
  if (cappingAmount <= 0) return true; // fast-track only → no cap

  const earnSince  = holderUser?.lastCappingReachedAt || null;
  const matchFilter = {
    userId: holderId,
    ...(earnSince && { createdAt: { $gte: new Date(earnSince) } }),
    ...(fastTrackStakeIds.length > 0 && { stakeId: { $nin: fastTrackStakeIds } }),
  };
  const rewardAgg = await UserStakeReward.aggregate([
    { $match: matchFilter },
    { $group: { _id: null, total: { $sum: { $ifNull: ["$amount", 0] } } } },
  ]);
  const earnAmount = rewardAgg.length > 0 ? rewardAgg[0].total : 0;

  if (earnAmount >= cappingAmount) {
    console.log(
      `distributeSalaryRankReward: userId=${holderId} skipped — capped ` +
      `(earned ${earnAmount} >= cap ${cappingAmount}).`
    );
    return false;
  }
  return true;
};

/**
 * Distribute salary rank rewards for a single confirmed withdrawal.
 *
 * @param {number} totalWithdrawalAmount  - The FULL withdrawal amount (BW)
 *                                          before the 80/20 split.
 * @returns {Promise<{ distributed: number, unachieved: number, poolAmount: number, scale: number }>}
 */
const distributeSalaryRankReward = async (totalWithdrawalAmount, { poolAmount: poolOverride } = {}) => {
  const total = Number(totalWithdrawalAmount);
  if (!total || total <= 0) {
    return { distributed: 0, unachieved: 0, poolAmount: 0, scale: 1 };
  }

  // The only money available for salaries: the retained fee. Plan V3 passes
  // the pool amount itself, because its share depends on the member's rank.
  const poolAmount = Number.isFinite(Number(poolOverride))
    ? Number(Number(poolOverride).toFixed(8))
    : Number((total * (FAST_TRACK.SALARY_POOL_PERCENTAGE / 100)).toFixed(8));
  if (!(poolAmount > 0)) {
    return { distributed: 0, unachieved: 0, poolAmount: 0, scale: 1 };
  }

  try {
    // ── 1. Load all salary ranks ordered by starKey ──────────────────────
    const ranks = await Rank.find({}).sort({ starKey: 1 }).lean();
    if (!ranks || ranks.length === 0) {
      console.warn("distributeSalaryRankReward: no ranks found in DB — skipping.");
      return { distributed: 0, unachieved: poolAmount, poolAmount, scale: 1 };
    }

    const cappingSettings = await getSettingsWithKeys([
      SETTING.NORMAL_CAPPING,
      SETTING.MARKET_CAPPING,
    ]);

    // ── 2. Resolve eligible holders + nominal share per rank ─────────────
    const achieved = []; // { rank, pct, nominal, holders[] }
    let previousTotal = 0;
    for (const rank of ranks) {
      // rewardPercentage is the running total; this rank's slice is the step up.
      const total_pct = Number(rank.rewardPercentage) || 0;
      const pct = Number(Math.max(0, total_pct - previousTotal).toFixed(4));
      previousTotal = Math.max(previousTotal, total_pct);
      if (pct <= 0 || rank.starKey == null || isNaN(rank.starKey)) {
        console.warn(`distributeSalaryRankReward: rank _id=${rank._id} has invalid starKey/rewardPercentage — skipping.`);
        continue;
      }

      // userRankId stores the starKey of the highest achieved rank; a user
      // qualifies for every rank at or below their own.
      const candidates = await User.find({
        status: DEFAULT_STATUS.ACTIVE,
        userRankId: { $gte: rank.starKey },
      })
        .select("_id")
        .lean();

      const holders = [];
      await Promise.all(
        candidates.map(async (c) => {
          if (await isHolderEligible(c._id, cappingSettings)) holders.push(c._id);
        })
      );

      if (holders.length === 0) {
        console.log(`distributeSalaryRankReward: rank ${rank.starKey} (${pct}%) has no eligible holders.`);
        continue;
      }

      achieved.push({
        rank,
        pct,
        nominal: Number((poolAmount * (pct / 100)).toFixed(8)),
        holders,
      });
    }

    // ── 3. Solvency cap: never pay out more than the pool ────────────────
    const nominalSum = achieved.reduce((s, a) => s + a.nominal, 0);
    const scale = nominalSum > poolAmount && nominalSum > 0 ? poolAmount / nominalSum : 1;

    // ── 4. Build reward docs ─────────────────────────────────────────────
    const rewardDocs = [];
    let totalDistributed = 0;

    // Plan V3: never pay a holder past their earning cap (tracked across
    // every rank slice they receive in this distribution).
    const capRemaining = new Map();
    if (PLAN_V3.ENABLED) {
      const { getCappingStatus } = require("./planV3Capping");
      const ids = [...new Set(achieved.flatMap((a) => a.holders.map(String)))];
      for (const id of ids) capRemaining.set(id, (await getCappingStatus(id)).remaining);
    }

    for (const a of achieved) {
      const rankPoolAmount = Number((a.nominal * scale).toFixed(8));
      const perUserAmount  = Number((rankPoolAmount / a.holders.length).toFixed(8));
      if (perUserAmount <= 0) continue;

      let rankPaid = 0;
      for (const holderId of a.holders) {
        let amount = perUserAmount;
        if (PLAN_V3.ENABLED) {
          const left = capRemaining.get(String(holderId)) || 0;
          amount = Number(Math.min(amount, left).toFixed(8));
          capRemaining.set(String(holderId), Number((left - amount).toFixed(8)));
          if (amount <= 0) continue;
        }
        rewardDocs.push({
          userId:           holderId,
          type:             OTHER_REWARD.SALARY_RANK,
          amount:           String(amount),
          rankId:           a.rank._id,
          rewardPercentage: a.pct,
        });
        rankPaid += amount;
      }
      totalDistributed = Number((totalDistributed + rankPaid).toFixed(8));

      console.log(
        `distributeSalaryRankReward: rank ${a.rank.starKey} (${a.pct}%${scale < 1 ? ` ×${scale.toFixed(4)}` : ""}) — ` +
        `${rankPoolAmount} BW split among ${a.holders.length} holder(s) = ${perUserAmount} BW each.`
      );
    }

    const totalUnachieved = Number(Math.max(0, poolAmount - totalDistributed).toFixed(8));

    // ── 5. Bulk-insert ───────────────────────────────────────────────────
    if (rewardDocs.length > 0) {
      await UserOtherReward.insertMany(rewardDocs, { ordered: false }).catch((err) => {
        if (err.code !== 11000) throw err;
        console.warn(`distributeSalaryRankReward: ${err.writeErrors?.length ?? "some"} duplicate(s) skipped.`);
      });
    }

    console.log(
      `✅ distributeSalaryRankReward: withdrawal ${total} BW → pool ${poolAmount} BW | ` +
      `distributed ${totalDistributed} BW to ${rewardDocs.length} holder(s) | ` +
      `unachieved → company ${totalUnachieved} BW${scale < 1 ? ` | cap scale ${scale.toFixed(4)}` : ""}`
    );

    return { distributed: totalDistributed, unachieved: totalUnachieved, poolAmount, scale };
  } catch (err) {
    console.error("distributeSalaryRankReward: error —", err?.message);
    throw err;
  }
};

module.exports = { distributeSalaryRankReward, isHolderEligible };
