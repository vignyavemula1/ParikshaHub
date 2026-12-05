// Generates drizzle SQL migrations for every service (or the ones named on the CLI).
import { execSync } from 'node:child_process';
import { readdirSync, existsSync } from 'node:fs';
const all = readdirSync('src/services').filter((s) => existsSync(`src/services/${s}/schema.ts`));
const targets = process.argv.slice(2).length ? process.argv.slice(2) : all;
for (const svc of targets) {
  console.log(`== ${svc}`);
  execSync(`npx drizzle-kit generate --name=${process.env.NAME ?? 'init'}`, { stdio: 'inherit', env: { ...process.env, SVC: svc } });
}
