// Browser-side Meteora Dynamic Bonding Curve launcher: create a coin, buy and sell on the curve, read curve progress,
// claim fees. Bundled to dist/launch.js by build.mjs and exposed as window.MigLaunch.
// Adapted from the Meteora venue of sshrader/AnonP (src/launch.mjs).
import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, LAMPORTS_PER_SOL, SystemProgram
} from '@solana/web3.js';
import BN from 'bn.js';
import { DAMM_V2_MIGRATION_FEE_ADDRESS, DynamicBondingCurveClient, SwapMode, deriveDammV2PoolAddress, getPriceFromSqrtPrice } from '@meteora-ag/dynamic-bonding-curve-sdk';
import { CpAmm, getTokenProgram, getUnClaimLpFee } from '@meteora-ag/cp-amm-sdk';

// Mainnet goes through this site's own /api/rpc/mainnet, so the private RPC address stays on the server.
// That endpoint has no websocket, so mainnet waits for confirmation by polling.
export const CLUSTERS = {
  devnet: { label: 'Devnet', rpc: 'https://api.devnet.solana.com', explorer: 'devnet' },
  mainnet: { label: 'Mainnet', rpc: () => window.location.origin + '/api/rpc/mainnet', explorer: null, mainnet: true, poll: true, priority: 300000 }
};

// Each network has its own genesis hash. An action only continues if the RPC is the network the page says it is.
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const TOKEN_DECIMALS = 6;
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function message(e) {
  if (e && e.code === 4001) return 'You declined the request.';
  let m = (e && e.message) || String(e);
  const logs = e && e.logs;
  if (Array.isArray(logs) && logs.length) m += ' Logs: ' + logs.slice(-3).join(' | ');
  return m;
}

// Runs one named step. fn(done) calls done('ok', detail, href) itself; a throw marks the step as failed.
async function phase(step, label, fn) {
  const done = step(label);
  try { return await fn(done); }
  catch (e) { done('err', message(e)); throw e; }
}

const clusterQuery = (cfg) => (cfg.explorer ? '?cluster=' + cfg.explorer : '');
function explorerTx(cfg, sig) {
  return 'https://explorer.solana.com/tx/' + sig + clusterQuery(cfg);
}
function explorerAddress(cfg, addr) {
  return 'https://explorer.solana.com/address/' + addr + clusterQuery(cfg);
}

// Priority fee in micro-lamports per compute unit. Mainnet defaults to cfg.priority; the page can override it from the server's setting.
let priorityOverride = null;
export function setPriority(microLamports) { const n = Number(microLamports); priorityOverride = Number.isFinite(n) && n >= 0 ? n : null; }
// Adds a compute-unit price to a legacy transaction unless it already has one. Must run before the wallet signs.
export function addPriority(tx, microLamports) {
  if (!(microLamports > 0) || !tx || !Array.isArray(tx.instructions)) return tx;
  const has = tx.instructions.some((ix) => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 3);
  if (!has) tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports }));
  return tx;
}

function config(cluster) {
  const base = CLUSTERS[cluster];
  if (!base) throw new Error('Unknown network: ' + cluster);
  return Object.assign({}, base, { rpc: typeof base.rpc === 'function' ? base.rpc() : base.rpc });
}

async function checkNetwork(conn, cfg) {
  const genesis = await conn.getGenesisHash();
  if (cfg.mainnet && genesis !== MAINNET_GENESIS) throw new Error('The mainnet connection is not answering as mainnet. Refusing to continue.');
  if (!cfg.mainnet && genesis === MAINNET_GENESIS) throw new Error('This RPC is mainnet. Refusing to continue.');
}

// Waits for a transaction by polling, and re-sends the same signed transaction every few seconds in case it was dropped.
async function pollConfirm(conn, sig, raw, lastValidBlockHeight) {
  for (let i = 0; i < 80; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st && st.err) throw new Error('Transaction failed: ' + JSON.stringify(st.err));
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return;
    if (i > 0 && i % 4 === 0) {
      try { await conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }); } catch (e) { /* the first send may already have landed */ }
      if ((await conn.getBlockHeight('confirmed')) > lastValidBlockHeight) throw new Error('The transaction expired before it was confirmed. Nothing was spent. Try again.');
    }
    await wait(1200);
  }
  throw new Error('Still waiting for confirmation after about 90 seconds. Check the signature on Solana Explorer before trying again.');
}

