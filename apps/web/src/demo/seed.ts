// The demo shop: same data as `pnpm seed` on the server, made the first time the demo opens.
import bcrypt from "bcryptjs";
import { ean13CheckDigit } from "@pos/shared";
import { hashToken } from "../../../api/src/auth";

export const DEMO_DEVICE_TOKEN = "d".repeat(64);
export const DEMO_CHECKER_TOKEN = "c".repeat(64);
export const DEMO_KITCHEN_TOKEN = "e".repeat(64);

interface Q {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export async function seedDemo(db: Q) {
  if ((await db.query(`SELECT 1 FROM users LIMIT 1`)).rows.length) {
    await addPriceChecker(db);
    await addPlatform(db);
    await addPlatformPro(db);
    await addSuppliers(db);
    await addBranch(db);
    await addOffers(db);
    await addOwnerDemo(db);
    await addClothing(db);
    await addPharmacy(db);
    await addButcher(db);
    return addRestaurant(db);
  }
  const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0]?.id as string;
  const hash = (s: string) => bcrypt.hash(s, 8);

  const tid = await one(`INSERT INTO tenants (name) VALUES ('سوبرماركت التجربة') RETURNING id`);
  const sid = await one(`INSERT INTO stores (tenant_id, name, address, receipt_footer) VALUES ($1,'الفرع الرئيسي','طرابلس','شكراً لزيارتكم') RETURNING id`, [tid]);
  await db.query(`INSERT INTO users (tenant_id, name, email, password_hash, pin_hash, role) VALUES ($1,'المالك','owner@demo.ly',$2,$3,'owner')`, [tid, await hash("demo12345"), await hash("9999")]);
  await db.query(`INSERT INTO users (tenant_id, name, pin_hash, role, job_title, salary_minor, hired_on) VALUES ($1,'أحمد الكاشير',$2,'cashier','كاشير',900000,'2025-03-01')`, [tid, await hash("1234")]);
  await db.query(
    `INSERT INTO users (tenant_id, name, email, password_hash, pin_hash, role, job_title, salary_minor, hired_on) VALUES
       ($1,'منى المحاسبة','mona@demo.ly',$2,NULL,'accountant','محاسبة',1200000,'2024-09-15'),
       ($1,'خالد','khaled@demo.ly',$2,$3,'data_entry','مدخل بيانات',800000,'2026-01-10')`,
    [tid, await hash("demo12345"), await hash("2222")],
  );
  await db.query(`INSERT INTO devices (tenant_id, store_id, name, prefix, token_hash) VALUES ($1,$2,'كاشير 1','P1',$3)`, [tid, sid, hashToken(DEMO_DEVICE_TOKEN)]);
  await addPriceChecker(db);
  await addPlatform(db);
  await addPlatformPro(db);
  await db.query(`INSERT INTO customers (tenant_id, name, phone, credit_limit_minor) VALUES ($1,'محمد الطرابلسي','0912345678',200000), ($1,'مطعم الواحة','0923456789',NULL)`, [tid]);
  // Points are on, and a regular customer already has some to spend.
  await db.query(`UPDATE tenants SET loyalty = '{"enabled": true, "earnMinorPerPoint": 1000, "pointValueMinor": 10, "minRedeemPoints": 100}' WHERE id = $1`, [tid]);
  await db.query(
    `INSERT INTO loyalty_entries (tenant_id, customer_id, points, kind, note) SELECT $1, id, 350, 'adjust', 'رصيد افتتاحي' FROM customers WHERE tenant_id = $1 AND phone = '0912345678'`,
    [tid],
  );

  // The same departments a new shop gets at sign-up.
  await db.query(`SELECT pos_default_departments($1)`, [tid]);
  const cat = (n: string) => one(`SELECT id FROM categories WHERE tenant_id = $1 AND name = $2`, [tid, n]);
  const drinks = await cat("المشروبات");
  const dairy = await cat("الألبان والأجبان");
  const veg = await cat("الخضروات والفواكه");
  const meat = await cat("اللحوم والدواجن");
  const pantry = await cat("المواد الغذائية");

