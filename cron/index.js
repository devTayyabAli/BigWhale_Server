const { calcuateStakingRewards } = require("./calculateStakingReward");
const validateStakeExpiration = require("./validateStakeExpiration");
const eventsTestCron = require("./eventsTestCron");
const validatePendingStakeTx = require("./validatePendingStakeTx");
const validatePendingP2PTx = require("./validatePendingP2PTx");
const valdatePendingWithdrawalTx = require("./validatePendingWithdrawTx");
const validatePendingRegisterUsers = require("./validatePendingRegisterUsers");
const { starRewardDistributionCron } = require("./startRewardDistribution");
const { saveLeadershipBonusCron } = require("./saveUserRewardDetails");
const { addMissingStakeReward } = require("./addMissingStakeReward");
const { deleteSameDayStakeReward } = require("./deleteSameDayStakeReward");
const { saveIncomeRewardCron } = require("./incomeReward");
const { fastTrackRankSyncCron } = require("./fastTrackRankSync");
const { planV3JoiningStakeCron } = require("./planV3JoiningStake");
const { planV3DailyRewardCron } = require("./planV3DailyReward");
const { planV3WithdrawalReconcileCron } = require("./planV3WithdrawalReconcile");
const startCronJobs = () => {
  calcuateStakingRewards.start();
  validateStakeExpiration.start();
  deleteSameDayStakeReward.start();
  // eventsTestCron.start()
  validatePendingStakeTx.start();
  validatePendingP2PTx.start();
  valdatePendingWithdrawalTx.start();
  validatePendingRegisterUsers.start();

  // ── Ranks ────────────────────────────────────────────────────────────────
  // 2X Fast-Track: ranks are driven by staked-direct count (5^N) and are
  // lifetime. The legacy turnover-based rank crons below reset userRankId to
  // null for users who don't meet the OLD criteria (selfBusiness, team
  // business, team size) and would wipe the new ranks every night.
  // They are intentionally DISABLED — do not re-enable without reworking
  // services/rank.js to the new criteria.
  // calculateAndUpdateUserStarRank.start();
  // processParentRankCron.start();
  fastTrackRankSyncCron.start();

  starRewardDistributionCron.start();
  saveLeadershipBonusCron.start();
  addMissingStakeReward.start();
  saveIncomeRewardCron.start();

  // Plan V3 (no-op while PLAN_V3 is off)
  planV3JoiningStakeCron.start();
  planV3DailyRewardCron.start();
  planV3WithdrawalReconcileCron.start();
};

module.exports = startCronJobs;
