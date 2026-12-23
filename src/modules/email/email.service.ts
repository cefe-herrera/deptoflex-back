import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Resend } from 'resend';

@Injectable()
export class EmailService {
  private resend: Resend;
  private fromEmail: string;
  private readonly logger = new Logger(EmailService.name);

  constructor(private configService: ConfigService) {
    const apiKey = this.configService.get<string>('email.resendApiKey');
    this.resend = new Resend(apiKey);
    this.fromEmail =
      this.configService.get<string>('email.fromEmail') ??
      'Weflex <no-reply@weflex.com.ar>';
  }

  async sendVerificationEmail(email: string, token: string): Promise<boolean> {
    const appUrl = this.configService.get<string>('app.url');
    const verifyLink = `https://deptoflex-back.vercel.app/api/v1/auth/verify-email?token=${token}`;

    return this.send({
      to: email,
      subject: 'Weflex - Verificá tu email',
      html: this.layout(
        'Verificá tu cuenta',
        `
          <p>Gracias por registrarte en Weflex.</p>
          <p>Hacé click en el botón para confirmar tu dirección de email:</p>
          <p style="text-align:center;margin:28px 0;">
            <a href="${verifyLink}" style="${this.buttonStyle()}">Verificar email</a>
          </p>
          <p style="color:#64748b;font-size:13px;">Si no creaste esta cuenta, podés ignorar este mensaje.</p>
        `,
      ),
    });
  }

  async sendPasswordResetEmail(email: string, token: string): Promise<boolean> {
    const frontendUrl = this.configService.get<string>('app.frontendUrl');
    const resetLink = `${frontendUrl}/reset-password?token=${token}`;

    return this.send({
      to: email,
      subject: 'Weflex - Restablecer contraseña',
      html: this.layout(
        'Restablecer contraseña',
        `
          <p>Recibimos una solicitud para restablecer tu contraseña.</p>
          <p>Hacé click en el botón para elegir una nueva contraseña. El enlace expira en 1 hora.</p>
          <p style="text-align:center;margin:28px 0;">
            <a href="${resetLink}" style="${this.buttonStyle()}">Restablecer contraseña</a>
          </p>
          <p style="color:#64748b;font-size:13px;">Si no solicitaste esto, ignorá este email. Tu contraseña no cambiará.</p>
        `,
      ),
    });
  }

  async sendNotificationEmail(
    email: string,
    title: string,
    body: string,
    actionUrl?: string,
  ): Promise<boolean> {
    const frontendUrl =
      this.configService.get<string>('app.frontendUrl') ??
      'http://localhost:3001';
    const link = actionUrl?.startsWith('http')
      ? actionUrl
      : `${frontendUrl}${actionUrl ?? '/dashboard/notifications'}`;

    const actionBlock = `
          <p style="text-align:center;margin:28px 0;">
            <a href="${link}" style="${this.buttonStyle()}">Ver en Weflex</a>
          </p>
        `;

    return this.send({
      to: email,
      subject: `Weflex - ${title}`,
      html: this.layout(
        title,
        `
          <p>${body}</p>
          ${actionBlock}
          <p style="color:#64748b;font-size:13px;">Podés desactivar estos avisos por email desde tu perfil.</p>
        `,
      ),
    });
  }

  async sendBookingCancelledEmail(
    email: string,
    clientName: string,
    propertyName: string,
    dateRange: string,
    reason?: string,
  ): Promise<boolean> {
    const reasonBlock = reason
      ? `<p style="color:#64748b;font-size:14px;"><strong>Motivo:</strong> ${reason}</p>`
      : '';

    return this.send({
      to: email,
      subject: 'Weflex - Tu reserva fue cancelada',
      html: this.layout(
        'Reserva cancelada',
        `
          <p>Hola ${clientName},</p>
          <p>Te informamos que tu reserva en <strong>${propertyName}</strong> (${dateRange}) fue cancelada.</p>
          ${reasonBlock}
          <p style="color:#64748b;font-size:13px;">Si tenés consultas, contactá al equipo de Weflex.</p>
        `,
      ),
    });
  }

  async sendFlexReservationPaymentEmail(
    email: string,
    clientName: string,
    propertyName: string,
    amount: number,
    currency: string,
    paymentUrl: string,
    startDate: Date,
    endDate: Date,
  ): Promise<boolean> {
    const fmt = (d: Date) =>
      d.toLocaleDateString('es-AR', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      });
    const amountLabel = new Intl.NumberFormat('es-AR', {
      style: 'currency',
      currency: currency || 'ARS',
      maximumFractionDigits: 0,
    }).format(amount);

