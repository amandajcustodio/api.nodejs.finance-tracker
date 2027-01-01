ALTER TABLE "holders" ADD COLUMN "monthly_salary" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "holders" ADD COLUMN "receives_13th" boolean DEFAULT true NOT NULL;