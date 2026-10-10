import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { loadConfig } from './config';

async function bootstrap(): Promise<void> {
  const config = loadConfig(process.env);
  const app = await NestFactory.create(AppModule, {
    // Installation requests are signed over their raw body bytes (see
    // InstallationAuthGuard); without this the guard cannot hash what was sent.
    rawBody: true,
  });
  await app.listen(config.port);
}

void bootstrap();