  type U = { name: string; factor: number; price: number; barcodes: string[] };
  const product = async (name: string, categoryId: string, cost: number, units: U[], scaleCode: string | null = null) => {
    const pid = await one(
      `INSERT INTO products (tenant_id, name, category_id, is_weighted, scale_code, cost_minor, min_stock_milli) VALUES ($1,$2,$3,$4,$5,$6,10000) RETURNING id`,
      [tid, name, categoryId, scaleCode !== null, scaleCode, cost],
    );
    for (const [i, u] of units.entries()) {
      const uid = await one(
        `INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [tid, pid, u.name, u.factor, u.price, i === 0],
      );
      for (const b of u.barcodes) await db.query(`INSERT INTO barcodes (tenant_id, unit_id, code) VALUES ($1,$2,$3)`, [tid, uid, b]);
    }
    await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, note) VALUES ($1,$2,$3,100000,'adjust','رصيد افتتاحي')`, [tid, sid, pid]);
  };
  await product("مياه معدنية 1.5 لتر", drinks, 400, [
    { name: "قنينة", factor: 1000, price: 750, barcodes: ["6191234500011"] },
    { name: "شد 6", factor: 6000, price: 4000, barcodes: ["6191234500028"] },
  ]);
  await product("بيبسي علبة 330 مل", drinks, 900, [
    { name: "علبة", factor: 1000, price: 1500, barcodes: ["6191234500035"] },
    { name: "كرتونة 24", factor: 24000, price: 32000, barcodes: ["6191234500042"] },
  ]);
  await product("حليب طازج 1 لتر", dairy, 2800, [{ name: "علبة", factor: 1000, price: 3500, barcodes: ["6191234500059"] }]);
  await product("ياغورت فراولة", dairy, 600, [{ name: "علبة", factor: 1000, price: 1000, barcodes: ["6191234500066"] }]);
  await product("جبنة مثلثات 8 قطع", dairy, 3200, [{ name: "علبة", factor: 1000, price: 4250, barcodes: ["6191234500073"] }]);
  await product("مكرونة 500 جم", pantry, 900, [
    { name: "كيس", factor: 1000, price: 1250, barcodes: ["6191234500080"] },
    { name: "كرتونة 20", factor: 20000, price: 23000, barcodes: ["6191234500097"] },
  ]);
  await product("زيت زيتون 1 لتر", pantry, 14000, [{ name: "قنينة", factor: 1000, price: 18500, barcodes: ["6191234500103"] }]);
  await product("سكر 1 كجم", pantry, 2600, [{ name: "كيس", factor: 1000, price: 3250, barcodes: ["6191234500110"] }]);
  await product("طماطم", veg, 2000, [{ name: "كيلو", factor: 1000, price: 3500, barcodes: [] }], "00101");
  await product("بطاطا", veg, 1500, [{ name: "كيلو", factor: 1000, price: 2500, barcodes: [] }], "00102");
  await product("موز", veg, 4000, [{ name: "كيلو", factor: 1000, price: 5500, barcodes: [] }], "00103");
  await product("لحم غنمي", meat, 38000, [{ name: "كيلو", factor: 1000, price: 48000, barcodes: [] }], "00201");
  await product("دجاج كامل", meat, 9000, [{ name: "كيلو", factor: 1000, price: 12500, barcodes: [] }], "00202");
  // Sold without a barcode: bread, bags, mixed vegetables. They get till keys below.
  await product("خبز", pantry, 200, [{ name: "رغيف", factor: 1000, price: 250, barcodes: [] }, { name: "كيس 10", factor: 10000, price: 2250, barcodes: [] }]);
  await product("كيس بلاستيك", pantry, 20, [{ name: "كيس", factor: 1000, price: 100, barcodes: [] }]);
  await product("خضرة متنوعة", veg, 0, [{ name: "قطعة", factor: 1000, price: 1000, barcodes: [] }]);
  await addQuickKeys(db, tid);
  await addSuppliers(db);
  await addBranch(db);
  await addOffers(db);
  await addOwnerDemo(db);
  await addClothing(db);
  await addPharmacy(db);
  await addButcher(db);
  await addRestaurant(db);
  await addElectronics(db);
  await addBuilding(db);
  await addOils(db);
}

/**
 * An oils corner (the demo bar switches the type): engine oils in 1, 4 and 5 litre packs sold sealed or
 * loose from open gallons, filters, the oil-change service, two technicians and a car due for a change.
 */
async function addOils(db: Q) {
  if ((await db.query(`SELECT 1 FROM oil_containers LIMIT 1`)).rows.length) return;
  const dev = (await db.query(`SELECT tenant_id AS tid, store_id AS sid FROM devices WHERE kind = 'pos' ORDER BY created_at LIMIT 1`)).rows[0];
  if (!dev) return;
  const { tid, sid } = dev;
  const cat = async (name: string, icon: string, sort: number) =>
    (await db.query(`INSERT INTO categories (tenant_id, name, icon, sort) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`, [tid, name, icon, sort])).rows[0]?.id
      ?? (await db.query(`SELECT id FROM categories WHERE tenant_id = $1 AND name = $2`, [tid, name])).rows[0].id;
  const oils = await cat("زيوت محرك", "🛢️", 60);
  const filters = await cat("فلاتر", "🧰", 61);
  const services = await cat("خدمات", "🛠️", 62);
  // name, cost per litre, loose price per litre, mode, packs [name, litres, price, barcode, sealed, loose price], open [pack index, litres left]
  const items: [string, number, number, "fixed" | "pack", [string, number, number, string, number, number | null][], [number, number][]][] = [
    ["رافينول 10W-40", 14000, 23000, "fixed", [["علبة 1 لتر", 1, 22000, "4014835000011", 24, null], ["جالون 4 لتر", 4, 75000, "4014835000044", 10, null], ["جالون 5 لتر", 5, 90000, "4014835000059", 6, null]], [[1, 1500], [2, 4200]]],
    ["شل هيلكس 5W-30", 18000, 26000, "pack", [["علبة 1 لتر", 1, 28000, "5011987000011", 18, 27000], ["جالون 4 لتر", 4, 96000, "5011987000044", 8, 25000]], [[1, 2750]]],
    ["توتال 20W-50", 10000, 15000, "fixed", [["جالون 4 لتر", 4, 55000, "3425901000044", 12, null], ["جالون 5 لتر", 5, 66000, "3425901000059", 5, null]], [[0, 800]]],
  ];
  const oilIds: string[] = [];
  for (const [name, cost, loose, mode, packs, open] of items) {
    const pid = (await db.query(`INSERT INTO products (tenant_id, name, category_id, cost_minor, loose_mode, min_stock_milli) VALUES ($1,$2,$3,$4,$5,8000) RETURNING id`, [tid, name, oils, cost, mode])).rows[0].id;
    oilIds.push(pid);
    await db.query(`INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base) VALUES ($1,$2,'لتر فرط',1000,$3,true)`, [tid, pid, loose]);
    let litresMilli = 0;
    const units: string[] = [];
    for (const [pname, size, price, code, sealed, lp] of packs) {
      const uid = (await db.query(`INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base, is_pack, loose_price_minor) VALUES ($1,$2,$3,$4,$5,false,true,$6) RETURNING id`, [tid, pid, pname, size * 1000, price, lp])).rows[0].id;
      units.push(uid);
      await db.query(`INSERT INTO barcodes (tenant_id, unit_id, code) VALUES ($1,$2,$3)`, [tid, uid, code]);
      await db.query(`INSERT INTO pack_counts (tenant_id, store_id, unit_id, qty, note) VALUES ($1,$2,$3,$4,'رصيد أول المدة')`, [tid, sid, uid, sealed]);
      litresMilli += sealed * size * 1000;
    }
    for (const [i, left] of open) {
      const size = packs[i][1] * 1000;
      // Opened ones were counted in the pack_counts above, then taken off the sealed shelf.
      await db.query(`INSERT INTO pack_counts (tenant_id, store_id, unit_id, qty, note) VALUES ($1,$2,$3,1,'رصيد أول المدة')`, [tid, sid, units[i]]);
      await db.query(
        `INSERT INTO oil_containers (id, tenant_id, store_id, product_id, unit_id, size_milli, left_milli, cost_minor, opened_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() - interval '2 days')`,
        [crypto.randomUUID(), tid, sid, pid, units[i], size, left, cost],
      );
      litresMilli += left;
    }
    await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind) VALUES ($1,$2,$3,$4,'adjust')`, [tid, sid, pid, litresMilli]);
  }
  const filterIds: string[] = [];
  for (const [name, price, cost, code] of [["فلتر زيت تويوتا", 25000, 14000, "4009026000011"], ["فلتر زيت هيونداي/كيا", 22000, 12000, "4009026000028"]] as [string, number, number, string][]) {
    const pid = (await db.query(`INSERT INTO products (tenant_id, name, category_id, cost_minor) VALUES ($1,$2,$3,$4) RETURNING id`, [tid, name, filters, cost])).rows[0].id;
    filterIds.push(pid);
    const uid = (await db.query(`INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base) VALUES ($1,$2,'حبة',1000,$3,true) RETURNING id`, [tid, pid, price])).rows[0].id;
    await db.query(`INSERT INTO barcodes (tenant_id, unit_id, code) VALUES ($1,$2,$3)`, [tid, uid, code]);
    await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind) VALUES ($1,$2,$3,30000,'adjust')`, [tid, sid, pid]);
  }
  // Labour: 30% of the oil change to whoever does it, a fixed 5 dinars a wash.
  let change = "";
  for (const [name, price, kind, value] of [["تغيير زيت (أجرة)", 15000, "percent", 3000], ["غسيل محرك", 20000, "fixed", 5000], ["تشحيم", 10000, "percent", 3000]] as [string, number, string, number][]) {
    const pid = (await db.query(`INSERT INTO products (tenant_id, name, category_id, is_service, quick, tech_kind, tech_value) VALUES ($1,$2,$3,true,true,$4,$5) RETURNING id`, [tid, name, services, kind, value])).rows[0].id;
    if (!change) change = pid;
    await db.query(`INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base) VALUES ($1,$2,'خدمة',1000,$3,true)`, [tid, pid, price]);
  }
  for (const [name, phone] of [["محمد", "0911112233"], ["علي", "0922223344"]]) {
    await db.query(`INSERT INTO users (tenant_id, name, role, job_title, permissions, technician, phone) VALUES ($1,$2,'cashier','فني','{}',true,$3)`, [tid, name, phone]);
  }
  await db.query(`UPDATE tenants SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{oils}', $2::jsonb) WHERE id = $1`, [tid, JSON.stringify({ serviceProductId: change })]);
  // Two cars: one changed last month, one overdue.
  const cars: [string, string, string, string, number, number, string, number][] = [
    ["5-123456", "هيونداي أكسنت 2015", "سالم", "0913334455", 4, 1, "2026-09-10", 118000],
    ["8-654321", "تويوتا كورولا 2018", "خالد", "0924445566", 4, 0, "2026-11-05", 86000],
  ];
  for (const [plate, car, owner, phone, qty, f, last, km] of cars) {
    const at = new Date(`${last}T09:00:00Z`);
    const next = new Date(at); next.setUTCMonth(next.getUTCMonth() + 3);
    await db.query(
      `INSERT INTO cars (id, tenant_id, plate, plate_key, name, owner_name, phone, oil_product_id, oil_qty_milli, filter_product_id, interval_km, interval_months, last_km, last_at, next_km, next_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,5000,3,$11,$12,$13,$14)`,
      [crypto.randomUUID(), tid, plate, plate.replace(/-/g, ""), car, owner, phone, oilIds[f], qty * 1000, filterIds[f], km, at.toISOString(), km + 5000, next.toISOString().slice(0, 10)],
    );
  }
}

/**
 * A building-materials corner (the demo bar switches the type): cement, steel, pipes and tiles with
 * contractor prices, a contractor on account, a bathroom set and a quote waiting to be sold.
 */
async function addBuilding(db: Q) {
  if ((await db.query(`SELECT 1 FROM quotes LIMIT 1`)).rows.length) return;
  const dev = (await db.query(`SELECT tenant_id AS tid, store_id AS sid FROM devices WHERE kind = 'pos' ORDER BY created_at LIMIT 1`)).rows[0];
  if (!dev) return;
  const { tid, sid } = dev;
  const cat = async (name: string, icon: string, sort: number) =>
    (await db.query(`INSERT INTO categories (tenant_id, name, icon, sort) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`, [tid, name, icon, sort])).rows[0]?.id
      ?? (await db.query(`SELECT id FROM categories WHERE tenant_id = $1 AND name = $2`, [tid, name])).rows[0].id;
  const cement = await cat("أسمنت وحديد", "🧱", 70);
  const pipes = await cat("مواسير وتمديدات", "🔧", 71);
  const sanit = await cat("أدوات صحية", "🚿", 72);
  // name, department, unit, price, contractor price, cost, stock, shelf
  const items: [string, string, string, number, number, number, number, string][] = [
    ["أسمنت بورتلاندي 50 كغ", cement, "شكارة", 42000, 39000, 35000, 400, "الحوش"],
    ["حديد تسليح 12 مم", cement, "قضيب", 38000, 35500, 31000, 300, "الحوش"],
    ["ماسورة PPR 25 مم", pipes, "متر", 6500, 5800, 4000, 500, "رف B1"],
    ["كوع PPR 25 مم", pipes, "حبة", 1500, 1200, 700, 800, "رف B2"],
    ["خلاط مغسلة كروم", sanit, "حبة", 95000, 85000, 65000, 25, "رف C1"],
    ["مرحاض أرضي أبيض", sanit, "حبة", 180000, 165000, 130000, 12, "المخزن"],
  ];
  const ids: Record<string, { pid: string; uid: string; price: number }> = {};
  for (const [name, category, unit, price, contractor, cost, stock, shelf] of items) {
    const pid = (await db.query(`INSERT INTO products (tenant_id, name, category_id, cost_minor, location) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [tid, name, category, cost, shelf])).rows[0].id;
    const uid = (await db.query(`INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base) VALUES ($1,$2,$3,1000,$4,true) RETURNING id`, [tid, pid, unit, price])).rows[0].id;
    await db.query(`INSERT INTO unit_prices (unit_id, tenant_id, tier, price_minor) VALUES ($1,$2,'contractor',$3)`, [uid, tid, contractor]);
    await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind) VALUES ($1,$2,$3,$4,'adjust')`, [tid, sid, pid, stock * 1000]);
    ids[name] = { pid, uid, price };
  }
  const cust = (await db.query(`INSERT INTO customers (tenant_id, name, phone, credit_limit_minor, price_tier) VALUES ($1,'شركة البناء الحديث','0915550101',50000000,'contractor') RETURNING id`, [tid])).rows[0].id;
  const kit = ["ماسورة PPR 25 مم", "كوع PPR 25 مم", "خلاط مغسلة كروم", "مرحاض أرضي أبيض"].map((n, i) => ({ productId: ids[n].pid, unitId: ids[n].uid, qtyMilli: [20, 10, 1, 1][i] * 1000 }));
  await db.query(`INSERT INTO kits (tenant_id, name, lines) VALUES ($1,'طقم حمام كامل',$2)`, [tid, JSON.stringify(kit)]);
  const lines = [["أسمنت بورتلاندي 50 كغ", 100], ["حديد تسليح 12 مم", 60]].map(([n, q]) => ({ productId: ids[n as string].pid, unitId: ids[n as string].uid, name: n, qtyMilli: (q as number) * 1000, priceMinor: 39000 + (n === "حديد تسليح 12 مم" ? -3500 : 0), discountMinor: 0, taxBp: 0 }));
  const total = lines.reduce((a, l) => a + (l.qtyMilli / 1000) * l.priceMinor, 0);
  await db.query(
    `INSERT INTO quotes (tenant_id, store_id, number, customer_id, customer_name, phone, project, lines, total_minor, valid_until, note) VALUES ($1,$2,1,$3,'شركة البناء الحديث','0915550101','عمارة السراج',$4,$5,current_date + 7,'التوصيل مجاني داخل طرابلس')`,
    [tid, sid, cust, JSON.stringify(lines), total],
  );
}

