import { IsEnum, IsOptional } from 'class-validator';

export enum MonitoringPeriod {
  '24h' = '24h',
  '7d' = '7d',
}

export class AdminMonitoringQueryDto {
  @IsOptional()
  @IsEnum(MonitoringPeriod)
  period?: MonitoringPeriod = MonitoringPeriod['24h'];
}
