/**
 * planV3JoiningStake.js
 *
 * Every 5 minutes: finish any Plan V3 joining stake that is still pending
 * (registration confirmed, joining stake not yet confirmed on-chain).
 * Does nothing while PLAN_V3 is off.
 */

const cron = require("node-cron");
const CronLog = require("../models/cronLogs.model");
const { retryPendingJoiningStakes } = require("../services/planV3Joining");

let isRunning = false;

const planV3JoiningStakeCron = cron.schedule("*/5 * * * *", async () => {
  if (isRunning) return;
  isRunning = true;
  try {
    const { checked } = await retryPendingJoiningStakes();
    if (checked) console.log(`planV3JoiningStake: checked ${checked} pending joining stake(s)`);
  } catch (error) {
    console.error("planV3JoiningStake: failed —", error?.message);
    await CronLog.create({ title: "planV3JoiningStake", error: error?.message }).catch(() => {});
  } finally {
    isRunning = false;
  }
});

module.exports = { planV3JoiningStakeCron };
