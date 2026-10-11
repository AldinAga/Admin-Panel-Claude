import { Module } from '@nestjs/common';
import { OperatorsModule } from '../operators/operators.module';
import { OutboxController } from './outbox.controller';
import { OutboxService } from './outbox.service';

@Module({
  imports: [OperatorsModule],
  controllers: [OutboxController],
  providers: [OutboxService],
})
export class OutboxModule {}