/**
 * A phone corner for trying the shop as an electronics store (the demo bar switches the type):
 * phones sold by their IMEI with a year's warranty, accessories with barcodes, and repairs in the workshop.
 */
async function addElectronics(db: Q) {
  if ((await db.query(`SELECT 1 FROM repairs LIMIT 1`)).rows.length) return;
  const dev = (await db.query(`SELECT tenant_id AS tid, store_id AS sid FROM devices WHERE kind = 'pos' ORDER BY created_at LIMIT 1`)).rows[0];
  if (!dev) return;
  const { tid, sid } = dev;
  const cat = async (name: string, icon: string, sort: number) =>
    (await db.query(`INSERT INTO categories (tenant_id, name, icon, sort) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`, [tid, name, icon, sort])).rows[0]?.id
      ?? (await db.query(`SELECT id FROM categories WHERE tenant_id = $1 AND name = $2`, [tid, name])).rows[0].id;
  const phones = await cat("هواتف", "📱", 80);
  const cables = await cat("شواحن وكوابل", "🔌", 81);
  const audio = await cat("سماعات", "🎧", 82);
  // name, department, price, cost, warranty months, IMEIs in stock, or a barcode and stock for accessories
  const items: [string, string, number, number, number, string[], string | null, number][] = [
    ["سامسونج جالاكسي A15 128GB", phones, 650000, 560000, 12, ["354678110000010", "354678110000028", "354678110000036"], null, 0],
    ["آيفون 13 128GB", phones, 2350000, 2100000, 12, ["352099001761481", "352099001761499"], null, 0],
    ["شاومي ريدمي 13C", phones, 420000, 360000, 6, ["353322110000016", "353322110000024"], null, 0],
    ["شاحن سريع 25 واط تايب سي", cables, 35000, 18000, 3, [], "6970000000101", 40],
    ["كابل تايب سي 1 متر", cables, 15000, 6000, 0, [], "6970000000118", 60],
    ["سماعة بلوتوث", audio, 85000, 50000, 6, [], "6970000000125", 15],
  ];
  for (const [name, category, price, cost, warranty, imeis, barcode, stock] of items) {
    const pid = (await db.query(
      `INSERT INTO products (tenant_id, name, category_id, cost_minor, serialized, warranty_months, min_stock_milli) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [tid, name, category, cost, imeis.length > 0, warranty, imeis.length ? 1000 : 5000],
    )).rows[0].id;
    const uid = (await db.query(`INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base) VALUES ($1,$2,'حبة',1000,$3,true) RETURNING id`, [tid, pid, price])).rows[0].id;
    if (barcode) await db.query(`INSERT INTO barcodes (tenant_id, unit_id, code) VALUES ($1,$2,$3)`, [tid, uid, barcode]);
    for (const imei of imeis) await db.query(`INSERT INTO product_serials (tenant_id, product_id, store_id, serial) VALUES ($1,$2,$3,$4)`, [tid, pid, sid, imei]);
    const qty = imeis.length || stock;
    if (qty) await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind) VALUES ($1,$2,$3,$4,'adjust')`, [tid, sid, pid, qty * 1000]);
  }
  // Services: nothing from stock. Software has a set price; data transfer is priced at the till.
  const services = await cat("خدمات وسوفتوير", "🛠️", 83);
  for (const [name, price, quick] of [["تفليش وتحديث سوفتوير", 30000, true], ["تنزيل برامج وألعاب", 10000, true], ["نقل بيانات من جهاز لجهاز", 0, true], ["فك رمز / حساب", 50000, false]] as [string, number, boolean][]) {
    const pid = (await db.query(`INSERT INTO products (tenant_id, name, category_id, is_service, quick) VALUES ($1,$2,$3,true,$4) RETURNING id`, [tid, name, services, quick])).rows[0].id;
    await db.query(`INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base) VALUES ($1,$2,'خدمة',1000,$3,true)`, [tid, pid, price]);
  }
  // Devices in the workshop: one just in, one waiting for a part, one ready for its owner.
  const repairs: [string, string, string, string | null, string, string, number, number, string, number][] = [
    ["سالم الورفلي", "0912345678", "آيفون 11 أسود", "356938035643809", "الشاشة مكسورة واللمس ما يخدمش", "بدون شاحن", 280000, 100000, "received", 0],
    ["هدى الزوي", "0923456789", "سامسونج A52", "490154203237518", "ما يشحنش، مدخل الشحن", "جراب", 60000, 20000, "waiting_parts", 2],
    ["عمر بن علي", "0918765432", "لابتوب HP", null, "بطيء، يحتاج فورمات وتنظيف", "شاحن اللابتوب", 50000, 0, "ready", 3],
  ];
  let n = 0;
  for (const [name, phone, device, serial, problem, acc, estimate, deposit, status, ago] of repairs) {
    await db.query(
      `INSERT INTO repairs (tenant_id, store_id, number, customer_name, phone, device, serial, problem, accessories, estimate_minor, deposit_minor, status, technician, created_at, ready_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'محمود', now() - make_interval(days => $13::int), CASE WHEN $12 = 'ready' THEN now() ELSE NULL END)`,
      [tid, sid, ++n, name, phone, device, serial, problem, acc, estimate, deposit, status, ago],
    );
  }
}

/**
 * A café corner for trying the shop as a restaurant (the demo bar switches the shop's type): drinks
 * and dishes with quick keys, recipes on the raw stock, tables, a kitchen screen and two orders on it.
 */
