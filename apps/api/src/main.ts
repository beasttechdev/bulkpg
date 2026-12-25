import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureApp } from './configure-app';
import { loadAndValidateEnv } from './config/env';

async function bootstrap(): Promise<void> {
  const env = loadAndValidateEnv();
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  configureApp(app);

  await app.listen(env.API_PORT);
  console.log(
    `[${env.APP_BRAND_NAME}] API listening on port ${env.API_PORT} (NODE_ENV=${env.NODE_ENV})`,
  );
}

bootstrap().catch((err) => {
  console.error('API failed to start:', err);
  process.exit(1);
});
