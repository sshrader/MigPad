// Shows what is on-chain for a coin that has migrated: its DAMM v2 pool, who holds each position, and the unclaimed fees.
//   $env:SOLANA_RPC_URL="<rpc>"; npm run damm-info -- <coin mint address>
// Read-only. It sends nothing.
import { Connection, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { DAMM_V2_MIGRATION_FEE_ADDRESS, DynamicBondingCurveClient, deriveDammV2PoolAddress } from '@meteora-ag/dynamic-bonding-curve-sdk';
import { CpAmm, derivePositionNftAccount, getUnClaimLpFee } from '@meteora-ag/cp-amm-sdk';
import { getAccount, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';

const mintArg = process.argv[2];
if (!mintArg) throw new Error('Usage: npm run damm-info -- <coin mint address>');
const conn = new Connection(process.env.SOLANA_RPC_URL || process.env.RPC_URL || 'https://api.mainnet-beta.solana.com', 'confirmed');
const client = new DynamicBondingCurveClient(conn, 'confirmed');
const vp = await client.state.getPoolByBaseMint(mintArg);
if (!vp) throw new Error('No Meteora curve pool found for that mint.');
const v = vp.account;
console.log('Curve pool        ', vp.publicKey.toBase58());
console.log('Config            ', v.config.toBase58());
console.log('Creator           ', v.creator.toBase58());
console.log('Migrated          ', Number(v.isMigrated) ? 'yes' : 'no');
const cfgState = await client.state.getPoolConfig(v.config);
const cc = (cfgState && cfgState.account) || cfgState;
console.log('Fee claimer       ', cc.feeClaimer.toBase58());
if (!Number(v.isMigrated)) { console.log('\nNot migrated, so there is no DAMM v2 pool yet.'); process.exit(0); }
const dammConfig = new PublicKey(DAMM_V2_MIGRATION_FEE_ADDRESS[Number(cc.migrationFeeOption)]);
const damm = deriveDammV2PoolAddress(dammConfig, v.baseMint, cc.quoteMint);
console.log('DAMM v2 pool      ', damm.toBase58());
const cp = new CpAmm(conn);
const ps = await cp.fetchPoolState(damm).catch(() => null);
if (!ps) { console.log('\nThe DAMM v2 pool account was not found at that address.'); process.exit(0); }
const positions = await cp.getAllPositionsByPool(damm);
console.log('\nPositions in the pool:', positions.length);
for (const p of positions) {
  let owner = 'unknown';
  try { owner = (await getAccount(conn, derivePositionNftAccount(p.account.nftMint), 'confirmed', TOKEN_2022_PROGRAM_ID)).owner.toBase58(); } catch (e) {}
  const f = getUnClaimLpFee(ps, p.account);
  console.log('  position', p.publicKey.toBase58());
  console.log('    held by      ', owner);
  console.log('    unclaimed A/B', f.feeTokenA.toString(), '/', f.feeTokenB.toString(), ' (token A is', ps.tokenAMint.toBase58().slice(0, 6) + '…)');
  console.log('    locked liq   ', p.account.permanentLockedLiquidity.toString());
}
