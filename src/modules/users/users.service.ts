import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TokenService } from '../auth/token.service';
import { AuditService } from '../../common/services/audit.service';
import { EmailService } from '../email/email.service';
import { UpdateUserDto } from './dto/update-user.dto';
import { AdminUpdateUserDto } from './dto/admin-update-user.dto';

const USER_ROLE_SELECT = {
  roleId: true,
  assignedAt: true,
  assignedBy: true,
  role: { select: { id: true, name: true, description: true } },
  assignedByUser: {
    select: { id: true, email: true, firstName: true, lastName: true },
  },
} as const;

const ROLE_AUDIT_ACTIONS = ['ROLE_ASSIGNED', 'ROLE_REASSIGNED', 'ROLE_REMOVED'];

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    private tokenService: TokenService,
    private auditService: AuditService,
    private emailService: EmailService,
    private configService: ConfigService,
  ) {}

  private getRegisterBaseUrl(): string {
    const configured = this.configService.get<string>('app.frontendUrl')?.replace(/\/$/, '');
    if (configured && !configured.includes('localhost')) {
      return configured;
    }
    return 'https://app.weflex.com.ar';
  }

  buildRegistrationLink(email?: string): string {
    const base = `${this.getRegisterBaseUrl()}/register`;
    const normalized = email?.trim().toLowerCase();
    if (!normalized) return base;
    return `${base}?email=${encodeURIComponent(normalized)}`;
  }

  async assertEmailAvailable(email: string): Promise<string> {
    const normalized = email.trim().toLowerCase();
    const existing = await this.prisma.user.findFirst({
      where: { email: normalized, deletedAt: null },
    });
    if (existing) {
      throw new ConflictException('El email ya está registrado');
    }
    return normalized;
  }

  async getRegistrationInvitationLink(email?: string) {
    let normalized: string | undefined;
    if (email?.trim()) {
      normalized = await this.assertEmailAvailable(email);
    }
    return { link: this.buildRegistrationLink(normalized) };
  }

  async sendRegistrationInvitation(email: string) {
    const normalized = await this.assertEmailAvailable(email);
    const link = this.buildRegistrationLink(normalized);
    const sent = await this.emailService.sendRegistrationInvitationEmail(normalized, link);
    if (!sent) {
      throw new ServiceUnavailableException('No se pudo enviar el email de invitación');
    }
    return { link, sent: true, email: normalized };
  }

  async findAll(page = 1, limit = 20, search?: string) {
    const skip = (page - 1) * limit;
    const where = {
      deletedAt: null,
      ...(search?.trim()
        ? {
            OR: [
              { email: { contains: search.trim(), mode: 'insensitive' as const } },
              { firstName: { contains: search.trim(), mode: 'insensitive' as const } },
              { lastName: { contains: search.trim(), mode: 'insensitive' as const } },
              {
                professionalProfile: {
                  OR: [
                    { firstName: { contains: search.trim(), mode: 'insensitive' as const } },
                    { lastName: { contains: search.trim(), mode: 'insensitive' as const } },
                  ],
                },
              },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          phone: true,
          emailVerified: true,
          isActive: true,
          createdAt: true,
          userRoles: { select: USER_ROLE_SELECT },
          professionalProfile: { select: { firstName: true, lastName: true, status: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.user.count({ where }),
    ]);
    return { items, total, page, limit };
  }

  async findOne(id: string) {
    const user = await this.prisma.user.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        phone: true,
        emailVerified: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
        userRoles: { select: USER_ROLE_SELECT },
        professionalProfile: true,
      },
    });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  async getRoleAuditTrail(userId: string) {
    await this.findOne(userId);
    return this.auditService.findForEntity('User', userId, ROLE_AUDIT_ACTIONS);
  }

  async update(id: string, dto: UpdateUserDto) {
    await this.findOne(id);
    return this.prisma.user.update({
      where: { id },
      data: dto,
      select: { id: true, email: true, isActive: true, updatedAt: true },
    });
  }

  /**
   * Edición de un usuario por un ADMIN: datos básicos y baja/reactivación.
   * Dar de baja corta el acceso de inmediato (se revocan las sesiones).
   */
  async adminUpdate(
    id: string,
    dto: AdminUpdateUserDto,
    actorId: string,
    ipAddress?: string,
  ) {
    const current = await this.findOne(id);

    if (dto.isActive === false && id === actorId) {
      throw new BadRequestException('No podés darte de baja a vos mismo');
    }

    const data: Prisma.UserUpdateInput = {};
    const changed: string[] = [];
    if (dto.firstName !== undefined && dto.firstName !== current.firstName) {
      data.firstName = dto.firstName;
      changed.push('firstName');
    }
    if (dto.lastName !== undefined && dto.lastName !== current.lastName) {
      data.lastName = dto.lastName;
      changed.push('lastName');
    }
    if (dto.phone !== undefined && (dto.phone || null) !== current.phone) {
      data.phone = dto.phone || null;
      changed.push('phone');
    }
    const activeChanged =
      dto.isActive !== undefined && dto.isActive !== current.isActive;
    if (activeChanged) data.isActive = dto.isActive;

    if (changed.length === 0 && !activeChanged) return current;

    await this.prisma.user.update({ where: { id }, data });

    // El perfil de una persona repite nombre, apellido y teléfono (es lo que
    // muestra el listado de embajadores): se mantiene en sincronía. En una
    // agencia esos campos guardan la razón social, así que no se tocan.
    if (changed.length > 0 && current.professionalProfile && current.professionalProfile.personType !== 'COMPANY') {
      await this.prisma.professionalProfile.update({
        where: { id: current.professionalProfile.id },
        data: {
          ...(changed.includes('firstName') && { firstName: dto.firstName }),
          ...(changed.includes('lastName') && { lastName: dto.lastName }),
          ...(changed.includes('phone') && { phone: dto.phone || null }),
        },
      });
    }

    if (changed.length > 0) {
      await this.auditService.log({
        actorId,
        entityType: 'User',
        entityId: id,
        action: 'USER_UPDATED',
        metadata: { fields: changed },
        ipAddress,
      });
    }
    if (activeChanged) {
      await this.auditService.log({
        actorId,
        entityType: 'User',
        entityId: id,
        action: dto.isActive ? 'USER_REACTIVATED' : 'USER_DEACTIVATED',
        ipAddress,
      });
      if (!dto.isActive) await this.tokenService.revokeAllUserSessions(id);
    }

    return this.findOne(id);
  }

  async softDelete(id: string, actorId: string, ipAddress?: string) {
    const user = await this.findOne(id);
    if (id === actorId) {
      throw new BadRequestException('No podés eliminar tu propio usuario');
    }
    // El email es único en la tabla: se reemplaza por un marcador para que la
    // dirección quede libre y pueda volver a registrarse. El original queda en
    // el log de auditoría.
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id },
        data: {
          deletedAt: new Date(),
          isActive: false,
          email: `deleted-${id}@deleted.invalid`,
        },
      }),
      // Si era miembro de una agencia, la invitación vuelve a quedar pendiente
      // para que se vincule de nuevo al registrarse.
      this.prisma.agencyTeamMember.updateMany({
        where: { userId: id },
        data: { userId: null },
      }),
    ]);
    await this.tokenService.revokeAllUserSessions(id);
    await this.auditService.log({
      actorId,
      entityType: 'User',
      entityId: id,
      action: 'USER_DELETED',
      metadata: { email: user.email },
      ipAddress,
    });
  }

  async assignRole(
    userId: string,
    roleId: number,
    assignedBy: string,
    ipAddress?: string,
  ) {
    await this.findOne(userId);

    const role = await this.prisma.role.findUnique({ where: { id: roleId } });
    if (!role) throw new NotFoundException('Role not found');

    const existing = await this.prisma.userRole.findUnique({
      where: { userId_roleId: { userId, roleId } },
    });

    const userRole = await this.prisma.userRole.upsert({
      where: { userId_roleId: { userId, roleId } },
      create: { userId, roleId, assignedBy },
      update: { assignedBy, assignedAt: new Date() },
      select: USER_ROLE_SELECT,
    });

    await this.auditService.log({
      actorId: assignedBy,
      entityType: 'User',
      entityId: userId,
      action: existing ? 'ROLE_REASSIGNED' : 'ROLE_ASSIGNED',
      metadata: {
        roleId: role.id,
        roleName: role.name,
        targetUserId: userId,
      },
      ipAddress,
    });

    await this.tokenService.revokeAllUserSessions(userId);
    return userRole;
  }

  async removeRole(
    userId: string,
    roleId: number,
    removedBy: string,
    ipAddress?: string,
  ) {
    await this.findOne(userId);

    const role = await this.prisma.role.findUnique({ where: { id: roleId } });
    if (!role) throw new NotFoundException('Role not found');

    if (role.name === 'USER') {
      throw new BadRequestException('No se puede quitar el rol base USER');
    }

    const existing = await this.prisma.userRole.findUnique({
      where: { userId_roleId: { userId, roleId } },
    });
    if (!existing) throw new NotFoundException('El usuario no tiene ese rol');

    await this.auditService.log({
      actorId: removedBy,
      entityType: 'User',
      entityId: userId,
      action: 'ROLE_REMOVED',
      metadata: {
        roleId: role.id,
        roleName: role.name,
        targetUserId: userId,
        previousAssignedBy: existing.assignedBy,
        previousAssignedAt: existing.assignedAt.toISOString(),
      },
      ipAddress,
    });

    await this.prisma.userRole.delete({ where: { userId_roleId: { userId, roleId } } });
    await this.tokenService.revokeAllUserSessions(userId);
  }
}
