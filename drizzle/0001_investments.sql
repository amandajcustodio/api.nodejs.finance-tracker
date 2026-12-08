CREATE TYPE "public"."investment_type" AS ENUM('fixed_income', 'treasury', 'stocks', 'reits', 'funds', 'crypto', 'pension', 'savings', 'other');--> statement-breakpoint
CREATE TABLE "investments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bank_id" uuid,
	"name" varchar(140) NOT NULL,
	"type" "investment_type" NOT NULL,
	"invested_amount" numeric(14, 2) NOT NULL,
	"current_value" numeric(14, 2) NOT NULL,
	"start_date" date NOT NULL,
	"maturity_date" date,
	"notes" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "investments_invested_ck" CHECK ("investments"."invested_amount" > 0),
	CONSTRAINT "investments_current_ck" CHECK ("investments"."current_value" >= 0),
	CONSTRAINT "investments_maturity_ck" CHECK ("investments"."maturity_date" is null or "investments"."maturity_date" >= "investments"."start_date")
);
--> statement-breakpoint
ALTER TABLE "investments" ADD CONSTRAINT "investments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "investments" ADD CONSTRAINT "investments_bank_id_banks_id_fk" FOREIGN KEY ("bank_id") REFERENCES "public"."banks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "investments_user_idx" ON "investments" USING btree ("user_id");