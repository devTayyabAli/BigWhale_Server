/**
 * Plan V3 — launch preflight. READ-ONLY: changes nothing in the database or
 * on-chain. Run it on the server (with the production .env) before turning
 * PLAN_V3 on, and again right after.
 *
 *   node scripts/planV3Preflight.js
 *
 * Prints PASS / WARN / FAIL per check and exits with code 1 if any FAIL.
 */
require("dotenv").config();
const mongoose = require("mongoose");
const { PLAN_V3, STAKE_TYPE } = require("../config/constants");

const results = [];
const pass = (name, detail = "") => results.push(["PASS", name, detail]);
const warn = (name, detail = "") => results.push(["WARN", name, detail]);
const fail = (name, detail = "") => results.push(["FAIL", name, detail]);

const check = async (name, fn) => {
  try {
    await fn();
  } catch (err) {
    fail(name, err?.message || String(err));
  }
};

// Read-only calls go over HTTP (CHAIN_STACK_HTTP_URL), like helpers/web3.js.
// The websocket provider throws "connection not open on send()" when a call
// is sent before it has connected, so it is only a fallback, and we wait for it.
let web3Ready = null;
const getConnectedWeb3 = () => {
  if (!web3Ready) {
    web3Ready = (async () => {
      const Web3 = require("web3");
      const url = process.env.CHAIN_STACK_HTTP_URL || process.env.CHAIN_STACK_SOCKET_URL;
      if (!url) throw new Error("CHAIN_STACK_HTTP_URL is not set");
      const web3 = new Web3(url);
      if (/^wss?:/i.test(url)) {
        for (let i = 0; i < 75 && !web3.currentProvider?.connected; i++) {
          await new Promise((r) => setTimeout(r, 200));
        }
        if (!web3.currentProvider?.connected) throw new Error("could not connect to CHAIN_STACK_SOCKET_URL");
      }
      return web3;
    })();
  }
  return web3Ready;
};

