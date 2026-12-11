// The keeper: opens a market for each configured asset and epoch, fills each settlement slot with the first Pyth update at the slot time
// (fetched from Hermes and posted with a verified proof), settles, voids, records outcomes for the calibrator and cleans up.
// It holds no special power over prices: the program accepts only verified Pyth updates, and the keeper's only discretion is the volatility
// it proposes, which the asset's configuration bounds.
//   KEEP="SOL:1,SOL:0" tells it which asset:epoch pairs to run (default SOL:1, the 30-minute test epoch). ONCE=1 runs a single pass.
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { appendFileSync, mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Ctx, SC, FEEDS, bn, fundingAllowed, forecastSigma, priorityFee, hermesAt, hermesLatest, log, now, pdas, popcount, readDeployment, setup, sleep, slotTime, toBig } from "./common.js";

const SEED_USDC = BigInt(process.env.SEED_USDC ?? "3000");
// POOL=1: new markets are funded from the treasury pool (within its on-chain limits) instead of from the admin's own USDC, and finished pool markets are released and closed out.
const POOL = process.env.POOL === "1";
const KEEP = (process.env.KEEP ?? "SOL:1").split(",").map((s) => s.trim()).filter(Boolean);
const LOG_FILE = new URL("../state/actions.jsonl", import.meta.url).pathname;
const hex = (b: number[]) => Buffer.from(b).toString("hex");
const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;

/** Actions taken since this process started (a tick stops when a pass takes none). */
export let actionCount = 0;
/** Things a run could not do that need a person (a tick reports them as problems). */
export const warnings: string[] = [];
/** Whether the keeper key is the admin: only the admin may sweep and close markets, everything else the keeper does is open to any key. */
let isAdmin = true;
function record(action: string, market: string, sig: string, extra: object = {}) {
  actionCount++;
  mkdirSync(new URL("../state/", import.meta.url).pathname, { recursive: true });
  appendFileSync(LOG_FILE, JSON.stringify({ t: now(), action, market, sig, ...extra }) + "\n"); log(action.padEnd(16), market.slice(0, 8), explorer(sig));
}
const feedOfSymbol = (s: string) => FEEDS[s];

/** Send instructions that read Pyth price accounts, posting or pushing the updates they need in the same bundle. */
async function withPrices(c: Ctx, feeds: string[], mode: "existing" | "push" | { at: number }, build: (get: (feed: string) => PublicKey) => Promise<TransactionInstruction[]>): Promise<string> {
  const shard = (f: string) => c.receiver.getPriceFeedAccountAddress(0, f);
  if (mode === "existing") { const ixs = await build(shard); return await c.provider.sendAndConfirm(new (await import("@solana/web3.js")).Transaction().add(...ixs)); }
  const upd = mode === "push" ? await hermesLatest(feeds) : await hermesAt(feeds, mode.at);
  if (typeof mode !== "string") {
    for (const p of upd.parsed) { if (p.price.publish_time < mode.at || p.price.publish_time > mode.at + 30 || p.metadata.prev_publish_time >= mode.at) throw new Error(`no valid first update at ${mode.at} for ${p.id}: published ${p.price.publish_time}, previous ${p.metadata.prev_publish_time}`); }
  }
  const b = c.receiver.newTransactionBuilder({ closeUpdateAccounts: true });
  if (mode === "push") await b.addUpdatePriceFeed(upd.data, 0); else await b.addPostPriceUpdates(upd.data);
  // updated shard accounts live at fixed addresses; posted ephemeral accounts are looked up through the builder
  await b.addPriceConsumerInstructions(async (get: (f: string) => PublicKey) => (await build(mode === "push" ? shard : (f: string) => get(f.startsWith("0x") ? f : "0x" + f))).map((instruction) => ({ instruction, signers: [] })));
  const txs = await b.buildVersionedTransactions({ computeUnitPriceMicroLamports: await priorityFee(c.connection, [c.programId]) });
  // Send in order and wait for each, so a failure names the real reason (the SDK's own sender hides it behind a versioned-transaction lookup error).
  let last = "";
  for (const { tx, signers } of txs) {
    if (signers.length) tx.sign(signers);
    const signed = await c.wallet.signTransaction(tx);
    const sig = await c.connection.sendRawTransaction(signed.serialize(), { skipPreflight: true });
    for (let i = 0; ; i++) {
      const st = (await c.connection.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
      if (st?.err) { const full = await c.connection.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }).catch(() => null); throw new Error(`transaction ${sig} failed: ${JSON.stringify(st.err)} ${(full?.meta?.logMessages ?? []).slice(-4).join(" | ")}`); }
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) break;
      if (i > 60) throw new Error(`transaction ${sig} not confirmed in 60 s`);
      await sleep(1000);
    }
    last = sig;
  }
  return last;
}

