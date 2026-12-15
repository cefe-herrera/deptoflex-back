import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PartnerFlexSearchQueryDto } from './partner-flex.dto';

/** Mismas opciones que el ValidationPipe global (main.ts). */
async function parse(query: Record<string, string>) {
  const dto = plainToInstance(PartnerFlexSearchQueryDto, query, {
    enableImplicitConversion: true,
  });
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, errors };
}

describe('PartnerFlexSearchQueryDto', () => {
  it('convierte months y respeta onlyAvailable=false', async () => {
    const { dto, errors } = await parse({
      startDate: '2027-02-01',
      months: '3',
      onlyAvailable: 'false',
    });
    expect(errors).toEqual([]);
    expect(dto.months).toBe(3);
    expect(dto.onlyAvailable).toBe(false);
  });

  it.each([
    [{ startDate: '2027-2-1', months: '3' }],
    [{ startDate: '2027-02-01', months: '0' }],
    [{ startDate: '2027-02-01', months: '25' }],
    [{ startDate: '2027-02-01', months: '3', onlyAvailable: 'quizas' }],
    [{ startDate: '2027-02-01', months: '3', propertyId: 'x' }],
  ])('rechaza %j', async (query) => {
    const { errors } = await parse(query);
    expect(errors.length).toBeGreaterThan(0);
  });
});
