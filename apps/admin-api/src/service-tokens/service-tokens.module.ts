import { Module } from '@nestjs/common';
import { OperatorsModule } from '../operators/operators.module';
import { ServiceTokensController } from './service-tokens.controller';
import { ServiceTokensService } from './service-tokens.service';

@Module({
  imports: [OperatorsModule],
  controllers: [ServiceTokensController],
  providers: [ServiceTokensService],
})
export class ServiceTokensModule {}
