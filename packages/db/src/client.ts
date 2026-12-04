import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { env } from "./env.js";
import { PrismaClient } from "./generated/prisma/client.js";

const globalForPrisma = globalThis as unknown as {
  pgPool?: pg.Pool;
  prisma?: PrismaClient;
};

export const pool =
  globalForPrisma.pgPool ??
  new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: 15
  });

const adapter = new PrismaPg(pool);

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter
  });

if (env.NODE_ENV !== "production") {
  globalForPrisma.pgPool = pool;
  globalForPrisma.prisma = prisma;
}

export async function checkPostgresHealth(): Promise<boolean> {
  try {
    await pool.query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

export async function disconnectDb(): Promise<void> {
  await prisma.$disconnect();
  await pool.end();
}

export * from "./generated/prisma/client.js";