    return this.send({
      to: email,
      subject: 'Weflex - Completá el pago de tu reserva',
      html: this.layout(
        'Pago de reserva',
        `
          <p>Hola ${clientName},</p>
          <p>Tu reserva en <strong>${propertyName}</strong> fue registrada.</p>
          <p>Para confirmarla, completá el pago de reserva de <strong>${amountLabel}</strong> con Mercado Pago.</p>
          <ul style="color:#64748b;font-size:14px;padding-left:20px;">
            <li>Ingreso: ${fmt(startDate)}</li>
            <li>Fin estimado: ${fmt(endDate)}</li>
          </ul>
          <p style="text-align:center;margin:28px 0;">
            <a href="${paymentUrl}" style="${this.buttonStyle()}">Pagar con Mercado Pago</a>
          </p>
          <p style="color:#64748b;font-size:13px;">Este monto no es el alquiler mensual: es el pago para confirmar la reserva. Tu embajador WeFlex coordinará el resto del proceso.</p>
        `,
      ),
    });
  }

  async sendAgencyMemberInvitationEmail(
    email: string,
    registerLink: string,
    agencyName: string,
  ): Promise<boolean> {
    return this.send({
      to: email,
      subject: `Weflex - Invitación de ${agencyName}`,
      html: this.layout(
        'Invitación a Weflex',
        `
          <p><strong>${agencyName}</strong> te invitó a crear tu cuenta en Weflex como embajador de la agencia.</p>
          <p>Hacé click en el botón para completar tu registro:</p>
          <p style="text-align:center;margin:28px 0;">
            <a href="${registerLink}" style="${this.buttonStyle()}">Crear mi cuenta</a>
          </p>
          <p style="color:#64748b;font-size:13px;">Si no esperabas esta invitación, podés ignorar este mensaje.</p>
        `,
      ),
    });
  }

  /** Invitación a una organización cliente de la API de disponibilidad. */
  async sendApiClientInvitationEmail(params: {
    email: string;
    organizationName: string;
    inviteLink: string;
    isOwner: boolean;
    invitedByName?: string | null;
    expiresInDays: number;
  }): Promise<boolean> {
    const org = this.escapeHtml(params.organizationName);
    const intro = params.isOwner
      ? `<p>Weflex habilitó a <strong>${org}</strong> para consultar la disponibilidad de propiedades temporales por API, y este email quedó como cuenta principal de la organización.</p>
          <p>Desde el panel vas a poder generar tus API keys, ver el consumo e invitar a otras personas de tu equipo.</p>`
      : `<p>${params.invitedByName ? `<strong>${this.escapeHtml(params.invitedByName)}</strong>` : 'Tu equipo'} te invitó a sumarte al panel de API de <strong>${org}</strong> en Weflex.</p>`;
    return this.send({
      to: params.email,
      subject: `Weflex - Acceso a la API de disponibilidad (${params.organizationName})`,
      html: this.layout(
        'Acceso a la API de Weflex',
        `
          ${intro}
          <p style="text-align:center;margin:28px 0;">
            <a href="${params.inviteLink}" style="${this.buttonStyle()}">Aceptar invitación</a>
          </p>
          <p style="color:#64748b;font-size:13px;">La invitación vence en ${params.expiresInDays} días. Si no esperabas este mensaje, podés ignorarlo.</p>
        `,
      ),
    });
  }

  async sendRegistrationInvitationEmail(
    email: string,
    registerLink: string,
  ): Promise<boolean> {
    return this.send({
      to: email,
      subject: 'Weflex - Te invitaron a registrarte',
      html: this.layout(
        'Invitación a Weflex',
        `
          <p>Te invitaron a crear tu cuenta en Weflex.</p>
          <p>Hacé click en el botón para completar tu registro:</p>
          <p style="text-align:center;margin:28px 0;">
            <a href="${registerLink}" style="${this.buttonStyle()}">Crear mi cuenta</a>
          </p>
          <p style="color:#64748b;font-size:13px;">Si no esperabas esta invitación, podés ignorar este mensaje.</p>
        `,
      ),
    });
  }

  async sendFlexReservationConfirmedEmail(
    email: string,
    clientName: string,
    propertyName: string,
  ): Promise<boolean> {
    return this.send({
      to: email,
      subject: 'Weflex - Reserva confirmada',
      html: this.layout(
        '¡Reserva confirmada!',
        `
          <p>Hola ${clientName},</p>
          <p>Recibimos tu pago de reserva para <strong>${propertyName}</strong>.</p>
          <p>Tu reserva quedó confirmada. Tu embajador WeFlex se pondrá en contacto para coordinar los próximos pasos.</p>
        `,
      ),
    });
  }

  /**
   * Confirmación del alta de embajador: la cuenta ya opera; la documentación
   * (necesaria para cobrar) queda sujeta a verificación.
   */
  async sendAmbassadorRequestReceivedEmail(
    email: string,
    recipientName: string,
    documentationComplete: boolean,
  ): Promise<boolean> {
    const frontendUrl =
      this.configService.get<string>('app.frontendUrl') ??
      'https://app.weflex.com.ar';
    const safeName = this.escapeHtml(recipientName);
    const docsBlock = documentationComplete
      ? '<p>Recibimos tu documentación y está en verificación. Te avisamos cuando quede aprobada para que puedas cobrar tus comisiones.</p>'
      : '<p>Para cobrar tus comisiones necesitás completar tu documentación, que después verifica el equipo de Weflex. Podés cargarla desde tu perfil cuando quieras.</p>';
    const cta = documentationComplete
      ? { href: `${frontendUrl}/dashboard`, label: 'Ir a mi panel' }
      : { href: `${frontendUrl}/dashboard/ambassador`, label: 'Completar documentación' };

    return this.send({
      to: email,
      subject: 'Weflex - Ya sos embajador',
      html: this.layout(
        '¡Ya sos embajador Weflex!',
        `
          <p>Hola ${safeName},</p>
          <p>Tu alta en el Programa de Embajadores quedó registrada y tu cuenta ya está habilitada para operar.</p>
          ${docsBlock}
          <p style="text-align:center;margin:28px 0;">
            <a href="${cta.href}" style="${this.buttonStyle()}">${cta.label}</a>
          </p>
          <p style="color:#64748b;font-size:13px;">Si no hiciste esta solicitud, respondé este mensaje o contactá al equipo de Weflex.</p>
        `,
      ),
    });
  }

  async sendAdminDirectEmail(
    email: string,
    recipientName: string,
    subject: string,
    message: string,
  ): Promise<boolean> {
    const safeName = this.escapeHtml(recipientName);
    const safeMessage = this.escapeHtml(message).replace(/\n/g, '<br>');
    const normalizedSubject = subject.trim().toLowerCase().startsWith('weflex')
      ? subject.trim()
      : `Weflex - ${subject.trim()}`;

    return this.send({
      to: email,
      subject: normalizedSubject,
      html: this.layout(
        subject.trim(),
        `
          <p>Hola ${safeName},</p>
          <p>${safeMessage}</p>
          <p style="color:#64748b;font-size:13px;margin-top:24px;">Este mensaje fue enviado por el equipo de Weflex.</p>
        `,
      ),
    });
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  private async send(payload: {
    to: string;
    subject: string;
    html: string;
  }): Promise<boolean> {
    try {
      const { data, error } = await this.resend.emails.send({
        from: this.fromEmail,
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
      });

      if (error) {
        this.logger.error(`Error sending email to ${payload.to}`, error);
        return false;
      }

      this.logger.log(`Email sent to ${payload.to} (ID: ${data?.id})`);
      return true;
    } catch (e) {
      this.logger.error(`Exception sending email to ${payload.to}`, e);
      return false;
    }
  }

  private buttonStyle(): string {
    return 'display:inline-block;background:#13427E;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:600;font-size:14px;';
  }

  private layout(title: string, body: string): string {
    return `
      <!DOCTYPE html>
      <html lang="es">
        <body style="font-family:Arial,sans-serif;color:#1e293b;line-height:1.5;margin:0;padding:24px;background:#f8fafc;">
          <div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px;border:1px solid #e2e8f0;">
            <p style="margin:0 0 8px;font-size:12px;font-weight:700;color:#13427E;letter-spacing:0.05em;text-transform:uppercase;">Weflex</p>
            <h1 style="margin:0 0 20px;font-size:22px;color:#13427E;">${title}</h1>
            ${body}
          </div>
        </body>
      </html>
    `;
  }
}
