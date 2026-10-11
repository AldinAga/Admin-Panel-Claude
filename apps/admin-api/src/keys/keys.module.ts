import { Module } from '@nestjs/common';
import { KeysThrottlerGuard } from '../common/rate-limit';
import { loadConfig } from '../config';
import { OperatorsModule } from '../operators/operators.module';
import { KeyStore, SIGNING_KEYS_DIR } from './key-store';
import { KeysAdminController, KeysPublicController } from './keys.controller';
import { KeysService } from './keys.service';

@Module({
  imports: [OperatorsModule],
  controllers: [KeysAdminController, KeysPublicController],
  providers: [
    { provide: SIGNING_KEYS_DIR, useValue: () => loadConfig(process.env).signingKeysDir },
    KeyStore,
    KeysService,
    KeysThrottlerGuard,
  ],
  exports: [KeysService],
})
export class KeysModule {}