export async function airdrop(cluster, address, sol) {
  const cfg = config(cluster);
  if (cfg.mainnet) throw new Error('There is no faucet on mainnet.');
  const conn = new Connection(cfg.rpc, 'confirmed');
  const latest = await conn.getLatestBlockhash('confirmed');
  const sig = await conn.requestAirdrop(new PublicKey(address), (sol || 1) * LAMPORTS_PER_SOL);
  await conn.confirmTransaction({ signature: sig, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight }, 'confirmed');
  return sig;
}


// Dry run, ask Phantom to sign, add any extra signer, send, confirm. Returns the signature.
async function signAndSend({ step, conn, cfg, wallet, tx, extraSigner, labels, dryRetries }) {
  addPriority(tx, priorityOverride != null ? priorityOverride : (cfg.priority || 0));
  await phase(step, labels.dry, async (done) => {
    // dryRetries covers a brand new lookup table, which can take a moment before it can be used.
    let sim = null;
    for (let i = 0; i <= (dryRetries || 0); i++) {
      sim = await conn.simulateTransaction(tx);
      if (!sim.value.err) break;
      if (i < (dryRetries || 0)) await wait(1500);
    }
    if (sim.value.err) {
      const tail = (sim.value.logs || []).slice(-4).join(' | ');
      throw new Error('The network rejected the dry run: ' + JSON.stringify(sim.value.err) + (tail ? '. ' + tail : ''));
    }
    done('ok', 'Passed, ' + (sim.value.unitsConsumed || '?') + ' compute units');
  });

  // Phantom signs first, then the new mint (if any) signs, so a wallet that adjusts the transaction cannot invalidate that signature.
  const signed = await phase(step, labels.sign, async (done) => {
    const s = await wallet.signTransaction(tx);
    const extras = extraSigner ? [].concat(extraSigner) : [];
    for (const x of extras) { if (typeof s.partialSign === 'function') s.partialSign(x); else s.sign([x]); }
    done('ok', extras.length ? 'Signed by your wallet and ' + extras.length + ' extra key' + (extras.length === 1 ? '' : 's') : 'Signed by your wallet');
    return s;
  });

  return await phase(step, labels.send, async (done) => {
    const latest = await conn.getLatestBlockhash('confirmed');
    const raw = signed.serialize();
    // Public RPCs sit behind several nodes, and the one that checks the transaction can be a moment behind the one that
    // issued its blockhash ("Blockhash not found"). Resending the same signed transaction is safe: it can only land once.
    let sig = null;
    for (let i = 0; i < 6 && !sig; i++) {
      try {
        sig = await conn.sendRawTransaction(raw, { skipPreflight: i >= 4, preflightCommitment: 'processed' });
      } catch (e) {
        if (i === 5 || !/blockhash not found/i.test(String((e && e.message) || e))) throw e;
        await wait(1200);
      }
    }
    if (cfg.poll) {
      await pollConfirm(conn, sig, raw, latest.lastValidBlockHeight);
    } else {
      const res = await conn.confirmTransaction({ signature: sig, blockhash: signed.recentBlockhash || (signed.message && signed.message.recentBlockhash) || latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight }, 'confirmed');
      if (res.value.err) throw new Error('Transaction failed: ' + JSON.stringify(res.value.err));
    }
    done('ok', 'Confirmed ' + sig.slice(0, 12) + '… View on Solana Explorer', explorerTx(cfg, sig));
    return sig;
  });
}

