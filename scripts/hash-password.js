// Usage: node scripts/hash-password.js            (reads the password from stdin)
//        node scripts/hash-password.js <password>
// Prints a ALIGHT_PASSWORD_HASH value.
import { hashPassword } from '../server/auth.js';

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

const password = process.argv[2] ?? (await readStdin());
if (!password) {
  console.error('empty password');
  process.exit(1);
}
console.log(await hashPassword(password));
