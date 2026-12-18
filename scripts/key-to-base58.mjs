// Prints a key file's secret as base58, the format Phantom and Solflare accept when you import a private key.
//   node scripts/key-to-base58.mjs ../migpad-deployer.json
// Prints a secret. Run it only on your own machine, and clear the terminal afterwards.
import fs from 'node:fs';
import path from 'node:path';

const file = process.argv[2];
if (!file) throw new Error('Usage: node scripts/key-to-base58.mjs <key file>');
const secret = Uint8Array.from(JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')));
if (secret.length !== 64) throw new Error('A key file holds 64 numbers.');
const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
let n = 0n; for (const b of secret) n = n * 256n + BigInt(b);
let out = ''; while (n > 0n) { out = ALPHA[Number(n % 58n)] + out; n /= 58n; }
for (const b of secret) { if (b === 0) out = '1' + out; else break; }
console.log(out);
