import { PrismaClient } from '@prisma/client';
import { seedDatabase } from '../src/seed-fixtures';

const prisma = new PrismaClient();

seedDatabase(prisma)
  .then(async () => {
    console.log('Seed completed successfully.');
    await prisma.$disconnect();
  })
  .catch(async (err) => {
    console.error('Seed failed:', err);
    await prisma.$disconnect();
    process.exit(1);
  });
