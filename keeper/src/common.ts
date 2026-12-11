// Shared helpers for the keeper: connection, wallet, program, addresses, Hermes price data and the volatility forecast.
import * as anchor from "@anchor-lang/core";
import BN from "bn.js";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { PythSolanaReceiver } from "@pythnetwork/pyth-solana-receiver";
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";

// RPC_URL wins, then HELIUS_RPC_URL (a full https URL held in the environment, never in the repo), then the public devnet endpoint.
export const RPC_URL = process.env.RPC_URL ?? process.env.HELIUS_RPC_URL ?? "https://api.devnet.solana.com";
// The public devnet endpoint rate-limits (429) and drops requests: say so loudly instead of failing mysteriously. A tick sets RPC_URLS and fails over between endpoints itself.
if (!process.env.RPC_URL && !process.env.HELIUS_RPC_URL && !process.env.RPC_URLS) console.warn("WARNING: no private RPC is set (RPC_URL or HELIUS_RPC_URL), so this run uses the public devnet endpoint, which rate-limits. Set RPC_URL to your Helius devnet URL.");
// Hermes price service. The API key is supplied by the environment (HERMES_API_KEY) or by an egress proxy that adds it; it is never stored in this repository.
export const HERMES_URL = process.env.HERMES_URL ?? "https://pyth.dourolabs.app/hermes";
export const KEYPAIR_PATH = (process.env.KEYPAIR ?? `${homedir()}/.config/solana/id.json`).replace(/^~/, homedir());
export const DEPLOY_FILE = new URL("../state/deployment.json", import.meta.url).pathname;

export const SC = 1_000_000_000_000n;
// What the product trades comes from one registry shared with the app (app/src/lib/registry.json); nothing here lists assets or pairs.
const REGISTRY = JSON.parse(readFileSync(new URL("../../app/src/lib/registry.json", import.meta.url), "utf8")) as {
  feeds: Record<string, string>; assets: Record<string, { name: string; firstTable: number }>; pairs: Record<string, { a: string; b: string; name: string; coeffKey: string; firstTable: number }>;
};
export const FEEDS: Record<string, string> = REGISTRY.feeds;
/** Pair assets: the ratio of two feeds. `coeffKey` is the HAR coefficient set, `first` the id of its 4h table (24h follows). The volatility forecast is built from the two legs' USD candles, the same series the tables were fitted on. */
export const PAIRS: Record<string, { a: string; b: string; coeffKey: string; first: number }> = Object.fromEntries(Object.entries(REGISTRY.pairs).map(([k, p]) => [k, { a: p.a, b: p.b, coeffKey: p.coeffKey, first: p.firstTable }]));
/** First table id of each single asset (4h, 24h, 3d follow). */
export const FIRST_TABLE: Record<string, number> = Object.fromEntries(Object.entries(REGISTRY.assets).map(([k, a]) => [k, a.firstTable]));
export const sym = (s: string): number[] => Array.from(Buffer.concat([Buffer.from(s), Buffer.alloc(8 - s.length)]));
export const hexBytes = (h: string): number[] => Array.from(Buffer.from(h, "hex"));
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const now = () => Math.floor(Date.now() / 1000);
export const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

// The admin/keeper key: KEYPAIR_JSON (the key file's contents, a devnet-only key held as a secret) or the file at KEYPAIR.
export function loadKeypair(path = KEYPAIR_PATH): Keypair { const raw = process.env.KEYPAIR_JSON ?? readFileSync(path, "utf8"); return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw))); }
export function makeWallet(kp: Keypair) {
  const sign = async (tx: any) => { if ("partialSign" in tx) tx.partialSign(kp); else tx.sign([kp]); return tx; };
  return { publicKey: kp.publicKey, payer: kp, signTransaction: sign, signAllTransactions: async (txs: any[]) => Promise.all(txs.map(sign)) };
}
// Confirms transactions by polling instead of a WebSocket subscription, so it works through proxies and on any RPC.
class PollingConnection extends Connection {
  async confirmTransaction(strategy: any, _commitment?: any): Promise<any> {
    const sig: string = typeof strategy === "string" ? strategy : strategy.signature;
    for (let i = 0; i < 80; i++) {
      const st = await this.getSignatureStatuses([sig], { searchTransactionHistory: true });
      const s = st.value[0];
      if (s?.err) return { context: st.context, value: { err: s.err } };
      if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return { context: st.context, value: { err: null } };
      await sleep(1000);
    }
    throw new Error(`transaction ${sig} was not confirmed within 80 s`);
  }
}
export function setup(kp = loadKeypair()) {
  const connection = new PollingConnection(RPC_URL, { commitment: "confirmed", disableRetryOnRateLimit: false });
  const wallet = makeWallet(kp);
  const idl = JSON.parse(readFileSync(new URL("../../idl/wickless.json", import.meta.url), "utf8"));
  const provider = new anchor.AnchorProvider(connection, wallet as any, { commitment: "confirmed" });
  const program = new anchor.Program(idl, provider) as any;
  const receiver = new PythSolanaReceiver({ connection, wallet: wallet as any });
  return { kp, connection, wallet, provider, program, receiver, programId: new PublicKey(idl.address) };
}
export type Ctx = ReturnType<typeof setup>;

