// One bounded keeper run, built to be started by a scheduler (cron, GitHub Actions) rather than left running.
// It picks a working RPC from a list, runs keeper passes until nothing is left to do or the time budget is spent, writes a health report, and exits
// non-zero when something needs attention, so a scheduler's own failure alert doubles as the keeper's alert.
//
//   KEYPAIR_JSON or KEYPAIR   the keeper key (devnet only). The admin key works; so does a separate hot key set with `set_keeper`.
//   RPC_URLS                  comma separated RPC endpoints tried in order (then RPC_URL, HELIUS_RPC_URL, the public devnet endpoint; RPC_STRICT=1 uses only this list)
//   KEEP                      asset:epoch pairs to keep a market open for, e.g. "SOL:1,BTC:1" (nothing is opened when empty)
//   POOL=1                    fund new markets from the treasury pool instead of the keeper's own USDC
//   TICK_SECS                 time budget, default 240        MIN_SOL  lowest keeper balance before the run fails, default 0.3
//
// Every step is idempotent: running two ticks at once, or a late one, costs a failed transaction at worst, never a wrong result.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { Connection } from "@solana/web3.js";

// A public repository's Actions logs are public. Nothing that looks like a URL with a key, an api-key parameter, or one of the configured endpoints may reach them.
{
  const secrets = [process.env.RPC_URLS, process.env.RPC_URL, process.env.HELIUS_RPC_URL, process.env.HERMES_API_KEY, process.env.PYTH_API_KEY].flatMap((v) => (v ?? "").split(",")).map((v) => v.trim()).filter((v) => v.length > 8);
  const scrub = (x: unknown) => { let t = typeof x === "string" ? x : x instanceof Error ? `${x.name}: ${x.message}` : (() => { try { return typeof x === "object" ? JSON.stringify(x) : String(x); } catch { return String(x); } })();
    for (const sct of secrets) t = t.split(sct).join("***"); return t.replace(/(api[-_]?key|apikey|token|x-api-key)(=|":\s*")[^&\s"']+/gi, "$1$2***").replace(/https?:\/\/[^\s"']*(api[-_]?key|apikey)[^\s"']*/gi, "https://***"); };
  for (const m of ["log", "error", "warn", "info"] as const) { const orig = console[m].bind(console); console[m] = (...a: unknown[]) => orig(...a.map(scrub)); }
}

const started = Date.now() / 1000;
const TICK_SECS = Number(process.env.TICK_SECS ?? "240"), MIN_SOL = Number(process.env.MIN_SOL ?? "0.3");
const say = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

/** The first endpoint that answers a slot request within 8 s. */
async function pickRpc(): Promise<{ url: string; tried: string[] }> {
  const only = process.env.RPC_STRICT === "1";   // use exactly RPC_URLS, no fallbacks (for testing the failure path)
  const list = [...(process.env.RPC_URLS ?? "").split(","), ...(only ? [] : [process.env.RPC_URL, process.env.HELIUS_RPC_URL, "https://api.devnet.solana.com"])].map((s) => s?.trim()).filter((s): s is string => !!s);
  const tried: string[] = [];
  for (const url of [...new Set(list)]) {
    const host = new URL(url).host; tried.push(host);
    try {
      const slot = await Promise.race([new Connection(url, "confirmed").getSlot(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 8000))]);
      if (slot > 0) return { url, tried };
    } catch (e: any) { say(`rpc ${host} not usable: ${String(e?.message ?? e).slice(0, 80)}`); }
  }
  throw new Error(`no RPC endpoint answered (${tried.join(", ")})`);
}