async function shardAgeSecs(c: Ctx, feed: string): Promise<number> {
  const info = await c.connection.getAccountInfo(c.receiver.getPriceFeedAccountAddress(0, feed)); if (!info) return Infinity;
  const d = info.data; let o = 8 + 32; o += d[o] === 0 ? 2 : 1; o += 32; return now() - Number(d.readBigInt64LE(o + 20));
}


/** Pay every unpaid position of a settled or voided market to its owner (the program lets anyone submit a claim; the payout can only go to the owner's USDC account). */
const CLAIM_BATCH = Number(process.env.CLAIM_BATCH ?? "8");
async function claimPositions(c: Ctx, P: ReturnType<typeof pdas>, key: PublicKey, m: any) {
  const t = now(); if (t >= Number(m.expiryTs) + Number(m.claimDeadlineSecs)) return;      // after the claim period the position can no longer be paid
  const owed = m.state === 1 ? toBig(m.owed) : toBig(m.premiumTotal), paid = m.state === 1 ? toBig(m.claimedTotal) : toBig(m.refundedTotal);
  if (paid >= owed) return;                                                                   // everything owed is paid: skip the account scan
  const rows = await c.program.account.position.all([{ memcmp: { offset: 8, bytes: key.toBase58() } }]);
  let done = 0;
  for (const r of rows) {
    const a: any = r.account; if (a.claimed) continue; if (done >= CLAIM_BATCH) break;
    const ata = getAssociatedTokenAddressSync(P.usdc, a.owner);
    if (!(await c.connection.getAccountInfo(ata))) { log("claim skipped: the owner has no USDC account", r.publicKey.toBase58().slice(0, 8)); continue; }
    try {
      const sig = await c.program.methods.claim().accountsPartial({ market: key, vault: P.vault(key), userUsdc: ata, config: P.config, position: r.publicKey, owner: a.owner, tokenProgram: TOKEN_PROGRAM_ID }).rpc();
      record("claim", key.toBase58(), sig, { position: r.publicKey.toBase58(), owner: a.owner.toBase58() }); done++;
    } catch (e: any) { log("claim failed", r.publicKey.toBase58().slice(0, 8), String(e?.message ?? e).slice(0, 160)); }
  }
}