const run = async () => {
  if (!process.env.MONGO_DATABASE_BASE_URI) {
    console.error("MONGO_DATABASE_BASE_URI is not set");
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_DATABASE_BASE_URI, { serverSelectionTimeoutMS: 10000 });
  const db = mongoose.connection.db;

  const Rank = require("../models/rank.model");
  const User = require("../models/user.model");
  const Stake = require("../models/stake.model");
  const { getPlanV3Config } = require("../services/planV3");

  await check("PLAN_V3 env flag", async () => {
    if (PLAN_V3.ENABLED) pass("PLAN_V3 env flag", "PLAN_V3=true (new plan is ON)");
    else warn("PLAN_V3 env flag", "PLAN_V3 is not true — old plan still running (expected before the switch)");
  });

  let config;
  await check("Plan settings", async () => {
    config = await getPlanV3Config();
    pass(
      "Plan settings",
      `stake ${config.joiningStake} BW · ${config.dailyRewardPercentage}%/day (${config.dailyReward} BW) · ` +
        `${config.daysPerJoining} days/joining · cap ${config.cappingPercentage}% · ` +
        `rank shares ${config.rankUserPercentages.join("/")}`
    );
  });

  await check("Rank targets", async () => {
    const ranks = await Rank.find({ starKey: { $gte: 1, $lte: 7 } }).sort({ starKey: 1 }).lean();
    const actual = ranks.map((r) => Number(r.directTeam));
    const expected = PLAN_V3.RANK_DIRECT_THRESHOLDS;
    if (ranks.length !== 7) fail("Rank targets", `found ${ranks.length} ranks, need 7`);
    else if (JSON.stringify(actual) === JSON.stringify(expected)) pass("Rank targets", actual.join(" / "));
    else warn("Rank targets", `${actual.join(" / ")} — expected ${expected.join(" / ")} (run scripts/planV3SetRankTargets.js --apply)`);
  });

  await check("Legacy stakes locked", async () => {
    const open = await Stake.countDocuments({
      isLegacyLocked: { $ne: true },
      stakeType: { $nin: [STAKE_TYPE.PLAN_V3_JOINING, STAKE_TYPE.PLAN_V3_RESTAKE] },
    });
    if (open === 0) pass("Legacy stakes locked");
    else warn("Legacy stakes locked", `${open} old stakes not locked yet (run scripts/planV3LockLegacyStakes.js --apply)`);
  });

  await check("Legacy balances snapshotted", async () => {
    const missing = await User.countDocuments({ "legacyLockedBalance.at": null });
    if (missing === 0) pass("Legacy balances snapshotted");
    else warn("Legacy balances snapshotted", `${missing} users without a locked-balance snapshot (same lock script)`);
  });

  await check("Unique indexes", async () => {
    const has = async (coll, pred) => {
      const list = await db.collection(coll).indexes().catch(() => []);
      return list.some(pred);
    };
    const grant = await has("planv3rewardgrants", (i) => i.unique && i.key?.joiningStakeId === 1 && i.key?.sponsorId === 1);
    const payout = await has("planv3rewardpayouts", (i) => i.unique && i.key?.sponsorId === 1 && i.key?.payDay === 1);
    const joining = await has("stakes", (i) => i.name === "one_plan_v3_joining_stake_per_user");
    const missing = [!grant && "grants.joiningStakeId+sponsorId", !payout && "payouts.sponsorId+payDay", !joining && "stakes.one_joining"].filter(Boolean);
    if (missing.length === 0) pass("Unique indexes");
    else warn("Unique indexes", `not built yet: ${missing.join(", ")} — they are built automatically on the first grant/payout/joining stake`);
  });

  await check("Joining stakes needing attention", async () => {
    const counts = await User.aggregate([
      { $match: { "planV3Joining.status": { $in: ["underpaid", "failed", "pending"] } } },
      { $group: { _id: "$planV3Joining.status", n: { $sum: 1 } } },
    ]);
    const text = counts.map((c) => `${c._id}: ${c.n}`).join(", ");
    if (!text) pass("Joining stakes needing attention", "none");
    else warn("Joining stakes needing attention", text);
  });

  // ── On-chain (view calls only) ─────────────────────────────────────────────
  await check("Contract registration fee", async () => {
    const CONTRACT_DETAILS = require("../contract/contractInfo");
    const web3 = await getConnectedWeb3();
    const { abi, address } = CONTRACT_DETAILS.staking;
    const c = new web3.eth.Contract(abi, address);
    const fee = Number(web3.utils.fromWei(String(await c.methods.registerationFee().call()), "ether"));
    if (Math.abs(fee - PLAN_V3.REGISTRATION_FEE) <= PLAN_V3.FEE_TOLERANCE) pass("Contract registration fee", `$${fee}`);
    else warn("Contract registration fee", `$${fee} (plan says $${PLAN_V3.REGISTRATION_FEE})`);

    // Members stake the joining amount themselves through stakeTokens, so it
    // must sit inside the contract's own min / max stake limits.
    const stakeAmount = config?.joiningStake ?? PLAN_V3.JOINING_STAKE;
    const min = Number(web3.utils.fromWei(String(await c.methods.minimumAmount().call()), "ether"));
    const max = Number(web3.utils.fromWei(String(await c.methods.maximumAmount().call()), "ether"));
    if (stakeAmount >= min && (max === 0 || stakeAmount <= max)) pass("Contract stake limits", `min ${min} · max ${max} · joining stake ${stakeAmount} BW fits`);
    else fail("Contract stake limits", `min ${min} · max ${max} — a ${stakeAmount} BW stake would be refused (owner: setMinimumAmount / setMaximumAmount)`);

    // The contract is not being changed: it keeps its own direct bonus and
    // daily reward. Shown so the team knows the real on-chain behaviour.
    for (const name of ["DIRECT_REFERAL_PERCENTAGE", "PER_DAY_PERCENTAGE"]) {
      const v = Number(await c.methods[name]().call().catch(() => NaN));
      if (v === 0) pass(`Contract ${name}`, "0");
      else if (Number.isNaN(v)) warn(`Contract ${name}`, "could not read");
      else warn(`Contract ${name}`, `${v} — the contract applies this itself on every stake (contract unchanged)`);
    }
  });

  await check("Owner wallet balances", async () => {
    const { getAdminBlnc } = require("../helpers/web3");
    const { getOwnerWallet } = require("../services/systemWallet.service");
    const web3 = await getConnectedWeb3();
    const bw = Number(await getAdminBlnc());
    const owner = await getOwnerWallet().catch(() => ({ address: process.env.KGC_TOKENS_ADMIN_ADDRESS }));
    const bnb = Number(web3.utils.fromWei(String(await web3.eth.getBalance(owner.address || process.env.KGC_TOKENS_ADMIN_ADDRESS)), "ether"));
    (bw > 0 ? pass : fail)("Owner wallet BW (pays withdrawals + salary)", `${bw} BW`);
    (bnb >= 0.05 ? pass : warn)("Owner wallet BNB (gas for joining stakes + payouts)", `${bnb} BNB`);
  });

  await mongoose.disconnect();
  if (web3Ready) {
    const w = await web3Ready.catch(() => null);
    w?.currentProvider?.disconnect?.();
  }

  const icon = { PASS: "✅", WARN: "⚠️ ", FAIL: "❌" };
  console.log("\nPlan V3 preflight\n");
  for (const [level, name, detail] of results) console.log(`${icon[level]} ${level}  ${name}${detail ? ` — ${detail}` : ""}`);
  const fails = results.filter((r) => r[0] === "FAIL").length;
  const warns = results.filter((r) => r[0] === "WARN").length;
  console.log(`\n${fails} fail · ${warns} warn · ${results.length - fails - warns} pass`);
  process.exit(fails ? 1 : 0);
};

run().catch(async (err) => {
  console.error("Preflight failed to run:", err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
