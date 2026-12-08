const cron = require("node-cron");
const database = require("../services/index");
const { getWeb3 } = require("../contract/index");
const { DEFAULT_STATUS, STAKE_TYPE } = require("../config/constants");
const Stake = require("../models/stake.model");
const handleFailedTxStakes = cron.schedule("*/5 * * * *", async () => {
  const pendingStakes = await database.stakeService.getPendingStakes();
  const web3 = getWeb3();
  if (pendingStakes?.length > 0) {
    for (const stake of pendingStakes) {
      try {
      if (stake?.transactionId?.txHash) {
        const receipt = await web3.eth.getTransactionReceipt(
          stake?.transactionId?.txHash
        );
        if (receipt) {
          if (receipt.status) {
            await database.stakeService.handleStakeEvent(
              stake?.transactionId?.txHash
            );
          } else {
            // A reverted Plan V3 joining stake is removed, so the member can
            // stake again (one joining stake per member is enforced by index).
            if (stake.stakeType === STAKE_TYPE.PLAN_V3_JOINING) {
              await Stake.deleteOne({ _id: stake._id, status: DEFAULT_STATUS.PENDING });
            } else {
              await database.stakeService.updateStake(
                { _id: stake?._id, status: DEFAULT_STATUS.PENDING },
                { status: DEFAULT_STATUS.FAILED }
              );
            }
            await database.transactionService.updateTransaction(
              {
                _id: stake?.transactionId?._id,
                status: DEFAULT_STATUS.PENDING,
              },
              { status: DEFAULT_STATUS.FAILED }
            );
          }
        }
      }
      } catch (err) {
        // one bad stake must not stop the others
        console.error("validatePendingStakeTx:", stake?._id?.toString(), err?.message);
      }
    }
  }
});

module.exports = handleFailedTxStakes;
