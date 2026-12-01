CREATE TYPE "public"."categoria_tipo" AS ENUM('RECEITA', 'DESPESA');--> statement-breakpoint
CREATE TYPE "public"."despesa_parcela_status" AS ENUM('PENDENTE', 'PAGA', 'CANCELADA');--> statement-breakpoint
CREATE TYPE "public"."lancamento_tipo" AS ENUM('UNICA', 'PARCELADA', 'FIXA');--> statement-breakpoint
CREATE TYPE "public"."movimentacao_origem" AS ENUM('MANUAL', 'PLUGGY');--> statement-breakpoint
CREATE TYPE "public"."movimentacao_tipo" AS ENUM('ENTRADA', 'SAIDA');--> statement-breakpoint
CREATE TYPE "public"."periodicidade" AS ENUM('MENSAL', 'BIMESTRAL', 'TRIMESTRAL', 'SEMESTRAL', 'ANUAL');--> statement-breakpoint
CREATE TYPE "public"."push_plataforma" AS ENUM('WEB', 'ANDROID');--> statement-breakpoint
CREATE TYPE "public"."receita_parcela_status" AS ENUM('PENDENTE', 'RECEBIDA', 'CANCELADA');--> statement-breakpoint
CREATE TABLE "banco" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"usuario_id" uuid NOT NULL,
	"nome" varchar(120) NOT NULL,
	"saldo_inicial" numeric(14, 2) DEFAULT '0' NOT NULL,
	"saldo_atual" numeric(14, 2) DEFAULT '0' NOT NULL,
	"ativo" boolean DEFAULT true NOT NULL,
	"pluggy_account_id" varchar(64),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cartao" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"usuario_id" uuid NOT NULL,
	"banco_id" uuid,
	"nome" varchar(80) NOT NULL,
	"final" varchar(4),
	"limite" numeric(14, 2),
	"dia_fechamento" smallint,
	"dia_vencimento" smallint,
	"ativo" boolean DEFAULT true NOT NULL,
	"pluggy_account_id" varchar(64),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cartao_dia_fechamento_ck" CHECK ("cartao"."dia_fechamento" between 1 and 31),
	CONSTRAINT "cartao_dia_vencimento_ck" CHECK ("cartao"."dia_vencimento" between 1 and 31),
	CONSTRAINT "cartao_final_ck" CHECK ("cartao"."final" ~ '^[0-9]{4}$')
);
--> statement-breakpoint
CREATE TABLE "categoria" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"usuario_id" uuid NOT NULL,
	"nome" varchar(80) NOT NULL,
	"tipo" "categoria_tipo" NOT NULL,
	"ativo" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "despesa" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"usuario_id" uuid NOT NULL,
	"categoria_id" uuid NOT NULL,
	"cartao_id" uuid,
	"nome" varchar(140) NOT NULL,
	"tipo" "lancamento_tipo" NOT NULL,
	"valor_total" numeric(14, 2) NOT NULL,
	"qtd_parcelas" integer DEFAULT 1 NOT NULL,
	"periodicidade" "periodicidade",
	"observacoes" text,
	"ativa" boolean DEFAULT true NOT NULL,
	"id_externo" varchar(64),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "despesa_valor_ck" CHECK ("despesa"."valor_total" > 0),
	CONSTRAINT "despesa_qtd_ck" CHECK ("despesa"."qtd_parcelas" between 1 and 480)
);
--> statement-breakpoint
CREATE TABLE "despesa_parcela" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"despesa_id" uuid NOT NULL,
	"banco_id" uuid,
	"numero_parcela" integer NOT NULL,
	"valor" numeric(14, 2) NOT NULL,
	"data_vencimento" date NOT NULL,
	"data_pagamento" date,
	"status" "despesa_parcela_status" DEFAULT 'PENDENTE' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "despesa_parcela_valor_ck" CHECK ("despesa_parcela"."valor" >= 0)
);
--> statement-breakpoint
CREATE TABLE "dispositivo_push" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"usuario_id" uuid NOT NULL,
	"plataforma" "push_plataforma" NOT NULL,
	"token" text NOT NULL,
	"assinatura" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integracao_pluggy" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"usuario_id" uuid NOT NULL,
	"client_id" varchar(100) NOT NULL,
	"client_secret_cifrado" text NOT NULL,
	"item_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"consentimento_expira_em" timestamp with time zone,
	"ultima_sincronizacao" timestamp with time zone,
	"ultimo_erro" varchar(300),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "movimentacao_bancaria" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"banco_id" uuid NOT NULL,
	"despesa_parcela_id" uuid,
	"receita_parcela_id" uuid,
	"tipo" "movimentacao_tipo" NOT NULL,
	"valor" numeric(14, 2) NOT NULL,
	"data_movimentacao" timestamp with time zone NOT NULL,
	"descricao" varchar(300),
	"origem" "movimentacao_origem" DEFAULT 'MANUAL' NOT NULL,
	"id_externo" varchar(64),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mov_valor_ck" CHECK ("movimentacao_bancaria"."valor" > 0),
	CONSTRAINT "mov_uma_parcela_ck" CHECK ("movimentacao_bancaria"."despesa_parcela_id" is null or "movimentacao_bancaria"."receita_parcela_id" is null)
);
--> statement-breakpoint
CREATE TABLE "notificacao_enviada" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"usuario_id" uuid NOT NULL,
	"chave" varchar(120) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "receita" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"usuario_id" uuid NOT NULL,
	"categoria_id" uuid NOT NULL,
	"nome" varchar(140) NOT NULL,
	"tipo" "lancamento_tipo" NOT NULL,
	"valor_total" numeric(14, 2) NOT NULL,
	"qtd_parcelas" integer DEFAULT 1 NOT NULL,
	"periodicidade" "periodicidade",
	"observacoes" text,
	"ativa" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receita_valor_ck" CHECK ("receita"."valor_total" > 0),
	CONSTRAINT "receita_qtd_ck" CHECK ("receita"."qtd_parcelas" between 1 and 480)
);
--> statement-breakpoint
CREATE TABLE "receita_parcela" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"receita_id" uuid NOT NULL,
	"banco_id" uuid,
	"numero_parcela" integer NOT NULL,
	"valor" numeric(14, 2) NOT NULL,
	"data_vencimento" date NOT NULL,
	"data_pagamento" date,
	"status" "receita_parcela_status" DEFAULT 'PENDENTE' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receita_parcela_valor_ck" CHECK ("receita_parcela"."valor" >= 0)
);
--> statement-breakpoint
CREATE TABLE "sessao" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"usuario_id" uuid NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"expira_em" timestamp with time zone NOT NULL,
	"revogada_em" timestamp with time zone,
	"user_agent" varchar(300),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usuario" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"nome" varchar(120) NOT NULL,
	"email" varchar(254) NOT NULL,
	"senha" text NOT NULL,
	"ativo" boolean DEFAULT true NOT NULL,
	"excluido_em" timestamp with time zone,
	"tentativas_falhas" integer DEFAULT 0 NOT NULL,
	"bloqueado_ate" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "banco" ADD CONSTRAINT "banco_usuario_id_usuario_id_fk" FOREIGN KEY ("usuario_id") REFERENCES "public"."usuario"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cartao" ADD CONSTRAINT "cartao_usuario_id_usuario_id_fk" FOREIGN KEY ("usuario_id") REFERENCES "public"."usuario"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cartao" ADD CONSTRAINT "cartao_banco_id_banco_id_fk" FOREIGN KEY ("banco_id") REFERENCES "public"."banco"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "categoria" ADD CONSTRAINT "categoria_usuario_id_usuario_id_fk" FOREIGN KEY ("usuario_id") REFERENCES "public"."usuario"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "despesa" ADD CONSTRAINT "despesa_usuario_id_usuario_id_fk" FOREIGN KEY ("usuario_id") REFERENCES "public"."usuario"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "despesa" ADD CONSTRAINT "despesa_categoria_id_categoria_id_fk" FOREIGN KEY ("categoria_id") REFERENCES "public"."categoria"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "despesa" ADD CONSTRAINT "despesa_cartao_id_cartao_id_fk" FOREIGN KEY ("cartao_id") REFERENCES "public"."cartao"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "despesa_parcela" ADD CONSTRAINT "despesa_parcela_despesa_id_despesa_id_fk" FOREIGN KEY ("despesa_id") REFERENCES "public"."despesa"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "despesa_parcela" ADD CONSTRAINT "despesa_parcela_banco_id_banco_id_fk" FOREIGN KEY ("banco_id") REFERENCES "public"."banco"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispositivo_push" ADD CONSTRAINT "dispositivo_push_usuario_id_usuario_id_fk" FOREIGN KEY ("usuario_id") REFERENCES "public"."usuario"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integracao_pluggy" ADD CONSTRAINT "integracao_pluggy_usuario_id_usuario_id_fk" FOREIGN KEY ("usuario_id") REFERENCES "public"."usuario"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "movimentacao_bancaria" ADD CONSTRAINT "movimentacao_bancaria_banco_id_banco_id_fk" FOREIGN KEY ("banco_id") REFERENCES "public"."banco"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "movimentacao_bancaria" ADD CONSTRAINT "movimentacao_bancaria_despesa_parcela_id_despesa_parcela_id_fk" FOREIGN KEY ("despesa_parcela_id") REFERENCES "public"."despesa_parcela"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "movimentacao_bancaria" ADD CONSTRAINT "movimentacao_bancaria_receita_parcela_id_receita_parcela_id_fk" FOREIGN KEY ("receita_parcela_id") REFERENCES "public"."receita_parcela"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notificacao_enviada" ADD CONSTRAINT "notificacao_enviada_usuario_id_usuario_id_fk" FOREIGN KEY ("usuario_id") REFERENCES "public"."usuario"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receita" ADD CONSTRAINT "receita_usuario_id_usuario_id_fk" FOREIGN KEY ("usuario_id") REFERENCES "public"."usuario"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receita" ADD CONSTRAINT "receita_categoria_id_categoria_id_fk" FOREIGN KEY ("categoria_id") REFERENCES "public"."categoria"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receita_parcela" ADD CONSTRAINT "receita_parcela_receita_id_receita_id_fk" FOREIGN KEY ("receita_id") REFERENCES "public"."receita"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receita_parcela" ADD CONSTRAINT "receita_parcela_banco_id_banco_id_fk" FOREIGN KEY ("banco_id") REFERENCES "public"."banco"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessao" ADD CONSTRAINT "sessao_usuario_id_usuario_id_fk" FOREIGN KEY ("usuario_id") REFERENCES "public"."usuario"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "banco_usuario_idx" ON "banco" USING btree ("usuario_id");--> statement-breakpoint
