import * as Joi from 'joi';

function resolveAppUrlDefault(): string {
  const explicit = process.env.APP_URL?.trim();
  if (explicit) return explicit;
  const vercel = process.env.VERCEL_URL?.trim().replace(/^https?:\/\//, '');
  if (vercel) return `https://${vercel}`;
  return 'http://localhost:3000';
}

function resolveFrontendUrlDefault(): string {
  const explicit = process.env.FRONTEND_URL?.trim();
  if (explicit) return explicit;
  return 'http://localhost:3001';
}

/** Trims whitespace; empty string becomes undefined so Joi defaults apply. */
const uriEnv = (label: string) =>
  Joi.string()
    .trim()
    .empty('')
    .uri({ scheme: ['http', 'https'] })
    .messages({ 'string.uri': `"${label}" must be a valid uri (include https://, no trailing spaces)` });

export const validationSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'production', 'test').default('development'),
  PORT: Joi.number().default(3000),
  DATABASE_URL: Joi.string().required(),
  JWT_SECRET: Joi.string().min(32).required(),
  JWT_EXPIRES_IN: Joi.string().default('15m'),
  REFRESH_TOKEN_EXPIRES_DAYS: Joi.number().default(7),
  R2_ENDPOINT: Joi.string().uri().required(),
  R2_ACCESS_KEY_ID: Joi.string().required(),
  R2_SECRET_ACCESS_KEY: Joi.string().required(),
  R2_BUCKET: Joi.string().required(),
  R2_PUBLIC_BASE_URL: Joi.string().uri().required(),
  APP_ALLOWED_ORIGINS: Joi.string().default('http://localhost:3001'),
  APP_URL: uriEnv('APP_URL').default(resolveAppUrlDefault()),
  FRONTEND_URL: uriEnv('FRONTEND_URL').default(resolveFrontendUrlDefault()),
  RESEND_API_KEY: Joi.string().required(),
  EMAIL_FROM: Joi.string().default('Weflex <no-reply@weflex.com.ar>'),
  GOOGLE_CLIENT_ID: Joi.string().required(),
  MERCADOPAGO_ACCESS_TOKEN: Joi.string().allow('').default(''),
  MERCADOPAGO_WEBHOOK_SECRET: Joi.string().allow('').default(''),
  MERCADOPAGO_PAYMENT_LINK_EXPIRATION_DAYS: Joi.number().integer().min(1).max(30).default(7),

  AI_PROVIDER: Joi.string().valid('gemini').default('gemini'),
  AI_API_KEY: Joi.string().allow('').default(''),
  AI_MODEL: Joi.string().default('gemini-3.5-flash-lite'),

  WESPEAK_BASE_URL: Joi.string().uri().default('https://chat.wespeak.pro/api/webchat'),
  WESPEAK_WIDGET_ID: Joi.string().allow('').default(''),
  WESPEAK_TOKEN_KEY: Joi.string().allow('').default(''),

  /** Clave para cifrar los secretos de webhooks de la Partner API. Si falta, se usa JWT_SECRET. */
  PARTNER_WEBHOOK_KEY: Joi.string().allow('').default(''),

  /**
   * Gateway de Cloudbeds: Weflex crea y cancela por ahí las reservas de la Partner API.
   * Sin URL o sin clave (alcance `write`), las reservas siguen el flujo manual del admin.
   */
  CLOUDBEDS_GATEWAY_URL: Joi.string().trim().empty('').uri({ scheme: ['http', 'https'] }).optional(),
  CLOUDBEDS_GATEWAY_API_KEY: Joi.string().allow('').default(''),
  /** Fuente de la reserva en Cloudbeds. Vacío = la predeterminada de cada propiedad en el gateway. */
  CLOUDBEDS_GATEWAY_SOURCE: Joi.string().allow('').default(''),
  /** País del huésped cuando el partner no manda `nationality` (nombre en español, como en Cloudbeds). */
  CLOUDBEDS_GATEWAY_DEFAULT_COUNTRY: Joi.string().allow('').default('Argentina'),

  BOOKINGS_REQUIRE_APPROVED_AMBASSADOR: Joi.boolean().default(false),
});