// ---------- Burner wallets ----------
// A burner is a fresh keypair made in this browser. The secret never goes to the server. The person funds it
// from their own wallet, so MigPad never holds money. It speaks the same signTransaction interface as Phantom.
export function newBurner() {
  const kp = Keypair.generate();
  return burnerFromSecret(kp.secretKey);
}
export function burnerFromSecret(secret) {
  const kp = Keypair.fromSecretKey(secret instanceof Uint8Array ? secret : Uint8Array.from(secret));
  return {
    address: kp.publicKey.toBase58(),
    secret: Array.from(kp.secretKey),
    wallet: {
      publicKey: kp.publicKey,
      signTransaction: async (tx) => { if (typeof tx.partialSign === 'function') tx.partialSign(kp); else tx.sign([kp]); return tx; }
    },
    keypair: kp
  };
}
// The secret as base58, which is what Phantom and Solflare accept when importing a private key.
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function secretToBase58(secret) {
  let n = 0n; for (const b of secret) n = n * 256n + BigInt(b);
  let out = ''; while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of secret) { if (b === 0) out = '1' + out; else break; }
  return out;
}
export async function balanceOf(cluster, address) {
  const cfg = config(cluster);
  return (await new Connection(cfg.rpc, 'confirmed').getBalance(new PublicKey(address))) / LAMPORTS_PER_SOL;
}
// Sends what is left in the burner (minus the network fee) to another address, closing it out.
export async function sweep({ cluster, burner, to }, step) {
  const cfg = config(cluster);
  const conn = new Connection(cfg.rpc, 'confirmed');
  const dest = new PublicKey(to);
  const lamports = await conn.getBalance(burner.keypair.publicKey);
  const fee = 5000;
  if (lamports <= fee) throw new Error('Nothing left to sweep.');
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: burner.keypair.publicKey, toPubkey: dest, lamports: lamports - fee }));
  tx.feePayer = burner.keypair.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
  return await signAndSend({ step, conn, cfg, wallet: burner.wallet, tx, labels: { dry: 'Dry run (sweep)', sign: 'Sign sweep', send: 'Send sweep' } });
}

