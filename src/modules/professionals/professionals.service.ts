import { Injectable, NotFoundException, ConflictException, BadRequestException, Logger } from '@nestjs/common';

import { AmbassadorDocumentType, PersonType } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';

import { CommissionRatesService } from '../commissions/commission-rates.service';

import { MediaService } from '../media/media.service';

import { AmbassadorAccessService } from '../../common/services/ambassador-access.service';

import { AuditService } from '../../common/services/audit.service';

import { AMBASSADOR_AUDIT_ACTIONS } from '../../common/services/ambassador-audit-actions';

import { AgencyTeamService } from './agency-team.service';

import { UpdateProfessionalDto, AdminUpdateProfessionalDto } from './dto/update-professional.dto';

import { RequestAmbassadorDto } from './dto/request-ambassador.dto';

import { AgencyTeamMemberDto } from './dto/agency-team-member.dto';
import { SendAmbassadorEmailDto } from './dto/send-ambassador-email.dto';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  getMissingAmbassadorDocTypes,
  getRequiredAmbassadorDocTypes,
  isAmbassadorDocumentationComplete,
  getDocumentationReviewSummary,
  getAmbassadorOperationalSummary,
} from './ambassador-documents.util';



@Injectable()

export class ProfessionalsService {
  private readonly logger = new Logger(ProfessionalsService.name);

  constructor(

    private prisma: PrismaService,

    private commissionRates: CommissionRatesService,

    private mediaService: MediaService,

    private ambassadorAccess: AmbassadorAccessService,

    private agencyTeamService: AgencyTeamService,

    private audit: AuditService,

    private emailService: EmailService,
    private notifications: NotificationsService,

  ) {}

  private normalizeTeamMembers(
    members: AgencyTeamMemberDto[],
    ownerEmail: string,
  ): AgencyTeamMemberDto[] {
    const owner = ownerEmail.trim().toLowerCase();
    const seen = new Set<string>();
    const normalized: AgencyTeamMemberDto[] = [];

    for (const member of members) {
      const email = member.email.trim().toLowerCase();
      if (email === owner) {
        throw new BadRequestException('No podés incluir tu propio email como miembro del equipo');
      }
      if (seen.has(email)) {
        throw new BadRequestException(`El email ${email} está repetido en el equipo`);
      }
      seen.add(email);
      normalized.push({
        ...member,
        email,
        firstName: member.firstName.trim(),
        lastName: member.lastName.trim() || '—',
      });
    }

    return normalized;
  }

  private async assertTeamEmailsAvailable(
    members: AgencyTeamMemberDto[],
    agencyProfileId: string,
  ): Promise<void> {
    for (const member of members) {
      const existingUser = await this.prisma.user.findFirst({
        where: { email: member.email, deletedAt: null },
      });
      if (existingUser) {
        throw new ConflictException(`El email ${member.email} ya tiene una cuenta en Weflex`);
      }

      const onOtherAgency = await this.prisma.agencyTeamMember.findFirst({
        where: {
          email: { equals: member.email, mode: 'insensitive' },
          agencyProfileId: { not: agencyProfileId },
          isActive: true,
        },
      });
      if (onOtherAgency) {
        throw new ConflictException(`El email ${member.email} ya pertenece a otra agencia`);
      }
    }
  }



  async findAll(page = 1, limit = 20) {

    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([

      this.prisma.professionalProfile.findMany({

        // Los usuarios eliminados no aparecen en el listado.
        where: { user: { deletedAt: null } },

        skip,

        take: limit,

        include: {
          user: {
            select: {
              email: true,
              isActive: true,
              userRoles: { select: { role: { select: { name: true } } } },
            },
          },
          ambassadorDocuments: { select: { documentType: true } },
          _count: { select: { agencyTeamMembers: true } },
        },

        orderBy: { createdAt: 'desc' },

      }),

      this.prisma.professionalProfile.count({ where: { user: { deletedAt: null } } }),

    ]);

    return {
      items: items.map((p) => {
        const mapped = this.mapProfile(p);
        const docTypes = p.ambassadorDocuments.map((d) => d.documentType);
        const hasAmbassadorRole = p.user.userRoles.some((ur) => ur.role.name === 'AMBASSADOR');
        const operational = getAmbassadorOperationalSummary({
          status: p.status,
          isVerified: p.isVerified,
          ambassadorRequestedAt: p.ambassadorRequestedAt,
          personType: p.personType,
          documentationApprovedAt: p.documentationApprovedAt,
          docTypes,
          hasAmbassadorRole,
          agencyTeamMembersCount: p._count.agencyTeamMembers,
        });

        const { ambassadorDocuments: _docs, _count: _countMeta, user, ...rest } = mapped as typeof mapped & {
          ambassadorDocuments?: unknown;
          _count?: unknown;
          user: typeof p.user;
        };

        return {
          ...rest,
          user: {
            email: user.email,
            isActive: user.isActive,
            hasAmbassadorRole,
          },
          adminSummary: operational,
        };
      }),
      total,
      page,
      limit,
    };

  }



