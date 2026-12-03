const mongoose = require("mongoose");

/**
 * Plan V3 reward-day grant. Each confirmed joining stake creates two:
 *   • type "sponsor" — for the joiner's sponsor
 *   • type "self"    — for the new member themself (they still need 1 direct
 *                      before they can withdraw)
 * Admin-given days are type "admin".
 *
 * The values (days, daily amount, %) are copied in when the grant is made,
 * so an admin change to the plan settings never alters a grant already given.
 * A sponsor's grants are paid one day at a time, oldest first, at most one
 * reward day per calendar day (2 joinings = 10 days, still 1 payout per day).
 */
const planV3RewardGrantSchema = new mongoose.Schema(
  {
    // The member who receives the days (named sponsorId for the sponsor case).
    sponsorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    type: { type: String, enum: ["sponsor", "self", "admin"], default: "sponsor" },
    joinerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    // The joining stake that created this grant (one per receiver per stake).
    joiningStakeId: { type: mongoose.Schema.Types.ObjectId, ref: "Stake", required: true },
    joiningStakeAmount: { type: Number, required: true },
    dailyRewardPercentage: { type: Number, required: true },
    dailyAmount: { type: Number, required: true },
    daysTotal: { type: Number, required: true },
    daysPaid: { type: Number, default: 0 },
    // Sponsor joined before Plan V3: total per joining is capped.
    isLegacySponsor: { type: Boolean, default: false },
    // First calendar day (YYYY-MM-DD, DEFAULT_TIMEZONE) this grant may pay.
    startDay: { type: String, required: true },
    status: { type: String, enum: ["active", "completed", "cancelled"], default: "active" },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// One grant per (joining stake, receiver): one for the sponsor, one for the joiner.
planV3RewardGrantSchema.index({ joiningStakeId: 1, sponsorId: 1 }, { unique: true, name: "one_grant_per_joining_and_member" });
planV3RewardGrantSchema.index({ sponsorId: 1, status: 1, createdAt: 1 });

module.exports = mongoose.model("PlanV3RewardGrant", planV3RewardGrantSchema);
