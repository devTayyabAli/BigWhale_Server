const Stake = require("../models/stake.model");
const User = require("../models/user.model");
const { ObjectId } = require("mongoose").Types;
const {
  DEFAULT_STATUS,
  CONTRACT_EVENTS,
  TRANSACTION_STATUS,
  OTHER_REWARD,
  SETTING,
  STAKE_TYPE,
  FAST_TRACK,
  PLAN_V3,
} = require("../config/constants");
const fastTrack = require("./fastTrack");
const socket = require("../helpers/sockets");
const Transaction = require("../models/transaction.model");
const moment = require("moment");
const UserOtherReward = require("../models/userOtherReward.model");
const helper = require("../helpers/index");
const { getSettingWithKey } = require("../helpers/setting");
const createPaginator = require("../helpers/paginate");
const {momentToAdd, momentFormated, momentToSubtract}=require('../helpers/moment')
const create = async (payload, response) => {
  // Plan V3: members stake from their own wallet, exactly the joining-stake
  // amount, locked for life — first as their joining stake (right after the
  // $5 registration), later as a restake once they reach the earning cap.
  if (PLAN_V3.ENABLED) {
    return createPlanV3Stake(payload, response);
  }

  // ── 2X Fast-Track: every new stake must be exactly 5 BW ──────────────
  // The client sends `fiatAmount` (USD value typed by the user) alongside
  // `amount` (token quantity). Validate on fiatAmount when present so a
  // non-1:1 token price can never break the rule; fall back to amount.
  const ruleAmount = Number(payload.fiatAmount ?? payload.amount);
  if (!fastTrack.isFixedStakeAmount(ruleAmount)) {
    response.success = false;
    response.message = `2X Fast-Track stake must be exactly ${FAST_TRACK.STAKE_AMOUNT} BW (received ${ruleAmount}).`;
    response.status = 400;
    return response;
  }

  await Stake.deleteMany({
    userId: new ObjectId(payload.userId),
    status: "pending",
    stakeType: { $ne: STAKE_TYPE.PLAN_V3_JOINING }, // never drop a joining stake
  });
  const { fiatAmount, ...stakePayload } = payload;
  const stake = await Stake.create({
    ...stakePayload,
    stakeType: STAKE_TYPE.FAST_TRACK_2X,
  });
  if (stake) {
    response.success = true;
    response.message = "Stake added successfully";
    response.status = 201;
    response.data = stake;
    return response;
  }
};

const PLAN_V3_FAR_FUTURE = new Date("9999-12-31T00:00:00.000Z");

const createPlanV3Stake = async (payload, response) => {
  const fail = (message) => {
    response.success = false;
    response.message = message;
    response.status = 400;
    return response;
  };
  const userId = payload.userId;
  if (!ObjectId.isValid(String(userId))) return fail("Invalid user.");

  const { getPlanV3Config } = require("./planV3");
  const { getCappingStatus } = require("./planV3Capping");
  const config = await getPlanV3Config();
  const cap = await getCappingStatus(userId, config);
  if (!cap.needsJoiningStake && !cap.capped) {
    return fail(`You can stake again after reaching your earning cap (${cap.remaining} BW left).`);
  }
  const stakeType = cap.needsJoiningStake ? STAKE_TYPE.PLAN_V3_JOINING : STAKE_TYPE.PLAN_V3_RESTAKE;

  const requested = Number(payload.amount);
  if (Math.abs(requested - config.joiningStake) > 0.000001) {
    return fail(`Stake must be exactly ${config.joiningStake} BW.`);
  }

  const uid = new ObjectId(String(userId));
  // A stake already sent and waiting for confirmation: do not start another.
  const inFlight = await Stake.exists({
    userId: uid,
    stakeType,
    status: DEFAULT_STATUS.PENDING,
    transactionId: { $ne: null },
  });
  if (inFlight) return fail("Your stake is being confirmed. Please wait a few minutes.");

  // Drop an earlier attempt that never reached the chain.
  await Stake.deleteMany({ userId: uid, status: DEFAULT_STATUS.PENDING, stakeType, transactionId: null });
  if (stakeType === STAKE_TYPE.PLAN_V3_JOINING) {
    await require("./planV3Joining").ensureIndex(); // one joining stake per member
  }
  let stake;
  try {
    stake = await Stake.create({
      userId,
      amount: config.joiningStake,
      stakeType,
      status: DEFAULT_STATUS.PENDING,
      lifetimeLocked: true,
      endDate: PLAN_V3_FAR_FUTURE,
    });
  } catch (err) {
    if (err?.code === 11000) return fail("Your stake is already being processed. Please wait a few minutes.");
    throw err;
  }
  response.success = true;
  response.message = "Stake added successfully";
  response.status = 201;
  response.data = stake;
  return response;
};

