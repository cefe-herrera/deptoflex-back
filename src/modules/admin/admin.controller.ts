import { Controller, Get, Post, Query } from '@nestjs/common';
import { AdminService } from './admin.service';
import { AdminDashboardService } from './admin-dashboard.service';
import { AdminMonitoringService } from './admin-monitoring.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { AdminDashboardQueryDto, SyncCloudbedsQueryDto } from './dto/admin-dashboard-query.dto';
import { AdminMonitoringQueryDto } from './dto/admin-monitoring-query.dto';

@ApiTags('Admin')
@ApiBearerAuth('access-token')
@Controller('admin')
@Roles('ADMIN')
export class AdminController {
  constructor(
    private adminService: AdminService,
    private dashboardService: AdminDashboardService,
    private monitoringService: AdminMonitoringService,
  ) {}

  @Get('stats')
  @ApiOperation({
    summary: 'Estadísticas generales del sistema',
    description: 'Devuelve métricas agregadas (usuarios, propiedades, bookings, etc.) para el dashboard de administración. Solo accesible para usuarios con rol ADMIN.',
  })
  getStats() {
    return this.adminService.getStats();
  }

  @Get('dashboard')
  @ApiOperation({
    summary: 'Dashboard operativo de plataforma',
    description:
      'Cola de acción, salud del negocio, actividad/ranking de embajadores e intents Cloudbeds.',
  })
  getDashboard(@Query() query: AdminDashboardQueryDto) {
    return this.dashboardService.getDashboard(query);
  }

  @Get('monitoring')
  @ApiOperation({
    summary: 'Monitoreo de integraciones',
    description:
      'Salud de las llamadas al motor de Cloudbeds (errores, bloqueos, volumen), noches con disponibilidad pero sin alojamiento para reservar, y reservas/webhooks de partners trabados. Incluye la lista de problemas detectados.',
  })
  getMonitoring(@Query() query: AdminMonitoringQueryDto) {
    return this.monitoringService.getMonitoring(query.period);
  }

  @Post('dashboard/sync-cloudbeds')
  @ApiOperation({
    summary: 'Sincronizar disponibilidad Cloudbeds',
    description:
      'Consulta el motor público de Cloudbeds para la propiedad y persiste snapshot. Útil para contrastar con datos locales.',
  })
  syncCloudbeds(@Query() query: SyncCloudbedsQueryDto) {
    return this.dashboardService.syncCloudbeds(query.propertyId, query.date);
  }
}
