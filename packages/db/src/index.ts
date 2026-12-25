import { PrismaClient } from '@prisma/client';

export * from '@prisma/client';
export * from './crypto';
export * from './seed-fixtures';

const globalForPrisma = globalThis as unknown as {
  __payorchPrisma?: PrismaClient;
};

export function getPrismaClient(): PrismaClient {
  if (!globalForPrisma.__payorchPrisma) {
    globalForPrisma.__payorchPrisma = new PrismaClient({
      log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
    });
  }
  return globalForPrisma.__payorchPrisma;
}