async function addRestaurant(db: Q) {
  if ((await db.query(`SELECT 1 FROM dining_tables LIMIT 1`)).rows.length) return;
  const dev = (await db.query(`SELECT tenant_id AS tid, store_id AS sid FROM devices WHERE kind = 'pos' ORDER BY created_at LIMIT 1`)).rows[0];
  if (!dev) return;
  const { tid, sid } = dev;
  await db.query(`INSERT INTO devices (tenant_id, store_id, name, prefix, token_hash, kind) VALUES ($1,$2,'شاشة المطبخ','K1',$3,'kitchen')`, [tid, sid, hashToken(DEMO_KITCHEN_TOKEN)]);
  const cat = async (name: string, icon: string, sort: number) =>
    (await db.query(`INSERT INTO categories (tenant_id, name, icon, sort) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`, [tid, name, icon, sort])).rows[0]?.id
      ?? (await db.query(`SELECT id FROM categories WHERE tenant_id = $1 AND name = $2`, [tid, name])).rows[0].id;
  const hot = await cat("مشروبات ساخنة", "☕", 90);
  const cold = await cat("عصائر ومشروبات باردة", "🥤", 91);
  const food = await cat("سندويتشات", "🥪", 92);
  const raw = await cat("مواد خام", "📦", 93);
  const ids: Record<string, string> = {};
  // name, department, unit, price, cost per unit, stock
  const items: [string, string, string, number, number, number][] = [
    ["حليب طازج", raw, "مل", 0, 4, 20_000],
    ["بن إسبريسو", raw, "غرام", 0, 60, 3_000],
    ["خبز تنور", raw, "حبة", 0, 250, 80],
    ["دجاج شاورما", raw, "غرام", 0, 22, 8_000],
    ["إسبريسو", hot, "كوب", 3000, 0, 0],
    ["كابتشينو", hot, "كوب", 5000, 0, 0],
    ["شاي بالنعناع", hot, "كوب", 2000, 400, 0],
    ["عصير برتقال طازج", cold, "كوب", 6000, 2500, 0],
    ["شاورما دجاج", food, "سندويتش", 8000, 0, 0],
  ];
  for (const [name, category, unit, price, cost, stock] of items) {
    const pid = (await db.query(`INSERT INTO products (tenant_id, name, category_id, cost_minor) VALUES ($1,$2,$3,$4) RETURNING id`, [tid, name, category, cost])).rows[0].id;
    await db.query(`INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base) VALUES ($1,$2,$3,1000,$4,true)`, [tid, pid, unit, price]);
    if (stock) await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind) VALUES ($1,$2,$3,$4,'adjust')`, [tid, sid, pid, stock * 1000]);
    ids[name] = pid;
  }
  const recipes: [string, [string, number][]][] = [
    ["إسبريسو", [["بن إسبريسو", 18]]],
    ["كابتشينو", [["بن إسبريسو", 18], ["حليب طازج", 180]]],
    ["شاورما دجاج", [["دجاج شاورما", 150], ["خبز تنور", 1]]],
  ];
  for (const [dish, parts] of recipes) {
    let cost = 0;
    for (const [ing, q] of parts) {
      await db.query(`INSERT INTO recipe_lines (tenant_id, product_id, ingredient_id, qty_milli) VALUES ($1,$2,$3,$4)`, [tid, ids[dish], ids[ing], q * 1000]);
      cost += (items.find((i) => i[0] === ing)![4]) * q;
    }
    await db.query(`UPDATE products SET cost_minor = $2 WHERE id = $1`, [ids[dish], cost]);
  }
  const g = (await db.query(`INSERT INTO quick_groups (tenant_id, name, color, sort) VALUES ($1,'المقهى','#7c3aed',3) RETURNING id`, [tid])).rows[0].id;
  let n = 0;
  for (const [name, color] of [["إسبريسو", "#78350f"], ["كابتشينو", "#92400e"], ["شاي بالنعناع", "#15803d"], ["عصير برتقال طازج", "#ea580c"], ["شاورما دجاج", "#b91c1c"]] as const) {
    await db.query(`INSERT INTO quick_keys (tenant_id, group_id, product_id, qty_milli, color, sort) VALUES ($1,$2,$3,1000,$4,$5)`, [tid, g, ids[name], color, ++n]);
  }
  await db.query(`UPDATE products SET quick = true WHERE id = ANY($1::uuid[])`, [Object.values(ids)]);
  for (let i = 1; i <= 8; i++) await db.query(`INSERT INTO dining_tables (tenant_id, store_id, name, area, seats, sort) VALUES ($1,$2,$3,'الصالة',4,$4)`, [tid, sid, `طاولة ${i}`, i]);
  for (let i = 1; i <= 3; i++) await db.query(`INSERT INTO dining_tables (tenant_id, store_id, name, area, seats, sort) VALUES ($1,$2,$3,'التراس',2,$4)`, [tid, sid, `تراس ${i}`, 10 + i]);
  // Two orders already in the kitchen, and a few from this morning for the report.
  const ticket = async (label: string, type: string, table: string | null, lines: object[], status: string, ago: number, took: number | null) =>
    db.query(
      `INSERT INTO kitchen_tickets (id, tenant_id, store_id, label, order_type, table_name, lines, status, created_at, ready_at)
       VALUES (gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7, now() - make_interval(mins => $8::int), CASE WHEN $9::int IS NULL THEN NULL ELSE now() - make_interval(mins => $8::int - $9::int) END)`,
      [tid, sid, label, type, table, JSON.stringify(lines), status, ago, took],
    );
  await ticket("طاولة 4", "dine_in", "طاولة 4", [{ name: "شاورما دجاج", qtyMilli: 2000, note: "بدون ثوم" }, { name: "عصير برتقال طازج", qtyMilli: 2000 }], "preparing", 7, null);
  await ticket("سفري 9", "takeaway", null, [{ name: "كابتشينو", qtyMilli: 1000, note: "سكر قليل" }, { name: "إسبريسو", qtyMilli: 1000 }], "new", 2, null);
  for (const [t, ago, took] of [[1, 180, 9], [2, 150, 12], [5, 120, 6], [6, 95, 15]]) await ticket(`طاولة ${t}`, "dine_in", `طاولة ${t}`, [{ name: "شاورما دجاج", qtyMilli: 1000 }], "served", ago, took);
}

/**
 * A butcher's counter in the demo shop: a whole lamb bought by the kilo, the cuts it becomes, and
 * one past breakdown so the usual cuts fill in and the history has a line.
 */
async function addButcher(db: Q) {
  if ((await db.query(`SELECT 1 FROM breakdowns LIMIT 1`)).rows.length) return;
  const dev = (await db.query(`SELECT tenant_id AS tid, store_id AS sid FROM devices WHERE kind = 'pos' ORDER BY created_at LIMIT 1`)).rows[0];
  if (!dev) return;
  const { tid, sid } = dev;
  const cat = (await db.query(`INSERT INTO categories (tenant_id, name, icon, sort) VALUES ($1, 'لحوم', '🥩', 97) ON CONFLICT DO NOTHING RETURNING id`, [tid])).rows[0]?.id
    ?? (await db.query(`SELECT id FROM categories WHERE tenant_id = $1 AND name = 'لحوم'`, [tid])).rows[0].id;
  // name, scale code, price per kg, cost per kg, kilos cut in the past breakdown
  const items: [string, string, number, number, number][] = [
    ["خروف كامل (ذبيحة)", "3001", 0, 42000, 0],
    ["لحم غنمي فخذ", "3002", 75000, 0, 6.2],
    ["ريش غنمي", "3003", 85000, 0, 3.1],
    ["لحم غنمي كتف", "3004", 65000, 0, 4.4],
    ["لحم مفروم غنمي", "3005", 55000, 0, 2.6],
    ["عظم للشوربة", "3006", 10000, 0, 1.5],
  ];
  const ids: string[] = [];
  for (const [name, plu, price, cost] of items) {
    const pid = (await db.query(
      `INSERT INTO products (tenant_id, name, category_id, cost_minor, is_weighted, scale_code) VALUES ($1,$2,$3,$4,true,$5) ON CONFLICT DO NOTHING RETURNING id`,
      [tid, name, cat, cost, plu],
    )).rows[0]?.id;
    if (!pid) return; // the scale codes are already taken in this shop
    await db.query(`INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base) VALUES ($1,$2,'كغ',1000,$3,true)`, [tid, pid, price]);
    ids.push(pid);
  }
  // Two lambs bought last week: one cut three days ago, one still hanging.
  const lamb = ids[0];
  await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, created_at) VALUES ($1,$2,$3,42000,'adjust', now() - interval '6 days')`, [tid, sid, lamb]);
  const src = 21000, cost = 21 * 42000;
  const cuts = items.slice(1).map(([, , price, , kgs], i) => ({ pid: ids[i + 1], qty: Math.round(kgs * 1000), price }));
  const value = cuts.reduce((a, c) => a + c.qty * c.price, 0);
  const bid = (await db.query(
    `INSERT INTO breakdowns (tenant_id, store_id, source_product_id, source_qty_milli, cost_minor, note, created_at) VALUES ($1,$2,$3,$4,$5,'خروف وطني', now() - interval '3 days') RETURNING id`,
    [tid, sid, lamb, src, cost],
  )).rows[0].id;
  await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, ref_id, created_at) VALUES ($1,$2,$3,$4,'breakdown',$5, now() - interval '3 days')`, [tid, sid, lamb, -src, bid]);
  for (const c of cuts) {
    const share = Math.round((cost * c.qty * c.price) / value);
    await db.query(`INSERT INTO breakdown_lines (breakdown_id, product_id, qty_milli, cost_minor) VALUES ($1,$2,$3,$4)`, [bid, c.pid, c.qty, share]);
    await db.query(`UPDATE products SET cost_minor = $2 WHERE id = $1`, [c.pid, Math.round((share * 1000) / c.qty)]);
    await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, ref_id, created_at) VALUES ($1,$2,$3,$4,'breakdown',$5, now() - interval '3 days')`, [tid, sid, c.pid, c.qty, bid]);
  }
}

/**
 * A pharmacy shelf in the demo shop: two brands of the same medicine (to try alternatives), one
 * sold only on prescription, and deliveries with expiry dates, one batch already past its date.
 */
