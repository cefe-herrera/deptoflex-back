import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * Lee el valor crudo: con `enableImplicitConversion` el string "false"
 * llegaría como `true`.
 */
const toBool = ({
  obj,
  key,
}: {
  obj: Record<string, unknown>;
  key: string;
}) => {
  const raw = obj[key];
  if (raw === true || raw === 'true' || raw === '1') return true;
  if (raw === false || raw === 'false' || raw === '0') return false;
  return raw;
};

export class PartnerFlexListQueryDto {
  @ApiPropertyOptional({
    example: 'Buenos Aires',
    description: 'Filtra por ciudad (sin distinguir mayúsculas)',
  })
  @IsOptional()
  @IsString()
  @Transform(trim)
  @Length(1, 100)
  city?: string;
}

export class PartnerFlexSearchQueryDto extends PartnerFlexListQueryDto {
  @ApiProperty({
    example: '2027-02-01',
    description: 'Fecha de ingreso (YYYY-MM-DD)',
  })
  @IsISO8601({ strict: true })
  @Matches(DATE_ONLY)
  startDate!: string;

  @ApiProperty({ example: 3, description: 'Duración de la estadía en meses' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(24)
  months!: number;

  @ApiPropertyOptional({
    description:
      'Limita la búsqueda a una propiedad flex (de GET /partner/flex/properties)',
  })
  @IsOptional()
  @IsUUID()
  propertyId?: string;

  @ApiPropertyOptional({
    default: true,
    description:
      'Con `false` también devuelve las propiedades no disponibles, con el motivo y la próxima fecha de ingreso posible.',
  })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  onlyAvailable?: boolean;
}

export class PartnerFlexCalendarQueryDto {
  @ApiPropertyOptional({
    example: '2027-01-01',
    description:
      'Inicio del rango (YYYY-MM-DD). Default: hoy. Fechas pasadas se toman como hoy.',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  @Matches(DATE_ONLY)
  from?: string;

  @ApiPropertyOptional({
    example: '2027-12-31',
    description:
      'Fin del rango, exclusivo (YYYY-MM-DD). Default: 12 meses después de `from`. Máximo 24 meses.',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  @Matches(DATE_ONLY)
  to?: string;
}