const getStakeByPayload = async (req, response) => {
  const { userId } = req.params;
  const { status = "active" } = req.query;

  const stake = await Stake.findOne({
    userId: new ObjectId(userId),
    status,
  })
    .populate("userId")
    .populate("transactionId");

  response.success = true;
  response.message = "Stake fetched successfully";
  response.status = 200;
  response.data = stake || {};
  return response;
};

const getAllStakesByPayload = async (req, response) => {
    const { userId } = req.params;
    const { status, page = 1, limit = 10 } = req.query;
    const skip = (page - 1) * limit;

    const stakes = await Stake.find({
      userId: new ObjectId(userId),
      ...(status ? { status } : { status: { $in: ["active", "inactive"] } }),
    })
      .populate("userId")
      .populate("transactionId")
      .sort({ createdAt: -1 }) // Sort by createdAt in descending order
      .skip(skip)
      .limit(parseInt(limit));

    const totalCount = await Stake.countDocuments({
      userId: new ObjectId(userId),
      ...(status ? { status } : { status: { $in: ["active", "inactive"] } }),
    });
    const totalStakes = await getTotalStakeAmountByUser(userId);

    response.message = "Stakes fetched successfully";
    response.status = 200;
    response.data =
      {
        stakes,
        totalStakeAmount: totalStakes|| 0,
        totalRecords: totalCount,
        paginate: createPaginator.paginate(totalCount, limit, page),
      } || [];
    return response;

};

const getTotalStakeAmountByUser = async (userId) => {
  const totalAmount = await Stake.aggregate([
    {
      $match: {
        userId: new ObjectId(userId),
        status: { $nin: [DEFAULT_STATUS.PENDING, DEFAULT_STATUS.FAILED] }
      },
    },
    {
      $lookup: {
        from: "transactions",
        localField: "transactionId",
        foreignField: "_id",
        as: "populatedTransaction"
      }
    },
    {
      $unwind: "$populatedTransaction"
    },
    {
      $group: {
        _id: "$userId", // Change to _id: "$userId"
        totalAmount: { $sum: "$populatedTransaction.fiatAmount" }
      }
    }
  ]);
  const sum = totalAmount.length > 0 ? JSON.parse(JSON.stringify(totalAmount)).reduce((acc, curr) => acc + curr.totalAmount, 0) : 0;
  return sum||0;
};

