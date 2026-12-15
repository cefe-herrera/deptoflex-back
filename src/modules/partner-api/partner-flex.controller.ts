import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiKeyAuth } from './api-key-auth.decorator';
import { PartnerFlexService } from './partner-flex.service';
import {
  PartnerFlexCalendarQueryDto,
  PartnerFlexListQueryDto,
  PartnerFlexSearchQueryDto,
} from './dto/partner-flex.dto';

/** Propiedades flex (alquiler mensualizado) para partners. Solo lectura. */
@ApiTags('Partner API · Flex')
@ApiKeyAuth()
@Controller('partner/flex')
export class PartnerFlexController {
  constructor(private readonly flex: PartnerFlexService) {}

  @Get('properties')
  @ApiOperation({
    summary: 'Listar propiedades flex (mensualizadas)',
    description:
      'Propiedades flex activas con sus planes mensuales (alquiler, depósito, comisión de ingreso, qué incluye) y `availableFrom`: la primera fecha de ingreso posible para la estadía mínima.',
  })
  listProperties(@Query() query: PartnerFlexListQueryDto) {
    return this.flex.listProperties(query);
  }

  @Get('properties/:id')
  @ApiOperation({ summary: 'Detalle de una propiedad flex' })
  getProperty(@Param('id', ParseUUIDPipe) id: string) {
    return this.flex.getProperty(id);
  }

  @Get('properties/:id/availability')
  @ApiOperation({
    summary: 'Calendario de disponibilidad de una propiedad flex',
    description:
      'Períodos ocupados y tramos libres en un rango (máx. 24 meses), y para cada plan la próxima fecha de ingreso posible. Las fechas de fin son exclusivas (día de salida).',
  })
  calendar(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PartnerFlexCalendarQueryDto,
  ) {
    return this.flex.calendar(id, query);
  }

  @Get('availability')
  @ApiOperation({
    summary: 'Buscar propiedades flex disponibles para una estadía',
    description:
      'Dada una fecha de ingreso y una cantidad de meses, devuelve las propiedades libres durante toda la estadía con la cotización del plan que aplica. Con `onlyAvailable=false` también trae las ocupadas, con el motivo y la próxima fecha posible.',
  })
  search(@Query() query: PartnerFlexSearchQueryDto) {
    return this.flex.search(query);
  }
}