async function handleMarket(c: Ctx, P: ReturnType<typeof pdas>, dep: ReturnType<typeof readDeployment>, mk: any) {
  const m = mk.account; const key: PublicKey = mk.publicKey; const t = now();
  const feedA = hex(m.feedIdA), feedB = hex(m.feedIdB); const feeds = m.kind === 1 ? [feedA, feedB] : [feedA];
  const expiry = Number(m.expiryTs), window = Number(m.settleWindowSecs), n = m.nSlots as number;
  if (m.state === 0) {
    for (let j = 0; j < n; j++) {
      if ((m.slotMask >> j) & 1) continue; const Tj = slotTime(expiry, window, n, j);
      if (t < Tj + 2) continue;           // the update is published at the slot second; give Hermes a moment
      try {
        const sig = await withPrices(c, feeds, { at: Tj }, async (get) => [await c.program.methods.recordSample(j).accountsPartial({ caller: c.kp.publicKey, market: key, priceA: get(feedA), priceB: get(m.kind === 1 ? feedB : feedA) }).instruction()]);
        record("record_sample", key.toBase58(), sig, { slot: j, slotTime: Tj });
      } catch (e: any) { log("slot", j, "not recorded:", String(e?.message ?? e).slice(0, 160)); }
      return; // one action per market per pass keeps the logs readable
    }
    if (t >= expiry) {
      const have = popcount(m.slotMask), full = have === n;
      if (have >= m.minSamples && (full || t >= expiry + 90)) { const sig = await c.program.methods.settle().accountsPartial({ caller: c.kp.publicKey, market: key }).rpc(); record("settle", key.toBase58(), sig, { samples: have }); }
      else if (t >= expiry + Number(m.voidGraceSecs) && have < m.minSamples) { const sig = await c.program.methods.voidMarket().accountsPartial({ caller: c.kp.publicKey, market: key }).rpc(); record("void_market", key.toBase58(), sig); }
    }
    return;
  }
  // settled or void
  if (m.state === 1 && m.outcomeRecorded === 0) {
    const asset = Object.keys(FEEDS).find((s) => FEEDS[s] === feedA); const hrs = Math.round((Number(m.expiryTs) - Number(m.openTs)) / 3600);
    const cal = asset && (dep.calibrators[`${asset}_${hrs >= 72 ? 72 : hrs >= 24 ? 24 : 4}H`]);
    if (cal) { try { const sig = await c.program.methods.recordOutcome().accountsPartial({ caller: c.kp.publicKey, calibrator: new PublicKey(cal), market: key, kernel: m.kernel }).rpc(); record("record_outcome", key.toBase58(), sig); } catch (e: any) { log("outcome not recorded:", String(e?.message ?? e).slice(0, 120)); } }
  }
  try { await claimPositions(c, P, key, m); } catch (e: any) { log("claim scan error:", String(e?.message ?? e).slice(0, 160)); }
  const fundingKey = P.funding(key); const poolFunded = !!(await c.connection.getAccountInfo(fundingKey));
  if (poolFunded) {
    // a pool market: hand the surplus back to the pool as soon as the market is final, record the result, and sweep the rounding dust after the claim period
    const vault = P.vault(key); const rel = { pool: P.pool, poolVault: P.poolVault, market: key, marketVault: vault, funding: fundingKey, tokenProgram: TOKEN_PROGRAM_ID };
    const f = await c.program.account.funding.fetch(fundingKey);
    if (!f.closed) {
      const sig1 = await c.program.methods.poolRelease().accountsPartial(rel).rpc(); record("pool_release", key.toBase58(), sig1);
      const sig2 = await c.program.methods.poolCloseFunding().accountsPartial({ pool: P.pool, market: key, marketVault: vault, funding: fundingKey }).rpc(); record("pool_close_funding", key.toBase58(), sig2, { funded: toBig(f.funded).toString() });
    } else if (t >= expiry + Number(m.claimDeadlineSecs)) {
      const bal = Number((await c.connection.getTokenAccountBalance(vault).catch(() => ({ value: { amount: "0" } }))).value.amount);
      if (bal > 0) { const sig = await c.program.methods.poolRelease().accountsPartial(rel).rpc(); record("pool_release", key.toBase58(), sig, { dust: bal }); }
      if (isAdmin) { const sig = await c.program.methods.closeMarket().accountsPartial({ admin: c.kp.publicKey, config: P.config, market: key, vault, tokenProgram: TOKEN_PROGRAM_ID }).rpc(); record("close_market", key.toBase58(), sig); }
    }
    return;
  }
  if (isAdmin && t >= expiry + Number(m.claimDeadlineSecs)) {
    const ata = getAssociatedTokenAddressSync(P.usdc, c.kp.publicKey); const vault = P.vault(key);
    const bal = Number((await c.connection.getTokenAccountBalance(vault).catch(() => ({ value: { amount: "0" } }))).value.amount);
    if (bal > 0) { const sig = await c.program.methods.sweepSurplus().accountsPartial({ admin: c.kp.publicKey, config: P.config, market: key, vault, adminUsdc: ata, funding: fundingKey, tokenProgram: TOKEN_PROGRAM_ID }).rpc(); record("sweep_surplus", key.toBase58(), sig); }
    const sig = await c.program.methods.closeMarket().accountsPartial({ admin: c.kp.publicKey, config: P.config, market: key, vault, tokenProgram: TOKEN_PROGRAM_ID }).rpc(); record("close_market", key.toBase58(), sig);
  }
}

