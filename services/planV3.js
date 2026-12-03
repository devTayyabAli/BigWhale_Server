/**
 * planV3.js
 *
 * Admin-editable values of Plan V3:
 *   • joiningStake          — BW staked at registration (default 50)
 *   • dailyRewardPercentage — % of the joiner's stake paid per reward day (default 20)
 *   • daysPerJoining        — reward days a sponsor gets per new direct joining (default 5)
 *   • rankUserPercentages   — member's share of a withdrawal for Rank 1..7
 *                             (default 40, 50, … 100; the rest goes to salary)
 *
 * Values live in the Setting collection. When a setting is missing, the
 * PLAN_V3 constant is used. Every other module must read these values
 * through getPlanV3Config(), never from PLAN_V3 directly.
 *
 * A change applies to NEW joinings only. Reward days already granted keep
 * the daily amount and day count they were granted with (stored on each
 * grant in the reward-days phase), so a change never alters a promise.
 */

const Setting = require("../models/setting.model");
const CronLog = require("../models/cronLogs.model");
const { SETTING, PLAN_V3 } = require("../config/constants");
const { getSettingsWithKeys, invalidateSettingsCache } = require("../helpers/setting");

const AUDIT_TITLE = "planV3SettingsChange";

const FIELDS = {
  joiningStake:          { key: SETTING.PLAN_JOINING_STAKE,           fallback: PLAN_V3.JOINING_STAKE,           label: "Joining stake (BW)" },
  dailyRewardPercentage: { key: SETTING.PLAN_DAILY_REWARD_PERCENTAGE, fallback: PLAN_V3.DAILY_REWARD_PERCENTAGE, label: "Daily income (%)" },
  daysPerJoining:        { key: SETTING.PLAN_DAYS_PER_JOINING,        fallback: PLAN_V3.DAYS_PER_JOINING,        label: "Earning days per joining" },
  cappingPercentage:     { key: SETTING.PLAN_CAPPING_PERCENTAGE,      fallback: PLAN_V3.CAPPING_PERCENTAGE,      label: "Earning cap (%)" },
};

const round6 = (n) => Number(Number(n).toFixed(6));

const RANK_COUNT = PLAN_V3.RANK_USER_PERCENTAGES.length;
const RANK_PCT_KEY = SETTING.PLAN_RANK_USER_PERCENTAGES;
const RANK_PCT_LABEL = "Withdrawal share by rank (%)";

/** Stored JSON → 7 valid percentages, or the defaults. */
const parseRankPercentages = (raw) => {
  try {
    const arr = typeof raw === "string" ? JSON.parse(raw) : raw;
    const { min, max } = PLAN_V3.LIMITS.rankUserPercentage;
    if (Array.isArray(arr) && arr.length === RANK_COUNT && arr.every((n) => Number.isFinite(Number(n)) && n >= min && n <= max)) {
      return arr.map((n) => round6(n));
    }
  } catch (_) {
    /* fall through to defaults */
  }
  return [...PLAN_V3.RANK_USER_PERCENTAGES];
};

/** Daily BW paid per reward day for a given stake and percentage. */
const dailyRewardFor = (stakeAmount, percentage) =>
  round6((Number(stakeAmount) * Number(percentage)) / 100);

/** Current Plan V3 values (settings, falling back to constants). */
const getPlanV3Config = async () => {
  const stored = await getSettingsWithKeys([...Object.values(FIELDS).map((f) => f.key), RANK_PCT_KEY]);
  const config = {};
  for (const [name, field] of Object.entries(FIELDS)) {
    const n = Number(stored[field.key]);
    config[name] = Number.isFinite(n) && n > 0 ? n : field.fallback;
  }
  config.dailyReward = dailyRewardFor(config.joiningStake, config.dailyRewardPercentage);
  config.totalRewardPerJoining = round6(config.dailyReward * config.daysPerJoining);
  config.rankUserPercentages = parseRankPercentages(stored[RANK_PCT_KEY]);
  return config;
};

