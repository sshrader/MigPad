'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58encode(buf) {
  let n = 0n; for (const b of buf) n = n * 256n + BigInt(b);
  let out = ''; while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of buf) { if (b === 0) out = '1' + out; else break; }
  return out;
}
const addr = () => b58encode(crypto.randomBytes(32));
let failed = 0;
function check(label, ok, extra) { console.log((ok ? 'PASS ' : 'FAIL ') + label + (ok ? '' : ' ' + (extra || ''))); if (!ok) failed++; }

(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'migpad-'));
  process.env.LAUNCH_RETRY_MS = '5';
  const txs = {}; const chainFns = {};
  const fakeRpc = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => {
      const j = JSON.parse(b); let result = null;
      if (j.method === 'getTransaction') result = txs[j.params[0]] || null;
      else if (chainFns[j.method]) result = chainFns[j.method](j.params);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id || 1, result }));
    });
  });
  await new Promise((ok) => fakeRpc.listen(0, '127.0.0.1', ok));
  process.env.DEVNET_RPC_URL = 'http://127.0.0.1:' + fakeRpc.address().port;
  const server = require('../server.js');
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const port = server.address().port;
  const call = (method, p, body) => new Promise((ok) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { /* not json */ } ok({ status: res.statusCode, json: j, text: b, headers: res.headers }); });
    });
    if (data) r.write(data); r.end();
  });

  // tiny valid PNG
  const PNG = 'data:image/png;base64,' + Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(40, 1)]).toString('base64');

  // state and pages
  let r = await call('GET', '/api/state');
  check('state: devnet by default and not live without a config', r.json.cluster === 'devnet' && r.json.live === false && r.json.meteora === null);
  r = await call('GET', '/'); check('index served', r.status === 200 && /MigPad/.test(r.text) && r.headers['x-frame-options'] === 'DENY');
  r = await call('GET', '/coin/' + addr()); check('coin page served', r.status === 200);
  r = await call('GET', '/app.css'); check('css served', r.status === 200 && /text\/css/.test(r.headers['content-type']));
  r = await call('GET', '/common.js'); check('common.js served', r.status === 200 && /javascript/.test(r.headers['content-type']));
  r = await call('POST', '/api/rpc/mainnet', { method: 'getSlot', params: [] }); check('mainnet rpc proxy off on devnet', r.status === 404);

  // metadata
  r = await call('POST', '/api/metadata', { name: 'Mig Cat', symbol: 'MCAT', description: 'hi', image: PNG, twitter: '@migcat', telegram: 't.me/migcat', website: 'https://example.com' });
  check('metadata: created', r.status === 201 && /^[a-f0-9]{16}$/.test(r.json.id));
  const metaId = r.json.id;
  let pr = await call('POST', '/api/metadata', { name: 'Post Cat', symbol: 'PCAT', description: 'hi', image: PNG, post: 'https://twitter.com/MigPad/status/2124928890988806173?s=20' });
  check('x post: accepted and normalised', pr.status === 201 && (await call('GET', '/metadata/' + pr.json.id + '.json')).json.post === 'https://x.com/MigPad/status/2124928890988806173');
  pr = await call('POST', '/api/metadata', { name: 'Post Cat', symbol: 'PCAT', description: 'hi', image: PNG, post: 'https://evil.example/x.com/a/status/12345' });
  check('x post: other sites rejected', pr.status === 400);
  const doc = await call('GET', '/metadata/' + metaId + '.json');
  check('metadata json served with fields', doc.json && doc.json.name === 'Mig Cat' && doc.json.twitter === 'https://x.com/migcat' && doc.json.telegram === 'https://t.me/migcat' && /\/images\/.+\.png$/.test(doc.json.image));
  const imgPath = new URL(doc.json.image).pathname; const im = await call('GET', imgPath);
  check('image served as png', im.status === 200 && im.headers['content-type'] === 'image/png');
  check('metadata: not a real image rejected', (await call('POST', '/api/metadata', { name: 'x', symbol: 'X', image: 'data:image/png;base64,' + Buffer.from('<html>not an image at all</html>').toString('base64') })).status === 400);
  check('metadata: missing image rejected', (await call('POST', '/api/metadata', { name: 'x', symbol: 'X' })).status === 400);
  check('metadata: bad ticker rejected', (await call('POST', '/api/metadata', { name: 'x', symbol: 'no spaces', image: PNG })).status === 400);
  check('metadata: blocked word rejected', (await call('POST', '/api/metadata', { name: 'Hitler Coin', symbol: 'H', image: PNG })).status === 400);
  check('metadata: javascript website rejected', (await call('POST', '/api/metadata', { name: 'x', symbol: 'X', image: PNG, website: 'javascript:alert(1)' })).status === 400);
  check('metadata: bad telegram rejected', (await call('POST', '/api/metadata', { name: 'x', symbol: 'X', image: PNG, telegram: 'https://evil.example/t.me/x' })).status === 400);

  // launching is off until a curve config is set
  const mkTx = (signers, keys) => ({ meta: { err: null }, transaction: { message: { header: { numRequiredSignatures: signers.length }, accountKeys: signers.concat(keys) } } });
  check('launched: refused while DBC_CONFIG is unset', (await call('POST', '/api/launched', { mint: addr(), signature: b58encode(crypto.randomBytes(64)), metaId, pool: addr() })).status === 400);
  const dbcConfigKey = addr(); process.env.DBC_CONFIG = dbcConfigKey; process.env.DBC_FEE_BPS = '100'; process.env.DBC_CREATOR_FEE_PCT = '90'; process.env.DBC_INITIAL_MC = '3'; process.env.DBC_MIGRATION_MC = '6';
  r = await call('GET', '/api/state');
  check('state: live once configured, with curve numbers', r.json.live === true && r.json.meteora.config === dbcConfigKey && r.json.meteora.feeBps === 100 && r.json.meteora.creatorPct === 90 && r.json.meteora.initialMc === 3 && r.json.meteora.migrationMc === 6, JSON.stringify(r.json));

  // launch verification
  const mMint = addr(), mPool = addr(), mSig = b58encode(crypto.randomBytes(64)), mPayer = addr();
  r = await call('POST', '/api/launched', { mint: mMint, signature: mSig, metaId, pool: mPool });
  check('launched: unknown transaction rejected', r.status === 422);
  txs[mSig] = mkTx([mPayer, mMint], [dbcConfigKey, mPool, addr()]);
  check('launched: unknown meta rejected', (await call('POST', '/api/launched', { mint: mMint, signature: mSig, metaId: 'f'.repeat(16), pool: mPool })).status === 400);
  check('launched: missing pool rejected', (await call('POST', '/api/launched', { mint: mMint, signature: mSig, metaId })).status === 400);
  const noCfg = b58encode(crypto.randomBytes(64)); txs[noCfg] = mkTx([mPayer, mMint], [mPool, addr()]);
  check('launched: tx not using our config rejected', (await call('POST', '/api/launched', { mint: mMint, signature: noCfg, metaId, pool: mPool })).status === 422);
  const noPoolTx = b58encode(crypto.randomBytes(64)); txs[noPoolTx] = mkTx([mPayer, mMint], [dbcConfigKey, addr()]);
  check('launched: tx without the named pool rejected', (await call('POST', '/api/launched', { mint: mMint, signature: noPoolTx, metaId, pool: mPool })).status === 422);
  const noMint = b58encode(crypto.randomBytes(64)); txs[noMint] = mkTx([mPayer], [mMint, dbcConfigKey, mPool]);
  check('launched: tx the new coin did not sign rejected', (await call('POST', '/api/launched', { mint: mMint, signature: noMint, metaId, pool: mPool })).status === 422);
  const failed_ = b58encode(crypto.randomBytes(64)); txs[failed_] = Object.assign(mkTx([mPayer, mMint], [dbcConfigKey, mPool]), { meta: { err: { InstructionError: [0, 'Custom'] } } });
  check('launched: failed transaction rejected', (await call('POST', '/api/launched', { mint: mMint, signature: failed_, metaId, pool: mPool })).status === 422);
  r = await call('POST', '/api/launched', { mint: mMint, signature: mSig, metaId, pool: mPool, burner: true });
  check('launched: valid launch recorded', r.status === 200, JSON.stringify(r.json));
  check('launched: duplicate rejected', (await call('POST', '/api/launched', { mint: mMint, signature: mSig, metaId, pool: mPool })).status === 409);

  // explore
  r = await call('GET', '/api/launches');
  check('launches: listed without wallet address', r.json.launches.length === 1 && r.json.launches[0].mint === mMint && r.json.launches[0].burner === true && !JSON.stringify(r.json).includes(mPayer));
  check('launches: search', (await call('GET', '/api/launches?q=mcat')).json.launches.length === 1 && (await call('GET', '/api/launches?q=zzz')).json.launches.length === 0);
  r = await call('GET', '/api/mycoins?wallet=' + mPayer);
  check('mycoins: carries the pool', r.json.coins.length === 1 && r.json.coins[0].pool === mPool);
  check('mycoins: other wallet sees none', (await call('GET', '/api/mycoins?wallet=' + addr())).json.coins.length === 0);
  check('mycoins: bad wallet rejected', (await call('GET', '/api/mycoins?wallet=nope')).status === 400);

  // coin page data and trust checks
  const SUPPLY = 1000000000n * 1000000n;
  chainFns.getTokenSupply = () => ({ value: { amount: SUPPLY.toString(), decimals: 6, uiAmountString: '1000000000' } });
  chainFns.getTokenLargestAccounts = () => ({ value: [{ address: 'a1', amount: (SUPPLY / 20n).toString() }, { address: 'a2', amount: (SUPPLY / 50n).toString() }] });
  chainFns.getMultipleAccounts = () => ({ value: [{ data: { parsed: { info: { owner: addr() } } } }, { data: { parsed: { info: { owner: addr() } } } }] });
  chainFns.getTokenAccountsByOwner = () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: (SUPPLY / 100n).toString() } } } } } }] });
  chainFns.getAccountInfo = (p) => (p[1] && p[1].encoding === 'jsonParsed' ? { value: { data: { parsed: { info: { mintAuthority: null, freezeAuthority: null } } } } } : { value: null });
  chainFns.getSignaturesForAddress = () => [];
  r = await call('GET', '/api/coin/' + mMint);
  check('coin: found with pool, creator and trust checks', r.status === 200 && Array.isArray(r.json.trust) && r.json.name === 'Mig Cat' && r.json.pool === mPool && r.json.creator === mPayer && r.json.burner === true);
  const t = Object.fromEntries(r.json.trust.map((x) => [x.id, x]));
  check('trust: authorities revoked are ok', t.mint.status === 'ok' && t.freeze.status === 'ok');
  check('trust: creator 1% is ok', t.dev.status === 'ok', JSON.stringify(t.dev));
  check('trust: top10 under 30% is ok', t.top10.status === 'ok', JSON.stringify(t.top10));
  check('trust: fee is built into the config', t.fees.status === 'ok' && /Built into/.test(t.fees.detail), JSON.stringify(t.fees));
  check('coin: unknown coin 404', (await call('GET', '/api/coin/' + addr())).status === 404);

  // admin
  r = await call('GET', '/admin'); check('admin page served noindex', r.status === 200 && /noindex/.test(r.headers['x-robots-tag'] || ''));
  check('admin api: off without a token', (await call('POST', '/api/admin/launches')).status === 503);
  process.env.ADMIN_TOKEN = 'secret-token-for-tests-1234567890';
  const adm = (tok) => new Promise((ok) => { const q = http.request({ host: '127.0.0.1', port, path: '/api/admin/launches', method: 'POST', headers: tok ? { Authorization: 'Bearer ' + tok } : {} }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => ok({ status: res.statusCode, json: JSON.parse(b) })); }); q.end(); });
  check('admin api: no token is 401', (await adm('')).status === 401);
  check('admin api: wrong token is 401', (await adm('nope')).status === 401);
  r = await adm(process.env.ADMIN_TOKEN);
  check('admin api: right token lists launches with wallets', r.status === 200 && r.json.launches.length === 1 && r.json.launches[0].wallet === mPayer && r.json.dbcConfig === dbcConfigKey, JSON.stringify(r.json).slice(0, 200));

  // trust.js on bad data
  const { trustChecks } = require('../trust.js');
  const bad = Object.fromEntries(trustChecks({ authority: { mint: 'x', freeze: 'y' }, devHoldPct: 35, top10Pct: 70, launch: { capped: false, early: 6, checked: 6, heldPct: 22 } }).map((x) => [x.id, x.status]));
  check('trust: bad data flagged', bad.mint === 'bad' && bad.freeze === 'bad' && bad.dev === 'bad' && bad.top10 === 'bad' && bad.bundle === 'bad', JSON.stringify(bad));
  const unk = Object.fromEntries(trustChecks({}).map((x) => [x.id, x.status]));
  check('trust: missing data is unknown, not ok', unk.mint === 'unknown' && unk.dev === 'unknown' && unk.top10 === 'unknown' && unk.bundle === 'unknown');

  // the server must never accept or store a private key
  const stored = fs.readdirSync(process.env.DATA_DIR).join();
  check('no secret-key storage on the server', !/key|secret|wallet/i.test(stored), stored);

  server.close(); fakeRpc.close();
  console.log(failed ? failed + ' FAILED' : 'ALL PASSED');
  process.exit(failed ? 1 : 0);
})();
