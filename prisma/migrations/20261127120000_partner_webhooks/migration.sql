-- Partner API: webhook de cambios de estado de solicitudes (config por organización + outbox de envíos).

-- CreateEnum
CREATE TYPE "PartnerWebhookDeliveryState" AS ENUM ('PENDING', 'DELIVERED', 'FAILED');

-- CreateTable
CREATE TABLE "api_client_webhooks" (
    "client_id" UUID NOT NULL,
    "url" VARCHAR(500) NOT NULL,
    "secret_enc" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "api_client_webhooks_pkey" PRIMARY KEY ("client_id")
);

-- CreateTable
CREATE TABLE "partner_webhook_deliveries" (
    "id" UUID NOT NULL,
    "client_id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "event" VARCHAR(50) NOT NULL,
    "booking_status" "PartnerBookingStatus" NOT NULL,
    "payload" TEXT NOT NULL,
    "state" "PartnerWebhookDeliveryState" NOT NULL DEFAULT 'PENDING',
    "attempts" SMALLINT NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    "last_attempt_at" TIMESTAMPTZ,
    "last_status_code" SMALLINT,
    "last_error" TEXT,
    "last_response" TEXT,
    "delivered_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "partner_webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "partner_webhook_deliveries_state_next_attempt_at_idx" ON "partner_webhook_deliveries"("state", "next_attempt_at");

-- CreateIndex
CREATE INDEX "partner_webhook_deliveries_client_id_created_at_idx" ON "partner_webhook_deliveries"("client_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "partner_webhook_deliveries_booking_id_idx" ON "partner_webhook_deliveries"("booking_id");

-- AddForeignKey
ALTER TABLE "api_client_webhooks" ADD CONSTRAINT "api_client_webhooks_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "api_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "partner_webhook_deliveries" ADD CONSTRAINT "partner_webhook_deliveries_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "api_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "partner_webhook_deliveries" ADD CONSTRAINT "partner_webhook_deliveries_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "partner_booking_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
