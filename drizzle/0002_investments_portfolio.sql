CREATE TYPE "public"."investment_indexer" AS ENUM('cdi', 'selic', 'ipca', 'prefixed');--> statement-breakpoint
CREATE TYPE "public"."investment_liquidity" AS ENUM('daily', 'd_plus', 'at_maturity');--> statement-breakpoint
CREATE TYPE "public"."investment_movement_type" AS ENUM('contribution', 'withdrawal', 'income');--> statement-breakpoint
CREATE TYPE "public"."investment_risk" AS ENUM('low', 'medium', 'high');--> statement-breakpoint
CREATE TYPE "public"."valuation_source" AS ENUM('manual', 'movement', 'quote', 'pluggy');--> statement-breakpoint
CREATE TABLE "investment_goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" varchar(80) NOT NULL,
	"target_amount" numeric(14, 2) NOT NULL,
	"target_date" date,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "investment_goals_amount_ck" CHECK ("investment_goals"."target_amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "investment_movements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"investment_id" uuid NOT NULL,
	"bank_id" uuid,
	"type" "investment_movement_type" NOT NULL,
	"date" date NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"quantity" numeric(24, 8),
	"cost_delta" numeric(14, 2) DEFAULT '0' NOT NULL,
	"value_delta" numeric(14, 2) DEFAULT '0' NOT NULL,
	"notes" varchar(300),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "investment_movements_amount_ck" CHECK ("investment_movements"."amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "investment_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"type" "investment_type" NOT NULL,
	"percent" numeric(5, 2) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "investment_targets_percent_ck" CHECK ("investment_targets"."percent" between 0 and 100)
);
--> statement-breakpoint
CREATE TABLE "investment_valuations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"investment_id" uuid NOT NULL,
	"date" date NOT NULL,
	"value" numeric(14, 2) NOT NULL,
	"invested" numeric(14, 2) NOT NULL,
	"source" "valuation_source" DEFAULT 'manual' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "investments" DROP CONSTRAINT "investments_invested_ck";--> statement-breakpoint
ALTER TABLE "bank_transactions" ADD COLUMN "investment_movement_id" uuid;--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "institution_name" varchar(80);--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "goal_id" uuid;--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "total_income" numeric(14, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "indexer" "investment_indexer";--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "rate" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "liquidity" "investment_liquidity";--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "liquidity_days" smallint;--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "risk" "investment_risk";--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "tax_exempt" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "ticker" varchar(20);--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "quantity" numeric(24, 8);--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "auto_quote" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "last_quote_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "investments" ADD COLUMN "external_id" varchar(64);--> statement-breakpoint
ALTER TABLE "investment_goals" ADD CONSTRAINT "investment_goals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "investment_movements" ADD CONSTRAINT "investment_movements_investment_id_investments_id_fk" FOREIGN KEY ("investment_id") REFERENCES "public"."investments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "investment_movements" ADD CONSTRAINT "investment_movements_bank_id_banks_id_fk" FOREIGN KEY ("bank_id") REFERENCES "public"."banks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "investment_targets" ADD CONSTRAINT "investment_targets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "investment_valuations" ADD CONSTRAINT "investment_valuations_investment_id_investments_id_fk" FOREIGN KEY ("investment_id") REFERENCES "public"."investments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "investment_goals_user_idx" ON "investment_goals" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "investment_movements_inv_idx" ON "investment_movements" USING btree ("investment_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX "investment_targets_type_uq" ON "investment_targets" USING btree ("user_id","type");--> statement-breakpoint
CREATE UNIQUE INDEX "investment_valuations_day_uq" ON "investment_valuations" USING btree ("investment_id","date");--> statement-breakpoint
ALTER TABLE "bank_transactions" ADD CONSTRAINT "bank_transactions_investment_movement_id_investment_movements_id_fk" FOREIGN KEY ("investment_movement_id") REFERENCES "public"."investment_movements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "investments" ADD CONSTRAINT "investments_goal_id_investment_goals_id_fk" FOREIGN KEY ("goal_id") REFERENCES "public"."investment_goals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "investments_external_uq" ON "investments" USING btree ("user_id","external_id");--> statement-breakpoint
ALTER TABLE "investments" ADD CONSTRAINT "investments_quantity_ck" CHECK ("investments"."quantity" is null or "investments"."quantity" >= 0);--> statement-breakpoint
ALTER TABLE "investments" ADD CONSTRAINT "investments_liquidity_days_ck" CHECK ("investments"."liquidity_days" is null or "investments"."liquidity_days" between 0 and 3650);--> statement-breakpoint
ALTER TABLE "investments" ADD CONSTRAINT "investments_invested_ck" CHECK ("investments"."invested_amount" >= 0);--> statement-breakpoint
-- Dados: investimentos criados antes desta versão ganham o aporte inicial e um ponto no histórico.
INSERT INTO "investment_movements" ("investment_id", "type", "date", "amount", "cost_delta", "value_delta")
SELECT "id", 'contribution', "start_date", "invested_amount", "invested_amount", "invested_amount"
FROM "investments" WHERE "invested_amount" > 0;--> statement-breakpoint
INSERT INTO "investment_valuations" ("investment_id", "date", "value", "invested", "source")
SELECT "id", (now() AT TIME ZONE 'America/Sao_Paulo')::date, "current_value", "invested_amount", 'manual'
FROM "investments";
