/**
 * planV3Withdrawal.js
 *
 * Plan V3 withdrawals.
 *
 * Rules:
 *   • at least PLAN_V3.WITHDRAW_MIN_DIRECTS (1) staked direct
 *   • only Plan V3 reward income can be withdrawn; everything earned before
 *     the switch stays locked (it is simply never counted here)
 *   • the member receives their rank's share (Rank 1: 40% … Rank 7: 100%);
 *     the rest of the withdrawal goes to the salary pool
 *
 * Money safety:
 *   • the gross amount is reserved first (a PENDING withdrawal counts
 *     against the balance), so two requests can never spend the same income
 *   • the transfer is linked to the withdrawal through the tx-hash callback;
 *     if the send returns no receipt the withdrawal stays PENDING and the
 *     reconcile cron decides from the chain: confirmed → paid, failed or never
 *     broadcast → released. A withdrawal is never deleted after a send, so a
 *     slow transfer can never be paid twice.
 *   • the salary pool share is distributed once, when the withdrawal is
 *     claimed ACTIVE atomically
 */

const User = require("../models/user.model");
const Withdrawal = require("../models/withdrawal.model");
const Transaction = require("../models/transaction.model");
const CronLog = require("../models/cronLogs.model");
const fastTrack = require("./fastTrack");
const salaryRankService = require("./salaryRank");
const { getTotalRewardIncome } = require("./planV3RewardDays");
const { getPlanV3Config } = require("./planV3");
const { transferFunds, getAdminBlnc, estimateTransferNetworkFee } = require("../helpers/web3");
const { getOwnerWallet } = require("./systemWallet.service");
const { getWeb3 } = require("../contract/index");
const { PLAN_V3, DEFAULT_STATUS, TRANSACTION_STATUS } = require("../config/constants");
const { ObjectId } = require("mongoose").Types;

const KIND = PLAN_V3.WITHDRAWAL_KIND;
const round8 = (n) => Number(Number(n).toFixed(8));

const audit = (detail) =>
  CronLog.create({ title: "planV3Withdrawal", error: detail }).catch(() => {});

/**
 * Member's share (%) for a rank 1..7; 0 below Rank 1. `percentages` comes
 * from the admin Plan Settings (getPlanV3Config().rankUserPercentages).
 */
const userPercentageForRank = (rank, percentages = PLAN_V3.RANK_USER_PERCENTAGES) => {
  const r = Number(rank);
  if (!Number.isInteger(r) || r < 1) return 0;
  return Number(percentages[Math.min(r, percentages.length) - 1]) || 0;
};

/** Split a gross withdrawal into the member's part and the salary pool part. */
const splitForRank = (gross, rank, percentages) => {
  const userPct = userPercentageForRank(rank, percentages);
  const userAmount = round8((gross * userPct) / 100);
  return { userPct, userAmount, poolAmount: round8(gross - userAmount) };
};

/** Gross of every Plan V3 withdrawal that is paid or still in flight. */
const getReservedGross = async (userId) => {
  const [agg] = await Withdrawal.aggregate([
    {
      $match: {
        userId: new ObjectId(String(userId)),
        kind: KIND,
        status: { $in: [DEFAULT_STATUS.PENDING, DEFAULT_STATUS.ACTIVE] },
      },
    },
    { $group: { _id: null, total: { $sum: "$grossAmount" } } },
  ]);
  return round8(agg?.total || 0);
};

/** Everything the withdrawal screen needs. */
const getWithdrawalInfo = async (userId) => {
  const user = await User.findById(userId).select("userRankId legacyLockedBalance").lean();
  const [directs, income, reserved, config] = await Promise.all([
    fastTrack.countStakedDirects(userId),
    getTotalRewardIncome(userId),
    getReservedGross(userId),
    getPlanV3Config(),
  ]);
  // Salary claim (own button, 100%): pre-switch salary stays locked.
  const totals = await require("./withdrawal").calculateTotalWithdrawalAmount(new ObjectId(String(userId)));
  const salaryAvailable = round8(
    Math.max(0, Number(totals?.salaryAvailable || 0) - Number(user?.legacyLockedBalance?.salary || 0))
  );
  const computedRank = (await fastTrack.getRankForDirects(directs)) || 0;
  const rank = Math.max(Number(user?.userRankId) || 0, Number(computedRank) || 0);
  const available = round8(Math.max(0, income - reserved));
  const userPct = userPercentageForRank(rank, config.rankUserPercentages);

  return {
    directs,
    rank,
    userPercentage: userPct,
    salaryPercentage: rank ? 100 - userPct : 0,
    totalIncome: income,
    withdrawn: reserved,
    available,
    minWithdrawal: PLAN_V3.MIN_WITHDRAWAL,
    canWithdraw: directs >= PLAN_V3.WITHDRAW_MIN_DIRECTS && rank >= 1 && available >= PLAN_V3.MIN_WITHDRAWAL,
    lockedIncome: Number(user?.legacyLockedBalance?.income || 0),
    lockedSalary: Number(user?.legacyLockedBalance?.salary || 0),
    rankUserPercentages: config.rankUserPercentages,
    salaryAvailable,
  };
};