CREATE UNIQUE INDEX "banco_pluggy_uq" ON "banco" USING btree ("usuario_id","pluggy_account_id");--> statement-breakpoint
CREATE INDEX "cartao_usuario_idx" ON "cartao" USING btree ("usuario_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cartao_pluggy_uq" ON "cartao" USING btree ("usuario_id","pluggy_account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "categoria_nome_uq" ON "categoria" USING btree ("usuario_id",lower("nome"),"tipo");--> statement-breakpoint
CREATE INDEX "despesa_usuario_idx" ON "despesa" USING btree ("usuario_id");--> statement-breakpoint
CREATE UNIQUE INDEX "despesa_externo_uq" ON "despesa" USING btree ("usuario_id","id_externo");--> statement-breakpoint
CREATE UNIQUE INDEX "despesa_parcela_numero_uq" ON "despesa_parcela" USING btree ("despesa_id","numero_parcela");--> statement-breakpoint
CREATE INDEX "despesa_parcela_venc_idx" ON "despesa_parcela" USING btree ("status","data_vencimento");--> statement-breakpoint
CREATE UNIQUE INDEX "dispositivo_token_uq" ON "dispositivo_push" USING btree ("token");--> statement-breakpoint
CREATE INDEX "dispositivo_usuario_idx" ON "dispositivo_push" USING btree ("usuario_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integracao_pluggy_usuario_uq" ON "integracao_pluggy" USING btree ("usuario_id");--> statement-breakpoint
CREATE INDEX "mov_banco_data_idx" ON "movimentacao_bancaria" USING btree ("banco_id","data_movimentacao");--> statement-breakpoint
CREATE UNIQUE INDEX "mov_externo_uq" ON "movimentacao_bancaria" USING btree ("banco_id","id_externo");--> statement-breakpoint
CREATE UNIQUE INDEX "notificacao_chave_uq" ON "notificacao_enviada" USING btree ("usuario_id","chave");--> statement-breakpoint
CREATE INDEX "receita_usuario_idx" ON "receita" USING btree ("usuario_id");--> statement-breakpoint
CREATE UNIQUE INDEX "receita_parcela_numero_uq" ON "receita_parcela" USING btree ("receita_id","numero_parcela");--> statement-breakpoint
CREATE INDEX "receita_parcela_venc_idx" ON "receita_parcela" USING btree ("status","data_vencimento");--> statement-breakpoint
CREATE UNIQUE INDEX "sessao_token_uq" ON "sessao" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "sessao_usuario_idx" ON "sessao" USING btree ("usuario_id");--> statement-breakpoint
CREATE UNIQUE INDEX "usuario_email_uq" ON "usuario" USING btree (lower("email"));