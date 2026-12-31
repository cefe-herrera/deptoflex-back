import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { AdminDashboardService } from './admin-dashboard.service';
import { AdminMonitoringService } from './admin-monitoring.service';
import { PrismaModule } from '../prisma/prisma.module';
import { CloudbedsModule } from '../cloudbeds/cloudbeds.module';

@Module({
  imports: [PrismaModule, CloudbedsModule],
  controllers: [AdminController],
  providers: [AdminService, AdminDashboardService, AdminMonitoringService],
})
export class AdminModule {}
