// The keeper's hot key, separate from the admin key. The admin runs this; the hot key then goes into the scheduler's secrets.
//   tsx src/keeper-key.ts new <file>       generate a devnet key file (mode 600) and print its address; nothing is sent
//   KEYPAIR=<admin wallet> tsx src/keeper-key.ts set <address>     make that address the program's keeper (admin signs)
//   tsx src/keeper-key.ts show             print the program's current admin and keeper
// The keeper can settle, void, open markets and fund them from the pool inside its limits. It cannot sweep or close markets, change fees,
// assets or tables, or take pool money anywhere but a market vault. If it leaks, the admin replaces it with `set`.
import { Keypair, PublicKey } from "@solana/web3.js";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { log, pdas, setup } from "./common.js";

const [cmd, arg] = process.argv.slice(2);
if (cmd === "new") {
  if (!arg) throw new Error("usage: keeper-key.ts new <file>");
  if (existsSync(arg)) throw new Error(`${arg} already exists; not overwriting a key`);
  const kp = Keypair.generate(); writeFileSync(arg, JSON.stringify(Array.from(kp.secretKey))); chmodSync(arg, 0o600);
  log("keeper key written to", arg, "(keep it out of the repository). address:", kp.publicKey.toBase58());
} else {
  const c = setup(); const P = pdas(c.programId);
  if (cmd === "set") {
    const sig = await c.program.methods.setKeeper(new PublicKey(arg)).accountsPartial({ admin: c.kp.publicKey, config: P.config }).rpc();
    log("keeper is now", arg, `https://explorer.solana.com/tx/${sig}?cluster=devnet`);
  }
  const cfg: any = await c.program.account.config.fetch(P.config);
  log("admin", cfg.admin.toBase58(), "keeper", cfg.keeper.toBase58());
}