/** Mark a withdrawal paid and send its pool share to salary holders (once). */
const finalizeWithdrawal = async (withdrawalId) => {
  const claimed = await Withdrawal.findOneAndUpdate(
    { _id: withdrawalId, kind: KIND, status: DEFAULT_STATUS.PENDING },
    { $set: { status: DEFAULT_STATUS.ACTIVE } },
    { new: true }
  );
  if (!claimed) return false;
  if (claimed.salaryPoolAmount > 0) {
    await salaryRankService
      .distributeSalaryRankReward(claimed.grossAmount, { poolAmount: claimed.salaryPoolAmount })
      .catch((err) => audit(`withdrawal ${withdrawalId}: salary pool failed: ${err?.message}`));
  }
  return true;
};

/** Release a withdrawal that was never paid, so its income is available again. */
const releaseWithdrawal = async (withdrawalId, reason) => {
  const res = await Withdrawal.updateOne(
    { _id: withdrawalId, kind: KIND, status: DEFAULT_STATUS.PENDING },
    { $set: { status: DEFAULT_STATUS.INACTIVE } }
  );
  if (res.modifiedCount) await audit(`withdrawal ${withdrawalId} released: ${reason}`);
};

// transferFunds signs every payout with this gas limit, so the owner wallet
// must hold at least gasPrice × this much BNB or the transfer cannot be sent.
const PAYOUT_GAS_LIMIT = 900000;
const PAUSED_MESSAGE =
  "Withdrawals are paused right now because the payout wallet has no BNB for the network fee. Your balance is safe. Please try again later.";

/**
 * True when the owner wallet can pay the gas for one payout. null when the
 * chain could not be read (the transfer itself then decides).
 */
const hasPayoutGas = async () => {
  try {
    const web3 = getWeb3();
    const owner = await getOwnerWallet().catch(() => ({ address: process.env.KGC_TOKENS_ADMIN_ADDRESS }));
    const address = owner?.address || process.env.KGC_TOKENS_ADMIN_ADDRESS;
    const [balance, gasPrice] = await Promise.all([web3.eth.getBalance(address), web3.eth.getGasPrice()]);
    return BigInt(balance) >= BigInt(gasPrice) * BigInt(PAYOUT_GAS_LIMIT);
  } catch (err) {
    console.error("planV3Withdrawal: gas check failed:", err?.message);
    return null;
  }
};

/**
 * What a withdrawal of `amount` BW would pay, before the member confirms:
 * their rank share, the salary pool part, the network fee taken from their
 * share, and whether payouts can run right now.
 */
const previewWithdrawal = async (userId, amount) => {
  const info = await getWithdrawalInfo(userId);
  const gross = round8(amount);
  const { userPct, userAmount, poolAmount } = splitForRank(gross, info.rank, info.rankUserPercentages);
  const user = await User.findById(userId).select("walletAddress").lean();
  const [networkFee, gasOk] = await Promise.all([
    userAmount > 0 && user?.walletAddress ? estimateTransferNetworkFee(user.walletAddress, userAmount) : 0,
    hasPayoutGas(),
  ]);
  return {
    grossAmount: gross,
    userPercentage: userPct,
    salaryPercentage: round8(100 - userPct),
    userAmount,
    poolAmount,
    networkFee,
    netToWallet: round8(Math.max(0, userAmount - networkFee)),
    available: info.available,
    paused: gasOk === false,
    pausedMessage: gasOk === false ? PAUSED_MESSAGE : null,
  };
};

const fail = (response, message, status = 400) => {
  response.success = false;
  response.message = message;
  response.status = status;
  response.data = {};
  return response;
};

/**
 * Create and pay a Plan V3 withdrawal. `amount` is the gross BW taken from
 * the member's income; the member receives their rank's share of it.
 */