  private mapProfile<T extends { defaultCommissionRate?: { toString(): string } | null }>(profile: T) {

    return {

      ...profile,

      defaultCommissionRate:

        profile.defaultCommissionRate != null

          ? profile.defaultCommissionRate.toString()

          : null,

    };

  }



  async getProfileIdByUserId(userId: string): Promise<string> {

    const profile = await this.prisma.professionalProfile.findUnique({ where: { userId }, select: { id: true } });

    if (!profile) throw new NotFoundException('Professional profile not found');

    return profile.id;

  }



  async findByUserId(userId: string) {

    const profile = await this.prisma.professionalProfile.findUnique({

      where: { userId },

      include: {
        user: { select: { email: true } },
        companyMemberships: { include: { companyProfile: true } },
        ambassadorDocuments: { select: { documentType: true, createdAt: true } },
      },

    });

    if (!profile) throw new NotFoundException('Professional profile not found');

    const docTypes = profile.ambassadorDocuments.map((d) => d.documentType);
    let documentationStatus: 'INCOMPLETE' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
    if (!isAmbassadorDocumentationComplete(profile.personType, docTypes)) {
      documentationStatus = 'INCOMPLETE';
    } else if (profile.documentationApprovedAt) {
      documentationStatus = 'APPROVED';
    } else if (await this.getPendingDocumentationRejection(profile.id, profile.personType)) {
      documentationStatus = 'REJECTED';
    } else {
      documentationStatus = 'PENDING_REVIEW';
    }

    return { ...profile, documentationStatus };

  }

