import { NotFoundException } from '@nestjs/common';
import { PartnerApiService } from './partner-api.service';

const gw = (cloudbedsId: string, name = `P${cloudbedsId}`) => ({
  cloudbedsId,
  name,
  currency: 'ARS',
});

function setup({
  enabled = true,
  known = ['1'],
}: { enabled?: boolean; known?: string[] } = {}) {
  const prisma = {
    property: {
      findMany: jest.fn((args: { select: { id?: boolean } }) =>
        Promise.resolve(
          args.select.id
            ? []
            : known.map((id) => ({ cloudbedsWidgetPropertyId: id })),
        ),
      ),
      findFirst: jest.fn().mockResolvedValue(null),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const gateway = {
    enabled,
    activeProperties: jest.fn().mockResolvedValue([gw('1'), gw('2', 'Nueva')]),
  };
  const service = new PartnerApiService(
    prisma as never,
    {} as never,
    gateway as never,
  );
  const listWhere = () =>
    (
      prisma.property.findMany.mock.calls.at(-1) as unknown as [
        { where: unknown },
      ]
    )[0].where;
  return { service, prisma, gateway, listWhere };
}

const FROM_GATEWAY = {
  deletedAt: null,
  cloudbedsWidgetPropertyId: { in: ['1', '2'] },
};
const PUBLISHED = {
  status: 'ACTIVE',
  deletedAt: null,
  cloudbedsWidgetPropertyId: { not: null },
};

describe('PartnerApiService · propiedades', () => {
  it('lista las del gateway y da de alta, ocultas, las que Weflex no tiene', async () => {
    const { service, prisma, listWhere } = setup();
    await service.listProperties();
    expect(prisma.property.createMany).toHaveBeenCalledWith({
      data: [
        {
          name: 'Nueva',
          type: 'OTHER',
          status: 'HIDDEN',
          cloudbedsWidgetPropertyId: '2',
          defaultCurrency: 'ARS',
        },
      ],
      skipDuplicates: true,
    });
    expect(listWhere()).toEqual(FROM_GATEWAY);
  });

  it('no escribe nada si Weflex ya las tiene todas', async () => {
    const { service, prisma } = setup({ known: ['1', '2'] });
    await service.listProperties();
    expect(prisma.property.createMany).not.toHaveBeenCalled();
  });

  it('sin listado del gateway usa las publicadas en Weflex', async () => {
    const down = setup();
    down.gateway.activeProperties.mockRejectedValue(new Error('down'));
    await down.service.listProperties();
    expect(down.listWhere()).toEqual(PUBLISHED);

    const off = setup({ enabled: false });
    await off.service.listProperties();
    expect(off.listWhere()).toEqual(PUBLISHED);
    expect(off.gateway.activeProperties).not.toHaveBeenCalled();
  });

  it('la disponibilidad solo admite propiedades que siguen en el gateway', async () => {
    const { service, prisma } = setup();
    await expect(
      service.availability(
        { propertyId: 'p9', checkin: '2026-12-26', checkout: '2026-12-28' },
        {},
        {},
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.property.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'p9', ...FROM_GATEWAY } }),
    );
  });
});
