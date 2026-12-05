# Keeper runbook

The keeper keeps markets moving: it opens markets on schedule, records settlement slots, settles or voids, releases pool surplus, and tidies up. It is run as a **tick**, one bounded run started by a scheduler, not as a process that must stay up. Nothing it does is exclusive: anyone can record a slot, settle or void with the same public data, and a missed window ends in a refund, not a loss.

## What a tick does

`pnpm tick` (in `keeper/`):

1. Picks the first RPC endpoint that answers (`RPC_URLS`, then `RPC_URL`, `HELIUS_RPC_URL`, the public devnet endpoint).
2. Runs keeper passes until one finds nothing to do, or the time budget (`TICK_SECS`, 240 s) is spent. One pass handles every market: record any due slot, settle, void, release and close pool fundings, top up a pool market whose vault is more than `TOPUP_UTIL` (0.65) in use while entry is open (`TOPUP_USDC`, default half of `SEED_USDC`), refresh stale prices, open a market for each `KEEP` pair that has none. With `POOL=1` it opens and tops up only inside the pool's funding schedule and says so when it waits.
3. Writes `state/health.json` and prints one `HEALTH {...}` line.
4. Exits `1` if something needs attention (a market far past expiry and still open, keeper balance under `MIN_SOL`, a key that is not the keeper or admin) and `2` if it could not run at all (no RPC). A scheduler turns a non-zero exit into its failure alert.

Running two ticks at once, or one late, is safe: the second finds the work done, or its transaction fails harmlessly. The one thing to avoid is two ticks both opening a market for the same pair in the same second; the scheduler's concurrency rule below prevents it.

## Keys: use a hot keeper key, not the admin key

```
tsx src/keeper-key.ts new ./keeper-hot.json                 # generate, prints the address
KEYPAIR=<admin wallet> tsx src/keeper-key.ts set <address>  # admin makes it the keeper
solana transfer <address> 1 --allow-unfunded-recipient      # a little devnet SOL for fees
```

The keeper key can settle, void, open markets and fund them from the pool within its limits. It cannot change fees, assets or tables, sweep or close markets, or move pool money anywhere but a market vault. If it leaks, the admin runs `set` with a new address. The key file never goes in a repository; it goes into the scheduler's secret store.

## Run it for free on GitHub Actions

1. Create an empty **public** repository (Actions minutes are free and unlimited on public repositories; a private one has 2,000 a month).
2. From the main repository run `tools/export-keeper.sh <empty clone>`; it assembles only the keeper (no program source, app, tests or keys). Commit and push it.
3. In Settings, Secrets and variables, Actions: add secret `KEEPER_KEYPAIR_JSON` (the hot key file's contents), optionally `RPC_URLS` and `HERMES_API_KEY`. Add variables `KEEP` (for example `SOL:1,BTC:1,ETHBTC:1`), `POOL` (`1`) and `SEED_USDC`.
4. Enable the workflow and run it once with "Run workflow". The step summary shows the health table.

The workflow runs every five minutes. GitHub starts scheduled runs late under load, often by 5 to 30 minutes, and pauses scheduled workflows in a public repository after 60 days without any repository activity (a commit or a manual run resets it). Both are tolerable because of how the protocol is built: slot proofs can be recorded any time before settlement, and anyone can void a stuck market.

## Admin commands for the new parameters

- `KEYPAIR=<admin> tsx src/protocol.ts` shows the protocol parameters; `... set <lag k bps> <oracle max age s|0> <exit fee bps|0> <on|off>` sets them. Devnet: `set 10000 30 0 on` (latency charge at one window sd, a 30 second freshness window for trades and exits, exit at the base fee, exit on).
- `KEYPAIR=<admin> tsx src/pool.ts schedule <anchor|now> <period hours> <window hours> <buffer hours>` sets the pool's funding schedule; `schedule off` removes it; `status` shows where in the cycle the pool is.

## Alerting

A failed workflow run emails the repository owner by default (Settings, Notifications). `state/health.json` and the step summary carry the detail. Nothing else is needed for a hackathon; a real deployment would also page on the same non-zero exit.

## Alternatives, same command

- **Any VM or container:** cron `*/5 * * * * cd keeper && pnpm tick`, or a systemd timer. Oracle Cloud and Google Cloud have always-free VMs but need a card on file.
- **A timer in front of Actions:** a free Cloudflare Worker with a cron trigger can start the workflow through the GitHub API (`workflow_dispatch`) on an exact schedule, which avoids GitHub's scheduling delay. It holds one fine-grained token that can only run workflows on this repository.
- **By hand:** `pnpm tick` from any machine, for example around a settlement window or a demo.

## Failure modes

| Symptom | Cause | What to do |
| --- | --- | --- |
| Exit 2, "no RPC endpoint answered" | Every listed RPC is down or blocked | Add another URL to `RPC_URLS`; the next tick recovers by itself |
| Exit 1, market still open long after expiry | No tick ran in its settlement window and no one else settled | Run a tick; it records the slots from Hermes history and settles, or voids after the grace period (refund) |
| Exit 1, low keeper balance | Fees and any vault seeding spend SOL or USDC | Top up the keeper address |
| Exit 1, key is neither keeper nor admin | `set_keeper` was changed | Put the current keeper's key in the secret |
| `429 Too Many Requests` in the log | Public RPC rate limit | Add a private RPC URL first in `RPC_URLS` |

## A volatility forecast outside the on-chain band is a warning, not a failure

When the keeper's forecast for an asset and epoch falls outside that epoch's on-chain volatility band, it opens no market for it (it never clamps). The keeper itself is healthy and keeps settling everything else, so the tick prints `WARNING:` and lists it under `warnings` in the health report, but exits 0. Before this change the tick exited 1 and GitHub emailed the owner on every five minute run. A stuck market, a low keeper balance or a wrong key still exit 1. To clear the warning, re-centre the band with the admin key: `tsx src/bounds.ts` for a dry run, then `--apply`.