async function ensureMarkets(c: Ctx, P: ReturnType<typeof pdas>, dep: ReturnType<typeof readDeployment>, markets: any[]) {
  const t = now();
  for (const spec of KEEP) {
    const [asset, idxS] = spec.split(":"); const idx = Number(idxS);
    const ac = await c.program.account.assetConfig.fetchNullable(P.asset(asset)); if (!ac || !ac.epochs[idx].enabled) continue;
    const e = ac.epochs[idx]; const feedA = hex(ac.feedIdA); const dur = e.durationSecs as number;
    const same = markets.filter((mk) => mk.account.state === 0 && mk.account.kind === ac.kind && hex(mk.account.feedIdA) === feedA && (ac.kind === 0 || hex(mk.account.feedIdB) === hex(ac.feedIdB)) && Number(mk.account.expiryTs) - Number(mk.account.openTs) === dur && Number(mk.account.entryCloseTs) > t + 60);
    // admin-funded mode: a shallow market (a pool market with a small vault) does not count, so a deep one is opened beside it and the app offers the deeper
    let live = same.length > 0;
    if (live && !POOL && SEED_USDC > 0n) { let deep = false; for (const mk of same) { const bal = BigInt((await c.connection.getTokenAccountBalance(P.vault(mk.publicKey)).catch(() => ({ value: { amount: "0" } }))).value.amount); if (bal >= SEED_USDC * 500_000n) { deep = true; break; } } live = deep; }
    if (live) continue;
    const feeds = ac.kind === 1 ? [feedA, hex(ac.feedIdB)] : [feedA];
    const stale = (await Promise.all(feeds.map((f) => shardAgeSecs(c, f)))).some((a) => a > 25);
    const forecast = await forecastSigma(asset, dur / 3600); const lo = Number(toBig(e.sigmaMin)) / 1e12, hi = Number(toBig(e.sigmaMax)) / 1e12;
    // never clamp: a forecast above the band would be priced too low, below it too high. Skip the market and say so; the admin refreshes the band (src/bounds.ts).
    if (forecast < lo || forecast > hi) { const msg = `${asset} epoch ${idx}: the volatility forecast ${(forecast * 100).toFixed(2)}% is outside the on-chain band ${(lo * 100).toFixed(2)}%..${(hi * 100).toFixed(2)}%; no market opened (admin: run bounds.ts)`; log(msg); if (!warnings.includes(msg)) warnings.push(msg); continue; }
    const sigma = forecast;
    if (POOL) {   // the pool funds markets only inside its schedule: say so and wait, rather than send a bundle that would be refused
      const sch: any = await c.program.account.poolSchedule.fetchNullable(P.poolSchedule); const f = fundingAllowed(sch, t, t + dur);
      if (!f.ok) { const msg = `${asset} epoch ${idx}: no market opened, ${f.reason}`; log(msg); continue; }
    }
    const cfg = await c.program.account.config.fetch(P.config);   // read fresh: an earlier create in this pass has taken the previous id
    const id = toBig(cfg.nextMarketId); const market = P.market(id); const vault = P.vault(market); const ata = getAssociatedTokenAddressSync(P.usdc, c.kp.publicKey);
    log(`opening ${asset} epoch ${idx} (${dur}s) market ${id}: forecast sigma ${(sigma * 100).toFixed(2)}% (${stale ? "pushing fresh prices" : "prices fresh"})`);
    if (!POOL && SEED_USDC > 0n) {   // admin-funded markets: the admin can mint test USDC for itself on devnet, so a market is never left short
      const have = BigInt((await c.connection.getTokenAccountBalance(ata).catch(() => ({ value: { amount: "0" } }))).value.amount);
      if (have < SEED_USDC * 2_000_000n) { const ms = await c.program.methods.adminMint(bn(200_000_000_000)).accountsPartial({ admin: c.kp.publicKey, config: P.config, usdcMint: P.usdc, mintAuthority: P.mintAuth, adminUsdc: ata, tokenProgram: TOKEN_PROGRAM_ID }).rpc(); log("minted 200,000 test USDC to the admin", ms); }
    }
    const sig = await withPrices(c, feeds, stale ? "push" : "existing", async (get) => [
      await c.program.methods.createMarket(idx, bn(Math.round(sigma * 1e12))).accountsPartial({ authority: c.kp.publicKey, config: P.config, asset: P.asset(asset), kernel: e.kernel, market, vault, usdcMint: P.usdc, priceA: get(feedA), priceB: get(ac.kind === 1 ? hex(ac.feedIdB) : feedA), tokenProgram: TOKEN_PROGRAM_ID, systemProgram: new PublicKey("11111111111111111111111111111111") }).instruction(),
      POOL
        ? await c.program.methods.poolFundMarket(bn(SEED_USDC * 1_000_000n)).accountsPartial({ keeper: c.kp.publicKey, config: P.config, pool: P.pool, poolVault: P.poolVault, market, marketVault: vault, funding: P.funding(market), tokenProgram: TOKEN_PROGRAM_ID, systemProgram: new PublicKey("11111111111111111111111111111111") }).instruction()
        : await c.program.methods.seedVault(bn(SEED_USDC * 1_000_000n)).accountsPartial({ admin: c.kp.publicKey, config: P.config, market, vault, adminUsdc: ata, funding: P.funding(market), tokenProgram: TOKEN_PROGRAM_ID }).instruction(),
    ]);
    record("create_market", market.toBase58(), sig, { asset, epoch: idx, id: id.toString(), sigma });
  }
}

