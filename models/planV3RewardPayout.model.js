const mongoose = require("mongoose");

/**
 * Plan V3 daily reward payout: one reward day paid to a sponsor.
 *
 * The unique index on (sponsorId, payDay) is the guarantee that a sponsor
 * is paid at most once per calendar day, even if the cron runs twice.
 */
const planV3RewardPayoutSchema = new mongoose.Schema(
  {
    sponsorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    grantId: { type: mongoose.Schema.Types.ObjectId, ref: "PlanV3RewardGrant", required: true },
    joinerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    amount: { type: Number, required: true },
    // Calendar day paid for (YYYY-MM-DD, DEFAULT_TIMEZONE).
    payDay: { type: String, required: true },
    // Which day of the grant this was (1..daysTotal).
    dayNumber: { type: Number, required: true },
  },
  { timestamps: true }
);

planV3RewardPayoutSchema.index({ sponsorId: 1, payDay: 1 }, { unique: true });
planV3RewardPayoutSchema.index({ grantId: 1 });

module.exports = mongoose.model("PlanV3RewardPayout", planV3RewardPayoutSchema);