export const pdas = (programId: PublicKey) => {
  const f = (seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];
  const u64 = (n: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  return {
    config: f([Buffer.from("config")]), usdc: f([Buffer.from("usdc")]), mintAuth: f([Buffer.from("mint_auth")]),
    asset: (s: string) => f([Buffer.from("asset"), Buffer.from(sym(s))]),
    market: (id: bigint | number) => f([Buffer.from("market"), u64(id)]),
    vault: (market: PublicKey) => f([Buffer.from("vault"), market.toBuffer()]),
    position: (market: PublicKey, owner: PublicKey, nonce: bigint | number) => f([Buffer.from("pos"), market.toBuffer(), owner.toBuffer(), u64(nonce)]),
    faucet: (owner: PublicKey) => f([Buffer.from("faucet"), owner.toBuffer()]),
    params: f([Buffer.from("params")]), treasury: f([Buffer.from("treasury")]), treasuryVault: f([Buffer.from("treasury_vault")]), poolSchedule: f([Buffer.from("pool_sched")]),
    pool: f([Buffer.from("pool")]), poolVault: f([Buffer.from("pool_vault")]),
    permit: (wallet: PublicKey) => f([Buffer.from("permit"), wallet.toBuffer()]), lp: (wallet: PublicKey) => f([Buffer.from("lp"), wallet.toBuffer()]),
    funding: (market: PublicKey) => f([Buffer.from("funding"), market.toBuffer()]),
  };
};

// ------------------------------------------------------------------ deployment record (kernel and calibrator addresses created by setup)
export interface Deployment { kernels: Record<string, string>; calibrators: Record<string, string>; epochs: Record<string, number>; }
export function readDeployment(): Deployment { return existsSync(DEPLOY_FILE) ? JSON.parse(readFileSync(DEPLOY_FILE, "utf8")) : { kernels: {}, calibrators: {}, epochs: {} }; }
export function writeDeployment(d: Deployment) { mkdirSync(dirname(DEPLOY_FILE), { recursive: true }); writeFileSync(DEPLOY_FILE, JSON.stringify(d, null, 2)); }

// ------------------------------------------------------------------ Hermes
export interface HermesUpdate { data: string[]; parsed: { id: string; price: { price: string; conf: string; expo: number; publish_time: number }; metadata: { prev_publish_time: number } }[]; }
async function hermesGet(path: string): Promise<HermesUpdate> {
  const headers: Record<string, string> = process.env.HERMES_API_KEY ? { Authorization: `Bearer ${process.env.HERMES_API_KEY}` } : {};
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(`${HERMES_URL}${path}`, { headers });
    if (r.ok) { const j: any = await r.json(); return { data: j.binary.data as string[], parsed: j.parsed }; }
    if (r.status !== 429 && r.status < 500) throw new Error(`Hermes ${r.status} for ${path}`);
    await sleep(1000 * (attempt + 1));
  }
  throw new Error(`Hermes unavailable for ${path}`);
}
const idq = (ids: string[]) => ids.map((i) => `ids%5B%5D=${i}`).join("&");
export const hermesLatest = (ids: string[]) => hermesGet(`/v2/updates/price/latest?${idq(ids)}&parsed=true&encoding=base64`);
/** The first update published at or after second `t` (what a settlement slot needs). */
export const hermesAt = (ids: string[], t: number) => hermesGet(`/v2/updates/price/${t}?${idq(ids)}&parsed=true&encoding=base64`);

