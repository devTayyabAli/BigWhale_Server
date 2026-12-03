/**
 * planV3Capping.js
 *
 * Plan V3 earning cap.
 *
 *   capacity  = staked BW × cappingPercentage / 100   (default 2000%: 50 BW → 1000 BW)
 *   earned    = Plan V3 reward-day payouts + salary earned since the switch
 *   remaining = capacity − earned
 *
 * Staked BW counts every confirmed stake that backs the member in Plan V3:
 * the joining stake, each restake, and (for members from before the switch)
 * their locked old stakes. When remaining reaches 0, reward days and salary
 * stop until the member stakes again from their own wallet (a restake),
 * which adds the same capacity again.
 *
 * A restake only counts once the on-chain Stake event proves the member's
 * own wallet staked at least the required amount (verifyRestakeTx).
 */

const User = require("../models/user.model");
const Stake = require("../models/stake.model");
const Payout = require("../models/planV3RewardPayout.model");
const UserOtherReward = require("../models/userOtherReward.model");
const CONTRACT_DETAILS = require("../contract/contractInfo");
const { getWeb3 } = require("../contract/index");
const { getPlanV3Config } = require("./planV3");
const { PLAN_V3, STAKE_TYPE, DEFAULT_STATUS, OTHER_REWARD } = require("../config/constants");
const { ObjectId } = require("mongoose").Types;

const round8 = (n) => Number(Number(n).toFixed(8));
const STAKE_EVENT_SIGNATURE = "Stake(address,uint256,address,uint256)";

/** Confirmed stakes that back a member's Plan V3 earning capacity. */
const capitalFilter = (userId) => ({
  userId,
  status: { $in: [DEFAULT_STATUS.ACTIVE, DEFAULT_STATUS.INACTIVE] },
  transactionId: { $ne: null },
  $or: [
    { stakeType: { $in: [STAKE_TYPE.PLAN_V3_JOINING, STAKE_TYPE.PLAN_V3_RESTAKE] } },
    { isLegacyLocked: true },
  ],
});

/** Cap status for one member. */
const getCappingStatus = async (userId, config) => {
  const uid = new ObjectId(String(userId));
  const cfg = config || (await getPlanV3Config());
  const user = await User.findById(uid).select("legacyLockedBalance").lean();
  const isLegacy = Boolean(user?.legacyLockedBalance?.at);
  const since = user?.legacyLockedBalance?.at ? new Date(user.legacyLockedBalance.at) : new Date(0);

  const [capitalAgg, payoutAgg, salaryAgg, joiningStake] = await Promise.all([
    Stake.aggregate([
      { $match: capitalFilter(uid) },
      { $group: { _id: null, total: { $sum: { $ifNull: ["$amount", 0] } } } },
    ]),
    Payout.aggregate([
      { $match: { sponsorId: uid } },
      { $group: { _id: null, total: { $sum: "$amount" } } },
    ]),
    UserOtherReward.aggregate([
      { $match: { userId: uid, type: OTHER_REWARD.SALARY_RANK, createdAt: { $gte: since } } },
      { $group: { _id: null, total: { $sum: { $toDouble: "$amount" } } } },
    ]),
    Stake.exists({
      userId: uid,
      stakeType: STAKE_TYPE.PLAN_V3_JOINING,
      status: { $in: [DEFAULT_STATUS.ACTIVE, DEFAULT_STATUS.INACTIVE] },
      transactionId: { $ne: null },
    }),
  ]);
  // A member who joined in Plan V3 earns nothing until their own joining
  // stake (from their wallet) is confirmed.
  const needsJoiningStake = !isLegacy && !joiningStake;

  const staked = round8(capitalAgg[0]?.total || 0);
  const capacity = round8((staked * cfg.cappingPercentage) / 100);
  const earned = round8((payoutAgg[0]?.total || 0) + (salaryAgg[0]?.total || 0));
  const remaining = round8(Math.max(0, capacity - earned));

  return {
    cappingPercentage: cfg.cappingPercentage,
    staked,
    capacity,
    earned,
    remaining,
    capped: !needsJoiningStake && remaining <= 0,
    needsJoiningStake,
    restakeAmount: cfg.joiningStake,
  };
};

/**
 * Check a restake on-chain: the tx must hold the contract's own Stake event
 * for the member's wallet with at least the required amount.
 */
const verifyRestakeTx = async (txHash, walletAddress, requiredAmount) => {
  if (!txHash || !walletAddress) return { ok: false, reason: "missing tx or wallet" };
  const web3 = getWeb3();
  const receipt = await web3.eth.getTransactionReceipt(txHash);
  if (!receipt) return { ok: false, retry: true, reason: "receipt not available yet" };
  if (!receipt.status) return { ok: false, reason: "tx reverted" };

  const topic = web3.utils.sha3(STAKE_EVENT_SIGNATURE).toLowerCase();
  const trusted = [CONTRACT_DETAILS.staking?.address, CONTRACT_DETAILS.register?.address]
    .filter(Boolean)
    .map((a) => a.toLowerCase());
  const wallet = walletAddress.toLowerCase();

  for (const log of receipt.logs || []) {
    if (log.topics?.[0]?.toLowerCase() !== topic) continue;
    if (!trusted.includes(String(log.address).toLowerCase())) continue;
    const staker = `0x${String(log.topics[1] || "").slice(-40)}`.toLowerCase();
    if (staker !== wallet) continue;
    const decoded = web3.eth.abi.decodeParameters(["uint256", "uint256"], log.data);
    const amount = Number(web3.utils.fromWei(String(decoded[0]), "ether"));
    if (amount + 1e-8 >= Number(requiredAmount)) return { ok: true, amount };
    return { ok: false, reason: `staked ${amount}, required ${requiredAmount}` };
  }
  return { ok: false, reason: "no Stake event for this wallet" };
};

module.exports = { getCappingStatus, verifyRestakeTx };