const createPlanV3Withdrawal = async (user, amount, response) => {
  const userId = user._id;

  if (!user.walletAddress || !/^0x[0-9a-fA-F]{40}$/.test(user.walletAddress)) {
    return fail(response, "Add a valid wallet address before withdrawing.");
  }

  const inFlight = await Withdrawal.exists({ userId, kind: KIND, status: DEFAULT_STATUS.PENDING });
  if (inFlight) return fail(response, "A withdrawal is already in progress. Please wait a few minutes.");

  const info = await getWithdrawalInfo(userId);
  if (info.directs < PLAN_V3.WITHDRAW_MIN_DIRECTS) {
    return fail(response, `Add at least ${PLAN_V3.WITHDRAW_MIN_DIRECTS} direct referral to withdraw.`);
  }
  if (info.rank < 1) return fail(response, "Reach Rank 1 to withdraw.");

  const gross = round8(amount);
  if (!Number.isFinite(gross) || gross < PLAN_V3.MIN_WITHDRAWAL) {
    return fail(response, `Minimum withdrawal is ${PLAN_V3.MIN_WITHDRAWAL} BW.`);
  }
  if (gross - info.available > 0.00000001) return fail(response, "Insufficient funds");

  const { userPct, userAmount, poolAmount } = splitForRank(gross, info.rank, info.rankUserPercentages);

  if (userAmount > 0) {
    const adminBlnc = Number(await getAdminBlnc());
    if (adminBlnc < userAmount) {
      return fail(response, "Withdrawals are temporarily unavailable. Please try again later.", 200);
    }
    // No BNB for gas: refuse before anything is reserved.
    if ((await hasPayoutGas()) === false) {
      await audit(`withdrawal refused for ${userId}: payout wallet has no BNB for gas`);
      return fail(response, PAUSED_MESSAGE, 503);
    }
  }

  // Reserve first: from here on this income cannot be spent twice.
  const withdrawal = await Withdrawal.create({
    userId,
    kind: KIND,
    amount: userAmount,
    grossAmount: gross,
    salaryPoolAmount: poolAmount,
    payoutPercentage: userPct,
    requiredJoinings: 0,
    status: DEFAULT_STATUS.PENDING,
  });

  // Rank 7 sends nothing to the pool; a 0% share sends nothing to the user.
  if (!(userAmount > 0)) {
    await finalizeWithdrawal(withdrawal._id);
    response.success = true;
    response.message = "Withdrawal sent to the salary pool.";
    response.status = 201;
    response.data = { grossAmount: gross, userAmount, poolAmount, userPercentage: userPct };
    return response;
  }

  const receipt = await transferFunds(user.walletAddress, userAmount, userId, null, {
    onTransaction: (tx) =>
      Withdrawal.updateOne({ _id: withdrawal._id }, { $set: { transactionId: tx?._id } }),
  }).catch((err) => {
    console.error("planV3Withdrawal: transfer error:", err?.message);
    return null;
  });

  if (receipt?.transactionHash && receipt.status !== false) {
    await Transaction.updateOne(
      { txHash: receipt.transactionHash },
      { $set: { status: TRANSACTION_STATUS.COMPLETED } }
    ).catch(() => {});
    await finalizeWithdrawal(withdrawal._id);
    response.success = true;
    response.message = `Withdrawal sent. You received ${userPct}% (${userAmount} BW); ${poolAmount} BW went to the salary pool.`;
    response.status = 201;
    response.data = { grossAmount: gross, userAmount, poolAmount, userPercentage: userPct };
    return response;
  }

  // Never broadcast (no transaction hash was recorded): give the income back
  // now and tell the member, instead of leaving it reserved.
  const sent = await Withdrawal.findById(withdrawal._id).select("transactionId").lean();
  if (!sent?.transactionId) {
    await releaseWithdrawal(withdrawal._id, "transfer could not be sent");
    return fail(
      response,
      "Withdrawal could not be sent right now. Nothing was taken from your balance. Please try again later.",
      503
    );
  }

  // No receipt: keep it PENDING. The reconcile cron checks the chain and
  // either completes it or releases the income. Never retried here.
  await audit(`withdrawal ${withdrawal._id}: no receipt, left pending for reconcile`);
  response.success = true;
  response.message = "Withdrawal is processing. It will complete or be returned to your balance within a few minutes.";
  response.status = 202;
  response.data = { grossAmount: gross, userAmount, poolAmount, userPercentage: userPct, pending: true };
  return response;
};

/**
 * Cron: settle Plan V3 withdrawals left PENDING.
 *   • tx confirmed  → paid (pool distributed)
 *   • tx failed     → released
 *   • no tx after WITHDRAWAL_RECONCILE_MINUTES → never broadcast → released
 */
const reconcilePendingWithdrawals = async () => {
  if (!PLAN_V3.ENABLED) return { checked: 0 };
  const cutoff = new Date(Date.now() - PLAN_V3.WITHDRAWAL_RECONCILE_MINUTES * 60 * 1000);
  const pending = await Withdrawal.find({
    kind: KIND,
    status: DEFAULT_STATUS.PENDING,
    createdAt: { $lt: cutoff },
  })
    .populate("transactionId")
    .limit(200);

  const web3 = getWeb3();
  let paid = 0;
  let released = 0;
  for (const w of pending) {
    try {
      const txHash = w.transactionId?.txHash;
      if (!txHash) {
        await releaseWithdrawal(w._id, "no transaction was broadcast");
        released++;
        continue;
      }
      const receipt = await web3.eth.getTransactionReceipt(txHash);
      if (!receipt) continue; // still unknown on-chain: check again next run
      if (receipt.status) {
        await Transaction.updateOne({ _id: w.transactionId._id }, { $set: { status: TRANSACTION_STATUS.COMPLETED } });
        if (await finalizeWithdrawal(w._id)) paid++;
      } else {
        await Transaction.updateOne({ _id: w.transactionId._id }, { $set: { status: TRANSACTION_STATUS.FAILED } });
        await releaseWithdrawal(w._id, `transaction ${txHash} failed`);
        released++;
      }
    } catch (err) {
      await audit(`reconcile ${w._id}: ${err?.message}`);
    }
  }
  return { checked: pending.length, paid, released };
};

module.exports = {
  userPercentageForRank,
  splitForRank,
  getWithdrawalInfo,
  createPlanV3Withdrawal,
  previewWithdrawal,
  reconcilePendingWithdrawals,
  finalizeWithdrawal,
};