// ------------------------------------------------------------------ volatility forecast (HAR for 24h and 3d, max of windows for shorter horizons)
async function candles(product: string, hours: number): Promise<{ t: number; c: number }[]> {
  const out: Map<number, number> = new Map(); const end = Math.floor(Date.now() / 3600_000) * 3600;
  for (let got = 0; got < hours; got += 290) {
    const e = end - got * 3600, s = e - 290 * 3600;
    const r = await fetch(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=3600&start=${new Date(s * 1000).toISOString()}&end=${new Date(e * 1000).toISOString()}`, { headers: { "User-Agent": "wickless-keeper" } });
    if (!r.ok) throw new Error(`candles ${product} ${r.status}`);
    for (const row of (await r.json()) as number[][]) out.set(row[0], row[4]);
  }
  return [...out.entries()].sort((a, b) => a[0] - b[0]).map(([t, c]) => ({ t, c }));
}
/** Hourly closes of a pair, a / b, from the two USD series on the hours both have (how the tables were fitted). */
async function ratioCandles(a: string, b: string, hours: number): Promise<{ t: number; c: number }[]> {
  const [ca, cb] = await Promise.all([candles(`${a}-USD`, hours), candles(`${b}-USD`, hours)]);
  const mb = new Map(cb.map((x) => [x.t, x.c])); return ca.filter((x) => mb.has(x.t)).map((x) => ({ t: x.t, c: x.c / mb.get(x.t)! }));
}
/** Hourly closes of a single asset or of a pair (the ratio of its two legs), ending at the last completed hour. */
export async function closesFor(asset: string, hours: number): Promise<{ t: number; c: number }[]> {
  const pair = PAIRS[asset]; return pair ? ratioCandles(pair.a, pair.b, hours) : candles(`${asset}-USD`, hours);
}
/** The volatility forecast (sd of the horizon return as a fraction of price) from hourly closes: HAR for 24h and 3 days, the larger of the 7/14/30-day windows otherwise. */
export function sigmaFromCloses(cs: { t: number; c: number }[], asset: string, horizonHours: number): number {
  const pair = PAIRS[asset]; const c = cs.map((x) => x.c); const n = c.length;
  const lr = c.slice(1).map((x, i) => Math.log(x / c[i])); // lr[i] is the return into candle i+1
  const rv = (w: number) => lr.slice(-w).reduce((s, x) => s + x * x, 0) / w;
  const sd = (w: number) => { const x = lr.slice(-w); const m = x.reduce((s, y) => s + y, 0) / w; return Math.sqrt(Math.max(x.reduce((s, y) => s + y * y, 0) / w - m * m, 1e-14)); };
  const coeffs = JSON.parse(readFileSync(new URL("../../tools/har_coeffs.json", import.meta.url), "utf8"))[pair ? pair.coeffKey : asset]?.[String(horizonHours)];
  if (coeffs && n > 730) { const f = [1, Math.log(rv(24)), Math.log(rv(168)), Math.log(rv(720))]; const v = Math.exp(f.reduce((s, x, i) => s + x * coeffs.beta[i], 0)) * coeffs.smear; return Math.sqrt(v * horizonHours); }
  return Math.max(sd(168), sd(336), sd(720)) * Math.sqrt(horizonHours);
}
export async function forecastSigma(asset: string, horizonHours: number): Promise<number> { return sigmaFromCloses(await closesFor(asset, 760), asset, horizonHours); }


// ------------------------------------------------------------------ priority fee
/** Micro-lamports per compute unit for a transaction touching these accounts. Helius's getPriorityFeeEstimate where the endpoint has it (mainnet), otherwise the median of the
 *  recent non-zero fees from the standard getRecentPrioritizationFees. Clamped to [1,000, 2,000,000] so a spike cannot become a large bill. Cached for 20 s. */
let feeMemo: { at: number; v: number } | null = null;
export async function priorityFee(connection: Connection, accounts: PublicKey[]): Promise<number> {
  if (feeMemo && Date.now() - feeMemo.at < 20_000) return feeMemo.v;
  const clamp = (x: number) => Math.min(2_000_000, Math.max(1_000, Math.round(x))); let v: number | null = null;
  if (/helius/.test(connection.rpcEndpoint)) {
    try { const r = await fetch(connection.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getPriorityFeeEstimate", params: [{ accountKeys: accounts.map((a) => a.toBase58()), options: { priorityLevel: "Medium" } }] }) });
      const x = ((await r.json()) as any)?.result?.priorityFeeEstimate; if (typeof x === "number" && x >= 0) v = clamp(x); } catch { /* standard method below */ }
  }
  if (v === null) {
    try { const rows = await connection.getRecentPrioritizationFees({ lockedWritableAccounts: accounts }); const nz = rows.map((r) => r.prioritizationFee).filter((f) => f > 0).sort((a, b) => a - b); v = clamp(nz.length ? nz[Math.floor(nz.length / 2)] : 0); } catch { v = 1_000; }
  }
  feeMemo = { at: Date.now(), v }; return v;
}

export function slotTime(expiry: number, window: number, n: number, j: number) { return expiry - window + Math.floor((window * (j + 1)) / n); }
export const popcount = (x: number) => { let c = 0; while (x) { c += x & 1; x >>= 1; } return c; };
export const bn = (x: bigint | number | string) => new BN(x.toString());
export const toBig = (x: any) => BigInt(x.toString());

/** Mirror of pool::funding_allowed: may the pool fund a market that expires at `expiry` right now? No schedule means yes. */
export function fundingAllowed(sch: { anchorTs: any; periodSecs: number; windowSecs: number; closeBufferSecs: number } | null, nowTs: number, expiry: number): { ok: boolean; reason?: string } {
  if (!sch || sch.periodSecs <= 0) return { ok: true };
  const anchor = Number(sch.anchorTs.toString()), period = sch.periodSecs;
  if (nowTs < anchor) return { ok: false, reason: "the pool's schedule has not started" };
  const phase = (nowTs - anchor) % period;
  if (phase < sch.windowSecs) return { ok: false, reason: `the pool is in its withdrawal window for another ${sch.windowSecs - phase} s` };
  const nextWindow = nowTs + (period - phase);
  if (expiry + sch.closeBufferSecs > nextWindow) return { ok: false, reason: `a market ending in ${expiry - nowTs} s would still be deployed when the next window opens in ${nextWindow - nowTs} s` };
  return { ok: true };
}