// Accepts a backup the way people keep it: a JSON array of numbers (the downloaded file) or a base58 private key (what wallets export).
export function burnerFromString(str) {
  const t = String(str || '').trim();
  if (!t) throw new Error('Paste a private key first.');
  if (t[0] === '[') {
    let arr; try { arr = JSON.parse(t); } catch (e) { throw new Error('That backup is not valid JSON.'); }
    if (!Array.isArray(arr) || arr.length !== 64) throw new Error('A backup file holds 64 numbers.');
    return burnerFromSecret(Uint8Array.from(arr));
  }
  let n = 0n;
  for (const ch of t) { const i = B58.indexOf(ch); if (i < 0) throw new Error('That is not a valid private key.'); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  let zeros = 0; while (zeros < t.length && t[zeros] === '1') zeros++;
  const bytes = new Uint8Array(zeros + hex.length / 2);
  for (let i = 0; i < hex.length / 2; i++) bytes[zeros + i] = parseInt(hex.substr(i * 2, 2), 16);
  if (bytes.length !== 64) throw new Error('That is not a 64-byte private key.');
  return burnerFromSecret(bytes);
}

// ---------- Meteora (Dynamic Bonding Curve) ----------
// A Meteora coin is a pool made from ONE config that the platform created once (scripts/dbc-config.mjs). The trading fee and
// its split between creator and platform live in that config, so the protocol enforces them on every trade.
const dbc = (conn) => new DynamicBondingCurveClient(conn, 'confirmed');
const fieldsOf = (account) => (account && account.poolState) || account;
const lam = (b) => Number(b.toString()) / LAMPORTS_PER_SOL;

export async function createCoinMeteora({ cluster, wallet, user, name, symbol, uri, devBuySol, dbcConfig }, step) {
  const cfg = config(cluster);
  const conn = new Connection(cfg.rpc, 'confirmed');
  const userKey = new PublicKey(user);
  const configKey = new PublicKey(dbcConfig);
  const mint = Keypair.generate();
  await phase(step, 'Network check', async (done) => {
    await checkNetwork(conn, cfg);
    const sol = (await conn.getBalance(userKey)) / LAMPORTS_PER_SOL, need = 0.05 + (devBuySol || 0);
    if (sol < need) throw new Error('Balance is ' + sol.toFixed(3) + ' SOL. A ' + (devBuySol || 0) + ' SOL first buy plus fees needs about ' + need.toFixed(2) + ' SOL.');
    done('ok', cfg.label + ', balance ' + sol.toFixed(3) + ' SOL');
  });
  const built = await phase(step, 'Build create transaction', async (done) => {
    const client = dbc(conn);
    const createPoolParam = { baseMint: mint.publicKey, config: configKey, name, symbol, uri, payer: userKey, poolCreator: userKey };
    let tx, buyTx = null;
    if (devBuySol && devBuySol > 0) {
      // The pool and the creator's buy go in one transaction, so nobody can buy before the creator.
      const svc = [client.pool, client.creator].find((x) => x && typeof x.createPoolWithFirstBuy === 'function');
      if (!svc) throw new Error('This version of the Meteora SDK cannot do a first buy at launch.');
      const out = await svc.createPoolWithFirstBuy({
        createPoolParam,
        firstBuyParam: { buyer: userKey, receiver: userKey, buyAmount: new BN(Math.round(devBuySol * 1e9)), minimumAmountOut: new BN(0), referralTokenAccount: null }
      });
      tx = out.createPoolTx || out;
      buyTx = out.swapBuyTx || null;
    } else {
      tx = await client.creator.createPool(createPoolParam);
    }
    tx.feePayer = userKey;
    tx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
    done('ok', 'Mint ' + mint.publicKey.toBase58(), explorerAddress(cfg, mint.publicKey.toBase58()));
    return { tx, buyTx };
  });
  const signature = await signAndSend({ step, conn, cfg, wallet, tx: built.tx, extraSigner: mint, labels: { dry: 'Dry run', sign: 'Sign', send: 'Send and confirm' } });
  const result = { signature, mint: mint.publicKey.toBase58(), pool: '', buySignature: built.buyTx ? null : signature, buyError: null, atomic: !built.buyTx };
  result.pool = await phase(step, 'Find pool', async (done) => {
    let p = null;
    for (let i = 0; i < 8 && !p; i++) {
      try { p = await dbc(conn).state.getPoolByBaseMint(mint.publicKey); } catch (e) { p = null; }
      if (!p) await wait(1500);
    }
    if (!p) throw new Error('The coin was created but its pool could not be read yet. It is safe; reload the coin page in a minute.');
    const addr = (p.publicKey || p.address).toBase58();
    done('ok', addr.slice(0, 4) + '…' + addr.slice(-4));
    return addr;
  }).catch(() => '');
  if (built.buyTx) {
    try {
      built.buyTx.feePayer = userKey;
      built.buyTx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
      result.buySignature = await signAndSend({ step, conn, cfg, wallet, tx: built.buyTx, labels: { dry: 'Dry run (first buy)', sign: 'Sign first buy', send: 'Send first buy' } });
    } catch (e) { result.buyError = message(e); }
  }
  return result;
}

// Market cap and curve progress of a Meteora pool, read in the browser (the server has no SDK).
export async function meteoraCurve(cluster, poolAddress) {
  const cfg = config(cluster);
  const client = dbc(new Connection(cfg.rpc, 'confirmed'));
  const raw = await client.state.getPool(poolAddress);
  const f = fieldsOf((raw && raw.account) || raw);
  if (!f) throw new Error('No pool');
  const priceSol = getPriceFromSqrtPrice(f.sqrtPrice, TOKEN_DECIMALS, 9).toNumber();
  const progress = await client.state.getPoolQuoteTokenCurveProgress(poolAddress).catch(() => 0);
  return { priceSol, mcSol: priceSol * 1e9, progress: Math.round(progress * 1000) / 10, migrated: f.isMigrated !== 0 };
}

// Fees waiting for a creator, per pool (SOL).
export async function meteoraCreatorFees(cluster, creator) {
  const client = dbc(new Connection(config(cluster).rpc, 'confirmed'));
  const rows = await client.state.getPoolsFeesByCreator(new PublicKey(creator));
  return rows.map((r) => ({ pool: r.poolAddress.toBase58(), raw: r.creatorQuoteFee, sol: lam(r.creatorQuoteFee) }));
}
export async function claimMeteoraCreatorFees({ cluster, wallet, user, pool, raw }, step) {
  const cfg = config(cluster), conn = new Connection(cfg.rpc, 'confirmed'), userKey = new PublicKey(user);
  const tx = await phase(step, 'Build claim', async (done) => {
    const t = await dbc(conn).creator.claimCreatorTradingFee({ creator: userKey, payer: userKey, pool: new PublicKey(pool), maxBaseAmount: new BN(0), maxQuoteAmount: raw });
    t.feePayer = userKey; t.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
    done('ok', 'Claiming about ' + lam(raw).toFixed(6) + ' SOL');
    return t;
  });
  return await signAndSend({ step, conn, cfg, wallet, tx, labels: { dry: 'Dry run (claim)', sign: 'Sign claim', send: 'Send claim' } });
}

// The platform's share, for the admin page: every pool made from the config, and who may claim.
export async function meteoraPartnerFees(cluster, dbcConfig) {
  const client = dbc(new Connection(config(cluster).rpc, 'confirmed'));
  const key = new PublicKey(dbcConfig);
  const c = await client.state.getPoolConfig(key);
  const cc = (c && c.account) || c;
  const rows = await client.state.getPoolsFeesByConfig(key);
  return { claimer: cc && cc.feeClaimer ? cc.feeClaimer.toBase58() : '', rows: rows.map((r) => ({ pool: r.poolAddress.toBase58(), raw: r.partnerQuoteFee, sol: lam(r.partnerQuoteFee), total: lam(r.totalTradingQuoteFee) })) };
}
export async function claimMeteoraPartnerFees({ cluster, wallet, user, pool, raw }, step) {
  const cfg = config(cluster), conn = new Connection(cfg.rpc, 'confirmed'), userKey = new PublicKey(user);
  const tx = await phase(step, 'Build claim', async (done) => {
    const t = await dbc(conn).partner.claimPartnerTradingFee({ pool: new PublicKey(pool), feeClaimer: userKey, payer: userKey, maxBaseAmount: new BN(0), maxQuoteAmount: raw });
    t.feePayer = userKey; t.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
    done('ok', 'Claiming about ' + lam(raw).toFixed(6) + ' SOL');
    return t;
  });
  return await signAndSend({ step, conn, cfg, wallet, tx, labels: { dry: 'Dry run (claim)', sign: 'Sign claim', send: 'Send claim' } });
}


// After migration the locked liquidity sits in a DAMM v2 pool, and its trading fees are earned by a position held by the fee claimer.
// This lists, for every migrated coin made from the config, what that position has earned and not yet claimed.
const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export async function meteoraMigratedFees(cluster, dbcConfig, owner) {
  const conn = new Connection(config(cluster).rpc, 'confirmed');
  const client = dbc(conn), cp = new CpAmm(conn), key = new PublicKey(dbcConfig), ownerKey = new PublicKey(owner);
  const c = await client.state.getPoolConfig(key), cc = (c && c.account) || c;
  const dammConfig = DAMM_V2_MIGRATION_FEE_ADDRESS[Number(cc.migrationFeeOption)];
  if (!dammConfig) throw new Error('Unknown migration fee option on this config.');
  const pools = await client.state.getPoolsFeesByConfig(key);
  const out = [];
  for (const r of pools) {
    const vp = await client.state.getPool(r.poolAddress).catch(() => null);
    if (!vp || !Number(vp.isMigrated)) continue;
    const damm = deriveDammV2PoolAddress(new PublicKey(dammConfig), vp.baseMint, cc.quoteMint);
    const ps = await cp.fetchPoolState(damm).catch(() => null);
    if (!ps) continue;
    const positions = await cp.getUserPositionByPool(damm, ownerKey);
    for (const pos of positions) {
      const f = getUnClaimLpFee(ps, pos.positionState);
      const aIsSol = ps.tokenAMint.toBase58() === WSOL_MINT;
      const solRaw = aIsSol ? f.feeTokenA : f.feeTokenB, coinRaw = aIsSol ? f.feeTokenB : f.feeTokenA;
      out.push({ mint: vp.baseMint.toBase58(), pool: damm.toBase58(), position: pos.position.toBase58(), positionNftAccount: pos.positionNftAccount.toBase58(), solRaw, sol: lam(solRaw), coinRaw, coin: Number(coinRaw.toString()) / Math.pow(10, TOKEN_DECIMALS) });
    }
  }
  return out;
}
export async function claimMeteoraMigratedFees({ cluster, wallet, user, pool, position, positionNftAccount }, step) {
  const cfg = config(cluster), conn = new Connection(cfg.rpc, 'confirmed'), userKey = new PublicKey(user), cp = new CpAmm(conn);
  const tx = await phase(step, 'Build claim', async (done) => {
    const ps = await cp.fetchPoolState(new PublicKey(pool));
    const t = await cp.claimPositionFee2({
      owner: userKey, position: new PublicKey(position), pool: new PublicKey(pool), positionNftAccount: new PublicKey(positionNftAccount),
      tokenAMint: ps.tokenAMint, tokenBMint: ps.tokenBMint, tokenAVault: ps.tokenAVault, tokenBVault: ps.tokenBVault,
      tokenAProgram: getTokenProgram(ps.tokenAFlag), tokenBProgram: getTokenProgram(ps.tokenBFlag), receiver: userKey, feePayer: userKey
    });
    t.feePayer = userKey; t.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
    done('ok', 'Claiming the fees earned by the migrated pool');
    return t;
  });
  return await signAndSend({ step, conn, cfg, wallet, tx, labels: { dry: 'Dry run (claim)', sign: 'Sign claim', send: 'Send claim' } });
}

// ---------- Test trading (devnet) ----------
// Buy and sell on a coin from this site, so the curve can be filled (to trigger migration) and fees can be generated and claimed while testing.
const ataOf = (owner, mint) => PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];


