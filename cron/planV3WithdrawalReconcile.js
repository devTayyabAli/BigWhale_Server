/**
 * planV3WithdrawalReconcile.js
 *
 * Every 5 minutes: settle Plan V3 withdrawals whose transfer returned no
 * receipt (confirmed → paid, failed / never sent → released).
 * Does nothing while PLAN_V3 is off.
 */

const cron = require("node-cron");
const CronLog = require("../models/cronLogs.model");
const { reconcilePendingWithdrawals } = require("../services/planV3Withdrawal");

let isRunning = false;

const planV3WithdrawalReconcileCron = cron.schedule("*/5 * * * *", async () => {
  if (isRunning) return;
  isRunning = true;
  try {
    const r = await reconcilePendingWithdrawals();
    if (r.paid || r.released) {
      console.log(`planV3WithdrawalReconcile: checked ${r.checked}, paid ${r.paid}, released ${r.released}`);
    }
  } catch (error) {
    console.error("planV3WithdrawalReconcile: failed —", error?.message);
    await CronLog.create({ title: "planV3WithdrawalReconcile", error: error?.message }).catch(() => {});
  } finally {
    isRunning = false;
  }
});

module.exports = { planV3WithdrawalReconcileCron };
