import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CloudbedsService } from '../cloudbeds/cloudbeds.service';
import type { ExternalRequestLogContext } from '../cloudbeds/external-request.types';
import type { PartnerAvailabilityQueryDto } from './dto/partner-availability-query.dto';
import { CloudbedsGatewayClient } from './gateway/cloudbeds-gateway.client';
import type { ApiUsageMeta } from './partner-api.types';

/** Solo si no hay listado del gateway (sin configurar, o caído y sin uno previo). */
const PUBLISHED_PROPERTY = {
  status: 'ACTIVE',
  deletedAt: null,
  cloudbedsWidgetPropertyId: { not: null },
} as const;

/**
 * Contrato público y estable de la Partner API. Deliberadamente no expone
 * IDs de Cloudbeds, comparación con OTAs ni respuestas crudas: si cambia la
 * integración interna, esta forma tiene que seguir igual.
 */
@Injectable()
export class PartnerApiService {
  private readonly logger = new Logger(PartnerApiService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudbeds: CloudbedsService,
    private readonly gateway: CloudbedsGatewayClient,
  ) {}

  /**
   * Las propiedades de los partners son las activas del gateway de Cloudbeds,
   * estén o no publicadas en Weflex: se suman y salen solas. De Weflex salen
   * el `id` y la ficha (fotos, ubicación, descripción).
   */
  async listProperties() {
    const fromGateway = await this.gatewayProperties();
    if (fromGateway) await this.registerMissing(fromGateway);
    const properties = await this.prisma.property.findMany({
      where: this.partnerWhere(fromGateway),
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        description: true,
        type: true,
        defaultCurrency: true,
        address: {
          select: {
            neighborhood: true,
            city: true,
            state: true,
            country: true,
            latitude: true,
            longitude: true,
          },
        },
        propertyImages: {
          orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }],
          take: 5,
          select: { mediaFile: { select: { url: true } } },
        },
      },
    });

    return properties.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      type: p.type,
      currency: p.defaultCurrency,
      location: p.address
        ? {
            neighborhood: p.address.neighborhood,
            city: p.address.city,
            state: p.address.state,
            country: p.address.country,
            latitude:
              p.address.latitude != null ? Number(p.address.latitude) : null,
            longitude:
              p.address.longitude != null ? Number(p.address.longitude) : null,
          }
        : null,
      images: p.propertyImages.map((i) => i.mediaFile.url),
    }));
  }

  /** null si no hay listado del gateway. */
  private async gatewayProperties() {
    if (!this.gateway.enabled) return null;
    try {
      return await this.gateway.activeProperties();
    } catch (err) {
      this.logger.warn(
        `Sin listado del gateway; se usan las propiedades publicadas en Weflex: ${err}`,
      );
      return null;
    }
  }

  private partnerWhere(
    fromGateway: { cloudbedsId: string }[] | null,
  ): Prisma.PropertyWhereInput {
    return fromGateway
      ? {
          deletedAt: null,
          cloudbedsWidgetPropertyId: {
            in: fromGateway.map((p) => p.cloudbedsId),
          },
        }
      : PUBLISHED_PROPERTY;
  }

  /**
   * Da de alta las propiedades del gateway que Weflex no tiene. Quedan
   * `HIDDEN`: no se ven en el sitio, pero tienen un `id` estable para
   * consultar disponibilidad y reservar.
   */
  private async registerMissing(
    fromGateway: { cloudbedsId: string; name: string; currency: string }[],
  ) {
    const known = await this.prisma.property.findMany({
      where: {
        cloudbedsWidgetPropertyId: { in: fromGateway.map((p) => p.cloudbedsId) },
      },
      select: { cloudbedsWidgetPropertyId: true },
    });
    const ids = new Set(known.map((p) => p.cloudbedsWidgetPropertyId));
    const missing = fromGateway.filter((p) => !ids.has(p.cloudbedsId));
    if (missing.length === 0) return;
    await this.prisma.property.createMany({
      data: missing.map((p) => ({
        name: p.name,
        type: 'OTHER' as const,
        status: 'HIDDEN' as const,
        cloudbedsWidgetPropertyId: p.cloudbedsId,
        defaultCurrency: p.currency,
      })),
      skipDuplicates: true, // otro request puede haberlas creado recién
    });
    this.logger.log(
      `Propiedades del gateway dadas de alta (ocultas): ${missing.map((p) => p.name).join(', ')}`,
    );
  }

  async availability(
    dto: PartnerAvailabilityQueryDto,
    logContext: ExternalRequestLogContext,
    usage: ApiUsageMeta,
  ) {
    usage.propertyId = dto.propertyId;
    usage.checkin = dto.checkin;
    usage.checkout = dto.checkout;

    const property = await this.prisma.property.findFirst({
      where: {
        id: dto.propertyId,
        ...this.partnerWhere(await this.gatewayProperties()),
      },
      select: { id: true, cloudbedsWidgetPropertyId: true },
    });
    if (!property?.cloudbedsWidgetPropertyId) {
      throw new NotFoundException('Propiedad no encontrada');
    }

    const result = await this.cloudbeds.searchAvailability(
      {
        propertyId: property.cloudbedsWidgetPropertyId,
        checkin: dto.checkin,
        checkout: dto.checkout,
        adults: dto.adults,
        children: dto.children,
        currencyCode: dto.currency,
        lang: dto.lang,
      },
      logContext,
      // Los partners no vuelven a consultar: el precio final tiene que venir ya.
      { waitForQuotes: true },
    );

    const meta = result.meta ?? {};
    usage.cacheHit = meta.fromCache === true || meta.fromSnapshot === true;
    usage.totalAvailable = result.totalAvailable;

    const nights = Math.round(
      (Date.parse(dto.checkout) - Date.parse(dto.checkin)) / 86_400_000,
    );

    return {
      propertyId: result.propertyId,
      propertyName: result.propertyName,
      checkin: result.checkin,
      checkout: result.checkout,
      nights,
      currency: result.currencyCode,
      available: result.totalAvailable > 0,
      totalAvailable: result.totalAvailable,
      /** true si los datos pueden estar desactualizados (Cloudbeds no respondió). */
      stale: meta.stale === true,
      rooms: result.rooms.map((r) => ({
        roomTypeId: r.roomTypeId,
        rateId: r.rateId,
        name: r.name,
        maxGuests: r.maxGuests,
        maxAdults: r.maxAdults,
        maxChildren: r.maxChildren,
        remaining: r.remaining,
        /**
         * Total de la estadía para una unidad: precio final (subtotal +
         * impuestos y tasas cobrados aparte, según el carrito de Cloudbeds)
         * cuando `priceStatus = FINAL`; si no, el subtotal.
         */
        totalAmount: r.priceStatus === 'FINAL' && r.finalAmount != null ? r.finalAmount : r.totalAmount,
        /** Plan tarifario («oferta»): No Reembolsable, con desayuno, Tarifa estándar… */
        ratePlan: {
          name: r.ratePlan.name,
          isPackage: r.ratePlan.isPackage,
          descriptionHtml: r.ratePlan.descriptionHtml,
          termsHtml: r.ratePlan.termsHtml,
          /** Subtotal sin el descuento/suplemento del plan, si difiere. */
          baseSubtotal: r.ratePlan.baseTotalAmount,
        },
        priceStatus: r.priceStatus,
        /** Suma de las tarifas por noche, sin impuestos ni tasas. */
        subtotal: r.totalAmount,
        taxesAndFeesAmount: r.taxesAndFeesAmount,
        taxesAndFees: r.taxesAndFees,
        minNightlyRate: r.minNightlyRate,
        maxNightlyRate: r.maxNightlyRate,
        nightlyRates: r.detailedRates.map((d) => ({
          date: d.date,
          rate: d.rate,
        })),
        photos: r.photos,
        features: r.features,
      })),
    };
  }
}