const handleStakeEvent = async (txHash) => {
  const transaction = await Transaction.findOneAndUpdate(
    { txHash },
    { status: TRANSACTION_STATUS.COMPLETED }
  );

  if (!transaction) {
    console.warn(`handleStakeEvent: no transaction found for txHash=${txHash}`);
    return null;
  }

  // A re-delivered event / cron retry must never restart the 24h clock or
  // reopen a stake that was already paid: confirm each stake only once.
  const alreadyConfirmed = await Stake.findOne({
    transactionId: transaction?._id,
    activatedAt: { $ne: null },
  }).populate("userId");
  if (alreadyConfirmed) return alreadyConfirmed;

  // Plan V3 joining stake / restake (sent from the member's own wallet):
  // only counts if the chain shows that wallet staked at least the required
  // amount. Otherwise it is rejected.
  const pendingRestake = await Stake.findOne({
    transactionId: transaction?._id,
    stakeType: { $in: [STAKE_TYPE.PLAN_V3_RESTAKE, STAKE_TYPE.PLAN_V3_JOINING] },
  }).populate("userId", "walletAddress");
  if (pendingRestake) {
    const check = await require("./planV3Capping")
      .verifyRestakeTx(txHash, pendingRestake.userId?.walletAddress, pendingRestake.amount)
      .catch((err) => ({ ok: false, retry: true, reason: err?.message }));
    if (!check.ok && check.retry) {
      // Not decided yet (no receipt / RPC error): leave it pending, the
      // pending-stake cron calls this again.
      await Transaction.updateOne({ _id: transaction._id }, { $set: { status: TRANSACTION_STATUS.PENDING } });
      return null;
    }
    if (!check.ok) {
      if (pendingRestake.stakeType === STAKE_TYPE.PLAN_V3_JOINING) {
        // Remove it so the one-joining-stake-per-member index lets them try again.
        await Stake.deleteOne({ _id: pendingRestake._id });
      } else {
        await Stake.updateOne({ _id: pendingRestake._id }, { $set: { status: DEFAULT_STATUS.FAILED } });
      }
      await require("../models/cronLogs.model")
        .create({ title: "planV3StakeRejected", error: `stake ${pendingRestake._id} (${pendingRestake.stakeType}) of ${pendingRestake.userId?._id}: ${check.reason}` })
        .catch(() => {});
      console.warn(`handleStakeEvent: Plan V3 stake ${pendingRestake._id} rejected — ${check.reason}`);
      return null;
    }
  }

  const stake = await Stake.findOneAndUpdate(
    { transactionId: transaction?._id },
    {
      status: DEFAULT_STATUS.ACTIVE,
      lastReward: momentFormated(),
      // activatedAt drives the 24h one-time 2X payout for fast-track stakes
      activatedAt: new Date(),
    },
    { new: true }
  ).populate("userId");

  if (!stake) {
    console.warn(`handleStakeEvent: no stake found for transactionId=${transaction._id}`);
    return null;
  }

  if (stake.stakeType === STAKE_TYPE.PLAN_V3_JOINING) {
    await require("./planV3Joining").onStakeConfirmed(stake).catch((err) =>
      console.error("handleStakeEvent: Plan V3 joining status update failed:", err?.message)
    );
    // Sponsor gets reward days for this joining (one grant per joining stake).
    await require("./planV3RewardDays").onJoiningStakeConfirmed(stake).catch((err) =>
      console.error("handleStakeEvent: Plan V3 reward-day grant failed:", err?.message)
    );
  }

  // ── Reset cappingEmailSentAt only — NOT lastCappingReachedAt.
  //
  // cappingEmailSentAt is cleared so the user receives a fresh capping
  // notification on their next cap event after this new stake.
  //
  // lastCappingReachedAt is intentionally NOT reset here.
  //   • It is the single source of truth for the earnAmount window in
  //     handleCappingEvent: "count all rewards since last cap hit".
  //   • It is ONLY set by handleCappingEvent when the user actually reaches
  //     their cap — never by a stake deposit.
  //   • If we reset it here on every new stake, stakeAmountTaken() would only
  //     count rewards earned since this deposit, making the capping bar show
  //     near-0% progress even though the user had accumulated significant rewards.
  //     (This was the "$541.48 / 2.6%" bug when total bonus was $1,995.)
  //
  // ⚠️  This MUST be awaited before calling handleCappingEvent for the referrer
  //   below, so the DB write completes before the capping check reads fresh data.
  await User.updateOne(
    { _id: stake.userId?._id || stake.userId },
    { $set: { cappingEmailSentAt: null } }
  ).catch((e) => console.error('handleStakeEvent: failed to reset capping flags:', e?.message));

  // ── Batch fetch setting in one cache read ──────────────────
  const instantBonusPercentage = await getSettingWithKey(SETTING.INSTANT_BONUS_PERCENTAGE);
  const instantReward = helper.calculatePercentage(instantBonusPercentage, stake?.amount);

  if (stake?.userId?.referredBy) {
    const referrerId = stake.userId.referredBy;
    const referral = require("./referral");

    // Check if referrer is staked AND has not reached their capping limit.
    // "Staked" = active stake OR a fast-track stake paid within the re-stake
    // grace window (so a sponsor who just received 2X doesn't lose the bonus).
    // handleCappingEvent ignores fast-track stakes, so fast-track-only users
    // are never capped.
    const [referrerCapping, referrerActiveStake] = await Promise.all([
      referral.handleCappingEvent(referrerId),
      fastTrack.hasQualifyingStake(referrerId),
    ]);

    if (PLAN_V3.ENABLED) {
      // Plan V3: direct commission is switched off.
    } else if (referrerActiveStake && !referrerCapping?.isCappingReached) {
      // Guard against duplicate instant_bonus for the same (upline user, stake).
      // This can happen if the blockchain event is delivered more than once or if
      // handleStakeEvent is retried after a partial failure.
      // updateOne with upsert is atomic — no separate findOne round-trip needed.
      await UserOtherReward.updateOne(
        {
          userId:  referrerId,
          stakeId: stake._id,
          type:    OTHER_REWARD.INSTANT_BONUS,
        },
        {
          $setOnInsert: {
            userId:           referrerId,
            type:             OTHER_REWARD.INSTANT_BONUS,
            amount:           instantReward,
            stakeId:          stake._id,
            levelId:          null,
            rewardPercentage: instantBonusPercentage,
          },
        },
        { upsert: true }
      );
    } else {
      console.log(
        `handleStakeEvent: skipping instant_bonus for referrer ${referrerId} — referrer is capped or has no active stake.`
      );
    }

    // ── 2X Fast-Track: sponsor credit / unlock / rank ─────────────────────
    // +1 withdrawal credit ONLY on the direct's FIRST confirmed stake
    // (daily re-stakes must not hand out free withdrawal credits).
    // Unlock + rank are computed from directs that actually staked.
    try {
      const result = await fastTrack.onDirectStakeConfirmed(stake);
      if (result) {
        console.log(
          `handleStakeEvent: sponsor ${referrerId} → stakedDirects=${result.stakedDirects}, ` +
          `unlocked=${result.unlocked}, rank=${result.rank}${result.promoted ? " (PROMOTED)" : ""}`
        );
      }
    } catch (refUpdateErr) {
      console.error("handleStakeEvent: Error updating referrer 2X/rank status:", refUpdateErr?.message);
    }
  }
  socket.io.to(`${stake?.userId?._id}`).emit(CONTRACT_EVENTS.STAKE, {});

  return stake;
};

