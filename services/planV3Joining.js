/**
 * planV3Joining.js
 *
 * Plan V3 joining: the member registers for $5 (contract unchanged), then
 * stakes the joining amount (50 BW) from their own wallet on the Stake page.
 * services/stake.js verifies that stake on-chain and marks it PLAN_V3_JOINING.
 * Registration only records status "awaiting_stake" here.
 *
 * (ensureJoiningStake / retryPendingJoiningStakes below belong to the earlier
 * design where the server staked for the member from the owner wallet. They
 * only act on status "pending", which the current flow never sets.)
 *
 * Joining stake rules:
 *   • exactly one per member (stakeType PLAN_V3_JOINING)
 *   • locked for life: lifetimeLocked = true, endDate far in the future,
 *     never expires and there is no unstake path on the server
 *   • earns nothing itself; it only counts as a confirmed direct for the
 *     sponsor (ranks, reward days)
 *
 * Safety:
 *   • the stake is only sent when the fee read from the on-chain Register
 *     event covers registration fee + joining stake; otherwise the member is
 *     marked "underpaid" and nothing is staked
 *   • onChainRequestedAt is claimed atomically, so the on-chain stake is
 *     sent at most once even if the event and the cron race
 *   • a failed send is retried only after CLAIM_STALE_MS with still no
 *     Transaction linked (the tx hash callback links it), so a slow
 *     broadcast is never sent twice; up to JOINING_STAKE_MAX_ATTEMPTS
 */

const Stake = require("../models/stake.model");
const User = require("../models/user.model");
const CronLog = require("../models/cronLogs.model");
const CONTRACT_DETAILS = require("../contract/contractInfo");
const { getWeb3 } = require("../contract/index");
const { stakeTokenOnChain } = require("../helpers/web3");
const { getPlanV3Config } = require("./planV3");
const { PLAN_V3, STAKE_TYPE, DEFAULT_STATUS } = require("../config/constants");

const FAR_FUTURE = new Date("9999-12-31T00:00:00.000Z");
// A send that left no Transaction after this long was never broadcast.
const CLAIM_STALE_MS = 10 * 60 * 1000;
const REGISTER_EVENT_SIGNATURE = "Register(address,address,uint256)";

const audit = (detail) =>
  CronLog.create({ title: "planV3JoiningStake", error: detail }).catch(() => {});

// autoIndex is off in production: build the one-joining-stake-per-member
// index here before the first joining stake is written.
let indexReady = null;
const ensureIndex = () => {
  if (!indexReady) {
    indexReady = Stake.collection
      .createIndex(
        { userId: 1, stakeType: 1 },
        {
          unique: true,
          name: "one_plan_v3_joining_stake_per_user",
          partialFilterExpression: { stakeType: STAKE_TYPE.PLAN_V3_JOINING },
        }
      )
      .catch((err) => {
        indexReady = null;
        throw new Error(`Plan V3 joining index not ready: ${err?.message}`);
      });
  }
  return indexReady;
};

const setJoining = (userId, fields) => {
  const $set = { "planV3Joining.updatedAt": new Date() };
  for (const [k, v] of Object.entries(fields)) $set[`planV3Joining.${k}`] = v;
  return User.updateOne({ _id: userId }, { $set });
};

/**
 * USD fee actually paid in a registration tx, read from the contract's own
 * Register event. Returns null if the event is not found.
 */
const getPaidRegistrationFee = async (txHash) => {
  const web3 = getWeb3();
  const receipt = await web3.eth.getTransactionReceipt(txHash);
  if (!receipt?.status) return null;

  const topic = web3.utils.sha3(REGISTER_EVENT_SIGNATURE).toLowerCase();
  const trusted = [CONTRACT_DETAILS.register?.address, CONTRACT_DETAILS.staking?.address]
    .filter(Boolean)
    .map((a) => a.toLowerCase());

  const log = (receipt.logs || []).find(
    (l) => l.topics?.[0]?.toLowerCase() === topic && trusted.includes(String(l.address).toLowerCase())
  );
  if (!log) return null;

  const feeWei = web3.eth.abi.decodeParameter("uint256", log.data);
  return Number(web3.utils.fromWei(String(feeWei), "ether"));
};

/** USD the member must pay to join under the current settings. */
const getRequiredJoiningFee = async () => {
  const { joiningStake } = await getPlanV3Config();
  const requiredFee = Number((PLAN_V3.REGISTRATION_FEE + joiningStake * PLAN_V3.BW_USD_PRICE).toFixed(6));
  return { joiningStake, requiredFee };
};

/**
 * Called once the registration tx is confirmed (handleRegisterEvent).
 * Records the paid fee and, when it covers the joining stake, stakes it.
 */
