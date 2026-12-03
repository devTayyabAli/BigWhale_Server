const mongoose = require("mongoose");
const moment = require("moment");
const { DEFAULT_STATUS, SETTING, STAKE_TYPE } = require("../config/constants");
const { getSettingWithKey } = require("../helpers/setting");

const stakeDurationExpiry = async () => await getSettingWithKey(SETTING.STAKE_DURATION_EXPIRY);
const stakeDurationUnit = async () => await getSettingWithKey(SETTING.STAKE_DURATION_UNIT);

const stakeSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User", // Reference to the User model
      required: false,
    },
    amount: {
      type: Number,
      required: true,
    },
    endDate: {
      type: Date,
      default: () =>
      moment().add(stakeDurationExpiry, stakeDurationUnit).toDate(),
      required: true,
    },
    status: {
      type: String,
      enum: [
        DEFAULT_STATUS.PENDING,
        DEFAULT_STATUS.ACTIVE,
        DEFAULT_STATUS.INACTIVE,
        DEFAULT_STATUS.FAILED,   
      ],
      default: DEFAULT_STATUS.PENDING,
    },
    transactionId: {
      type: mongoose.Schema.Types.ObjectId,
      // required: true,
      // unique: true,
      ref: "Transaction", // Reference to the Transaction model
    },
    rewardPercentage: {
    type: Number,
    required: false
  },
  cappingReached: {
    type: Boolean,
    default:false,
  },
  lastReward:{
    type: Date,
    default:null,
  },
  // ── 2X Fast-Track fields ─────────────────────────────────────────
  // Existing documents have no stakeType → treated as LEGACY.
  stakeType: {
    type: String,
    enum: Object.values(STAKE_TYPE),
    default: STAKE_TYPE.LEGACY,
  },
  // When the on-chain stake event confirmed the stake (status → active).
  activatedAt: {
    type: Date,
    default: null,
  },
  // When the one-time 2X payout was credited (fast-track only).
  fastTrackPaidAt: {
    type: Date,
    default: null,
  },
  // ── Plan V3 ──────────────────────────────────────────────────────
  // Stakes from before Plan V3 (2X / restake). They stay visible to the
  // user but never earn again. `status` is deliberately NOT changed, so
  // these stakes still count as confirmed directs for ranks.
  isLegacyLocked: {
    type: Boolean,
    default: false,
  },
  legacyLockedAt: {
    type: Date,
    default: null,
  },
  // Plan V3 joining stake: locked for life, never expires, never unstaked.
  lifetimeLocked: {
    type: Boolean,
    default: false,
  },
  // Set when the server starts the on-chain stake, so it is sent only once.
  onChainRequestedAt: {
    type: Date,
    default: null,
  },
},
{ timestamps: true,
  // collection: 'stakes' 
},
);

// Plan V3: at most one joining stake per member (built by services/planV3Joining.js).
stakeSchema.index(
  { userId: 1, stakeType: 1 },
  {
    unique: true,
    name: "one_plan_v3_joining_stake_per_user",
    partialFilterExpression: { stakeType: STAKE_TYPE.PLAN_V3_JOINING },
  }
);

const Stake = mongoose.model("Stake", stakeSchema);

module.exports = Stake;
