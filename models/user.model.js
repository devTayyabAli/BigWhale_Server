const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const phonePattern = /^\+(?:[0-9]●?){6,14}[0-9]$/;
const validatePhone = (phoneNumber) => {
  return phonePattern.test(phoneNumber);
};

const userSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      trim: true,
      required: true,
      unique: true,
    },
    name: {
      type: String,
      required: true,
    },
    userName: {
      type: String,
      required: false,
      unique: true,
    },
    password: {
      type: String,
      required: true,
    },
    kycStatus: {
      type: String,
      enum: [
        "created",
        "readyToReview",
        "approved",
        "inReview",
        "rejected",
        "blocked",
        "deleted",
        "pending",
      ],
      default: "pending",
    },
    emailVerified: {
      type: Boolean,
      default: false,
    },
    is2faEnabled: {
      type: Boolean,
      required: false,
      default: false,
    },
    address: {
      type: String,
      required: false,
    },
    city: {
      type: String,
      required: false,
    },
    zipCode: {
      type: String,
      required: false,
    },
    state: {
      type: String,
      required: false,
    },
    country: {
      type: String,
      required: false,
    },
    role: {
      type: String,
      ref: "Role",
      required: false,
    },
    profilePicture: {
      type: String,
      required: false,
      default:
        "https://www.gravatar.com/avatar/00000000000000000000000000000000?d=mp&f=y",
    },
    status: {
      type: String,
      enum: ["pending", "active", "banned"],
      default: "pending",
    },
    signupMethod: {
      type: String,
      enum: ["google", "manual"],
      default: "manual",
    },
    walletAddress: {
      type: String,
      required: false,
      sparse: true,   // allows multiple null values, but enforces uniqueness on non-null
      unique: true,
    },
    walletType: {
      type: String,
      enum: ["metaMask", "tokenPocket", "trustWallet", "safePal"],
      required: false,
    },
    registrationFeePaid: {
      type: Boolean,
      default: false,
    },
    registrationTransactionId: {
      type: mongoose.Types.ObjectId,
      ref: "Transaction",
    },
    referredBy: {
      type: mongoose.Types.ObjectId,
      ref: "User",
    },
    phoneNumber: {
      type: String,
      trim: true,
      unique: true,
      lowercase: true,
      sparse: true,
      index: true,
      required: false,
      // validate: [validatePhone, "Please fill a valid phone nnumber!!"],
    },
    otpCode: {
      type: Number,
      default: null,
    },
    otpExpiry: {
      type: Date,
      default: null,
    },
    processedAt: {
      type: Date,
      default: null,
      required: false
    },
    referralProcessedAt: {
      type: Date,
      default: null,
      required: false
    },
    userRankId:
    {
      type: Number,
      required: false,
      default: null
    },
    isKGCSaleInactive: {
      type: Boolean,
      default: false,
    },
    isWithdrawInactive: {
      type: Boolean,
      default: false,
    },
    isLevelIncomeInactive: {
      type: Boolean,
      default: false,
    },
    isStakingIncomeInactive: {
      type: Boolean,
      default: false,
    },
    // ── BIGWHALE Social Confirmation ──────────────────────────────
    socialConfirmed: {
      // Telegram (kept for legacy data, no longer required)
      telegramJoined: {
        type: Boolean,
        default: false,
      },
      telegramUsername: {
        type: String,
        default: null,
      },
      telegramVerifiedAt: {
        type: Date,
        default: null,
      },
      // WhatsApp Channel — the only required social gate
      whatsappJoined: {
        type: Boolean,
        default: false,
      },
      whatsappVerifiedAt: {
        type: Date,
        default: null,
      },
      // Tracks when we last confirmed the user is still in the channel.
      // If now - whatsappLastCheckedAt > RE_VERIFY_WINDOW_MS, we reset
      // whatsappJoined so the user must confirm again (real-time monitoring).
      whatsappLastCheckedAt: {
        type: Date,
        default: null,
      },
      // One-time verification code sent via wa.me deep-link
      whatsappVerifyCode: {
        type: String,
        default: null,
      },
      whatsappVerifyExpiresAt: {
        type: Date,
        default: null,
      },
    },
    userRankIdRecord:
    {
      type: Number,
      required: false,
      default: null
    },
    BannedAt: {
      type: Date,
      default: null,
      required: false
    },
    // ── Capping email dedup — prevents sending the same email multiple times ──
    cappingEmailSentAt: {
      type: Date,
      default: null,
      required: false,
    },
    // ── Tracks when the user last hit their capping limit.
    // earnAmount for the next cap cycle is counted from this timestamp onward.
    // null = user has never been capped → use all-time rewards (matches live behaviour).
    lastCappingReachedAt: {
      type: Date,
      default: null,
      required: false,
    },
    // ── BigWhale 2X Fast-Track & Universal Withdrawal Fields ─────────
    is2XDailyUnlocked: {
      type: Boolean,
      default: false,
    },
    dailyWithdrawalCount: {
      type: Number,
      default: 0,
    },
    lastWithdrawalAt: {
      type: Date,
      default: null,
    },
    unusedDirectCount: {
      type: Number,
      default: 0,
    },
    // Short-lived mutex so two simultaneous withdrawal requests can't both pass validation.
    withdrawalLockAt: {
      type: Date,
      default: null,
    },
    // ── Plan V3 joining stake (services/planV3Joining.js) ──────────────
    // status: awaiting_stake → registered ($5); member must stake 50 BW from their own wallet
    //         pending  → (old flow) server stake not confirmed yet
    //         staked   → joining stake confirmed on-chain
    //         underpaid→ registration fee did not cover the joining stake
    //         failed   → on-chain stake failed too many times (admin)
    planV3Joining: {
      status: {
        type: String,
        enum: ["awaiting_stake", "pending", "staked", "underpaid", "failed", null],
        default: null,
      },
      paidFee: { type: Number, default: null },      // USD read from the Register event
      requiredFee: { type: Number, default: null },  // USD needed at registration time
      stakeAmount: { type: Number, default: null },  // BW staked for this user
      attempts: { type: Number, default: 0 },
      lastError: { type: String, default: null },
      updatedAt: { type: Date, default: null },
    },
    // Plan V3: balance the member had when Plan V3 went live. It stays
    // visible but can never be withdrawn (scripts/planV3LockLegacyStakes.js).
    legacyLockedBalance: {
      income: { type: Number, default: 0 },  // withdrawable income at lock time
      salary: { type: Number, default: 0 },  // unclaimed salary at lock time
      at: { type: Date, default: null },
    },
  },
  {
    timestamps: true,
    // collection: 'users'
  }
);

userSchema.pre("save", async function (next) {
  const user = this;
  if (user.isModified("password")) {
    user.password = await bcrypt.hash(user.password, 10);
  }

  next();
});

const User = mongoose.model("User", userSchema);

module.exports = User;
