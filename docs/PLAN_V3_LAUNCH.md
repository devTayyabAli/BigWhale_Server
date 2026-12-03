# Plan V3 — Testing and Launch Runbook

Plan V3 is fully behind two switches:

| Where | Switch | Off (default) |
|---|---|---|
| Server `.env` | `PLAN_V3=true` | Old plan runs unchanged |
| Website `.env` | `NEXT_PUBLIC_PLAN_V3=true` | Old pages shown |

Both must be turned on together.

## 0. Blockers — do not launch until all are done

- [ ] **Security incident closed.** GitHub credentials, tokens, SSH keys and OAuth apps rotated from a clean device; GitHub Actions disabled until then; branch protection on `main`.
- [ ] **Clean server.** New VPS (or fully rebuilt one), new `VPS_SSH_KEY`, every `.env` secret rotated (Mongo, JWT, AWS, Twilio, mail, owner wallet key).
- [ ] **Owner wallet moved** to a new wallet; contract ownership transferred to it.
- [ ] **Contract check (the contract is NOT changed).** Joining = $5 `registerUser`, then the member's own 50 BW `stakeTokens`.
  - the joining stake (50 BW) must fit `minimumAmount` / `maximumAmount` (owner can set them)
  - read `DIRECT_REFERAL_PERCENTAGE` and `PER_DAY_PERCENTAGE`: the contract applies them itself on every stake, outside the server. Confirm on testnet what a 50 BW stake pays out on-chain and whether members can claim on-chain staking rewards
  - `scripts/planV3Preflight.js` prints all of these

## 1. Testnet test plan

Run the full flow on testnet with a copy of the production database. Each line must behave as described.

| # | Scenario | Expected |
|---|---|---|
| 1 | New member registers with $5 | Status `awaiting_stake` ("Not staked yet" in Plan Reports); dashboard asks them to stake 50 BW; earns nothing yet |
| 2 | They stake 50 BW from their own wallet | Joining stake confirmed, locked for life; status `staked`; earning days given |
| 3 | Stake from another wallet, or less than 50 BW | Rejected; they can try again |
| 4 | Sponsor gets 1 joining | Sponsor and the new member each get 5 earning days; first 10 BW paid the next day; the new member cannot withdraw until their own first direct |
| 5 | Sponsor gets 2 joinings the same day | 10 days in a row, 10 BW each day (not 20) |
| 6 | Daily cron runs several times a day | Paid once per day |
| 7 | Old member (from before the switch) gets a joining | 10 BW in total for that joining |
| 8 | Admin changes daily %, days or stake | Applies to new joinings only; existing days unchanged |
| 9 | Withdraw with 0 directs | Refused |
| 10 | Rank 1 member withdraws 20 BW | Member receives 8 BW (40%), 12 BW to salary pool |
| 11 | Two withdrawal clicks at once | Second refused while the first is processing |
| 12 | Old 2X / restake / income balance | Visible as locked; cannot be withdrawn |
| 13 | Old unclaimed salary | Locked; new salary can be claimed |
| 14 | Earnings reach 2000% of stake | Earning days and salary pause; days are kept |
| 15 | Capped member restakes 50 BW from own wallet | Cap reopens (+1000 BW); paused days resume |
| 16 | Restake from another wallet or for less than 50 BW | Rejected |
| 17 | Rank targets 1 / 6 / 31 / … | Old members promoted by the daily rank sync; nobody demoted |
| 18 | Admin: retry failed joining, add days, cancel grant | Works and appears in the logs |
| 19 | Turn both switches off | Old plan works again |

## 2. Launch steps (production)

1. **Maintenance on.** Website shows the maintenance page (already built).
2. **Backup.**
   ```
   node scripts/backupDb.js
   ```
   Copy the `backups/<date>` folder off the server.
3. **Deploy the server** with `PLAN_V3=true`. With the website in maintenance, no one can join or withdraw during the next steps.
4. **Lock old stakes and balances.** Dry run first, check the numbers, then apply:
   ```
   node scripts/planV3LockLegacyStakes.js
   node scripts/planV3LockLegacyStakes.js --apply
   ```
5. **Rank targets.**
   ```
   node scripts/planV3SetRankTargets.js
   node scripts/planV3SetRankTargets.js --apply
   ```
   Then admin → 2X Fast-Track → Resync, to promote members now.
6. **Check Plan Settings** in admin (stake, daily %, days, cap, rank shares).
7. **Preflight** — must show 0 FAIL:
   ```
   node scripts/planV3Preflight.js
   ```
8. **Deploy the website** with `NEXT_PUBLIC_PLAN_V3=true` and `MAINTENANCE_MODE=false`.
9. **Smoke test** with one real account: dashboard cards, withdraw page, stake page, signup amount.

## 3. First 3 days

- Admin → New Plan → **Plan Reports** every day: daily payout total, joining stakes needing attention, withdrawals waiting to settle.
- Server logs (`CronLog` titles): `planV3DailyReward`, `planV3JoiningStake`, `planV3Withdrawal`, `planV3WithdrawalReconcile`.
- Owner wallet: enough BW for withdrawals and salary, enough BNB for gas.

## 4. Rollback

1. Maintenance on.
2. Set `PLAN_V3` and `NEXT_PUBLIC_PLAN_V3` off and redeploy. The old plan resumes; Plan V3 records stay in the database untouched.
3. Restore the backup only if data is damaged.
