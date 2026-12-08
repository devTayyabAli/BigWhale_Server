/**
 * Plan V3 — top up sponsor grants that were cut to 10 BW (1 day) under the
 * old "legacy sponsor" rule. Each one gets the full days and daily amount of
 * its joining, as stored on the grant (stake × daily %), with the number of
 * days from the current Plan Settings. Days already paid stay paid; a grant
 * that was already finished reopens for the remaining days.
 *
 *   node scripts/planV3UpgradeLegacyGrants.js          # dry run, changes nothing
 *   node scripts/planV3UpgradeLegacyGrants.js --apply  # writes the top-up
 */
require("dotenv").config();
const mongoose = require("mongoose");
const Grant = require("../models/planV3RewardGrant.model");
const Payout = require("../models/planV3RewardPayout.model");
const { getPlanV3Config, dailyRewardFor } = require("../services/planV3");

const APPLY = process.argv.includes("--apply");

const run = async () => {
  if (!process.env.MONGO_DATABASE_BASE_URI) {
    console.error("MONGO_DATABASE_BASE_URI is not set");
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_DATABASE_BASE_URI, { serverSelectionTimeoutMS: 10000 });
  const config = await getPlanV3Config();

  const grants = await Grant.find({ type: "sponsor", isLegacySponsor: true, status: { $in: ["active", "completed"] } }).lean();
  console.log(`Legacy-capped sponsor grants: ${grants.length}`);

  for (const g of grants) {
    const dailyAmount = dailyRewardFor(g.joiningStakeAmount, g.dailyRewardPercentage);
    const daysTotal = config.daysPerJoining;
    const daysPaid = await Payout.countDocuments({ grantId: g._id });
    const reopen = daysPaid < daysTotal;
    console.log(
      `  ${g._id} sponsor ${g.sponsorId}: ${g.daysTotal} day(s) × ${g.dailyAmount} BW → ${daysTotal} days × ${dailyAmount} BW (paid ${daysPaid})`
    );
    if (APPLY) {
      await Grant.updateOne(
        { _id: g._id },
        {
          $set: {
            dailyAmount,
            daysTotal,
            isLegacySponsor: false,
            ...(reopen && { status: "active" }),
          },
          ...(reopen && { $unset: { completedAt: 1 } }),
        }
      );
    }
  }

  console.log(APPLY ? "\nDone." : "\nDry run: nothing changed. Run with --apply to save.");
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("Failed:", err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