const onRegistrationConfirmed = async (user, txHash) => {
  if (!PLAN_V3.ENABLED || !user?._id) return;

  const fresh = await User.findById(user._id).select("planV3Joining").lean();
  if (fresh?.planV3Joining?.status) return; // already handled

  // Registration stays $5 (contract unchanged). The member now stakes the
  // joining amount from their own wallet on the Stake page; that stake is
  // verified on-chain (services/stake.js) before any earning days are given.
  const { joiningStake } = await getRequiredJoiningFee();
  const paidFee = await getPaidRegistrationFee(txHash).catch(() => null);
  await setJoining(user._id, {
    status: "awaiting_stake",
    paidFee,
    requiredFee: PLAN_V3.REGISTRATION_FEE,
    stakeAmount: joiningStake,
  });
};

/**
 * Make sure the member's joining stake exists and was sent on-chain.
 * Safe to call any number of times.
 */
const ensureJoiningStake = async (userId) => {
  const user = await User.findById(userId).select("walletAddress planV3Joining").lean();
  const joining = user?.planV3Joining;
  if (!joining || joining.status !== "pending") return;

  if (!user.walletAddress) {
    await setJoining(userId, { lastError: "No wallet address" });
    return;
  }

  // One joining stake per member: create it once, then reuse it. The unique
  // index turns a concurrent second insert into a duplicate-key error.
  await ensureIndex();
  const joiningFilter = { userId, stakeType: STAKE_TYPE.PLAN_V3_JOINING };
  let stake;
  try {
    stake = await Stake.findOneAndUpdate(
      joiningFilter,
      {
        $setOnInsert: {
          userId,
          amount: joining.stakeAmount,
          stakeType: STAKE_TYPE.PLAN_V3_JOINING,
          status: DEFAULT_STATUS.PENDING,
          lifetimeLocked: true,
          endDate: FAR_FUTURE,
        },
      },
      { upsert: true, new: true }
    );
  } catch (err) {
    if (err?.code !== 11000) throw err;
    stake = await Stake.findOne(joiningFilter);
  }
  if (!stake) return;

  if (stake.activatedAt) {
    await setJoining(userId, { status: "staked", lastError: null });
    return;
  }
  if (stake.transactionId) return; // broadcast already; stake confirmation cron finishes it

  const attempts = Number(joining.attempts || 0) + 1;
  if (attempts > PLAN_V3.JOINING_STAKE_MAX_ATTEMPTS) {
    await setJoining(userId, { status: "failed" });
    await audit(`user ${userId}: joining stake failed after ${attempts - 1} attempts`);
    return;
  }

  // Claim the send atomically so it happens only once. An old claim with no
  // Transaction linked means that send never reached the chain: retry it.
  const claimed = await Stake.findOneAndUpdate(
    {
      _id: stake._id,
      transactionId: null,
      $or: [
        { onChainRequestedAt: null },
        { onChainRequestedAt: { $lt: new Date(Date.now() - CLAIM_STALE_MS) } },
      ],
    },
    { $set: { onChainRequestedAt: new Date() } },
    { new: true }
  );
  if (!claimed) return;
  await setJoining(userId, { attempts });
  let receipt;
  try {
    receipt = await stakeTokenOnChain(
      user.walletAddress,
      stake.amount,
      userId,
      stake._id,
      Number((stake.amount * PLAN_V3.BW_USD_PRICE).toFixed(6))
    );
  } catch (err) {
    receipt = null;
    console.error("planV3Joining: stake send failed:", err?.message);
  }

  if (receipt?.transactionHash) {
    await setJoining(userId, { lastError: null });
    await require("./stake")
      .handleStakeEvent(receipt.transactionHash)
      .catch((err) => console.error("planV3Joining: handleStakeEvent failed (cron will retry):", err?.message));
    const confirmed = await Stake.findById(stake._id).select("activatedAt").lean();
    if (confirmed?.activatedAt) await setJoining(userId, { status: "staked" });
    return;
  }

  // No receipt: keep the claim. The retry cron sends again only once the
  // claim is stale and still no Transaction was linked.
  await setJoining(userId, { lastError: "On-chain stake not confirmed yet" });
};

/** Mark the member staked once their joining stake is confirmed. */
const onStakeConfirmed = async (stake) => {
  if (stake?.stakeType !== STAKE_TYPE.PLAN_V3_JOINING) return;
  const userId = stake.userId?._id || stake.userId;
  await setJoining(userId, { status: "staked", lastError: null });
};

/** Retry cron: finish every joining stake still pending. */
const retryPendingJoiningStakes = async () => {
  if (!PLAN_V3.ENABLED) return { checked: 0 };
  const users = await User.find({ "planV3Joining.status": "pending" }).select("_id").limit(200).lean();
  for (const u of users) {
    await ensureJoiningStake(u._id).catch((err) =>
      console.error(`planV3Joining: retry failed for ${u._id}:`, err?.message)
    );
  }
  return { checked: users.length };
};

module.exports = {
  getPaidRegistrationFee,
  getRequiredJoiningFee,
  onRegistrationConfirmed,
  ensureJoiningStake,
  onStakeConfirmed,
  retryPendingJoiningStakes,
  ensureIndex,
};