/**
 * Validate a partial update. Returns { values } with only the fields sent,
 * or { error } with a message for the admin.
 */
const validatePlanV3Update = (input = {}) => {
  const values = {};
  for (const [name, field] of Object.entries(FIELDS)) {
    if (input[name] === undefined || input[name] === null || input[name] === "") continue;
    const n = Number(input[name]);
    const { min, max, integer } = PLAN_V3.LIMITS[name];
    if (!Number.isFinite(n)) return { error: `${field.label} must be a number.` };
    if (integer && !Number.isInteger(n)) return { error: `${field.label} must be a whole number.` };
    if (n < min || n > max) return { error: `${field.label} must be between ${min} and ${max}.` };
    values[name] = integer ? n : round6(n);
  }
  if (input.rankUserPercentages !== undefined && input.rankUserPercentages !== null) {
    const arr = input.rankUserPercentages;
    const { min, max } = PLAN_V3.LIMITS.rankUserPercentage;
    if (!Array.isArray(arr) || arr.length !== RANK_COUNT) {
      return { error: `${RANK_PCT_LABEL} needs ${RANK_COUNT} values (Rank 1 to ${RANK_COUNT}).` };
    }
    for (let i = 0; i < arr.length; i++) {
      const n = Number(arr[i]);
      if (arr[i] === "" || !Number.isFinite(n) || n < min || n > max) {
        return { error: `Rank ${i + 1} share must be between ${min} and ${max}%.` };
      }
    }
    values.rankUserPercentages = arr.map((n) => round6(n));
  }
  if (Object.keys(values).length === 0) return { error: "Nothing to update." };
  return { values };
};

/**
 * Save new values, write one audit entry per changed field, and clear the
 * settings cache so the new values apply immediately.
 */
const updatePlanV3Config = async (input, admin) => {
  const { values, error } = validatePlanV3Update(input);
  if (error) return { error };

  const before = await getPlanV3Config();
  const changes = [];

  for (const [name, value] of Object.entries(values)) {
    if (name === "rankUserPercentages") {
      if (JSON.stringify(before.rankUserPercentages) === JSON.stringify(value)) continue;
      await Setting.updateOne({ key: RANK_PCT_KEY }, { $set: { value: JSON.stringify(value) } }, { upsert: true });
      changes.push({ field: name, label: RANK_PCT_LABEL, from: before.rankUserPercentages, to: value });
      continue;
    }
    if (before[name] === value) continue;
    await Setting.updateOne(
      { key: FIELDS[name].key },
      { $set: { value: String(value) } },
      { upsert: true }
    );
    changes.push({ field: name, label: FIELDS[name].label, from: before[name], to: value });
  }

  if (changes.length === 0) return { config: before, changes };

  invalidateSettingsCache();
  const reason = String(input.reason || "").trim();
  await Promise.all(
    changes.map((c) =>
      CronLog.create({
        title: AUDIT_TITLE,
        error: JSON.stringify({
          field: c.field,
          label: c.label,
          from: c.from,
          to: c.to,
          by: admin?.email || "unknown",
          reason,
        }),
      }).catch((e) => console.error("planV3 audit failed:", e?.message))
    )
  );

  return { config: await getPlanV3Config(), changes };
};

/** Latest settings changes, newest first. */
const getPlanV3History = async (limit = 50) => {
  const logs = await CronLog.find({ title: AUDIT_TITLE })
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();
  return logs.map((log) => {
    let detail = {};
    try {
      detail = JSON.parse(log.error || "{}");
    } catch (_) {
      detail = { label: log.error };
    }
    return { _id: log._id, at: log.createdAt, ...detail };
  });
};

module.exports = {
  getPlanV3Config,
  validatePlanV3Update,
  updatePlanV3Config,
  getPlanV3History,
  dailyRewardFor,
};