// A wallet's balance of one coin: raw base units (as text) and whole tokens.
export async function tokenBalance(cluster, owner, mint) {
  const conn = new Connection(config(cluster).rpc, 'confirmed');
  try {
    const b = await conn.getTokenAccountBalance(ataOf(new PublicKey(owner), new PublicKey(mint)));
    return { raw: b.value.amount, ui: Number(b.value.amount) / Math.pow(10, TOKEN_DECIMALS) };
  } catch (e) { return { raw: '0', ui: 0 }; }
}

// side is 'buy' (amountSol of SOL) or 'sell' (sellPct percent of the wallet's balance of the coin).
export async function tradeCoin({ cluster, wallet, user, mint, pool, side, amountSol, sellPct }, step) {
  const cfg = config(cluster);
  const conn = new Connection(cfg.rpc, 'confirmed');
  const userKey = new PublicKey(user);
  if (side !== 'buy' && side !== 'sell') throw new Error('Choose buy or sell.');
  let amountIn;
  await phase(step, 'Check balances', async (done) => {
    await checkNetwork(conn, cfg);
    const sol = (await conn.getBalance(userKey)) / LAMPORTS_PER_SOL;
    if (side === 'buy') {
      if (!(amountSol > 0)) throw new Error('Enter an amount of SOL to spend.');
      if (sol < amountSol + 0.01) throw new Error('Balance is ' + sol.toFixed(3) + ' SOL. That buy plus fees needs about ' + (amountSol + 0.01).toFixed(3) + ' SOL.');
      amountIn = new BN(Math.round(amountSol * 1e9));
      done('ok', 'Spending ' + amountSol + ' SOL of ' + sol.toFixed(3));
    } else {
      const bal = await tokenBalance(cluster, user, mint);
      if (!(Number(bal.raw) > 0)) throw new Error('This wallet holds none of this coin.');
      if (sol < 0.005) throw new Error('Balance is ' + sol.toFixed(4) + ' SOL, which is not enough for the network fee.');
      amountIn = new BN(bal.raw).muln(Math.max(1, Math.min(100, Math.round(sellPct || 100)))).divn(100);
      done('ok', 'Selling ' + (Number(amountIn.toString()) / Math.pow(10, TOKEN_DECIMALS)).toLocaleString() + ' tokens');
    }
  });
  const tx = await phase(step, 'Build ' + side + ' transaction', async (done) => {
    // A buy uses partial fill: if it is larger than what is left on the curve, it takes only what the curve needs and
    // keeps the rest of the SOL, instead of failing with InsufficientLiquidity.
    const common = { amountIn, minimumAmountOut: new BN(0), swapBaseForQuote: side === 'sell', owner: userKey, pool: new PublicKey(pool), referralTokenAccount: null };
    const t = await dbc(conn).pool.swap2({ ...common, swapMode: side === 'buy' ? SwapMode.PartialFill : SwapMode.ExactIn });
    t.feePayer = userKey; t.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
    done('ok', side === 'buy' ? 'Buy (partial fill, no slippage limit; test tool)' : 'Sell (no slippage limit; test tool)');
    return t;
  });
  return await signAndSend({ step, conn, cfg, wallet, tx, labels: { dry: 'Dry run (' + side + ')', sign: 'Sign ' + side, send: 'Send ' + side } });
}

