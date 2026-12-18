# MigPad

A launchpad for testing coin migrations on a **Meteora Dynamic Bonding Curve**. Launch a coin, trade it until the curve fills, and watch it graduate to a DAMM v2 pool. Devnet by default.

Adapted from the Meteora venue of [sshrader/AnonP](https://github.com/sshrader/AnonP). pump.fun, Raydium LaunchLab, fee splits, platform-fee wallets and the two-wallet funding hop were left out.

- **Non-custodial.** The server hosts metadata, relays RPC (mainnet only) and lists launches. It never sees a private key and never holds funds.
- **Burner or wallet.** Launch from a fresh keypair made in the browser (back it up first), or connect Phantom.
- **Test trading.** Buy and sell from the coin page on devnet to fill the curve and generate fees.
- **Curve progress.** The coin page reads the pool every 15 seconds and shows when it has graduated.

## Run

```
npm install
npm run build     # bundles src/launch.mjs to dist/launch.js
npm start         # http://localhost:3000
npm test
```

Copy `.env.example` to `.env`. Without `CLUSTER=mainnet` everything runs on devnet, so a missing setting can never spend real SOL.

## Create the curve config (once)

Every coin is a pool made from one on-chain config. It sets the curve shape, the fees and what happens at graduation. **On mainnet it is permanent.**

1. `node scripts/new-keypair.mjs ../migpad-deployer.json` makes a deployer key file. Keep it outside the repo. Fund it with devnet SOL (`solana airdrop` or a faucet).
2. Look at the numbers first (sends nothing):
   ```
   PARTNER_KEYPAIR=../migpad-deployer.json npm run dbc-config -- --check
   ```
3. For migration tests use small market caps so a few devnet SOL fill the curve:
   ```
   DBC_INITIAL_MC=3 DBC_MIGRATION_MC=6   # about 2.5 SOL of buys fills it
   ```
   The defaults (30 and 410) need about 87 SOL.
4. Create it: `npm run dbc-config` (devnet). Add `--confirm-mainnet` for mainnet.
5. Put the printed `DBC_CONFIG=...` in `.env` and restart. Launching stays off until it is set.

A config cannot be edited. To try other numbers, create another and point `DBC_CONFIG` at it. Coins launched from the old one keep working.

## Test a migration

1. Open `#launch`, generate a burner, back up the key, fund it (devnet faucet button), add an image, name and ticker, launch.
2. On the coin page, buy until the Curve bar reaches 100%.
3. If it does not graduate on its own, press **Migrate to DAMM v2** under Test trading. The page shows **Graduated** once the pool has migrated.

## Mainnet

Real SOL. Run a full devnet cycle first, and keep the mainnet settings in a separate `.env`.

1. `node scripts/new-keypair.mjs ../migpad-mainnet-deployer.json` and fund it with about 0.1 SOL. Do not reuse the devnet key.
2. Choose `DBC_FEE_CLAIMER`, the wallet that can claim the platform share. It is fixed forever, so use a wallet you will keep (ideally hardware).
3. Get a mainnet RPC URL from a provider and set it as `SOLANA_RPC_URL`.
4. Preview with `npm run dbc-config -- --check`; it should say mainnet. Create with `npm run dbc-config -- --confirm-mainnet`. **Permanent.**
5. In the server's `.env`: `CLUSTER=mainnet`, `RPC_URL=<same RPC>`, `DBC_CONFIG=<the new config>`, `PUBLIC_URL`. The browser uses `/api/rpc/mainnet`, so the RPC key stays on the server.
6. Buy, sell and Migrate also work on mainnet. Each asks you to confirm because it spends real SOL. Buys have no slippage limit.
7. Mainnet transactions carry a priority fee (default 300000 micro-lamports per compute unit). Change it with `PRIORITY_MICROLAMPORTS`.

The mainnet RPC proxy only allows a fixed list of calls (see `RPC_METHODS` in `server.js`). If a step works on devnet but fails on mainnet with "That call is not allowed", add the method there.

## Environment

| Variable | Purpose |
|---|---|
| `CLUSTER` | `mainnet` or unset (devnet). |
| `RPC_URL` | Mainnet RPC. Kept on the server; the browser uses `/api/rpc/mainnet`. |
| `DEVNET_RPC_URL` | Optional private devnet RPC. |
| `PUBLIC_URL` | Public origin, used in metadata links. |
| `DATA_DIR` | Where metadata, images and the launch list are stored. |
| `DBC_CONFIG` | Address of the curve config (printed by `npm run dbc-config`). Turns launching on. |
| `DBC_INITIAL_MC`, `DBC_MIGRATION_MC`, `DBC_FEE_BPS`, `DBC_CREATOR_FEE_PCT` | Used by `dbc-config` to build the curve. The server also reads them to show the numbers on the site; the real values live on-chain. |
| `DBC_FEE_CLAIMER` | Wallet allowed to claim the platform share. Hardware wallet or multisig on mainnet. |
| `PRIORITY_MICROLAMPORTS` | Mainnet priority fee per compute unit. Default 300000. |
| `ADMIN_TOKEN` | Turns on `/admin` (curve overview and the fee claimer's claim). |
| `BLOCKED_WORDS` | Extra comma-separated words to reject in names and descriptions. |

## Layout

- `server.js` metadata, RPC relay, launch verification, listings, coin API
- `chain.js`, `trust.js` read-only on-chain reads and the coin-page checks
- `src/launch.mjs` browser code: launch, trade, curve read, fee claims, burner helpers
- `common.js` shared page helpers and the header wallet button
- `index.html`, `coin.html`, `admin.html`, `app.css` the pages
- `scripts/` `dbc-config.mjs`, `new-keypair.mjs`, `send-sol.mjs`

## Status

Server, pages and tests pass locally (`npm test`). The browser bundle builds and the pages load. The on-chain parts (create config, launch, buy/sell, claims) have **not** been run against a live network from the development sandbox, which cannot reach Solana RPC. Do a devnet run first.

The coin page has a **Migrate to DAMM v2** button (devnet) that sends `migrateToDammV2` once the curve is full. It reads the DAMM v2 config from the curve config's migration fee option. It has not been run on-chain yet.