async function addPharmacy(db: Q) {
  if ((await db.query(`SELECT 1 FROM products WHERE generic_name IS NOT NULL LIMIT 1`)).rows.length) return;
  const dev = (await db.query(`SELECT tenant_id AS tid, store_id AS sid FROM devices WHERE kind = 'pos' ORDER BY created_at LIMIT 1`)).rows[0];
  if (!dev) return;
  const { tid, sid } = dev;
  const cat = (await db.query(`INSERT INTO categories (tenant_id, name, icon, sort) VALUES ($1, 'صيدلية', '💊', 98) ON CONFLICT DO NOTHING RETURNING id`, [tid])).rows[0]?.id
    ?? (await db.query(`SELECT id FROM categories WHERE tenant_id = $1 AND name = 'صيدلية'`, [tid])).rows[0].id;
  let code = 950;
  const tag = () => {
    const body = `299${String(++code).padStart(9, "0")}`;
    return body + ean13CheckDigit(body);
  };
  // name, scientific name, prescription, strip price, strips per box, box price, cost per box, deliveries [boxes, days until expiry, days ago]
  const meds: [string, string, boolean, number, number, number, number, [number, number, number][]][] = [
    ["بنادول 500 مجم", "باراسيتامول", false, 2000, 2, 3500, 2500, [[3, -10, 120], [10, 400, 10]]],
    ["أدول 500 مجم", "باراسيتامول", false, 1500, 2, 2750, 1800, [[8, 20, 30]]],
    ["أموكسيل 500 مجم", "أموكسيسيلين", true, 4500, 2, 8500, 6000, [[6, 300, 15]]],
    ["فيتامين سي 1000", "حمض الأسكوربيك", false, 0, 0, 12000, 8000, [[12, 500, 5]]],
  ];
  for (const [name, generic, rx, strip, per, box, cost, deliveries] of meds) {
    const pid = (await db.query(
      `INSERT INTO products (tenant_id, name, category_id, cost_minor, min_stock_milli, track_expiry, generic_name, rx) VALUES ($1,$2,$3,$4,2000,true,$5,$6) RETURNING id`,
      [tid, name, cat, per ? Math.round(cost / per) : cost, generic, rx],
    )).rows[0].id;
    // Strips are the base unit when the box is cut; vitamins only sell by the tube.
    const base = (await db.query(`INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base) VALUES ($1,$2,$3,1000,$4,true) RETURNING id`,
      [tid, pid, per ? "شريط" : "أنبوبة", per ? strip : box])).rows[0].id;
    let boxUnit = base;
    if (per) boxUnit = (await db.query(`INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base) VALUES ($1,$2,'علبة',$3,$4,false) RETURNING id`, [tid, pid, per * 1000, box])).rows[0].id;
    await db.query(`INSERT INTO barcodes (tenant_id, unit_id, code) VALUES ($1,$2,$3)`, [tid, boxUnit, tag()]);
    for (const [boxes, expiresIn, ago] of deliveries) {
      const inv = (await db.query(
        `INSERT INTO purchase_invoices (tenant_id, store_id, invoice_date, total_minor, created_at) VALUES ($1,$2, current_date - $3::int, $4, now() - make_interval(days => $3::int)) RETURNING id`,
        [tid, sid, ago, boxes * cost],
      )).rows[0].id;
      await db.query(
        `INSERT INTO purchase_lines (tenant_id, invoice_id, product_id, unit_id, name, unit_name, qty_milli, unit_cost_minor, total_minor, expiry_date)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, current_date + $10::int)`,
        [tid, inv, pid, boxUnit, name, per ? "علبة" : "أنبوبة", boxes * 1000, cost, boxes * cost, expiresIn],
      );
      await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, ref_id, created_at) VALUES ($1,$2,$3,$4,'purchase',$5, now() - make_interval(days => $6::int))`,
        [tid, sid, pid, boxes * Math.max(per, 1) * 1000, inv, ago]);
    }
  }
  // Panadol: more on the shelf than the last delivery, so a few strips of the old, expired batch are still there.
}

/**
 * A rail of clothes in the demo shop, to try sizes and colours: two models, each colour in each
 * size with its own tag and stock, and a week of sales so the sizes report has something to say.
 */
async function addClothing(db: Q) {
  if ((await db.query(`SELECT 1 FROM products WHERE group_id IS NOT NULL LIMIT 1`)).rows.length) return;
  const dev = (await db.query(`SELECT tenant_id AS tid, store_id AS sid, id AS did FROM devices WHERE kind = 'pos' ORDER BY created_at LIMIT 1`)).rows[0];
  if (!dev) return;
  const { tid, sid, did } = dev;
  const uid = (await db.query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'cashier' LIMIT 1`, [tid])).rows[0].id;
  const cat = (await db.query(
    `INSERT INTO categories (tenant_id, name, icon, sort) VALUES ($1, 'ملابس', '👕', 99) ON CONFLICT DO NOTHING RETURNING id`, [tid],
  )).rows[0]?.id ?? (await db.query(`SELECT id FROM categories WHERE tenant_id = $1 AND name = 'ملابس'`, [tid])).rows[0].id;
  let code = 900;
  const tag = () => {
    const body = `299${String(++code).padStart(9, "0")}`;
    return body + ean13CheckDigit(body);
  };
  const models: { name: string; price: number; cost: number; colors: string[]; sizes: string[]; stock: (c: number, s: number) => number; sold: [number, number, number][] }[] = [
    // Stock low in the middle sizes, which sell best: what the report should point at.
    { name: "قميص بولو", price: 45000, cost: 22000, colors: ["أبيض", "كحلي", "أحمر"], sizes: ["S", "M", "L", "XL"], stock: (c, s) => (s === 1 || s === 2 ? 2 + c : 6), sold: [[0, 1, 3], [0, 2, 2], [1, 1, 2], [1, 2, 3], [2, 2, 1], [0, 3, 1]] },
    { name: "حذاء رياضي", price: 120000, cost: 70000, colors: ["أسود", "أبيض"], sizes: ["40", "41", "42", "43", "44"], stock: (c, s) => (s === 2 ? 0 : 3 - c), sold: [[0, 2, 2], [0, 1, 1], [1, 2, 1], [0, 3, 1]] },
  ];
  const sales: { id: string; number: string; total: number; mins: number }[] = [];
  const lines: { sale: string; pid: string; uid: string; name: string; qty: number; price: number; total: number; cost: number; mins: number }[] = [];
  for (const m of models) {
    const group = crypto.randomUUID();
    const ids: { pid: string; uid: string; name: string }[][] = [];
    for (const [ci, color] of m.colors.entries()) {
      ids.push([]);
      for (const [si, size] of m.sizes.entries()) {
        const name = `${m.name} - ${color} - ${size}`;
        const pid = (await db.query(
          `INSERT INTO products (tenant_id, name, category_id, cost_minor, min_stock_milli, group_id, attrs) VALUES ($1,$2,$3,$4,2000,$5,$6) RETURNING id`,
          [tid, name, cat, m.cost, group, JSON.stringify({ color, size })],
        )).rows[0].id;
        const unit = (await db.query(`INSERT INTO product_units (tenant_id, product_id, name, factor_milli, price_minor, is_base) VALUES ($1,$2,'قطعة',1000,$3,true) RETURNING id`, [tid, pid, m.price])).rows[0].id;
        await db.query(`INSERT INTO barcodes (tenant_id, unit_id, code) VALUES ($1,$2,$3)`, [tid, unit, tag()]);
        const sold = m.sold.filter(([c, s2]) => c === ci && s2 === si).reduce((a, x) => a + x[2], 0);
        await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, note) VALUES ($1,$2,$3,$4,'adjust','رصيد افتتاحي')`, [tid, sid, pid, (m.stock(ci, si) + sold) * 1000]);
        ids[ci].push({ pid, uid: unit, name });
      }
    }
    for (const [k, [c, s, qty]] of m.sold.entries()) {
      const it = ids[c][s];
      const id = crypto.randomUUID();
      const mins = (1 + (k % 6)) * 1440 - 300;
      const total = m.price * qty;
      sales.push({ id, number: `D-C${String(sales.length + 1).padStart(4, "0")}`, total, mins });
      lines.push({ sale: id, pid: it.pid, uid: it.uid, name: it.name, qty: qty * 1000, price: m.price, total, cost: m.cost * qty, mins });
    }
  }
  await db.query(
    `INSERT INTO sales (id, tenant_id, store_id, device_id, user_id, number, subtotal_minor, discount_minor, tax_minor, total_minor, paid_minor, change_minor, created_at)
     SELECT x.id, $2, $3, $4, $5, x.number, x.total, 0, 0, x.total, x.total, 0, now() - make_interval(mins => x.mins)
     FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, number text, total bigint, mins int)`,
    [JSON.stringify(sales), tid, sid, did, uid],
  );
  await db.query(`INSERT INTO payments (tenant_id, sale_id, method, amount_minor) SELECT $2, x.id, 'cash', x.total FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, total bigint)`, [JSON.stringify(sales), tid]);
  await db.query(
    `INSERT INTO sale_lines (tenant_id, sale_id, product_id, unit_id, name, qty_milli, price_minor, discount_minor, tax_minor, total_minor, cost_minor)
     SELECT $2, x.sale, x.pid, x.uid, x.name, x.qty, x.price, 0, 0, x.total, x.cost
     FROM jsonb_to_recordset($1::jsonb) AS x(sale uuid, pid uuid, uid uuid, name text, qty bigint, price bigint, total bigint, cost bigint)`,
    [JSON.stringify(lines), tid],
  );
  await db.query(
    `INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, ref_id, created_at)
     SELECT $2, $3, x.pid, -x.qty, 'sale', x.sale, now() - make_interval(mins => x.mins)
     FROM jsonb_to_recordset($1::jsonb) AS x(sale uuid, pid uuid, qty bigint, mins int)`,
    [JSON.stringify(lines), tid, sid],
  );
}

/**
 * A week of past sales so the owner's phone has a chart to show, this month's expenses, and
 * a few alerts as they would have come in. Sums are made here the same way the server makes them.
 */
async function addOwnerDemo(db: Q) {
  if ((await db.query(`SELECT 1 FROM expenses LIMIT 1`)).rows.length) return;
  const { tid, sid, did } = (await db.query(`SELECT tenant_id AS tid, store_id AS sid, id AS did FROM devices WHERE kind = 'pos' ORDER BY created_at LIMIT 1`)).rows[0];
  const uid = (await db.query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'cashier' LIMIT 1`, [tid])).rows[0].id;
  const items = (await db.query(
    `SELECT p.id AS pid, u.id AS uid, p.name, u.price_minor, p.cost_minor FROM products p JOIN product_units u ON u.product_id = p.id AND u.is_base
     -- Pepsi and milk are already left low on purpose, for the reorder list.
     WHERE p.tenant_id = $1 AND NOT p.is_weighted AND p.name NOT IN ('بيبسي علبة 330 مل', 'حليب طازج 1 لتر') ORDER BY p.name`,
    [tid],
  )).rows;
  let seed = 7;
  const rnd = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  // Built here and sent as four statements: one query per row would take minutes in the browser.
  const sales: { id: string; number: string; total: number; mins: number }[] = [];
  const lines: { sale: string; pid: string; uid: string; name: string; qty: number; price: number; total: number; cost: number; mins: number }[] = [];
  // Fewer sales on some days than others, as a grocery would see.
  for (let daysAgo = 7; daysAgo >= 0; daysAgo--) {
    const count = daysAgo === 0 ? 9 : 12 + rnd(10);
    for (let i = 0; i < count; i++) {
      const id = crypto.randomUUID();
      const mins = daysAgo === 0 ? 20 + i * 23 : daysAgo * 1440 - 480 + rnd(720);
      let total = 0;
      for (let n = 1 + rnd(3); n > 0; n--) {
        const it = items[rnd(items.length)];
        const qty = (1 + rnd(2)) * 1000;
        const amount = Math.round((it.price_minor * qty) / 1000);
        total += amount;
        lines.push({ sale: id, pid: it.pid, uid: it.uid, name: it.name, qty, price: it.price_minor, total: amount, cost: Math.round((it.cost_minor * qty) / 1000), mins });
      }
      sales.push({ id, number: `D-${String(sales.length + 1).padStart(5, "0")}`, total, mins });
    }
  }
  await db.query(
    `INSERT INTO sales (id, tenant_id, store_id, device_id, user_id, number, subtotal_minor, discount_minor, tax_minor, total_minor, paid_minor, change_minor, created_at)
     SELECT x.id, $2, $3, $4, $5, x.number, x.total, 0, 0, x.total, x.total, 0, now() - make_interval(mins => x.mins)
     FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, number text, total bigint, mins int)`,
    [JSON.stringify(sales), tid, sid, did, uid],
  );
  await db.query(
    `INSERT INTO payments (tenant_id, sale_id, method, amount_minor) SELECT $2, x.id, CASE WHEN get_byte(decode(md5(x.id::text), 'hex'), 0) % 3 = 0 THEN 'card' ELSE 'cash' END, x.total FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, total bigint)`,
    [JSON.stringify(sales), tid],
  );
  await db.query(
    `INSERT INTO sale_lines (tenant_id, sale_id, product_id, unit_id, name, qty_milli, price_minor, discount_minor, tax_minor, total_minor, cost_minor)
     SELECT $2, x.sale, x.pid, x.uid, x.name, x.qty, x.price, 0, 0, x.total, x.cost
     FROM jsonb_to_recordset($1::jsonb) AS x(sale uuid, pid uuid, uid uuid, name text, qty bigint, price bigint, total bigint, cost bigint)`,
    [JSON.stringify(lines), tid],
  );
  await db.query(
    `INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, ref_id, created_at)
     SELECT $2, $3, x.pid, -x.qty, 'sale', x.sale, now() - make_interval(mins => x.mins)
     FROM jsonb_to_recordset($1::jsonb) AS x(sale uuid, pid uuid, qty bigint, mins int)`,
    [JSON.stringify(lines), tid, sid],
  );
  const owner = (await db.query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'owner' LIMIT 1`, [tid])).rows[0].id;
  for (const [category, amount, day, note] of [
    ["إيجار", 350000, "first", "إيجار المحل"], ["كهرباء", 85000, "-3", null], ["نقل", 25000, "0", "توصيل بضاعة"],
  ] as const) {
    await db.query(
      `INSERT INTO expenses (tenant_id, store_id, category, amount_minor, note, spent_on, user_id)
       VALUES ($1,$2,$3,$4,$5, CASE WHEN $6 = 'first' THEN date_trunc('month', now() AT TIME ZONE 'Africa/Tripoli')::date ELSE (now() AT TIME ZONE 'Africa/Tripoli')::date + $6::int END, $7)`,
      [tid, sid, category, amount, note, day, owner],
    );
  }
  await seedPayroll(db, tid, sid, owner);
  // Where the money stood when the shop started using the system, and the cash banked since.
  await db.query(
    `INSERT INTO money_movements (tenant_id, account, kind, amount_minor, note, on_date, created_by, transfer_id) VALUES
       ($1,'cash','opening',2500000,'الخزنة أول ما بدينا',(now() AT TIME ZONE 'Africa/Tripoli')::date - 30,$2,NULL),
       ($1,'transfer','opening',18000000,'رصيد المصرف',(now() AT TIME ZONE 'Africa/Tripoli')::date - 30,$2,NULL),
       ($1,'cash','transfer',-1500000,'إيداع في المصرف',(now() AT TIME ZONE 'Africa/Tripoli')::date - 2,$2,'00000000-0000-4000-8000-000000000001'),
       ($1,'transfer','transfer',1500000,'إيداع في المصرف',(now() AT TIME ZONE 'Africa/Tripoli')::date - 2,$2,'00000000-0000-4000-8000-000000000001')`,
    [tid, owner],
  );
  for (const [kind, title, body, ago, read] of [
    ["cash_diff", "الدرج ناقص 12.500 د.ل", "أحمد الكاشير قفل الوردية على كاشير 1", "26 hours", true],
    ["big_discount", "خصم 25.000 د.ل", "أحمد الكاشير عطى خصم على الفاتورة P1-000231", "5 hours", false],
    ["low_stock", "قرب يخلص: بيبسي علبة 330 مل", "باقي 6 في الفرع الرئيسي (الحد 10)", "3 hours", false],
    ["low_stock", "قرب يخلص: حليب طازج 1 لتر", "باقي 6 في الفرع الرئيسي (الحد 10)", "40 minutes", false],
  ] as const) {
    await db.query(
      `INSERT INTO alerts (tenant_id, store_id, kind, title, body, created_at, read_at) VALUES ($1,$2,$3,$4,$5, now() - $6::interval, CASE WHEN $7 THEN now() END)`,
      [tid, sid, kind, title, body, ago, read],
    );
  }
}

/** A buy-2-get-1 on yoghurt, a 3-for-10 on pasta, and 10% off meat on Fridays. */
async function addOffers(db: Q) {
  if ((await db.query(`SELECT 1 FROM offers LIMIT 1`)).rows.length) return;
  const tid = (await db.query(`SELECT tenant_id FROM devices ORDER BY created_at LIMIT 1`)).rows[0].tenant_id;
  const pid = async (name: string) => (await db.query(`SELECT id FROM products WHERE tenant_id = $1 AND name = $2`, [tid, name])).rows[0].id;
  const meat = (await db.query(`SELECT id FROM categories WHERE tenant_id = $1 AND name = 'اللحوم والدواجن'`, [tid])).rows[0].id;
  await db.query(`INSERT INTO offers (tenant_id, name, kind, buy_qty, get_qty, product_ids) VALUES ($1, 'ياغورت 2+1', 'buy_get', 2, 1, $2)`, [tid, [await pid("ياغورت فراولة")]]);
  await db.query(
    `INSERT INTO offers (tenant_id, name, kind, bundle_qty, bundle_price_minor, product_ids, ends_at) VALUES ($1, 'مكرونة 3 بـ 3.5', 'bundle', 3, 3500, $2, now() + interval '10 days')`,
    [tid, [await pid("مكرونة 500 جم")]],
  );
  await db.query(`INSERT INTO offers (tenant_id, name, kind, percent_bp, category_ids, days) VALUES ($1, 'جمعة اللحم 10%', 'percent', 1000, $2, '{5}')`, [tid, [meat]]);
}

/** A second branch with some stock, and a transfer from the main branch on its way there. */
async function addBranch(db: Q) {
  const { tid, sid } = (await db.query(`SELECT tenant_id AS tid, store_id AS sid FROM devices ORDER BY created_at LIMIT 1`)).rows[0];
  if ((await db.query(`SELECT count(*)::int AS n FROM stores WHERE tenant_id = $1`, [tid])).rows[0].n > 1) return;
  const b2 = (await db.query(`INSERT INTO stores (tenant_id, name, address, receipt_footer) VALUES ($1,'فرع حي الأندلس','طرابلس - حي الأندلس','شكراً لزيارتكم') RETURNING id`, [tid])).rows[0].id;
  await db.query(
    `INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, note) SELECT $1, $2, id, 30000, 'adjust', 'رصيد افتتاحي' FROM products WHERE tenant_id = $1`,
    [tid, b2],
  );
  const tr = (await db.query(`INSERT INTO stock_transfers (tenant_id, number, from_store_id, to_store_id, note) VALUES ($1, 1, $2, $3, 'مع السايق') RETURNING id`, [tid, sid, b2])).rows[0].id;
  for (const [name, qty] of [["زيت زيتون 1 لتر", 12000], ["مكرونة 500 جم", 40000]] as const) {
    const p = (await db.query(`SELECT id FROM products WHERE tenant_id = $1 AND name = $2`, [tid, name])).rows[0].id;
    await db.query(`INSERT INTO stock_transfer_lines (tenant_id, transfer_id, product_id, name, qty_milli) VALUES ($1,$2,$3,$4,$5)`, [tid, tr, p, name, qty]);
    await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, ref_id, note) VALUES ($1,$2,$3,$4,'transfer',$5,'تحويل 1 (إرسال)')`, [tid, sid, p, -qty, tr]);
  }
}

