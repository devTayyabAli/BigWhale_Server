/**
 * planV3DailyReward.js
 *
 * Pays Plan V3 reward days: each sponsor with an active grant gets one
 * reward day per calendar day (DEFAULT_TIMEZONE). Runs every 15 minutes so a
 * missed run or a restart is caught up the same day; the unique
 * (sponsorId, payDay) index makes extra runs harmless.
 * Does nothing while PLAN_V3 is off.
 */

const cron = require("node-cron");
const CronLog = require("../models/cronLogs.model");
const { payDailyRewards } = require("../services/planV3RewardDays");

let isRunning = false;

const planV3DailyRewardCron = cron.schedule("*/15 * * * *", async () => {
  if (isRunning) return;
  isRunning = true;
  try {
    const result = await payDailyRewards();
    if (result.paid || result.errors) {
      console.log(
        `planV3DailyReward ${result.day}: sponsors ${result.sponsors}, paid ${result.paid}, errors ${result.errors}`
      );
    }
  } catch (error) {
    console.error("planV3DailyReward: failed —", error?.message);
    await CronLog.create({ title: "planV3DailyReward", error: error?.message }).catch(() => {});
  } finally {
    isRunning = false;
  }
});

module.exports = { planV3DailyRewardCron };