async function main() {
  const { url, tried } = await pickRpc();
  process.env.RPC_URL = url;                      // read by common.ts when it loads, so import after choosing
  const common = await import("./common.js"); const keeper = await import("./keeper.js");
  const c = common.setup(); const P = common.pdas(c.programId);
  say(`tick: keeper ${c.kp.publicKey.toBase58().slice(0, 8)}, rpc ${new URL(url).host}${tried.length > 1 ? ` (after ${tried.length - 1} failed)` : ""}, keep [${process.env.KEEP ?? ""}], ${process.env.POOL === "1" ? "pool funded" : "self funded"}`);

  let passes = 0;
  for (;;) {
    const before = keeper.actionCount; passes++;
    await keeper.pass(c);
    if (keeper.actionCount === before) break;     // a pass that did nothing means nothing is left to do right now
    if (Date.now() / 1000 - started > TICK_SECS) { say("time budget spent; the next tick continues"); break; }
    await common.sleep(2000);
  }

  // ---- health
  const t = common.now(); const markets: any[] = await c.program.account.market.all();
  const cfg: any = await c.program.account.config.fetch(P.config);
  const sol = (await c.connection.getBalance(c.kp.publicKey)) / 1e9;
  const open = markets.filter((m) => m.account.state === 0);
  const waiting = open.filter((m) => t >= Number(m.account.expiryTs));                       // expired, not settled or voided yet
  const stuck = waiting.filter((m) => t >= Number(m.account.expiryTs) + Number(m.account.voidGraceSecs) * 2);   // long past the point anyone could void it
  const pool: any = await c.program.account.pool.fetchNullable(P.pool);
  // A forecast outside the on-chain band means no new market for that epoch until the admin re-centres the band (src/bounds.ts). The keeper is healthy and still settles everything, so this is a warning: it is logged and shown on the run page, but it does not fail the run (a failed run emails the owner every tick).
  const isWarning = (p: string) => /is outside the on-chain band/.test(p);
  const problems: string[] = keeper.warnings.filter((p: string) => !isWarning(p));
  const bandWarnings: string[] = keeper.warnings.filter(isWarning);
  if (sol < MIN_SOL) problems.push(`keeper balance ${sol.toFixed(3)} SOL is below ${MIN_SOL}`);
  for (const m of stuck) problems.push(`market ${common.toBig(m.account.id)} expired ${Math.round((t - Number(m.account.expiryTs)) / 60)} min ago and is still open`);
  if (!cfg.keeper.equals(c.kp.publicKey) && !cfg.admin.equals(c.kp.publicKey)) problems.push("this key is neither the keeper nor the admin: it can settle but not open or fund markets");
  const report = {
    at: new Date().toISOString(), keeper: c.kp.publicKey.toBase58(), rpc: new URL(url).host, rpcFailovers: tried.length - 1, passes, actions: keeper.actionCount,
    seconds: Math.round(Date.now() / 1000 - started), keeperSol: Number(sol.toFixed(4)), marketsOpen: open.length, marketsWaitingToSettle: waiting.length,
    pool: pool ? { deployedUsdc: Number(common.toBig(pool.deployed)) / 1e6, fundingsClosed: pool.fundingsClosed, realisedUsdc: Number(common.toBig(pool.realisedPnl)) / 1e6 } : null,
    problems, warnings: bandWarnings,
  };
  mkdirSync(new URL("../state/", import.meta.url).pathname, { recursive: true });
  writeFileSync(new URL("../state/health.json", import.meta.url).pathname, JSON.stringify(report, null, 2));
  say("HEALTH " + JSON.stringify(report));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Keeper tick\n\n| | |\n|---|---|\n| RPC | ${report.rpc} (failovers ${report.rpcFailovers}) |\n| Actions this tick | ${report.actions} in ${report.passes} pass(es), ${report.seconds}s |\n| Keeper balance | ${report.keeperSol} SOL |\n| Markets open / waiting to settle | ${report.marketsOpen} / ${report.marketsWaitingToSettle} |\n| Problems | ${problems.length ? problems.join("; ") : "none"} |\n`);
  for (const w of bandWarnings) say("WARNING:", w);
  if (problems.length) { for (const p of problems) say("PROBLEM:", p); process.exit(1); }
}
main().catch((e) => { console.error("tick failed:", String(e?.message ?? e).slice(0, 300)); process.exit(2); });