/** Two suppliers, one bought-on-credit invoice, and a couple of items running low so «النواقص» has something. */
async function addSuppliers(db: Q) {
  if ((await db.query(`SELECT 1 FROM suppliers LIMIT 1`)).rows.length) return;
  const { tid, sid } = (await db.query(`SELECT tenant_id AS tid, store_id AS sid FROM devices ORDER BY created_at LIMIT 1`)).rows[0];
  const sup = async (name: string, phone: string) =>
    (await db.query(`INSERT INTO suppliers (tenant_id, name, phone) VALUES ($1,$2,$3) RETURNING id`, [tid, name, phone])).rows[0].id as string;
  const drinks = await sup("شركة المشروبات الوطنية", "0214441122");
  const dairy = await sup("مخازن الألبان", "0913332211");
  const unit = async (name: string) =>
    (await db.query(`SELECT u.id, u.product_id, u.factor_milli FROM product_units u JOIN products p ON p.id = u.product_id WHERE p.tenant_id = $1 AND u.name = $2 ORDER BY u.factor_milli DESC LIMIT 1`, [tid, name])).rows[0];
  const carton = await unit("كرتونة 24");
  const inv = (await db.query(
    `INSERT INTO purchase_invoices (tenant_id, store_id, supplier_id, supplier_ref, invoice_date, total_minor, created_at)
     VALUES ($1,$2,$3,'F-1021', current_date - 5, 108000, now() - interval '5 days') RETURNING id`,
    [tid, sid, drinks],
  )).rows[0].id as string;
  await db.query(
    `INSERT INTO purchase_lines (tenant_id, invoice_id, product_id, unit_id, name, unit_name, qty_milli, unit_cost_minor, total_minor)
     SELECT $1, $2, $3, $4, p.name, 'كرتونة 24', 5000, 21600, 108000 FROM products p WHERE p.id = $3`,
    [tid, inv, carton.product_id, carton.id],
  );
  await db.query(`INSERT INTO supplier_payments (tenant_id, supplier_id, invoice_id, amount_minor, method, created_at) VALUES ($1,$2,$3,50000,'cash', now() - interval '5 days')`, [tid, drinks, inv]);
  // A dairy delivery on credit with expiry dates, one of them close, for «قرب انتهاء الصلاحية».
  const inv2 = (await db.query(
    `INSERT INTO purchase_invoices (tenant_id, store_id, supplier_id, supplier_ref, invoice_date, total_minor, payment_method, created_at)
     VALUES ($1,$2,$3,'L-388', current_date - 2, 44000, 'credit', now() - interval '2 days') RETURNING id`,
    [tid, sid, dairy],
  )).rows[0].id as string;
  for (const [name, qty, cost, price, days] of [["ياغورت فراولة", 40000, 600, 1000, 4], ["جبنة مثلثات 8 قطع", 6250, 3200, 4250, 25]] as const) {
    const u = (await db.query(`SELECT u.id, u.product_id FROM product_units u JOIN products p ON p.id = u.product_id WHERE p.tenant_id = $1 AND p.name = $2 AND u.is_base`, [tid, name])).rows[0];
    await db.query(
      `INSERT INTO purchase_lines (tenant_id, invoice_id, product_id, unit_id, name, unit_name, qty_milli, unit_cost_minor, total_minor, sell_price_minor, expiry_date)
       VALUES ($1,$2,$3,$4,$5,'علبة',$6,$7,$8,$9, current_date + $10::int)`,
      [tid, inv2, u.product_id, u.id, name, qty, cost, Math.round((qty * cost) / 1000), price, days],
    );
    await db.query(`INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, ref_id) VALUES ($1,$2,$3,$4,'purchase',$5)`, [tid, sid, u.product_id, qty, inv2]);
  }
  // Sell most of the stock of two items so they show up as running low.
  for (const name of ["بيبسي علبة 330 مل", "حليب طازج 1 لتر"]) {
    await db.query(
      `INSERT INTO stock_movements (tenant_id, store_id, product_id, qty_milli, kind, note) SELECT $1, $2, id, -94000, 'adjust', 'تجربة: بيع' FROM products WHERE tenant_id = $1 AND name = $3`,
      [tid, sid, name],
    );
  }
}

