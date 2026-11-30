import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class UpsertPartnerWebhookDto {
  @ApiProperty({ example: 'https://www.deppto.com/api/weflex-webhook' })
  @IsUrl({ protocols: ['https'], require_protocol: true, require_tld: true })
  @MaxLength(500)
  url!: string;

  @ApiPropertyOptional({
    description:
      'Secreto HMAC compartido (mín. 32 caracteres). Obligatorio al crear; si se omite al editar se conserva el actual.',
  })
  @IsOptional()
  @IsString()
  @Length(32, 256)
  secret?: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class ListWebhookDeliveriesQueryDto {
  @ApiPropertyOptional({ default: 50, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
