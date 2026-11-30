-- Partner API: las reservas de partners se crean y cancelan en Cloudbeds a través del gateway.

-- CreateEnum
CREATE TYPE "PartnerGatewayState" AS ENUM ('CREATE', 'CANCEL', 'DONE', 'FAILED');

-- AlterTable
ALTER TABLE "partner_booking_requests"
    ADD COLUMN "gateway_state" "PartnerGatewayState",
    ADD COLUMN "gateway_property_code" VARCHAR(50),
    ADD COLUMN "gateway_reservation_id" VARCHAR(50),
    ADD COLUMN "gateway_total" DECIMAL(12,2),
    ADD COLUMN "gateway_attempts" SMALLINT NOT NULL DEFAULT 0,
    ADD COLUMN "gateway_next_attempt_at" TIMESTAMPTZ,
    ADD COLUMN "gateway_submitted_at" TIMESTAMPTZ,
    ADD COLUMN "gateway_last_error" TEXT;

-- CreateIndex
CREATE INDEX "partner_booking_requests_gateway_due_idx" ON "partner_booking_requests"("gateway_state", "gateway_next_attempt_at");
