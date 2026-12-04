// Checks the keeper's configuration end to end before anything is scheduled: key, roles, balances, every RPC, Hermes (latest and historical), the
// volatility data source, and that what KEEP/POOL ask for can actually happen. Sends nothing.
//   KEYPAIR_JSON=... KEEP="SOL:1,BTC:1" POOL=1 SEED_USDC=100 tsx src/doctor.ts
// Exit 0 when nothing failed (warnings are allowed), 1 otherwise.
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { FEEDS, PAIRS, forecastSigma, hermesAt, hermesLatest, loadKeypair, now, pdas, toBig } from "./common.js";

let pass = 0, fail = 0, warn = 0;
const ok = (n: string, good: boolean, d = "") => { good ? pass++ : fail++; console.log(`  ${good ? "PASS" : "FAIL"}  ${n}${d ? "  " + d : ""}`); };
const w = (n: string, d = "") => { warn++; console.log(`  WARN  ${n}${d ? "  " + d : ""}`); };
const sh = (s: string) => console.log("\n" + s);
const host = (u: string) => { try { return new URL(u).host; } catch { return "?"; } };

sh("1. RPC endpoints (RPC_URLS, RPC_URL, HELIUS_RPC_URL, public devnet)");
const urls = [...new Set([...(process.env.RPC_URLS ?? "").split(","), process.env.RPC_URL, process.env.HELIUS_RPC_URL, "https://api.devnet.solana.com"].map((s) => s?.trim()).filter((s): s is string => !!s))];
let chosen = "";
for (const u of urls) {
  const t0 = Date.now();
  try { const slot = await Promise.race([new Connection(u).getSlot(), new Promise<never>((_, r) => setTimeout(() => r(new Error("timeout")), 8000))]); ok(`${host(u)} answers`, slot > 0, `slot ${slot}, ${Date.now() - t0} ms`); if (!chosen) chosen = u; }
  catch (e: any) { u === urls[urls.length - 1] ? w(`${host(u)} did not answer`, String(e?.message ?? e).slice(0, 60)) : w(`${host(u)} did not answer (the next one is used)`, String(e?.message ?? e).slice(0, 60)); }
}
ok("at least one endpoint works", !!chosen);
if (urls.length < 2) w("only one RPC endpoint is configured", "add a second in RPC_URLS so a provider outage does not stop the keeper");
if (urls.length > 0 && !process.env.RPC_URLS && !process.env.RPC_URL && !process.env.HELIUS_RPC_URL) w("only the public devnet endpoint is available", "it rate limits (429); put a private endpoint first in RPC_URLS");
if (!chosen) { console.log("\nno usable RPC: stopping"); process.exit(1); }
process.env.RPC_URL = chosen;
const { setup } = await import("./common.js");

sh("2. key and roles");
let c: ReturnType<typeof setup>; let P: ReturnType<typeof pdas>;
try { loadKeypair(); c = setup(); P = pdas(c.programId); ok("the keeper key loads", true, c.kp.publicKey.toBase58().slice(0, 8)); }
catch (e: any) { ok("the keeper key loads (KEYPAIR_JSON or KEYPAIR)", false, String(e?.message ?? e).slice(0, 80)); process.exit(1); }
const cfg: any = await c.program.account.config.fetch(P.config);
const isAdmin = cfg.admin.equals(c.kp.publicKey), isKeeper = cfg.keeper.equals(c.kp.publicKey);
ok("this key is the program's keeper or admin", isAdmin || isKeeper, isAdmin ? "admin" : isKeeper ? "keeper" : "neither");
if (isAdmin) w("the keeper key is the admin key", "use a separate hot key (keeper-key.ts); see docs/KEEPER-RUNBOOK.md");
ok("the program is not paused", !cfg.paused);
const sol = (await c.connection.getBalance(c.kp.publicKey)) / 1e9; ok("balance covers fees for a day (at least 0.3 SOL)", sol >= 0.3, `${sol.toFixed(3)} SOL`);
const idlOk = await c.program.account.market.all().then(() => true).catch(() => false); ok("the IDL in this repository decodes the deployed program's accounts", idlOk);

