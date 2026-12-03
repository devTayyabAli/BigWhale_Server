/**
 * Plan V3 — set the 7 rank targets to 1, 6, 31, 156, 781, 3906, 19531
 * staked directs (Rank.directTeam). Ranks are promotion-only, so existing
 * members are promoted by the daily rank sync; nobody is demoted.
 *
 * Same values can also be set by hand in admin → Rank Settings.
 *
 *   node scripts/planV3SetRankTargets.js          # dry run, changes nothing
 *   node scripts/planV3SetRankTargets.js --apply  # writes the new targets
 */
require("dotenv").config();
const mongoose = require("mongoose");
const Rank = require("../models/rank.model");
const { PLAN_V3 } = require("../config/constants");

const APPLY = process.argv.includes("--apply");

const run = async () => {
  if (!process.env.MONGO_DATABASE_BASE_URI) {
    console.error("MONGO_DATABASE_BASE_URI is not set");
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_DATABASE_BASE_URI, { serverSelectionTimeoutMS: 10000 });

  for (let i = 0; i < PLAN_V3.RANK_DIRECT_THRESHOLDS.length; i++) {
    const starKey = i + 1;
    const target = PLAN_V3.RANK_DIRECT_THRESHOLDS[i];
    const rank = await Rank.findOne({ starKey }).select("directTeam title").lean();
    if (!rank) {
      console.log(`Rank ${starKey}: not found, skipped`);
      continue;
    }
    console.log(`Rank ${starKey} (${rank.title || "-"}): ${rank.directTeam} → ${target}`);
    if (APPLY) await Rank.updateOne({ starKey }, { $set: { directTeam: target } });
  }

  console.log(APPLY ? "\nDone. Run the rank sync (admin → Resync) to promote members now." : "\nDry run: nothing changed. Run with --apply to save.");
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("Failed:", err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