/** Demos opened before the price checker existed get one too. */
async function addPriceChecker(db: Q) {
  const t = hashToken(DEMO_CHECKER_TOKEN);
  if ((await db.query(`SELECT 1 FROM devices WHERE token_hash = $1`, [t])).rows.length) return;
  await db.query(
    `INSERT INTO devices (tenant_id, store_id, name, prefix, token_hash, kind)
     SELECT tenant_id, store_id, 'قارئ الأسعار', 'PC', $1, 'price_checker' FROM devices ORDER BY created_at LIMIT 1`,
    [t],
  );
}

export const DEMO_PLATFORM = { email: "admin@sale7.ly", password: "platform12345" };

/** The platform side of the demo: its staff login and a handful of other shops in different states. */
async function addPlatform(db: Q) {
  if ((await db.query(`SELECT 1 FROM platform_admins LIMIT 1`)).rows.length) return;
  const aid = (await db.query(
    `INSERT INTO platform_admins (name, email, password_hash) VALUES ('صالح', $1, $2) RETURNING id`,
    [DEMO_PLATFORM.email, await bcrypt.hash(DEMO_PLATFORM.password, 8)],
  )).rows[0].id as string;
  const pay = (tid: string, plan: string, months: number, price: number, monthsAgo: number, method: string) =>
    db.query(
      `INSERT INTO subscription_payments (tenant_id, plan_code, months, amount_minor, method, period_from, period_to, recorded_by, created_at)
       VALUES ($1,$2,$3,$4,$5, now() - make_interval(months => $6), now() - make_interval(months => $6) + make_interval(months => $3), $7, now() - make_interval(months => $6))`,
      [tid, plan, months, price * months, method, monthsAgo, aid],
    );

  const demo = (await db.query(`SELECT id FROM tenants ORDER BY created_at LIMIT 1`)).rows[0].id as string;
  await db.query(`UPDATE tenants SET status = 'active', plan_code = 'pro', phone = '0911111111', paid_until = now() + interval '25 days' WHERE id = $1`, [demo]);
  await pay(demo, "pro", 1, 300000, 0, "bank");

  const others: [string, string, string, string, string, string | null][] = [
    // name, phone, owner email, plan, status, paid_until offset
    ["بقالة النور", "0921234567", "noor@demo.ly", "basic", "trial", "3 days"],
    ["ملحمة الأصيل", "0917654321", "aseel@demo.ly", "basic", "active", "-3 days"],
    ["صيدلية الشفاء", "0945556677", "shifa@demo.ly", "pro", "suspended", "-40 days"],
    ["أسواق الواحة", "0918889990", "waha@demo.ly", "chain", "active", "80 days"],
  ];
  for (const [name, phone, email, plan, status, offset] of others) {
    const tid = (await db.query(
      `INSERT INTO tenants (name, phone, plan_code, status, status_reason, paid_until, created_at) VALUES ($1,$2,$3,$4,$5, now() + $6::interval, now() - interval '70 days') RETURNING id`,
      [name, phone, plan, status, status === "suspended" ? "ما دفعش من شهرين" : null, offset],
    )).rows[0].id as string;
    const sid = (await db.query(`INSERT INTO stores (tenant_id, name) VALUES ($1, 'الفرع الرئيسي') RETURNING id`, [tid])).rows[0].id;
    await db.query(`INSERT INTO users (tenant_id, name, email, password_hash, role) VALUES ($1, 'المالك', $2, 'x', 'owner')`, [tid, email]);
    await db.query(
      `INSERT INTO devices (tenant_id, store_id, name, prefix, token_hash, last_seen_at) VALUES ($1,$2,'كاشير 1','P1',$3, now() - interval '2 hours')`,
      [tid, sid, hashToken(`${email}-device`)],
    );
    if (name === "ملحمة الأصيل") await pay(tid, "basic", 2, 150000, 2, "cash");
    if (name === "أسواق الواحة") await pay(tid, "chain", 3, 700000, 0, "bank");
  }
}

