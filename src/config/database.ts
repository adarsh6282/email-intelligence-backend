import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { databaseUrl } from "./workspace-profile";

const adapter = new PrismaPg({
  connectionString: databaseUrl(),
});

export const prisma = new PrismaClient({
  adapter,
});

export const connectDB = async (): Promise<void> => {
  await prisma.$connect();

  await prisma.$queryRaw`SELECT 1`;

  console.log("PostgreSQL connected successfully");
};
