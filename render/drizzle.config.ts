import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './render/schema.ts',
  out: './render/migrations',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL || '',
  },
});
