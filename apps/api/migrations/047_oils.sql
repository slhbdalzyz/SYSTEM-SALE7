-- Oils shops: an oil in sealed packs (1, 4, 5 litres) and loose from packs opened in the shop;
-- the car card by plate; technicians and their share of the services they do.

-- An oil sold loose: its base unit is the litre. 'fixed' = one loose price (the base unit's price);
-- 'pack' = the loose litre costs what the pack it is poured from says.
ALTER TABLE products ADD COLUMN loose_mode text CHECK (loose_mode IN ('fixed', 'pack'));
-- A service's share for whoever does it: a percent of its fee (basis points) or a fixed amount each.
ALTER TABLE products ADD COLUMN tech_kind text CHECK (tech_kind IN ('percent', 'fixed'));
ALTER TABLE products ADD COLUMN tech_value bigint NOT NULL DEFAULT 0 CHECK (tech_value >= 0);

-- A sealed pack of an oil sold loose, and its own price per loose litre ('pack' mode).
ALTER TABLE product_units ADD COLUMN is_pack boolean NOT NULL DEFAULT false;
ALTER TABLE product_units ADD COLUMN loose_price_minor bigint CHECK (loose_price_minor IS NULL OR loose_price_minor >= 0);

-- A pack opened in the shop: what it held, what is left, and what a litre of it cost.
CREATE TABLE oil_containers (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  unit_id uuid REFERENCES product_units(id) ON DELETE SET NULL,
  size_milli bigint NOT NULL CHECK (size_milli > 0),
  left_milli bigint NOT NULL CHECK (left_milli >= 0),
  cost_minor bigint NOT NULL DEFAULT 0,
  opened_at timestamptz NOT NULL DEFAULT now(),
  opened_by uuid REFERENCES users(id) ON DELETE SET NULL,
  sale_id uuid REFERENCES sales(id) ON DELETE SET NULL,
  -- Closed when empty, or by «خلصت» with what was left written off as loss.
  closed_at timestamptz,
  closed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  loss_milli bigint NOT NULL DEFAULT 0 CHECK (loss_milli >= 0),
  note text
);
CREATE INDEX oil_containers_open ON oil_containers (tenant_id, store_id, product_id) WHERE closed_at IS NULL;
CREATE INDEX oil_containers_tenant ON oil_containers (tenant_id, opened_at);

-- What each loose sale took from each container.
CREATE TABLE oil_pours (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  container_id uuid NOT NULL REFERENCES oil_containers(id) ON DELETE CASCADE,
  sale_id uuid NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  qty_milli bigint NOT NULL,
  cost_minor bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oil_pours_container ON oil_pours (container_id);
CREATE INDEX oil_pours_tenant ON oil_pours (tenant_id, created_at);

-- Sealed packs counted on the shelf: the difference from what the books say, per pack.
CREATE TABLE pack_counts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  unit_id uuid NOT NULL REFERENCES product_units(id) ON DELETE CASCADE,
  qty integer NOT NULL,
  note text,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pack_counts_unit ON pack_counts (tenant_id, store_id, unit_id);

-- The car card.
CREATE TABLE cars (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plate text NOT NULL,
  plate_key text NOT NULL,
  name text,
  owner_name text,
  phone text,
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  oil_product_id uuid REFERENCES products(id) ON DELETE SET NULL,
  oil_qty_milli bigint,
  filter_product_id uuid REFERENCES products(id) ON DELETE SET NULL,
  interval_km integer,
  interval_months integer,
  last_km integer,
  last_at timestamptz,
  next_km integer,
  next_at date,
  reminded_at timestamptz,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, plate_key)
);
CREATE INDEX cars_next ON cars (tenant_id, next_at);

CREATE TABLE car_visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  car_id uuid NOT NULL REFERENCES cars(id) ON DELETE CASCADE,
  sale_id uuid REFERENCES sales(id) ON DELETE CASCADE,
  km integer,
  changed boolean NOT NULL DEFAULT false,
  items text,
  total_minor bigint NOT NULL DEFAULT 0,
  at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sale_id)
);
CREATE INDEX car_visits_car ON car_visits (car_id, at);

-- Technicians are staff (with or without a login); their own default share, and one per service.
ALTER TABLE users ADD COLUMN technician boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN phone text;
ALTER TABLE users ADD COLUMN tech_kind text CHECK (tech_kind IN ('percent', 'fixed'));
ALTER TABLE users ADD COLUMN tech_value bigint NOT NULL DEFAULT 0 CHECK (tech_value >= 0);

CREATE TABLE technician_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('percent', 'fixed')),
  value bigint NOT NULL CHECK (value >= 0),
  UNIQUE (user_id, product_id)
);

-- Each technician's share of each service line (negative for a return).
CREATE TABLE technician_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id uuid REFERENCES stores(id) ON DELETE SET NULL,
  sale_id uuid NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  line_id uuid REFERENCES sale_lines(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id uuid REFERENCES products(id) ON DELETE SET NULL,
  name text NOT NULL,
  qty_milli bigint NOT NULL,
  base_minor bigint NOT NULL,
  part_bp integer NOT NULL,
  amount_minor bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX technician_shares_user ON technician_shares (tenant_id, user_id, created_at);
CREATE INDEX technician_shares_sale ON technician_shares (sale_id);

ALTER TABLE payroll_entries DROP CONSTRAINT IF EXISTS payroll_entries_kind_check;
ALTER TABLE payroll_entries ADD CONSTRAINT payroll_entries_kind_check CHECK (kind IN ('bonus', 'return', 'purchase', 'advance', 'late', 'absence', 'unpaid_leave', 'deduction', 'paid_leave', 'payment', 'commission', 'commission_back'));

CREATE FUNCTION pos_oils_departments(tid uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO categories (tenant_id, name, icon, sort)
  SELECT tid, d.name, d.icon, d.sort FROM (VALUES
    ('زيوت محرك', '🛢️', 1), ('زيوت قير وفرامل', '⚙️', 2), ('فلاتر', '🧰', 3), ('سوائل وماء رديتر', '💧', 4),
    ('شحوم وإضافات', '🧴', 5), ('خدمات', '🛠️', 6), ('إكسسوارات', '✨', 7)
  ) AS d(name, icon, sort)
  ON CONFLICT (tenant_id, name) DO NOTHING;
$$;