/** The grown back office: a city agent, coupons, an announcement, a support ticket, a team member, a year of payments. */
async function addPlatformPro(db: Q) {
  if ((await db.query(`SELECT 1 FROM agents LIMIT 1`)).rows.length) return;
  const aid = (await db.query(`SELECT id FROM platform_admins ORDER BY created_at LIMIT 1`)).rows[0]?.id as string | undefined;
  if (!aid) return;
  const agent = (await db.query(
    `INSERT INTO agents (name, phone, city, code, commission_bp) VALUES ('علي المصراتي', '0913334455', 'مصراتة', 'MISR1', 1500) RETURNING id`,
  )).rows[0].id as string;
  await db.query(`UPDATE tenants SET agent_id = $1 WHERE name IN ('ملحمة الأصيل', 'بقالة النور')`, [agent]);
  await db.query(`INSERT INTO agent_payouts (agent_id, amount_minor, note, paid_by) VALUES ($1, 20000, 'دفعة أكتوبر', $2)`, [agent, aid]);
  await db.query(
    `INSERT INTO platform_admins (name, email, password_hash, role) VALUES ('منى (دعم فني)', 'support@sale7.ly', $1, 'support')`,
    [await bcrypt.hash("support12345", 8)],
  );
  await db.query(`INSERT INTO platform_admins (name, email, password_hash, role, agent_id) VALUES ('علي المصراتي', 'ali@agents.ly', $1, 'agent', $2)`, [await bcrypt.hash("agent12345", 8), agent]);
  await db.query(
    `INSERT INTO coupons (code, kind, value, min_months, max_uses, valid_until, note) VALUES
       ('EID20', 'percent', 20, 3, 100, now() + interval '30 days', 'عرض العيد'),
       ('WELCOME', 'months', 1, 6, NULL, NULL, 'شهر مجاني لمن يدفع 6 أشهر')`,
  );
  // A year of payments from the other shops, so the revenue charts have a shape.
  const shops = (await db.query(`SELECT id, plan_code FROM tenants WHERE name IN ('ملحمة الأصيل', 'أسواق الواحة', 'صيدلية الشفاء') ORDER BY name`)).rows;
  const price: Record<string, number> = { basic: 150000, pro: 300000, chain: 700000 };
  for (let m = 3; m <= 11; m++) {
    for (const [i, t] of shops.entries()) {
      if ((m + i) % 3 === 0) continue;
      await db.query(
        `INSERT INTO subscription_payments (tenant_id, plan_code, months, amount_minor, method, period_from, period_to, recorded_by, created_at)
         VALUES ($1,$2,1,$3,'bank', now() - make_interval(months => $4), now() - make_interval(months => $4 - 1), $5, now() - make_interval(months => $4) + make_interval(days => $6))`,
        [t.id, t.plan_code, price[t.plan_code] ?? 150000, m, aid, i * 5],
      );
    }
  }
  await db.query(`UPDATE tenants SET created_at = now() - make_interval(months => 11) WHERE name IN ('ملحمة الأصيل', 'أسواق الواحة', 'صيدلية الشفاء')`);
  await db.query(
    `INSERT INTO announcements (title, body, level, created_by) VALUES ('ميزة جديدة: أزرار الكاشير', 'تقدر توا تحط أزرار للخبز والمياه والأكياس في شاشة الكاشير من «أزرار الكاشير». جرّبها!', 'promo', $1)`,
    [aid],
  );
  const demo = (await db.query(`SELECT id FROM tenants WHERE name = 'سوبرماركت التجربة'`)).rows[0].id as string;
  const owner = (await db.query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'owner' LIMIT 1`, [demo])).rows[0]?.id;
  const k = (await db.query(`INSERT INTO support_tickets (tenant_id, user_id, subject, status, assigned_to) VALUES ($1,$2,'كيف نطبع ملصقات الباركود؟','answered',$3) RETURNING id`, [demo, owner, aid])).rows[0].id;
  await db.query(
    `INSERT INTO support_messages (ticket_id, author, user_id, admin_id, body, created_at) VALUES
       ($1, 'shop', $2, NULL, 'عندي طابعة ملصقات صغيرة، كيف نطبع الباركود للأصناف الجديدة؟', now() - interval '2 hours'),
       ($1, 'platform', NULL, $3, 'من «ملصقات الباركود» اختار الأصناف وحجم الملصق واضغط طباعة. لو الطابعة 40×30 اختار المقاس هذا من القائمة.', now() - interval '1 hour')`,
    [k, owner, aid],
  );
  const other = (await db.query(`SELECT id FROM tenants WHERE name = 'ملحمة الأصيل'`)).rows[0].id;
  const k2 = (await db.query(`INSERT INTO support_tickets (tenant_id, subject) VALUES ($1, 'الميزان ما يقراش الوزن') RETURNING id`, [other])).rows[0].id;
  await db.query(`INSERT INTO support_messages (ticket_id, author, body) VALUES ($1, 'shop', 'ركبنا ميزان جديد والكاشير ما يقراش منه الوزن')`, [k2]);
}

/** A month and a half of pay for the demo cashier, so "my salary" and the payroll have something to show. */
async function seedPayroll(db: Q, tid: string, sid: string, owner: string) {
  const u = (await db.query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'cashier' LIMIT 1`, [tid])).rows[0].id;
  const m = `date_trunc('month', now() AT TIME ZONE 'Africa/Tripoli')::date`;
  await db.query(
    `INSERT INTO payroll_months (tenant_id, user_id, month, salary_minor) SELECT tenant_id, id, ${m}, salary_minor FROM users WHERE tenant_id = $1
     UNION ALL SELECT $1, $2, (${m} - interval '1 month')::date, 900000`,
    [tid, u],
  );
  const advance = (await db.query(
    `INSERT INTO expenses (tenant_id, store_id, category, amount_minor, note, spent_on, user_id) VALUES ($1,$2,'سلف الموظفين',150000,'أحمد الكاشير',LEAST(${m} + 3, (now() AT TIME ZONE 'Africa/Tripoli')::date),$3) RETURNING id`,
    [tid, sid, owner],
  )).rows[0].id;
  const paid = (await db.query(
    `INSERT INTO expenses (tenant_id, store_id, category, amount_minor, note, spent_on, user_id) VALUES ($1,$2,'رواتب',900000,'أحمد الكاشير — الشهر الماضي',(${m} - interval '1 day')::date,$3) RETURNING id`,
    [tid, sid, owner],
  )).rows[0].id;
  for (const [month, kind, amount, days, minutes, day, note, expense] of [
    ["prev", "payment", 900000, null, null, 30, "راتب الشهر كامل", paid],
    ["this", "late", 1250, null, 20, 2, "زحمة الطريق", null],
    ["this", "advance", 150000, null, null, 4, null, advance],
    ["this", "paid_leave", 0, 1, null, 6, "إجازة عائلية", null],
    ["this", "purchase", 23500, null, null, 7, "مشتريات من المحل", null],
    ["this", "bonus", 50000, null, null, 8, "شغل إضافي يوم الجمعة", null],
  ] as const) {
    const mm = month === "prev" ? `(${m} - interval '1 month')::date` : m;
    await db.query(
      `INSERT INTO payroll_entries (tenant_id, user_id, month, kind, amount_minor, days, minutes, on_date, note, expense_id, created_by)
       VALUES ($1,$2,${mm},$3,$4,$5,$6,LEAST(${mm} + $7::int - 1, (now() AT TIME ZONE 'Africa/Tripoli')::date),$8,$9,$10)`,
      [tid, u, kind, amount, days, minutes, day, note, expense, owner],
    );
  }
}

/** Till keys as a bakery-corner grocery would set them: bread by the piece and by five, water, bags, vegetables at an open price. */
async function addQuickKeys(db: Q, tid: string) {
  const pid = async (name: string) => (await db.query(`SELECT id FROM products WHERE tenant_id = $1 AND name = $2`, [tid, name])).rows[0].id as string;
  const uid = async (product: string, unit: string) => (await db.query(`SELECT u.id FROM product_units u JOIN products p ON p.id = u.product_id WHERE p.tenant_id = $1 AND p.name = $2 AND u.name = $3`, [tid, product, unit])).rows[0].id as string;
  const group = async (name: string, color: string, sort: number) => (await db.query(`INSERT INTO quick_groups (tenant_id, name, color, sort) VALUES ($1,$2,$3,$4) RETURNING id`, [tid, name, color, sort])).rows[0].id as string;
  const bakery = await group("مخبوزات", "#ca8a04", 1);
  const veg = await group("خضرة وفواكه", "#16a34a", 2);
  const key = (k: { product: string; unit?: string | null; qty?: number; group?: string | null; label?: string | null; color?: string | null; open?: boolean; sort: number }) => k;
  const keys = [
    key({ product: "خبز", sort: 1, color: "#ca8a04", label: "خبز" }),
    key({ product: "خبز", qty: 5000, sort: 2, color: "#ca8a04", label: "خبز × 5" }),
    key({ product: "كيس بلاستيك", sort: 3, color: "#475569" }),
    key({ product: "مياه معدنية 1.5 لتر", unit: "شد 6", sort: 4, color: "#2563eb", label: "مياه شد 6" }),
    key({ product: "خضرة متنوعة", sort: 5, color: "#16a34a", open: true }),
    key({ product: "خبز", unit: "كيس 10", group: bakery, sort: 1, color: "#ca8a04" }),
    key({ product: "خبز", qty: 10000, group: bakery, sort: 2, color: "#ca8a04", label: "خبز × 10" }),
    key({ product: "طماطم", group: veg, sort: 1, color: "#dc2626" }),
    key({ product: "بطاطا", group: veg, sort: 2, color: "#ca8a04" }),
    key({ product: "موز", group: veg, sort: 3, color: "#ca8a04" }),
    key({ product: "خضرة متنوعة", group: veg, sort: 4, color: "#16a34a", open: true }),
  ];
  for (const k of keys) {
    await db.query(
      `INSERT INTO quick_keys (tenant_id, group_id, product_id, unit_id, qty_milli, open_price, label, color, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [tid, k.group ?? null, await pid(k.product), k.unit ? await uid(k.product, k.unit) : null, k.qty ?? 1000, !!k.open, k.label ?? null, k.color ?? null, k.sort],
    );
  }
  await db.query(`UPDATE products SET quick = EXISTS (SELECT 1 FROM quick_keys k WHERE k.product_id = products.id) WHERE tenant_id = $1`, [tid]);
}