const updateStake = (query, payload) => {
  return Stake.findOneAndUpdate(query, payload);
};

const completeStake = async (req, response) => {
  const { userId, txHash, fiatAmount, cryptoAmount } = req.body;
  const { id: stakeId } = req.params;

  const stake = await Stake.findOne({ _id: stakeId }).populate("userId").lean();
  if (!stake) {
    response.success = false;
    response.message = "Something went wrong";
    response.status = 400;
    return response;
  }

  const transaction = await Transaction.create({
    userId,
    txHash,
    type: "staking",
    fiatAmount,
    cryptoAmount,
    status: DEFAULT_STATUS.PENDING,
  });

  // ── Batch fetch all 3 settings in one cache read ──────────────────
  const { getSettingsWithKeys } = require("../helpers/setting");
  const settings = await getSettingsWithKeys([
    SETTING.STAKE_DURATION,
    SETTING.STAKE_REWARD_PER_DAY,
    SETTING.STAKE_DURATION_UNIT,
  ]);
  const stakeDurationDays = settings[SETTING.STAKE_DURATION];
  const stakeRewardPerDay = settings[SETTING.STAKE_REWARD_PER_DAY];
  const stakeDurationUnit = settings[SETTING.STAKE_DURATION_UNIT];

  const isPlanV3Stake = [STAKE_TYPE.PLAN_V3_RESTAKE, STAKE_TYPE.PLAN_V3_JOINING].includes(stake.stakeType);
  const updatedStake = await Stake.findOneAndUpdate(
    { _id: stakeId },
    isPlanV3Stake
      ? // Plan V3: amount is fixed and checked on-chain; the stake never expires.
        { transactionId: transaction?._id }
      : {
          amount: fiatAmount,          // ensure stake.amount = USDT (reward cron base)
          transactionId: transaction?._id,
          endDate: momentToAdd(stakeDurationDays, stakeDurationUnit),
          rewardPercentage: stakeRewardPerDay,
        }
  );

  if (!updatedStake) {
    response.success = false;
    response.message = "Something went wrong";
    response.status = 400;
    return response;
  }

  response.success = true;
  response.message = "Stake completed successfully";
  response.status = 200;
  response.data = updatedStake;
  return response;
};

