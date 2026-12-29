CREATE TABLE "binance_integrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" varchar(60) DEFAULT 'Binance' NOT NULL,
	"holder_id" uuid,
	"api_key_last4" varchar(4) NOT NULL,
	"api_key_hash" varchar(64) NOT NULL,
	"api_key_encrypted" text NOT NULL,
	"api_secret_encrypted" text NOT NULL,
	"last_sync_at" timestamp with time zone,
	"last_error" varchar(300),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" varchar(120) NOT NULL,
	"date" date NOT NULL,
	"budget" numeric(14, 2),
	"notes" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "events_budget_ck" CHECK ("events"."budget" is null or "events"."budget" > 0)
);
--> statement-breakpoint
CREATE TABLE "holders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" varchar(60) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "pluggy_integrations_user_uq";--> statement-breakpoint
ALTER TABLE "banks" ADD COLUMN "holder_id" uuid;--> statement-breakpoint
ALTER TABLE "banks" ADD COLUMN "pluggy_integration_id" uuid;--> statement-breakpoint
ALTER TABLE "credit_cards" ADD COLUMN "holder_id" uuid;--> statement-breakpoint
ALTER TABLE "credit_cards" ADD COLUMN "pluggy_integration_id" uuid;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "holder_id" uuid;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "event_id" uuid;--> statement-breakpoint
ALTER TABLE "incomes" ADD COLUMN "holder_id" uuid;--> statement-breakpoint
ALTER TABLE "incomes" ADD COLUMN "external_id" varchar(64);--> statement-breakpoint
ALTER TABLE "investment_goals" ADD COLUMN "saved_amount" numeric(14, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "investment_goals" ADD COLUMN "monthly_contribution" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "investment_goals" ADD COLUMN "expected_rate" numeric(6, 2);--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "holder_id" uuid;--> statement-breakpoint
ALTER TABLE "pluggy_integrations" ADD COLUMN "name" varchar(60) DEFAULT 'Principal' NOT NULL;--> statement-breakpoint
ALTER TABLE "pluggy_integrations" ADD COLUMN "holder_id" uuid;--> statement-breakpoint
ALTER TABLE "binance_integrations" ADD CONSTRAINT "binance_integrations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "binance_integrations" ADD CONSTRAINT "binance_integrations_holder_id_holders_id_fk" FOREIGN KEY ("holder_id") REFERENCES "public"."holders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holders" ADD CONSTRAINT "holders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "binance_integrations_user_idx" ON "binance_integrations" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "binance_integrations_key_uq" ON "binance_integrations" USING btree ("user_id","api_key_hash");--> statement-breakpoint
CREATE INDEX "events_user_idx" ON "events" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "holders_name_uq" ON "holders" USING btree ("user_id",lower("name"));--> statement-breakpoint
ALTER TABLE "banks" ADD CONSTRAINT "banks_holder_id_holders_id_fk" FOREIGN KEY ("holder_id") REFERENCES "public"."holders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "banks" ADD CONSTRAINT "banks_pluggy_integration_id_pluggy_integrations_id_fk" FOREIGN KEY ("pluggy_integration_id") REFERENCES "public"."pluggy_integrations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_cards" ADD CONSTRAINT "credit_cards_holder_id_holders_id_fk" FOREIGN KEY ("holder_id") REFERENCES "public"."holders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_cards" ADD CONSTRAINT "credit_cards_pluggy_integration_id_pluggy_integrations_id_fk" FOREIGN KEY ("pluggy_integration_id") REFERENCES "public"."pluggy_integrations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_holder_id_holders_id_fk" FOREIGN KEY ("holder_id") REFERENCES "public"."holders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incomes" ADD CONSTRAINT "incomes_holder_id_holders_id_fk" FOREIGN KEY ("holder_id") REFERENCES "public"."holders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "investments" ADD CONSTRAINT "investments_holder_id_holders_id_fk" FOREIGN KEY ("holder_id") REFERENCES "public"."holders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pluggy_integrations" ADD CONSTRAINT "pluggy_integrations_holder_id_holders_id_fk" FOREIGN KEY ("holder_id") REFERENCES "public"."holders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "expenses_event_idx" ON "expenses" USING btree ("event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incomes_external_uq" ON "incomes" USING btree ("user_id","external_id");--> statement-breakpoint
CREATE INDEX "pluggy_integrations_user_idx" ON "pluggy_integrations" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pluggy_integrations_client_uq" ON "pluggy_integrations" USING btree ("user_id","client_id");--> statement-breakpoint
ALTER TABLE "investment_goals" ADD CONSTRAINT "investment_goals_saved_ck" CHECK ("investment_goals"."saved_amount" >= 0);--> statement-breakpoint
ALTER TABLE "investment_goals" ADD CONSTRAINT "investment_goals_monthly_ck" CHECK ("investment_goals"."monthly_contribution" is null or "investment_goals"."monthly_contribution" >= 0);--> statement-breakpoint
ALTER TABLE "investment_goals" ADD CONSTRAINT "investment_goals_rate_ck" CHECK ("investment_goals"."expected_rate" is null or "investment_goals"."expected_rate" between 0 and 100);--> statement-breakpoint
-- Até aqui cada usuário tinha no máximo uma integração: as contas já vinculadas passam a apontar para ela.
UPDATE "banks" SET "pluggy_integration_id" = p."id" FROM "pluggy_integrations" p WHERE p."user_id" = "banks"."user_id" AND "banks"."pluggy_account_id" IS NOT NULL;--> statement-breakpoint
UPDATE "credit_cards" SET "pluggy_integration_id" = p."id" FROM "pluggy_integrations" p WHERE p."user_id" = "credit_cards"."user_id" AND "credit_cards"."pluggy_account_id" IS NOT NULL;
