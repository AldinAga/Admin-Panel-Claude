import { Module } from '@nestjs/common';
import { OperatorsModule } from '../operators/operators.module';
import { FleetController } from './fleet.controller';
import { FleetService } from './fleet.service';

@Module({
  imports: [OperatorsModule],
  controllers: [FleetController],
  providers: [FleetService],
})
export class FleetModule {}