const getActiveStakes = async (startOfToday) => {
  const stakes = await Stake.find({
    status: DEFAULT_STATUS.ACTIVE,
    endDate: { $gte: startOfToday },
  })
  .populate({
    path: 'userId',
    match: { status: DEFAULT_STATUS.ACTIVE } // Filter users based on status
  })
  .populate("transactionId");
  return stakes;
};
const getStakesToAddReward = async (date) => {
  const now = date ? momentFormated(date) : momentFormated();
  const stakes = await Stake.find({
    status: DEFAULT_STATUS.ACTIVE,
    endDate: { $gte: now },
    $or: [
      { lastReward: null },
      { lastReward: { $exists: false } },
      { lastReward: { $lte: now } },
    ],
  })
    .populate({
      path: "userId",
      match: { status: DEFAULT_STATUS.ACTIVE },
    })
    .populate("transactionId");
  return stakes;
};
const updateExpiredStakes = async () => {
  // const startDate = moment().subtract(1, "day").toDate();
  // const startOfToday = new Date(startDate.setUTCHours(0, 0, 0, 0));
  const currentDate = momentFormated();
  await Stake.updateMany(
    { endDate: { $lte: currentDate }, lifetimeLocked: { $ne: true } },
    { status: DEFAULT_STATUS.INACTIVE }
  );
};
const getPendingStakes = async () => {
  const ninetySecondsAgo = momentToSubtract(5,'minutes')
  
  return await Stake.find(
    {
      status: DEFAULT_STATUS.PENDING,
      createdAt: { $lt: ninetySecondsAgo },
      transactionId: { $ne: null },
    }
  ).populate("transactionId");
};

const calculateGlobalTurnOver = async (date) => {
  const targetDate = moment(date).toDate();

  const pipeline = [
    {
      $addFields: {
        createdAtDate: {
          $dateToString: { format: "%Y-%m-%d", date: "$createdAt" },
        },
      },
    },
    {
      $match: {
        status: DEFAULT_STATUS.ACTIVE,
        createdAtDate: { $eq: targetDate.toISOString().substring(0, 10) }, // Compare date only
      },
    },
    {
      $group: {
        _id: null,
        totalAmount: { $sum: "$amount" },
      },
    },
  ];

  return await Stake.aggregate(pipeline);
};

module.exports = {
  create,
  getStakeByPayload,
  getAllStakesByPayload,
  updateStake,
  handleStakeEvent,
  getActiveStakes,
  completeStake,
  getTotalStakeAmountByUser,
  updateExpiredStakes,
  getPendingStakes,
  calculateGlobalTurnOver,
  getStakesToAddReward
};