// ---------- Migration ----------
// Once the curve is full, anyone can send the migration: it moves the liquidity to a DAMM v2 pool. The wallet only pays the
// network fee and rent. The DAMM v2 config to use depends on the migration fee option stored in the curve config.
export async function migrateCoin({ cluster, wallet, user, pool }, step) {
  const cfg = config(cluster);
  const conn = new Connection(cfg.rpc, 'confirmed');
  const userKey = new PublicKey(user), poolKey = new PublicKey(pool);
  const client = dbc(conn);
  const dammConfig = await phase(step, 'Check pool', async (done) => {
    await checkNetwork(conn, cfg);
    const raw = await client.state.getPool(poolKey);
    const f = fieldsOf((raw && raw.account) || raw);
    if (!f) throw new Error('That pool could not be read.');
    if (f.isMigrated !== 0) throw new Error('This coin has already migrated.');
    // Full means the quote reserve has reached the migration threshold. The percentage can round to 100 while still a hair under.
    const progress = await client.state.getPoolQuoteTokenCurveProgress(poolKey).catch(() => 0);
    let full = progress >= 1;
    try { const th = await client.state.getPoolMigrationQuoteThreshold(poolKey); if (f.quoteReserve) full = new BN(f.quoteReserve.toString()).gte(new BN(th.toString())); } catch (e) { /* fall back to the percentage */ }
    if (!full) throw new Error('The curve is not full yet (' + (Math.round(progress * 10000) / 100) + '%). Buy a little more, then try again.');
    const pc = await client.state.getPoolConfig(f.config);
    const c = (pc && pc.account) || pc;
    const opt = c ? Number(c.migrationFeeOption) : NaN;
    const key = DAMM_V2_MIGRATION_FEE_ADDRESS[opt];
    if (!key) throw new Error('Unknown migration fee option ' + opt + ' in the curve config.');
    done('ok', 'Curve full. DAMM v2 config ' + key.toBase58().slice(0, 4) + '… (fee option ' + opt + ')');
    return key;
  });
  const built = await phase(step, 'Build migration', async (done) => {
    const out = await client.migration.migrateToDammV2({ payer: userKey, pool: poolKey, dammConfig });
    const t = out.transaction;
    t.feePayer = userKey; t.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
    done('ok', 'Ready to send');
    return { tx: t, signers: [out.firstPositionNftKeypair, out.secondPositionNftKeypair].filter(Boolean) };
  });
  return await signAndSend({ step, conn, cfg, wallet, tx: built.tx, extraSigner: built.signers, labels: { dry: 'Dry run (migrate)', sign: 'Sign migration', send: 'Send migration' } });
}