  /**
   * Si la última revisión de la documentación fue un rechazo y el embajador
   * todavía no volvió a subir todos los documentos requeridos, devuelve qué
   * subió desde entonces. Si no hay un rechazo pendiente de corregir, null.
   */
  private async getPendingDocumentationRejection(
    profileId: string,
    personType: PersonType | null,
  ): Promise<{ requiredTypes: AmbassadorDocumentType[]; reuploadedTypes: AmbassadorDocumentType[] } | null> {
    const lastReview = await this.prisma.activityLog.findFirst({
      where: {
        entityType: 'ProfessionalProfile',
        entityId: profileId,
        action: {
          in: [
            AMBASSADOR_AUDIT_ACTIONS.DOCUMENTATION_APPROVED,
            AMBASSADOR_AUDIT_ACTIONS.DOCUMENTATION_REJECTED,
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
      select: { action: true, createdAt: true },
    });
    if (lastReview?.action !== AMBASSADOR_AUDIT_ACTIONS.DOCUMENTATION_REJECTED) return null;

    const uploads = await this.prisma.activityLog.findMany({
      where: {
        entityType: 'ProfessionalProfile',
        entityId: profileId,
        action: AMBASSADOR_AUDIT_ACTIONS.DOCUMENT_UPLOAD_CONFIRMED,
        createdAt: { gt: lastReview.createdAt },
      },
      select: { metadata: true },
    });
    const reuploadedTypes = uploads
      .map((u) => (u.metadata as { documentType?: AmbassadorDocumentType } | null)?.documentType)
      .filter((t): t is AmbassadorDocumentType => !!t);

    const requiredTypes = getRequiredAmbassadorDocTypes(personType);
    if (requiredTypes.every((t) => reuploadedTypes.includes(t))) return null;
    return { requiredTypes, reuploadedTypes };
  }



  /**
   * Confirma UN documento de embajador apenas el usuario lo sube, en vez de
   * esperar al envío final de toda la solicitud. Así, si falla la subida de
   * otro documento más adelante, este ya queda guardado y no hay que
   * repetirlo. Cada intento (éxito o fallo) queda en el audit log.
   */
  async confirmAmbassadorDocument(
    userId: string,
    documentType: AmbassadorDocumentType,
    mediaFileId: string,
  ) {
    const profile = await this.prisma.professionalProfile.findUnique({ where: { userId } });
    if (!profile) throw new NotFoundException('Professional profile not found');

    if (profile.status === 'ACTIVE') {
      const attachedDocs = await this.prisma.ambassadorDocument.findMany({
        where: { professionalProfileId: profile.id },
        select: { documentType: true },
      });
      // Con la documentación completa solo se puede volver a subir si todavía
      // no fue aprobada (p. ej. para corregirla después de un rechazo).
      if (
        profile.documentationApprovedAt
        && isAmbassadorDocumentationComplete(profile.personType, attachedDocs.map((d) => d.documentType))
      ) {
        throw new ConflictException('Already an active ambassador');
      }
    }

    const docsBefore = await this.prisma.ambassadorDocument.findMany({
      where: { professionalProfileId: profile.id },
      select: { documentType: true },
    });
    const wasComplete = isAmbassadorDocumentationComplete(
      profile.personType,
      docsBefore.map((d) => d.documentType),
    );
    const rejection = await this.getPendingDocumentationRejection(profile.id, profile.personType);

    try {
      await this.mediaService.attachAmbassadorDocuments(profile.id, userId, [
        { mediaFileId, documentType },
      ]);
    } catch (err) {
      await this.audit.log({
        actorId: userId,
        entityType: 'ProfessionalProfile',
        entityId: profile.id,
        action: AMBASSADOR_AUDIT_ACTIONS.DOCUMENT_UPLOAD_FAILED,
        metadata: {
          documentType,
          mediaFileId,
          error: err instanceof Error ? err.message : String(err),
        },
      });
      throw err;
    }

    await this.audit.log({
      actorId: userId,
      entityType: 'ProfessionalProfile',
      entityId: profile.id,
      action: AMBASSADOR_AUDIT_ACTIONS.DOCUMENT_UPLOAD_CONFIRMED,
      metadata: { documentType, mediaFileId },
    });

    await this.prisma.professionalProfile.update({
      where: { id: profile.id },
      data: { documentationApprovedAt: null, documentationApprovedById: null },
    });

    // Se avisa a los admin cuando la documentación queda lista para verificar:
    // al completarla por primera vez, o cuando termina de volver a subirla
    // después de un rechazo.
    if (profile.ambassadorRequestedAt) {
      let readyForReview = false;
      if (rejection) {
        const reuploaded = new Set([...rejection.reuploadedTypes, documentType]);
        readyForReview = rejection.requiredTypes.every((t) => reuploaded.has(t));
      } else if (!wasComplete) {
        const docsAfter = await this.prisma.ambassadorDocument.findMany({
          where: { professionalProfileId: profile.id },
          select: { documentType: true },
        });
        readyForReview = isAmbassadorDocumentationComplete(
          profile.personType,
          docsAfter.map((d) => d.documentType),
        );
      }
      if (readyForReview) {
        await this.safeNotify(() => this.notifications.notifyAmbassadorRequest(profile.id));
      }
    }

    return { confirmed: true, documentType };
  }



  async findOne(id: string) {

    const profile = await this.prisma.professionalProfile.findUnique({

      where: { id },

      include: {

        user: { select: { email: true, isActive: true } },

        ambassadorDocuments: { include: { mediaFile: true } },

        agencyTeamMembers: true,

        companyMemberships: { include: { companyProfile: true } },

      },

    });

    if (!profile) throw new NotFoundException('Professional profile not found');

    const mapped = this.mapProfile(profile);
    const docTypes = profile.ambassadorDocuments.map((d) => d.documentType);
    const review = getDocumentationReviewSummary(
      profile.personType,
      docTypes,
      profile.documentationApprovedAt,
    );

    return {
      ...mapped,
      documentationReview: {
        ...review,
        approvedAt: profile.documentationApprovedAt?.toISOString() ?? null,
      },
    };
  }



  async update(userId: string, dto: UpdateProfessionalDto) {

    const profile = await this.prisma.professionalProfile.findUnique({ where: { userId } });

    if (!profile) throw new NotFoundException('Professional profile not found');

    return this.prisma.professionalProfile.update({ where: { userId }, data: dto });

  }



  async adminUpdate(id: string, dto: AdminUpdateProfessionalDto) {

    await this.findOne(id);

    const updated = await this.prisma.professionalProfile.update({ where: { id }, data: dto });



    if (dto.defaultCommissionRate != null) {

      await this.commissionRates.recalculateForAmbassador(id);

    }



    return updated;

  }



  async requestAmbassador(userId: string, dto: RequestAmbassadorDto) {

    const profile = await this.prisma.professionalProfile.findUnique({

      where: { userId },

      include: {
        user: { select: { email: true } },
        companyMemberships: { include: { companyProfile: true } },
      },

    });

    if (!profile) throw new NotFoundException('Professional profile not found');



    if (profile.status === 'ACTIVE') {

      throw new ConflictException('Already an active ambassador');

    }

    if (profile.status === 'PENDING' && profile.ambassadorRequestedAt) {

      throw new ConflictException('Ambassador request already submitted');

    }

    const canResubmit = profile.status === 'REJECTED' || profile.status === 'SUSPENDED';
    if (!canResubmit && profile.ambassadorRequestedAt) {
      throw new ConflictException('Ambassador request already submitted');
    }



    const contactEmail = dto.email ?? profile.user.email;

    const isCompany = dto.personType === 'COMPANY';

    const teamMembers = isCompany && dto.teamMembers?.length
      ? this.normalizeTeamMembers(dto.teamMembers, contactEmail)
      : undefined;

    if (isCompany && teamMembers?.length) {
      await this.assertTeamEmailsAvailable(teamMembers, profile.id);
    }

    // Documentos que el cliente pueda seguir mandando en este mismo request
    // (compatibilidad con versiones viejas del wizard). Lo normal hoy es que
    // ya hayan sido confirmados antes, uno por uno, vía
    // POST /professionals/me/ambassador-documents/:documentType/confirm.
    const providedDocs = isCompany
      ? [
          dto.cuitCertificateMediaFileId
            ? { mediaFileId: dto.cuitCertificateMediaFileId, documentType: AmbassadorDocumentType.CUIT_CERTIFICATE }
            : null,
          dto.foundingDocMediaFileId
            ? { mediaFileId: dto.foundingDocMediaFileId, documentType: AmbassadorDocumentType.FOUNDING_DOCUMENT }
            : null,
        ]
      : [
          dto.dniFrontMediaFileId
            ? { mediaFileId: dto.dniFrontMediaFileId, documentType: AmbassadorDocumentType.DNI_FRONT }
            : null,
          dto.dniBackMediaFileId
            ? { mediaFileId: dto.dniBackMediaFileId, documentType: AmbassadorDocumentType.DNI_BACK }
            : null,
          dto.selfieMediaFileId
            ? { mediaFileId: dto.selfieMediaFileId, documentType: AmbassadorDocumentType.SELFIE }
            : null,
        ];

    for (const doc of providedDocs) {
      if (!doc) continue;
      try {
        await this.mediaService.attachAmbassadorDocuments(profile.id, userId, [doc]);
      } catch (err) {
        await this.audit.log({
          actorId: userId,
          entityType: 'ProfessionalProfile',
          entityId: profile.id,
          action: AMBASSADOR_AUDIT_ACTIONS.DOCUMENT_UPLOAD_FAILED,
          metadata: {
            documentType: doc.documentType,
            mediaFileId: doc.mediaFileId,
            error: err instanceof Error ? err.message : String(err),
          },
        });
        // No aborta acá: seguimos intentando el resto y recién al final
        // reportamos, con precisión, qué documentos faltan de verdad.
      }
    }

    const attachedDocs = await this.prisma.ambassadorDocument.findMany({
      where: { professionalProfileId: profile.id },
      select: { documentType: true },
    });
    const missingDocTypes = getMissingAmbassadorDocTypes(
      isCompany ? 'COMPANY' : 'INDIVIDUAL',
      attachedDocs.map((d) => d.documentType),
    );

    const profileData = isCompany

      ? {

          personType: dto.personType,

          phone: dto.phone,

          contactEmail,

          dni: dto.cuit,

          legalName: dto.legalName,

          tradeName: dto.tradeName || null,

          fiscalAddress: dto.fiscalAddress,

          realAddress: dto.realAddress,

          firstName: dto.legalName!.slice(0, 100),

          lastName: (dto.tradeName || '—').slice(0, 100),

          city: null,

          province: null,

          ambassadorRequestedAt: new Date(),

          status: 'ACTIVE' as const,

          isVerified: true,

          verifiedAt: new Date(),

        }

      : {

          personType: dto.personType,

          phone: dto.phone,

          contactEmail,

          firstName: dto.firstName!,

          lastName: dto.lastName!,

          dni: dto.dni,

          city: dto.city,

          province: dto.province,

          legalName: null,

          tradeName: null,

          fiscalAddress: null,

          realAddress: null,

          ambassadorRequestedAt: new Date(),

          status: 'ACTIVE' as const,

          isVerified: true,

          verifiedAt: new Date(),

        };

    const claim = await this.prisma.professionalProfile.updateMany({

      where: {
        userId,
        status: { not: 'ACTIVE' },
        OR: [
          { ambassadorRequestedAt: null },
          { status: { in: ['REJECTED', 'SUSPENDED'] } },
        ],
      },

      data: profileData,

    });

    if (claim.count !== 1) {
      throw new ConflictException('Ambassador request already submitted');
    }

    const result = await this.prisma.$transaction(async (tx) => {

      const updatedProfile = await tx.professionalProfile.findUniqueOrThrow({ where: { userId } });

      if (isCompany) {

        let companyId = profile.companyMemberships.find((m) => m.role === 'OWNER')?.companyProfileId ?? null;

        const existingByTaxId = dto.cuit
          ? await tx.companyProfile.findUnique({ where: { taxId: dto.cuit } })
          : null;

        if (existingByTaxId) {
          companyId = existingByTaxId.id;
          await tx.companyProfile.update({
            where: { id: existingByTaxId.id },
            data: {
              name: dto.legalName!,
              address: dto.fiscalAddress,
              phone: dto.phone,
              email: contactEmail,
            },
          });
        } else {
          const company = await tx.companyProfile.create({

            data: {

              name: dto.legalName!,

              taxId: dto.cuit,

              address: dto.fiscalAddress,

              phone: dto.phone,

              email: contactEmail,

            },

          });
          companyId = company.id;
        }

        await tx.userCompanyMembership.upsert({
          where: {
            professionalProfileId_companyProfileId: {
              professionalProfileId: profile.id,
              companyProfileId: companyId!,
            },
          },
          create: {
            professionalProfileId: profile.id,
            companyProfileId: companyId!,
            role: 'OWNER',
          },
          update: { role: 'OWNER' },
        });

        if (teamMembers?.length) {
          await tx.agencyTeamMember.deleteMany({ where: { agencyProfileId: profile.id } });

          await tx.agencyTeamMember.createMany({

            data: teamMembers.map((member) => ({

              agencyProfileId: profile.id,

              companyProfileId: companyId,

              firstName: member.firstName,

              lastName: member.lastName,

              dni: member.dni,

              phone: member.phone,

              email: member.email,

              roleInCompany: member.roleInCompany,

            })),

          });
        }

      }

      return updatedProfile;

    });

    await this.grantAmbassadorAccess(profile.id, userId, dto.personType);

    await this.audit.log({
      actorId: userId,
      entityType: 'ProfessionalProfile',
      entityId: profile.id,
      action: AMBASSADOR_AUDIT_ACTIONS.REQUEST_SUBMITTED,
      metadata: {
        personType: dto.personType,
        autoActivated: true,
        documentationComplete: missingDocTypes.length === 0,
        missingDocTypes: missingDocTypes.length > 0 ? missingDocTypes : undefined,
      },
    });

    // El envío nunca rompe el alta: EmailService.send ya captura y loguea los errores.
    await this.emailService.sendAmbassadorRequestReceivedEmail(
      profile.user.email,
      dto.firstName?.trim() || profile.firstName?.trim() || 'embajador',
      missingDocTypes.length === 0,
    );
    // El alta es automática; lo que revisa un admin es la documentación. Se
    // les avisa cuando está completa: acá si ya vino cargada, o al confirmar
    // el último documento (confirmAmbassadorDocument).
    if (missingDocTypes.length === 0) {
      await this.safeNotify(() => this.notifications.notifyAmbassadorRequest(profile.id));
    }

    return result;

  }



  /** Las notificaciones nunca rompen la operación que las dispara. */
  private async safeNotify(send: () => Promise<unknown>): Promise<void> {
    try {
      await send();
    } catch (err) {
      this.logger.error('No se pudo enviar la notificación de embajador', err instanceof Error ? err.stack : String(err));
    }
  }

  private async grantAmbassadorAccess(
    profileId: string,
    ownerUserId: string,
    personType: RequestAmbassadorDto['personType'],
  ): Promise<void> {
    const ambassadorRole = await this.prisma.role.findUniqueOrThrow({ where: { name: 'AMBASSADOR' } });

    await this.prisma.userRole.upsert({
      where: { userId_roleId: { userId: ownerUserId, roleId: ambassadorRole.id } },
      create: { userId: ownerUserId, roleId: ambassadorRole.id },
      update: {},
    });

    await this.ambassadorAccess.grantAmbassadorRolesForLinkedTeamMembers(profileId);

    if (personType === 'COMPANY') {
      await this.agencyTeamService.inviteAllPendingMembers(profileId);
    }
  }



  async verify(id: string, actorId?: string) {

    const profile = await this.findOne(id);

    if (profile.status !== 'PENDING' || !profile.ambassadorRequestedAt) {
      throw new BadRequestException('Solo se pueden aprobar solicitudes pendientes');
    }

    await this.prisma.professionalProfile.update({
      where: { id },
      data: { isVerified: true, verifiedAt: new Date(), status: 'ACTIVE' },
    });

    await this.grantAmbassadorAccess(id, profile.userId, profile.personType ?? 'INDIVIDUAL');

    await this.audit.log({
      actorId: actorId ?? null,
      entityType: 'ProfessionalProfile',
      entityId: id,
      action: AMBASSADOR_AUDIT_ACTIONS.REQUEST_APPROVED,
      metadata: {},
    });

    await this.safeNotify(() => this.notifications.notifyAmbassadorReview(id, 'APPROVED'));

    return { message: 'Ambassador approved' };

  }

  async approveDocumentation(id: string, actorId: string) {
    const profile = await this.prisma.professionalProfile.findUnique({
      where: { id },
      include: { ambassadorDocuments: { select: { documentType: true } } },
    });
    if (!profile) throw new NotFoundException('Professional profile not found');

    const docTypes = profile.ambassadorDocuments.map((d) => d.documentType);
    if (!isAmbassadorDocumentationComplete(profile.personType, docTypes)) {
      throw new BadRequestException('La documentación está incompleta');
    }

    await this.prisma.professionalProfile.update({
      where: { id },
      data: {
        documentationApprovedAt: new Date(),
        documentationApprovedById: actorId,
      },
    });

    await this.audit.log({
      actorId,
      entityType: 'ProfessionalProfile',
      entityId: id,
      action: AMBASSADOR_AUDIT_ACTIONS.DOCUMENTATION_APPROVED,
      metadata: {},
    });

    await this.safeNotify(() => this.notifications.notifyAmbassadorReview(id, 'DOCS_APPROVED'));

    return { message: 'Documentation approved' };
  }

  async rejectDocumentation(id: string, actorId: string, notes?: string) {
    const profile = await this.findOne(id);

    await this.prisma.professionalProfile.update({
      where: { id },
      data: {
        documentationApprovedAt: null,
        documentationApprovedById: null,
      },
    });

    await this.audit.log({
      actorId,
      entityType: 'ProfessionalProfile',
      entityId: id,
      action: AMBASSADOR_AUDIT_ACTIONS.DOCUMENTATION_REJECTED,
      metadata: { notes: notes ?? null },
    });

    await this.safeNotify(() => this.notifications.notifyAmbassadorReview(id, 'DOCS_REJECTED', notes));

    return { message: 'Documentation review rejected', profile };
  }



  async reject(id: string, actorId?: string) {

    const profile = await this.findOne(id);

    if (profile.status !== 'PENDING') {
      throw new BadRequestException('Solo se pueden rechazar solicitudes pendientes');
    }

    await this.ambassadorAccess.revokeAgencyAccess(id, profile.userId);

    await this.prisma.$transaction(async (tx) => {
      await tx.agencyTeamMember.deleteMany({ where: { agencyProfileId: id } });
      await tx.userCompanyMembership.deleteMany({ where: { professionalProfileId: id } });

      const ownerMembership = profile.companyMemberships?.find((m) => m.role === 'OWNER');
      if (ownerMembership?.companyProfileId) {
        const otherMembers = await tx.userCompanyMembership.count({
          where: {
            companyProfileId: ownerMembership.companyProfileId,
            professionalProfileId: { not: id },
          },
        });
        if (otherMembers === 0) {
          await tx.companyProfile.delete({ where: { id: ownerMembership.companyProfileId } });
        }
      }

      await tx.professionalProfile.update({
        where: { id },
        data: { status: 'REJECTED', ambassadorRequestedAt: null, isVerified: false, verifiedAt: null },
      });
    });

    await this.audit.log({
      actorId: actorId ?? null,
      entityType: 'ProfessionalProfile',
      entityId: id,
      action: AMBASSADOR_AUDIT_ACTIONS.REQUEST_REJECTED,
      metadata: {},
    });

    await this.safeNotify(() => this.notifications.notifyAmbassadorReview(id, 'REJECTED'));

    return { message: 'Ambassador rejected' };

  }



  async suspend(id: string, actorId?: string) {

    const profile = await this.findOne(id);

    if (profile.status !== 'ACTIVE') {
      throw new BadRequestException('Solo se pueden suspender embajadores activos');
    }

    await this.ambassadorAccess.revokeAgencyAccess(id, profile.userId);

    const suspended = await this.prisma.professionalProfile.update({
      where: { id },
      data: { status: 'SUSPENDED', ambassadorRequestedAt: null, isVerified: false },
    });

    await this.audit.log({
      actorId: actorId ?? null,
      entityType: 'ProfessionalProfile',
      entityId: id,
      action: AMBASSADOR_AUDIT_ACTIONS.REQUEST_SUSPENDED,
      metadata: {},
    });

    await this.safeNotify(() => this.notifications.notifyAmbassadorReview(id, 'SUSPENDED'));

    return suspended;

  }

  async sendEmailToAmbassador(id: string, actorId: string, dto: SendAmbassadorEmailDto) {
    const profile = await this.prisma.professionalProfile.findUnique({
      where: { id },
      include: { user: { select: { email: true } } },
    });
    if (!profile) throw new NotFoundException('Professional profile not found');

    const recipientName = `${profile.firstName} ${profile.lastName}`.trim() || profile.user.email;
    const sent = await this.emailService.sendAdminDirectEmail(
      profile.user.email,
      recipientName,
      dto.subject,
      dto.message,
    );
    if (!sent) {
      throw new BadRequestException('No se pudo enviar el email. Verificá la configuración de Resend.');
    }

    await this.audit.log({
      actorId,
      entityType: 'ProfessionalProfile',
      entityId: id,
      action: AMBASSADOR_AUDIT_ACTIONS.ADMIN_EMAIL_SENT,
      metadata: {
        to: profile.user.email,
        subject: dto.subject,
      },
    });

    return { sent: true, to: profile.user.email };
  }

  /**
   * Reconstruye, para el admin, qué pasó con una solicitud de embajador:
   * la línea de tiempo de audit logs (subidas, fallos, aprobación, etc.) +
   * los archivos que el usuario llegó a subir a storage pero que nunca se
   * confirmaron como documento (pista de un envío fallido a mitad de camino).
   */
  async getActivity(id: string) {
    const profile = await this.prisma.professionalProfile.findUnique({
      where: { id },
      select: { id: true, userId: true },
    });
    if (!profile) throw new NotFoundException('Professional profile not found');

    const [events, orphanFiles] = await Promise.all([
      this.audit.findForEntity('ProfessionalProfile', id),
      this.mediaService.findOrphanAmbassadorUploads(profile.id, profile.userId),
    ]);

    return {
      events: events.map((e) => ({
        id: e.id,
        action: e.action,
        metadata: e.metadata,
        createdAt: e.createdAt,
        actor: e.user
          ? { id: e.user.id, email: e.user.email, name: `${e.user.firstName} ${e.user.lastName}`.trim() }
          : null,
      })),
      orphanFiles,
    };
  }

}

