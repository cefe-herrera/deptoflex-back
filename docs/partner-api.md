# Partner API (API de disponibilidad para terceros) — DeptoFlex

## Resumen

Organizaciones externas (agencias, OTAs, etc.) consultan la disponibilidad de las **propiedades temporales** (`Property` con Cloudbeds) y **solicitan reservas y cancelaciones** usando una API key. De las **propiedades flex** (alquiler mensualizado) solo pueden consultar catálogo, disponibilidad y cotización: todavía no se reservan por API (ver [Flex](#flex-mensualizado)).

Weflex hace de intermediario con el **gateway de Cloudbeds**: cuando el partner pide una reserva o una cancelación, Weflex la crea o cancela en Cloudbeds a través del gateway y le devuelve el resultado. Si la propiedad no está en el gateway, el precio no coincide o el gateway falla, la solicitud queda para que un admin la cargue a mano en Cloudbeds y registre el resultado en el panel (el flujo anterior).

No hay facturación por uso ni límites de consumo en esta etapa. Sí se registran métricas de cada request.

- Código: `src/modules/partner-api/`
- Documentación para el partner: pestaña **Documentación** del panel (`deptFlex-front/src/components/api/ApiDocs.tsx`). Si cambia el contrato, actualizar ambos.
  - La misma vista está en el admin (`/admin/api-docs`), y un admin sin organización la ve también en `/dashboard/api`.
  - Botones «Copiar en Markdown» / «Descargar .md» (para agentes de IA): el Markdown se genera desde la página renderizada (`docsToMarkdown.ts`, marcadores `data-md`), así que no hay un `.md` aparte que mantener. Si se agrega un tipo de bloque nuevo, marcarlo con `data-md`.

---

## Actores y accesos

| Actor | Dónde | Qué puede hacer |
|---|---|---|
| Admin de Weflex (rol `ADMIN`) | `/admin/api-clients`, `/admin/api-reservas` | Invitar organizaciones, suspenderlas, eliminarlas, ver su consumo, revocar keys, gestionar solicitudes de reserva |
| Cuenta principal de la organización (`OWNER`) | `/dashboard/api` | Generar/revocar keys, invitar usuarios, ver consumo y reservas |
| Administrador de la organización (`ADMIN`) | `/dashboard/api` | Igual que OWNER, salvo que no puede quitar al OWNER |
| Solo métricas (`VIEWER`) | `/dashboard/api` | Ver consumo, reservas y documentación |
| Integración del partner | `/api/v1/partner/*` con header `X-Api-Key` | Consultar propiedades y disponibilidad, solicitar y cancelar reservas |

Los usuarios de una organización reciben el rol de plataforma `API_CLIENT`. Si **solo** tienen ese rol, el dashboard les muestra únicamente la sección API (`isApiOnly` en `AuthContext`). Una cuenta pertenece como máximo a una organización.

---

## Flujo de alta

1. El admin invita una organización (`POST /admin/api-clients`) con nombre y **email principal**.
2. Se crea `ApiClient` y una `ApiClientInvitation` con rol `OWNER`; se envía el email (Resend) con el link `FRONTEND_URL/api-invitacion?token=…` (vence en 7 días).
3. El invitado acepta (`POST /api-invitations/:token/accept`):
   - sin cuenta activa: crea la cuenta (nombre, apellido, contraseña) con email verificado;
   - con cuenta: tiene que estar logueado con ese email.
4. Desde `/dashboard/api` genera sus API keys e invita a su equipo (`ADMIN` o `VIEWER`), también por email.

Quitar a un miembro borra su membresía y el rol `API_CLIENT`, y cierra sus sesiones. Si la cuenta no tenía otros roles, queda desactivada (se reactiva si la vuelven a invitar).

---

## API keys

- Formato `dfx_` + 40 caracteres aleatorios. En DB solo se guardan el **sha256** (`ApiKey.keyHash`) y un prefijo visible.
- La key en claro se devuelve una sola vez, al crearla.
- Validación en `ApiKeyGuard` con caché en memoria de 30 s: una revocación o suspensión tarda hasta 30 s en propagarse a otras instancias.
- 30 intentos por minuto con keys inválidas desde la misma IP → 429 hasta que termina el minuto.
- `ApiClient.rpmLimit` es opcional (NULL = sin límite, que es el valor actual). Si se setea, aplica por organización y devuelve headers `X-RateLimit-*`.
- Rate limit y caché viven en memoria: con varias instancias del backend cuentan por separado (mover a Redis si se escala).

---

## Endpoints

### Partner (`X-Api-Key`)

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/partner/properties` | Propiedades activas del gateway de Cloudbeds (ver [Listado de propiedades](#listado-de-propiedades)) |
| GET | `/partner/availability` | Disponibilidad y tarifas (usa `CloudbedsService.searchAvailability`, con caché 5–15 min) |
| POST | `/partner/bookings` | Solicitar reserva |
| GET | `/partner/bookings` | Listar solicitudes (`status`, `externalReference`, `limit`) |
| GET | `/partner/bookings/:id` | Estado de una solicitud |
| POST | `/partner/bookings/:id/cancel` | Solicitar cancelación (`{ reason }`) |
| GET | `/partner/flex/properties` | Propiedades flex `ACTIVE` con planes cotizados y `availableFrom` (`city` opcional) |
| GET | `/partner/flex/properties/:id` | Detalle de una propiedad flex |
| GET | `/partner/flex/properties/:id/availability` | Calendario: ocupados, tramos libres y próxima fecha por plan (`from`, `to`; máx. 24 meses) |
| GET | `/partner/flex/availability` | Búsqueda por `startDate` + `months` (`city`, `propertyId`, `onlyAvailable`) |

### Portal de la organización (JWT + membresía)

`/api-portal/me`, `usage`, `usage/events`, `bookings`, `keys` (CRUD), `members`, `invitations` (crear, reenviar, cancelar). Keys y usuarios requieren rol `OWNER` o `ADMIN`.

### Invitaciones (públicos)

`GET /api-invitations/:token` (datos para la pantalla) y `POST /api-invitations/:token/accept`.

### Admin (rol `ADMIN`)

| Método | Ruta | Descripción |
|---|---|---|
| GET/POST | `/admin/api-clients` | Listar / invitar organización |
| GET/PATCH/DELETE | `/admin/api-clients/:id` | Detalle (con keys, miembros e invitaciones) / suspender-reactivar / eliminar |
| POST | `/admin/api-clients/:id/owner-invitation` | Reenviar invitación a la cuenta principal |
| DELETE | `/admin/api-clients/:id/keys/:keyId` | Revocar key |
| GET | `/admin/api-clients/:id/usage`, `/usage/events` | Consumo de una organización |
| GET | `/admin/api-usage` | Consumo global |
| GET | `/admin/api-bookings` | Solicitudes de reserva (con conteo por estado) |
| GET | `/admin/api-bookings/:id` | Detalle |
| POST | `/admin/api-bookings/:id/confirm` | `{ cloudbedsReservationId, adminNotes? }` |
| POST | `/admin/api-bookings/:id/reject` | `{ reason }` |
| POST | `/admin/api-bookings/:id/confirm-cancellation` | `{ adminNotes? }` |
| POST | `/admin/api-bookings/:id/gateway-retry` | Crear (o cancelar) en Cloudbeds por el gateway |

---

## Listado de propiedades

De dónde sale cada cosa en la Partner API:

| Operación | Origen |
|---|---|
| Listar propiedades | Gateway |
| Disponibilidad y precios | Motor de reservas de Cloudbeds (más robusto; es la consulta frecuente) |
| Crear y cancelar | Gateway (usa un navegador por detrás; son operaciones menos frecuentes) |

- `GET /partner/properties` devuelve las propiedades **activas del gateway**, sin importar su estado en Weflex. El sitio de Weflex sigue mostrando solo las `ACTIVE`: son listados independientes.
- El `id` y la ficha (fotos, ubicación, descripción) salen de `Property`, cruzada por `cloudbedsWidgetPropertyId`. Si el gateway trae una que Weflex no tiene, se da de alta sola como `HIDDEN` y `type = OTHER`: aparece en el admin (donde se le puede cargar la ficha), pero no en el sitio.
- Si una propiedad sale del gateway o se desactiva, deja de listarse, y su disponibilidad y las reservas nuevas responden 404. Los cambios se ven en hasta 5 min (caché).
- Una propiedad eliminada en Weflex (`deletedAt`) no se ofrece aunque siga en el gateway.
- Si el gateway no responde se usa el último listado conocido. Si no hay ninguno (recién iniciado) o no está configurado, las `ACTIVE` de Weflex con Cloudbeds.

## Flex (mensualizado)

Solo lectura. Código: `partner-flex.controller.ts` / `partner-flex.service.ts`; reutiliza `FlexPricingService` (resolución de plan) y `flex-availability.util.ts`.

- Publicadas = `PropertyFlex` con `status = ACTIVE` y sin `deletedAt`. No se expone dirección exacta, `commissionRate`, `companyId` ni datos de las reservas (solo los períodos).
- Ocupan el período todas las `FlexBooking` no canceladas (incluye `PENDING`), igual que el sitio. Fechas de fin exclusivas.
- Plan para N meses: el activo de mayor `minMonths` que cubre N (`FlexPricingService.resolvePlan`). Sin planes, la tarifa base de la propiedad actúa como plan único (`id = null`), respetando `minMonths`/`maxMonths` y con depósito = `depositAmount` o un tercio del alquiler.
- La salida es `startDate + months` con `addMonthsISO` (mismo cálculo que el resto de flex: 31/01 + 1 mes = 03/03).
- `availableFrom` / `nextAvailableFrom` buscan hasta 18 meses adelante; `null` si no entra.
- Métricas: se registran como cualquier request (endpoint, status, duración), pero sin `propertyId`/`checkin`/`checkout`, para no mezclar las estadísticas de noches y lead time de temporales.

## Reservas

### Modelo de precio

El partner le cobra al huésped **su comisión como seña** y se la queda. Weflex crea la reserva y le cobra al huésped **el resto**.

| Campo | Significado |
|---|---|
| `finalPrice` | Total de la reserva. Debe ser nuestra cotización (`totalAmount` de `/partner/availability`), que es el precio final con impuestos y tasas cuando `priceStatus = FINAL`. |
| `partnerCommission` | Lo que cobró el partner. |
| `netPrice` (DB) / `amountToCollect` (API) | `finalPrice − partnerCommission`: lo que cobra Weflex. |
| `quotedPrice` | Nuestra cotización al momento de la solicitud. |
| `priceMismatch` | `true` si `finalPrice` difiere de `quotedPrice` en más de 1. La solicitud entra igual, marcada para revisión. |

Ejemplo: reserva de 100 con 15% → el partner cobra 15, Weflex cobra 85.

### Creación (`PartnerBookingsService.create`)

1. Rechaza si la comisión supera el total (400).
2. Si viene `externalReference` y ya existe para la organización, devuelve la existente (idempotencia; también cubre la carrera por el índice único).
3. Vuelve a consultar disponibilidad. Si la moneda no coincide → 400. Si la habitación (`roomTypeId` y, si viene, `rateId`) no está o `remaining < 1` → 409.
4. Guarda la solicitud en `PENDING` con la cotización.
   - Si el gateway de Cloudbeds está configurado, el precio coincide y la propiedad está en el gateway con escrituras habilitadas → `gatewayState = CREATE` y la crea el gateway (ver abajo).
   - Si no → flujo manual: notifica a todos los admins (`NotificationsService.sendToRole('ADMIN')`: in-app, push y email según preferencias) con link a `/admin/api-reservas?id=…`.

### Gateway de Cloudbeds (`gateway/`)

Weflex es intermediario: el partner le habla a Weflex y Weflex le pega al gateway de Cloudbeds (`/v1`, header `x-api-key`). Por ahora **solo lo usa la Partner API**; el resto de la plataforma sigue igual.

- `CloudbedsGatewayClient`: cliente HTTP (timeout 150 s, como recomienda el gateway). La propiedad de Weflex se cruza **sola** con la del gateway: `cloudbedsWidgetPropertyId` es el `cloudbedsId` que devuelve `GET /v1/properties` del gateway (si no viene, se usa el número de `cloudbedsUrl`, `…/connect/179484`). Si la clave del gateway está limitada a ciertas propiedades, las demás no se ofrecen a los partners. La lista de propiedades se cachea 5 min y el catálogo 10 min. La categoría se busca por nombre (`roomName`) ignorando mayúsculas y acentos.
- `PartnerBookingSyncService`: procesa las solicitudes con `gatewayState` `CREATE` o `CANCEL`. El request del partner espera hasta 25 s el resultado (`settle`); si tarda más, sigue en segundo plano y un cron (cada minuto) reintenta las pendientes. Cada intento reserva la fila 4 min (`gatewayNextAttemptAt`) para que no se procese dos veces.
- **Crear:** cotiza en el gateway con el plan de tarifa del partner (`rateId`; requiere una versión del gateway que lo admita, si no pasa al admin) y, si el total difiere de `finalPrice` en más de 1, no la crea (marca `priceMismatch` y pasa al admin). Si coincide, `POST /reservations` con `idempotency-key` = ID de la solicitud; Cloudbeds le manda al huésped el correo de confirmación (`sendConfirmationEmail: true`). País del huésped: `guest.nationality` o `CLOUDBEDS_GATEWAY_DEFAULT_COUNTRY`. Al confirmar guarda `cloudbedsReservationId` = `reservationNumber` (el que ve el huésped, que es el `confirmationCode` del partner) y `gatewayReservationId` = ID interno (para cancelar). Las notas y el documento del huésped no se mandan a Cloudbeds.
- **Cancelar:** `POST /reservations/{gatewayReservationId}/cancel`; Cloudbeds le manda al huésped el correo de cancelación (`sendEmail: true`). Solo para reservas que creó el gateway; las creadas a mano se siguen cancelando a mano.
- **Resultados:**
  - `NOT_AVAILABLE`, `OCCUPANCY_EXCEEDED`, `INVALID_INPUT`, `REJECTED` al crear → `REJECTED` con el motivo para el partner.
  - `RESULT_UNKNOWN`, `TIMEOUT`, `IDEMPOTENCY_IN_PROGRESS`, `AUTH_REQUIRED`, `INTERNAL`, 5xx o error de red → reintento a los 30 s, 1, 2, 5, 10, 20 y 30 min, siempre con la misma clave (el gateway concilia: no duplica).
  - Cualquier otro (`UI_CHANGED`, `WRITES_DISABLED`, `ROOM_TYPE_NOT_FOUND`, `NOT_CANCELLABLE`, propiedad fuera del gateway, precio distinto) o reintentos agotados → `gatewayState = FAILED`, se avisa a los admins y la solicitud sigue a mano.
- Cada resultado queda en auditoría (`ActivityLog` con `actorId` null y `via: cloudbeds-gateway`), dispara el webhook y el email a la organización, y avisa a los admins.
- Mientras `gatewayState` es `CREATE`/`CANCEL`, el admin no puede confirmar, rechazar ni confirmar cancelación a mano (409). Con `FAILED` (o en una manual) puede seguir a mano o **reintentar por el gateway** (`POST /admin/api-bookings/:id/gateway-retry`).
- El partner puede cancelar una `PENDING` del gateway solo si todavía no se envió (`gatewaySubmittedAt` null y sin intento en curso); si no, 409 y reintenta cuando quede `CONFIRMED`.

### Estados

```
PENDING ──confirm (admin o gateway)──▶ CONFIRMED ──cancel (partner)──▶ CANCELLATION_REQUESTED ──confirm-cancellation (admin o gateway)──▶ CANCELLED
   │                                                                                        
   ├──reject (admin o gateway)──▶ REJECTED
   └──cancel (partner)──▶ CANCELLED   (todavía no se había creado en Cloudbeds; se avisa al admin igual)
```

- Las transiciones son atómicas (`updateMany` con el estado esperado): si dos admins actúan a la vez, el segundo recibe 409.
- Cancelar dos veces no tiene efecto. No se puede cancelar una `REJECTED`.
- Cada acción del admin queda en auditoría (`ActivityLog`) y se avisa por email al `contactEmail` de la organización (con el código de Cloudbeds y el monto a cobrar si se confirma, o el motivo si se rechaza).
### Operación del admin

Con el gateway, la mayoría no requiere nada: llegan avisos informativos ("Reserva de {organización} creada/cancelada en Cloudbeds"). Si llega "No se pudo crear/cancelar en Cloudbeds…", abrir la solicitud, leer el error y **Reintentar por el gateway** o seguir a mano:

1. Llega la notificación "Nueva reserva de {organización} para crear en Cloudbeds".
2. En `/admin/api-reservas` abre la solicitud. Si dice **Revisar precio**, compara el total con la cotización antes de seguir.
3. **Copiar datos para Cloudbeds** y crear la reserva en Cloudbeds, cobrando al huésped el "A cobrar al huésped".
4. **Confirmar reserva** con el número de Cloudbeds (o **Rechazar** con motivo).
5. Para cancelaciones: cancelar en Cloudbeds y **Confirmar cancelación**.

---

## Webhook de estados

Cada cambio de estado de una solicitud (`CONFIRMED`, `REJECTED`, `CANCELLATION_REQUESTED`, `CANCELLED`) se envía como `POST` a la URL que la organización tenga configurada. La carga la propia organización (OWNER/ADMIN) desde la pestaña **Webhook** de su panel (`PUT /api-portal/webhook` con `url` https y `secret` de 32+ caracteres); el admin también puede hacerlo como soporte desde el detalle de la organización (`PUT /admin/api-clients/:id/webhook`). El portal expone lo mismo que el admin: `GET|PUT|DELETE /api-portal/webhook`, `GET /api-portal/webhook/deliveries` y `POST /api-portal/webhook/deliveries/:deliveryId/retry`. La creación (`PENDING`) no se avisa porque el partner ya la recibe en la respuesta.

- **Body:** `{ "event": "booking.status_changed", "data": <igual que GET /partner/bookings/{id}, sin guest ni notes>, "timestamp": <updatedAt ISO> }`.
- **Firma:** `X-Weflex-Timestamp` (segundos Unix) y `X-Weflex-Signature: v1=<hex HMAC-SHA256 de "<timestamp>.<body>">`. Cada intento lleva timestamp y firma nuevos; el body es siempre el mismo.
- **Outbox:** el evento se guarda en `partner_webhook_deliveries` en la misma transacción que el cambio de estado, se intenta enviar enseguida y un cron (cada minuto) reintenta los pendientes.
- **Reintentos:** ante un timeout (15 s), un error de red, un 429 o un 5xx, con esperas de 1 min, 5 min, 30 min, 2 h y 6 h (6 intentos en total). Otro 4xx falla enseguida, sin reintento. Si un envío falla definitivamente, se avisa a los admins y se puede reintentar desde el panel (`POST /admin/api-clients/:id/webhook/deliveries/:deliveryId/retry`).
- **URL pública:** como la URL la carga el partner, al guardarla y antes de cada envío se resuelve el host y se rechaza si apunta a una red privada, loopback o link-local (`webhook-url-guard.ts`), para que no se pueda usar el envío para leer servicios internos.
- **Secreto:** se guarda cifrado (AES-256-GCM) con `PARTNER_WEBHOOK_KEY` o, si falta, `JWT_SECRET`. Si se cambia esa clave, hay que volver a cargar los secretos.

## Métricas de uso

Cada request autenticada (incluidas las rechazadas por rate limit) se guarda en `ApiUsageEvent` desde `ApiUsageInterceptor`, sin bloquear la respuesta. `ApiUsageService.summary` calcula, por organización o global:

- requests, errores 4xx/5xx, rate limited, latencia promedio y p95;
- tasa de caché y consultas reales a Cloudbeds;
- búsquedas sin disponibilidad, anticipación promedio al checkin y noches promedio;
- desglose por día (zona America/Argentina/Buenos_Aires), endpoint, key, propiedad y organización.

No hay retención automática todavía: conviene agregar un cron que borre eventos viejos (p. ej. > 90 días).

---

## Modelo de datos

| Tabla | Contenido |
|---|---|
| `api_clients` | Organización: nombre, email principal, estado (`ACTIVE`/`SUSPENDED`), `rpm_limit` opcional, soft delete |
| `api_keys` | Hash, prefijo, último uso/IP, vencimiento, revocación |
| `api_client_members` | Usuario ↔ organización con rol `OWNER`/`ADMIN`/`VIEWER` (un usuario, una organización) |
| `api_client_invitations` | Invitaciones por email (hash del token, rol, vencimiento, aceptación/revocación) |
| `api_usage_events` | Log crudo de requests para métricas (sin FKs) |
| `partner_booking_requests` | Solicitudes de reserva/cancelación con huésped, precios y estado |

Migraciones: `20261109120000_partner_api`, `20261109140000_partner_api_optional_rpm_limit`, `20261110120000_partner_api_members` (crea también el rol `API_CLIENT`), `20261110180000_partner_booking_requests`, `20261127120000_partner_webhooks`, `20261130120000_partner_bookings_gateway` (columnas `gateway_*` y enum `PartnerGatewayState`).

## Configuración

| Variable | Uso |
|---|---|
| `FRONTEND_URL` | Base de los links de invitación (en producción, el dominio real) |
| `RESEND_API_KEY`, `EMAIL_FROM` | Envío de invitaciones y avisos |
| `CLOUDBEDS_GATEWAY_URL` | URL base del gateway (ej. `https://gateway.cefeherrera.dev`). Vacía = reservas solo a mano |
| `CLOUDBEDS_GATEWAY_API_KEY` | Clave `cbgw_…` con alcance `write` (y limitada a las propiedades de Weflex, si se quiere) |
| `CLOUDBEDS_GATEWAY_SOURCE` | Fuente de la reserva en Cloudbeds para las organizaciones sin fuente propia (opcional; vacía = la predeterminada de cada propiedad) |

**Fuente por organización:** cada organización puede tener su propia fuente (`api_clients.cloudbeds_source`, editable por el admin en el detalle de la organización o con `PATCH /admin/api-clients/:id { "cloudbedsSource": "DEPPTO" }`; `null` la quita). Con ella se cotizan y crean sus reservas, así en Cloudbeds figuran como creadas por ese partner sin afectar a los demás. La fuente tiene que existir con ese nombre exacto en cada propiedad de Cloudbeds y tener asignados los mismos impuestos que la predeterminada: si no, Cloudbeds cotiza otro total y la solicitud queda en revisión manual por diferencia de precio.
| `CLOUDBEDS_GATEWAY_DEFAULT_COUNTRY` | País del huésped si el partner no manda `nationality` (default `Argentina`) |
| `NEXT_PUBLIC_PARTNER_API_URL` (front) | URL que muestra la documentación al partner (default `https://deptoflex-back.vercel.app/api/v1`) |