let lastPush = 0;
/** Trades and exits accept a price at most 30 s old on devnet (`set_protocol_params`); a sponsored account is refreshed when it is older than this, leaving room for the transaction to land. */
const FRESH_SECS = Number(process.env.FRESH_SECS ?? "12");
/** Push fresh Pyth prices to the sponsored accounts of these feeds, in one batch (used by scripts that trade straight on them). */
export async function pushFresh(c: Ctx, feeds: string[]) { return withPrices(c, feeds, "push", async () => []); }
/** Trades read the sponsored Pyth price accounts, which Pyth refreshes only for some feeds on devnet. When any feed of a market open for entry is older than FRESH_SECS,
 *  refresh them ALL in one batch: a pair market needs its two prices published within 5 s of each other, and one batch keeps every feed within about a second. */
async function keepPricesFresh(c: Ctx, markets: any[]) {
  const t = now(); const feeds = new Set<string>();
  for (const mk of markets) { const m = mk.account; if (m.state === 0 && Number(m.entryCloseTs) > t) { feeds.add(hex(m.feedIdA)); if (m.kind === 1) feeds.add(hex(m.feedIdB)); } }
  if (!feeds.size || t - lastPush < 10) return;
  const ages = await Promise.all([...feeds].map((f) => shardAgeSecs(c, f)));
  if (Math.max(...ages) <= FRESH_SECS) return;
  lastPush = t;
  try { const sig = await withPrices(c, [...feeds], "push", async () => []); record("push_price", [...feeds].length + " feeds", sig); } catch (e: any) { log("price push failed:", String(e?.message ?? e).slice(0, 200)); }
}

