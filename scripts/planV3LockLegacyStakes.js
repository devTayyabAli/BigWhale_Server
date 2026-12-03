/**
 * Plan V3 — lock everything existing users had before the switch.
 *
 *  1. Stakes (2X / restake / legacy): isLegacyLocked = true. They stay
 *     visible but never earn again. `status` is NOT changed, so they keep
 *     counting as confirmed directs for ranks.
 *  2. Balances: each user's withdrawable income and unclaimed salary at
 *     this moment are saved in user.legacyLockedBalance. They stay visible
 *     but can never be withdrawn; only income earned after the switch can.
 *     Nothing is moved on-chain, so no gas is spent and no BW is sent.
 *
 * Run once, when Plan V3 goes live, after a backup (node scripts/backupDb.js).
 * Safe to run again: already-locked stakes and users are skipped.
 *
 *   node scripts/planV3LockLegacyStakes.js          # dry run, changes nothing
 *   node scripts/planV3LockLegacyStakes.js --apply  # writes the lock
 */
require("dotenv").config();
const mongoose = require("mongoose");
const Stake = require("../models/stake.model");
const User = require("../models/user.model");
const { calculateTotalWithdrawalAmount } = require("../services/withdrawal");
const { STAKE_TYPE } = require("../config/constants");

const APPLY = process.argv.includes("--apply");
const round6 = (n) => Number(Number(n || 0).toFixed(6));

const lockStakes = async () => {
  // Joining stakes of Plan V3 are already lifetime-locked and are not legacy.
  const filter = { isLegacyLocked: { $ne: true }, stakeType: { $ne: STAKE_TYPE.PLAN_V3_JOINING } };

  const byStatus = await Stake.aggregate([
    { $match: filter },
    {
      $group: {
        _id: { status: "$status", stakeType: "$stakeType" },
        count: { $sum: 1 },
        amount: { $sum: "$amount" },
      },
    },
    { $sort: { "_id.status": 1, "_id.stakeType": 1 } },
  ]);

  const total = byStatus.reduce((n, r) => n + r.count, 0);
  console.log(`Stakes to lock: ${total}`);
  for (const r of byStatus) {
    console.log(`  ${r._id.status || "-"} / ${r._id.stakeType || "legacy"}: ${r.count} stakes, ${r.amount} BW`);
  }

  if (APPLY && total > 0) {
    const res = await Stake.updateMany(filter, {
      $set: { isLegacyLocked: true, legacyLockedAt: new Date() },
    });
    console.log(`  → locked ${res.modifiedCount} stakes`);
  }
};

const lockBalances = async () => {
  const users = await User.find({ "legacyLockedBalance.at": null }).select("_id").lean();
  let withBalance = 0;
  let incomeSum = 0;
  let salarySum = 0;
  const at = new Date();

  for (const { _id } of users) {
    const totals = await calculateTotalWithdrawalAmount(new mongoose.Types.ObjectId(_id));
    const income = round6(totals.combinedTotalAmount);
    const salary = round6(totals.salaryAvailable);
    if (income > 0 || salary > 0) {
      withBalance++;
      incomeSum += income;
      salarySum += salary;
    }
    if (APPLY) {
      await User.updateOne(
        { _id, "legacyLockedBalance.at": null },
        { $set: { legacyLockedBalance: { income, salary, at } } }
      );
    }
  }

  console.log(`\nUsers checked: ${users.length}, with a balance: ${withBalance}`);
  console.log(`  Income to lock: ${round6(incomeSum)} · Unclaimed salary to lock: ${round6(salarySum)}`);
  if (APPLY) console.log(`  → saved locked balance for ${users.length} users`);
};

const run = async () => {
  const uri = process.env.MONGO_DATABASE_BASE_URI;
  if (!uri) {
    console.error("MONGO_DATABASE_BASE_URI is not set");
    process.exit(1);
  }
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });

  await lockStakes();
  await lockBalances();

  console.log(APPLY ? "\nDone." : "\nDry run: nothing changed. Run with --apply to lock.");
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("Lock failed:", err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
