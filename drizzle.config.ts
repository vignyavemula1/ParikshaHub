import { defineConfig } from 'drizzle-kit';
// drizzle-kit generates SQL migrations per service: SVC=payment npx drizzle-kit generate
const svc = process.env.SVC!;
export default defineConfig({
  dialect: 'postgresql',
  schema: `./src/services/${svc}/schema.ts`,
  out: `./drizzle/${svc}`,
});
