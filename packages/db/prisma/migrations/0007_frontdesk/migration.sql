-- 0007_frontdesk: الحجوزات، وحدات الحجز (مع منع الحجز المزدوج)، نزلاء الحجز، الإقامات، التمديد

CREATE TYPE reservation_status AS ENUM ('tentative', 'confirmed', 'checked_in', 'checked_out', 'cancelled', 'no_show');
CREATE TYPE reservation_unit_status AS ENUM ('reserved', 'checked_in', 'checked_out', 'cancelled', 'no_show');
CREATE TYPE stay_status AS ENUM ('in_house', 'checked_out', 'cancelled');

-- ============================================================
CREATE TABLE reservations (
  id                    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id             uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  reservation_number    bigint NOT NULL,
  booking_type          text NOT NULL DEFAULT 'individual' CHECK (booking_type IN ('individual', 'group')),
  status                reservation_status NOT NULL DEFAULT 'tentative',
  source_id             uuid REFERENCES lookup_sources(id) ON DELETE RESTRICT,
  external_source_ref   text,
  purpose_id            uuid REFERENCES lookup_purposes(id) ON DELETE RESTRICT,
  rental_mode           rental_mode NOT NULL DEFAULT 'daily',
  check_in              timestamptz NOT NULL,
  check_out             timestamptz NOT NULL,
  nights                integer NOT NULL CHECK (nights >= 0),
  adults                smallint NOT NULL DEFAULT 1 CHECK (adults >= 0),
  children              smallint NOT NULL DEFAULT 0 CHECK (children >= 0),
  auto_extend           boolean NOT NULL DEFAULT false,
  end_date              date,
  end_date_hijri        text,
  guest_id              uuid REFERENCES guests(id) ON DELETE RESTRICT,
  company_id            uuid REFERENCES companies(id) ON DELETE RESTRICT,
  contract_id           uuid REFERENCES company_contracts(id) ON DELETE RESTRICT,
  currency              char(3) NOT NULL DEFAULT 'SAR',
  room_total            numeric(14,2) NOT NULL DEFAULT 0 CHECK (room_total >= 0),
  services_total        numeric(14,2) NOT NULL DEFAULT 0 CHECK (services_total >= 0),
  discount_type         discount_type,
  discount_value        numeric(14,2) CHECK (discount_value IS NULL OR discount_value >= 0),
  discount_amount       numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  penalty_total         numeric(14,2) NOT NULL DEFAULT 0 CHECK (penalty_total >= 0),
  subtotal              numeric(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  tax_amount            numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  total_amount          numeric(14,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  paid_amount           numeric(14,2) NOT NULL DEFAULT 0,
  balance               numeric(14,2) NOT NULL DEFAULT 0,
  discount_approved_by  uuid REFERENCES users(id) ON DELETE RESTRICT,
  notes                 text,
  cancellation_reason   text,
  cancelled_at          timestamptz,
  cancelled_by          uuid REFERENCES users(id) ON DELETE RESTRICT,
  checked_in_at         timestamptz,
  checked_out_at        timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz,
  version               integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_reservations_period CHECK (check_out > check_in),
  CONSTRAINT ck_reservations_discount_percent CHECK (discount_type IS DISTINCT FROM 'percent' OR discount_value IS NULL OR discount_value <= 100)
);
CREATE UNIQUE INDEX uq_reservations_branch_number ON reservations (branch_id, reservation_number);
CREATE INDEX ix_reservations_tenant_branch_status ON reservations (tenant_id, branch_id, status) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservations_tenant_branch_checkin ON reservations (tenant_id, branch_id, check_in) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservations_tenant_branch_checkout ON reservations (tenant_id, branch_id, check_out) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservations_open ON reservations (tenant_id, branch_id, check_in, check_out)
  WHERE status IN ('tentative', 'confirmed', 'checked_in') AND deleted_at IS NULL;
CREATE INDEX ix_reservations_guest ON reservations (guest_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservations_company ON reservations (company_id) WHERE company_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX ix_reservations_external_ref_trgm ON reservations USING gin (external_source_ref gin_trgm_ops);
COMMENT ON TABLE reservations IS 'رأس الحجز: التواريخ المخططة، الحالة، المصدر والغرض، الملخص المالي';
COMMENT ON COLUMN reservations.status IS 'tentative=مؤقت، confirmed=غير مؤقت، checked_in، checked_out، cancelled، no_show';
COMMENT ON COLUMN reservations.balance IS 'الرصيد: موجب = مدين على النزيل، سالب = دائن/رصيد له';

-- ============================================================
CREATE TABLE reservation_units (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  reservation_id  uuid NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
  unit_id         uuid NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  guest_id        uuid REFERENCES guests(id) ON DELETE RESTRICT,
  status          reservation_unit_status NOT NULL DEFAULT 'reserved',
  rental_mode     rental_mode NOT NULL DEFAULT 'daily',
  check_in        timestamptz NOT NULL,
  check_out       timestamptz NOT NULL,
  nights          integer NOT NULL DEFAULT 1 CHECK (nights >= 0),
  rate            numeric(14,2) NOT NULL DEFAULT 0 CHECK (rate >= 0),
  adults          smallint NOT NULL DEFAULT 1 CHECK (adults >= 0),
  children        smallint NOT NULL DEFAULT 0 CHECK (children >= 0),
  discount_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  notes           text,
  checked_in_at   timestamptz,
  checked_out_at  timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz,
  version         integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_reservation_units_period CHECK (check_out > check_in),
  -- القيد الحاكم لمنع الحجز المزدوج للوحدة على فترات متداخلة (ما لم يكن الحجز ملغى/عدم حضور)
  CONSTRAINT ex_reservation_units_no_overlap EXCLUDE USING gist (
    unit_id WITH =,
    tstzrange(check_in, check_out, '[)') WITH &&
  ) WHERE (status NOT IN ('cancelled', 'no_show'))
);
CREATE INDEX ix_reservation_units_reservation ON reservation_units (reservation_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservation_units_unit_period ON reservation_units USING gist (unit_id, tstzrange(check_in, check_out, '[)'));
CREATE INDEX ix_reservation_units_tenant_branch_dates ON reservation_units (tenant_id, branch_id, check_in, check_out) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservation_units_active ON reservation_units (tenant_id, branch_id, unit_id)
  WHERE status IN ('reserved', 'checked_in') AND deleted_at IS NULL;
COMMENT ON CONSTRAINT ex_reservation_units_no_overlap ON reservation_units IS 'يمنع حجز الوحدة لفترتين متداخلتين [check_in, check_out) إلا إذا كانت الحالة cancelled/no_show';
COMMENT ON TABLE reservation_units IS 'جدول وحدات الحجز: يمكن لعدة وحدات أن تنتمي لحجز واحد؛ القيد EXCLUDE على مستوى الوحدة';

-- ============================================================
CREATE TABLE reservation_guests (
  id                   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id            uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  reservation_id       uuid NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
  reservation_unit_id  uuid REFERENCES reservation_units(id) ON DELETE SET NULL,
  guest_id             uuid NOT NULL REFERENCES guests(id) ON DELETE RESTRICT,
  guest_role           text NOT NULL DEFAULT 'companion' CHECK (guest_role IN ('primary', 'companion')),
  is_primary           boolean NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid,
  updated_by           uuid,
  deleted_at           timestamptz,
  version              integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_reservation_guests ON reservation_guests (reservation_id, guest_id) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX uq_reservation_guests_primary ON reservation_guests (reservation_id) WHERE is_primary AND deleted_at IS NULL;
CREATE INDEX ix_reservation_guests_guest ON reservation_guests (guest_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservation_guests_tenant_branch ON reservation_guests (tenant_id, branch_id);

-- ============================================================
CREATE TABLE stays (
  id                   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id            uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  reservation_id       uuid NOT NULL REFERENCES reservations(id) ON DELETE RESTRICT,
  reservation_unit_id  uuid NOT NULL REFERENCES reservation_units(id) ON DELETE RESTRICT,
  unit_id              uuid NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  guest_id             uuid REFERENCES guests(id) ON DELETE RESTRICT,
  status               stay_status NOT NULL DEFAULT 'in_house',
  actual_check_in      timestamptz NOT NULL DEFAULT now(),
  expected_check_out   timestamptz NOT NULL,
  actual_check_out     timestamptz,
  adults               smallint NOT NULL DEFAULT 1 CHECK (adults >= 0),
  children             smallint NOT NULL DEFAULT 0 CHECK (children >= 0),
  notes                text,
  checked_in_by        uuid REFERENCES users(id) ON DELETE RESTRICT,
  checked_out_by       uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid,
  updated_by           uuid,
  deleted_at           timestamptz,
  version              integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_stays_period CHECK (expected_check_out > actual_check_in),
  CONSTRAINT ck_stays_actual_out CHECK (actual_check_out IS NULL OR actual_check_out >= actual_check_in)
);
CREATE UNIQUE INDEX uq_stays_unit_in_house ON stays (unit_id) WHERE status = 'in_house' AND deleted_at IS NULL;
CREATE INDEX ix_stays_tenant_branch_status ON stays (tenant_id, branch_id, status) WHERE deleted_at IS NULL;
CREATE INDEX ix_stays_reservation ON stays (reservation_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_stays_expected_checkout ON stays (tenant_id, branch_id, expected_check_out) WHERE status = 'in_house' AND deleted_at IS NULL;
CREATE INDEX ix_stays_guest ON stays (guest_id) WHERE guest_id IS NOT NULL;
COMMENT ON TABLE stays IS 'الإقامة الفعلية (تسكين/مغادرة) — قيد فريد يضمن إقامة واحدة نشطة لكل وحدة';
COMMENT ON COLUMN stays.expected_check_out IS 'تاريخ/وقت المغادرة المتوقع — يُحدَّث عند التمديد';

-- ============================================================
CREATE TABLE stay_extensions (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  stay_id         uuid NOT NULL REFERENCES stays(id) ON DELETE CASCADE,
  old_check_out   timestamptz NOT NULL,
  new_check_out   timestamptz NOT NULL,
  extra_amount    numeric(14,2) NOT NULL DEFAULT 0 CHECK (extra_amount >= 0),
  reason          text,
  approved_by     uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz,
  version         integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_stay_extensions_period CHECK (new_check_out > old_check_out)
);
CREATE INDEX ix_stay_extensions_stay ON stay_extensions (stay_id);
CREATE INDEX ix_stay_extensions_tenant_branch ON stay_extensions (tenant_id, branch_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['reservations','reservation_units','reservation_guests','stays','stay_extensions'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_row_audit()', 'trg_' || t || '_audit', t);
  END LOOP;
END $$;
