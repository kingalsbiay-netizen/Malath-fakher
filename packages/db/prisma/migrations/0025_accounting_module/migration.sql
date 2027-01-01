-- CreateEnum types if not exists
DO $$ BEGIN
    CREATE TYPE "gl_account_type" AS ENUM ('asset', 'liability', 'equity', 'revenue', 'expense');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE "gl_journal_status" AS ENUM ('draft', 'posted', 'cancelled');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

-- CreateAccountingTables
CREATE TABLE "gl_accounts" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "tenant_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "old_code" TEXT,
    "name_ar" TEXT NOT NULL,
    "name_en" TEXT,
    "type" "gl_account_type" NOT NULL,
    "statement_item" TEXT,
    "is_control" BOOLEAN NOT NULL DEFAULT false,
    "sub_ledger_type" TEXT,
    "parent_id" UUID,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" UUID,
    "updated_by" UUID,
    "deleted_at" TIMESTAMPTZ(6),
    "version" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "gl_accounts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "gl_accounts_code_key" UNIQUE ("code")
);

CREATE TABLE "gl_departments" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "tenant_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name_ar" TEXT NOT NULL,
    "name_en" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" UUID,
    "updated_by" UUID,
    "deleted_at" TIMESTAMPTZ(6),
    "version" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "gl_departments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "gl_departments_tenant_id_code_key" UNIQUE ("tenant_id", "code")
);

CREATE TABLE "gl_account_mappings" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "tenant_id" UUID NOT NULL,
    "branch_id" UUID,
    "department_id" UUID,
    "account_id" UUID NOT NULL,
    "is_allowed" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "gl_account_mappings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "gl_journal_entries" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "tenant_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "entry_number" BIGINT NOT NULL,
    "display_number" TEXT,
    "doc_type" TEXT NOT NULL,
    "doc_date" DATE NOT NULL,
    "description" TEXT NOT NULL,
    "status" "gl_journal_status" NOT NULL DEFAULT 'draft',
    "currency" CHAR(3) NOT NULL DEFAULT 'SAR',
    "total_debit" DECIMAL(14,2) NOT NULL,
    "total_credit" DECIMAL(14,2) NOT NULL,
    "reference_type" TEXT,
    "reference_id" UUID,
    "posted_at" TIMESTAMPTZ(6),
    "posted_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "gl_journal_entries_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "gl_journal_lines" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "tenant_id" UUID NOT NULL,
    "entry_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "department_id" UUID,
    "cash_box_id" UUID,
    "description" TEXT,
    "debit" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "credit" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "sub_ledger_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "gl_journal_lines_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "gl_posting_rules" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "tenant_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "debit_account_id" UUID NOT NULL,
    "credit_account_id" UUID NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "gl_posting_rules_pkey" PRIMARY KEY ("id")
);