sh("3. price data");
try { const u = await hermesLatest([FEEDS.SOL]); ok("Hermes latest price", u.parsed.length === 1, `SOL ${(Number(u.parsed[0].price.price) * 10 ** u.parsed[0].price.expo).toFixed(2)}`); } catch (e: any) { ok("Hermes latest price (HERMES_URL, HERMES_API_KEY)", false, String(e?.message ?? e).slice(0, 80)); }
try { const t = now() - 300; const u = await hermesAt([FEEDS.SOL], t); ok("Hermes historical price (needed to record settlement slots after the fact)", u.parsed[0].price.publish_time >= t, `published ${u.parsed[0].price.publish_time - t}s after the requested second`); } catch (e: any) { ok("Hermes historical price", false, String(e?.message ?? e).slice(0, 80)); }
try { const s = await forecastSigma("SOL", 24); ok("volatility forecast data (Coinbase candles) reachable", s > 0 && s < 1, `SOL 24h sigma ${(s * 100).toFixed(2)}%`); } catch (e: any) { w("volatility forecast data unreachable: the keeper cannot open new markets", String(e?.message ?? e).slice(0, 60)); }

sh("4. what KEEP and POOL ask for");
const KEEP = (process.env.KEEP ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (!KEEP.length) w("KEEP is empty: the keeper settles and cleans up but opens no markets");
const seed = BigInt(process.env.SEED_USDC ?? "3000");
for (const spec of KEEP) {
  const [asset, idxS] = spec.split(":"); const ac: any = await c.program.account.assetConfig.fetchNullable(P.asset(asset));
  if (!ac) { ok(`${spec}: the asset is defined on chain`, false); continue; }
  const e = ac.epochs[Number(idxS)]; ok(`${spec}: the epoch is enabled (${e?.enabled ? `${Number(e.durationSecs) / 3600} h` : "off"})`, !!e?.enabled);
  if (e?.enabled) { const k: any = await c.program.account.kernel.fetchNullable(e.kernel); ok(`${spec}: its pricing table is finalised`, !!k && k.finalised === 1); }
  if (PAIRS[asset]) ok(`${spec}: both legs have feed ids in the registry`, !!FEEDS[PAIRS[asset].a] && !!FEEDS[PAIRS[asset].b]);
}
if (process.env.POOL === "1") {
  const pool: any = await c.program.account.pool.fetchNullable(P.pool); ok("POOL=1: the treasury pool exists", !!pool);
  if (pool) {
    const cash = BigInt((await c.connection.getTokenAccountBalance(P.poolVault)).value.amount); const nav = cash + toBig(pool.deployed);
    ok("the pool is not paused", !pool.paused);
    ok(`the pool has cash for one market of ${seed} USDC`, cash >= seed * 1_000_000n, `${Number(cash) / 1e6} USDC`);
    ok(`one market of ${seed} USDC is within the per-market limit (${pool.maxMarketBps / 100}% of ${Number(nav) / 1e6})`, seed * 1_000_000n * 10_000n <= nav * BigInt(pool.maxMarketBps));
    const per = Math.max(1, KEEP.length); if (seed * 1_000_000n * BigInt(per) * 10_000n > nav * BigInt(pool.maxDeployedBps)) w(`${per} markets of ${seed} USDC together exceed the pool's ${pool.maxDeployedBps / 100}% total limit`, "the keeper will fund as many as fit");
  }
} else if (KEEP.length) {
  const ata = getAssociatedTokenAddressSync(P.usdc, c.kp.publicKey); const usdc = await c.connection.getTokenAccountBalance(ata).then((b) => BigInt(b.value.amount)).catch(() => 0n);
  ok(`POOL is off: the keeper funds markets from its own USDC (${seed} each)`, usdc >= seed * 1_000_000n * BigInt(KEEP.length), `${Number(usdc) / 1e6} USDC held`);
  if (!isAdmin) w("a non-admin keeper cannot seed vaults from its own wallet", "set POOL=1");
}
console.log(`\n${pass} passed, ${fail} failed, ${warn} warnings`);
process.exit(fail ? 1 : 0);
