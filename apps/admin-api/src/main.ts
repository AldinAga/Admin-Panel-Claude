import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { logLevels } from './common/log-levels';
import { loadConfig } from './config';

async function bootstrap(): Promise<void> {
  const config = loadConfig(process.env);
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Installation requests are signed over their raw body bytes (see
    // InstallationAuthGuard); without this the guard cannot hash what was sent.
    rawBody: true,
    logger: logLevels(process.env),
  });
  configureApp(app, config.trustProxy, config.trustCfConnectingIp);
  // SIGTERM/SIGINT run the modules' shutdown hooks, so the PoolCloser ends the
  // database pool instead of the process dying with connections open.
  app.enableShutdownHooks();
  await app.listen(config.port);
}

void bootstrap();