/** POOL=1: a market whose vault is being used up (worst-case liability above TOPUP_UTIL of the vault) while entry is still open gets another funding from the pool,
 *  within the pool's on-chain limits and schedule. One vault per market is small; this lets a busy market grow instead of turning traders away or charging them for scarcity. */
const TOPUP_UTIL = Number(process.env.TOPUP_UTIL ?? "0.65"), TOPUP_USDC = BigInt(process.env.TOPUP_USDC ?? "0") || SEED_USDC / 2n;
async function topUpPoolMarkets(c: Ctx, P: ReturnType<typeof pdas>, markets: any[]) {
  const t = now(); const sch: any = await c.program.account.poolSchedule.fetchNullable(P.poolSchedule);
  for (const mk of markets) {
    const m = mk.account; if (m.state !== 0 || Number(m.entryCloseTs) <= t + 120) continue;
    const funding: any = await c.program.account.funding.fetchNullable(P.funding(mk.publicKey)); if (!funding || funding.closed) continue;
    const vault = Number((await c.connection.getTokenAccountBalance(P.vault(mk.publicKey))).value.amount); const worst = Math.max(...m.liab.map((x: any) => Number(toBig(x))));
    if (vault === 0 || worst / vault < TOPUP_UTIL) continue;
    const f = fundingAllowed(sch, t, Number(m.expiryTs)); if (!f.ok) { log(`market ${m.id}: ${(100 * worst / vault).toFixed(0)}% of its vault is in use; no top-up, ${f.reason}`); continue; }
    try {
      const sig = await c.program.methods.poolFundMarket(bn(TOPUP_USDC * 1_000_000n)).accountsPartial({ keeper: c.kp.publicKey, config: P.config, pool: P.pool, poolVault: P.poolVault, market: mk.publicKey, marketVault: P.vault(mk.publicKey), funding: P.funding(mk.publicKey), tokenProgram: TOKEN_PROGRAM_ID, systemProgram: new PublicKey("11111111111111111111111111111111") }).rpc();
      record("pool_top_up", mk.publicKey.toBase58(), sig, { usdc: TOPUP_USDC.toString(), utilisation: worst / vault });
    } catch (e: any) { log(`market ${m.id}: top-up refused (${/Error Code: (\w+)/.exec(String(e?.message ?? e) + JSON.stringify(e?.logs ?? ""))?.[1] ?? String(e?.message ?? e).slice(0, 80)})`); }
  }
}

export async function pass(c: Ctx) {
  const P = pdas(c.programId); const dep = readDeployment();
  isAdmin = (await c.program.account.config.fetch(P.config)).admin.equals(c.kp.publicKey);
  const markets = await c.program.account.market.all();
  for (const mk of markets) { try { await handleMarket(c, P, dep, mk); } catch (e: any) { log("market", mk.publicKey.toBase58().slice(0, 8), "error:", String(e?.message ?? e).slice(0, 200)); } }
  if (POOL) { try { await topUpPoolMarkets(c, P, markets); } catch (e: any) { log("top-up error:", String(e?.message ?? e).slice(0, 160)); } }
  try { await keepPricesFresh(c, markets); } catch (e: any) { log("price refresh error:", String(e?.message ?? e).slice(0, 160)); }
  try { await ensureMarkets(c, P, dep, markets); } catch (e: any) { log("create error:", String(e?.message ?? e).slice(0, 300)); }
}

async function main() {
  const c = setup(); log("keeper", c.kp.publicKey.toBase58(), "running", KEEP.join(","), "vault seed", SEED_USDC.toString(), "USDC");
  for (;;) {
    try { await pass(c); } catch (e: any) { if (process.env.ONCE) throw e; log("pass failed, retrying:", String(e?.message ?? e).slice(0, 160)); await sleep(15000); }   // a network blip must not stop the keeper
    if (process.env.ONCE) break; await sleep(6000);
  }
}
// run as a loop when started directly; `tick.ts` imports pass() and runs it a bounded number of times
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e); process.exit(1); });
