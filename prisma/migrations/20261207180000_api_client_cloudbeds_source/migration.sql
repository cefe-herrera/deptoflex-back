-- Fuente de Cloudbeds por organización de la Partner API (NULL = la predeterminada del gateway).
ALTER TABLE "api_clients" ADD COLUMN "cloudbeds_source" VARCHAR(100);
