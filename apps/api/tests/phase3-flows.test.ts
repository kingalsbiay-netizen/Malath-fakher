import 'reflect-metadata';
import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import { startTestApi, DEMO, TENANT_IDS, type ApiTestClient } from './setup.ts';

let api: ApiTestClient;

const SID = (n: number): string => `00000000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const BUILDING_RUH = SID(40);
const FLOOR_RUH_1 = SID(42);
const FLOOR_RUH_2 = SID(43);
const UT_STANDARD = SID(50);
const UT_DELUXE = SID(51);
const AMENITY_WIFI = SID(60);
const AMENITY_AC = SID(61);
const UNIT_RUH_101 = SID(300);
const UNIT_RUH_104 = SID(303);
const TAX_RUH = SID(70);

async function login(email: string, password = DEMO.password): Promise<any> {
  const r = await api.fetch('POST', '/auth/login', { body: { email, password } });
  if (r.status !== 200) throw new Error(`login failed for ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

describe('Phase 3 — property, units, pricing (API integration)', () => {
  beforeAll(async () => {
    api = await startTestApi();
  });
  afterAll(async () => {
    await api?.close();
  });

  it('unit board returns 60 units with derived counts and respects branch scope', async () => {
    const owner = await login(DEMO.email);
    const board = await api.fetch('GET', '/units/board', { token: owner.accessToken });
    expect(board.status).toBe(200);
    expect(board.body.units.length).toBe(60);
    expect(board.body.counts.total).toBe(60);
    expect(board.body.counts.byBoardStatus.occupied).toBe(5);
    const u101 = board.body.units.find((u: any) => u.unit_id === UNIT_RUH_101);
    expect(u101.board_status).toBe('awaiting_checkin');

    const rec = await login('reception.ruh@malaz.local');
    const b = await api.fetch('GET', '/units/board', { token: rec.accessToken });
    expect(b.status).toBe(200);
    expect(b.body.units.length).toBe(36);
    const forbidden = await api.fetch('GET', '/units/board', { token: rec.accessToken, branchId: TENANT_IDS.BRANCH_JED });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('BRANCH_FORBIDDEN');
  });

  it('units CRUD + duplicate code + validation', async () => {
    const owner = await login(DEMO.email);
    const code = `P3-${Date.now().toString().slice(-6)}`;
    const created = await api.fetch('POST', '/units', {
      token: owner.accessToken,
      body: { floor_id: FLOOR_RUH_1, unit_type_id: UT_STANDARD, code, cleaning_status: 'dirty', flags: { vip: true } },
    });
    expect(created.status).toBe(201);
    expect(created.body.branch_id).toBe(TENANT_IDS.BRANCH_RUH);
    expect(created.body.status).toBe('vacant_clean');
    expect(created.body.cleaning_status).toBe('dirty');
    expect(created.body.flags.vip).toBe(true);
    const id = created.body.id;

    const dup = await api.fetch('POST', '/units', { token: owner.accessToken, body: { floor_id: FLOOR_RUH_1, unit_type_id: UT_STANDARD, code } });
    expect(dup.status).toBe(409);

    const upd = await api.fetch('PATCH', `/units/${id}`, { token: owner.accessToken, body: { name: 'محدث', flags: { locked: true } } });
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe('محدث');
    expect(upd.body.flags.locked).toBe(true);

    const del = await api.fetch('DELETE', `/units/${id}`, { token: owner.accessToken });
    expect(del.status).toBe(200);
    const gone = await api.fetch('GET', `/units/${id}`, { token: owner.accessToken });
    expect(gone.status).toBe(404);
  });

  it('status state machine: reason required, manual override forbidden, history + audit', async () => {
    const owner = await login(DEMO.email);
    const code = `P3S-${Date.now().toString().slice(-6)}`;
    const created = await api.fetch('POST', '/units', { token: owner.accessToken, body: { floor_id: FLOOR_RUH_1, unit_type_id: UT_STANDARD, code } });
    expect(created.status).toBe(201);
    const id = created.body.id;

    const noReason = await api.fetch('PATCH', `/units/${id}/status`, { token: owner.accessToken, body: { status: 'out_of_order' } });
    expect(noReason.status).toBe(422);
    expect(noReason.body.error.code).toBe('REASON_REQUIRED');

    const ooo = await api.fetch('PATCH', `/units/${id}/status`, { token: owner.accessToken, body: { status: 'out_of_order', reason: 'تسرب مياه في الحمام' } });
    expect(ooo.status).toBe(200);
    expect(ooo.body.status).toBe('out_of_order');
    expect(ooo.body.needs_maintenance).toBe(true);

    const occ = await api.fetch('PATCH', `/units/${UNIT_RUH_104}/status`, { token: owner.accessToken, body: { status: 'out_of_order', reason: 'محاولة خاطئة' } });
    expect(occ.status).toBe(403);
    expect(occ.body.error.code).toBe('MANUAL_FORBIDDEN');

    const back = await api.fetch('PATCH', `/units/${id}/status`, { token: owner.accessToken, body: { status: 'vacant_clean' } });
    expect(back.status).toBe(200);
    expect(back.body.out_of_order_reason).toBeNull();

    const hist = await api.fetch('GET', `/units/${id}/history`, { token: owner.accessToken });
    expect(hist.status).toBe(200);
    expect(hist.body.data.length).toBe(2);
    expect(hist.body.data[1].reason).toBe('تسرب مياه في الحمام');

    const clean = await api.fetch('PATCH', `/units/${id}/cleaning`, { token: owner.accessToken, body: { cleaning_status: 'dirty' } });
    expect(clean.status).toBe(200);
    expect(clean.body.cleaning_status).toBe('dirty');

    await api.fetch('DELETE', `/units/${id}`, { token: owner.accessToken });
    const logs = await api.fetch('GET', '/audit-logs?action=unit_status.change&pageSize=100', { token: owner.accessToken });
    expect(logs.body.data.some((l: any) => l.entity_id === id)).toBe(true);
  });

  it('bulk create + bulk status skips forbidden units', async () => {
    const owner = await login(DEMO.email);
    const prefix = `P9-${Date.now().toString().slice(-4)}-`;
    const bulk = await api.fetch('POST', '/units/bulk', {
      token: owner.accessToken,
      body: { floor_id: FLOOR_RUH_2, unit_type_id: UT_DELUXE, prefix, start: 1, count: 3, digits: 2 },
    });
    expect(bulk.status).toBe(201);
    expect(bulk.body.created).toBe(3);
    const ids: string[] = bulk.body.ids;
    const bs = await api.fetch('POST', '/units/bulk-status', {
      token: owner.accessToken,
      body: { unitIds: [...ids, UNIT_RUH_104], status: 'out_of_order', reason: 'صيانة دورية شاملة' },
    });
    expect(bs.status).toBe(201);
    expect(bs.body.appliedCount).toBe(3);
    expect(bs.body.skippedCount).toBe(1);
    for (const id of ids) await api.fetch('DELETE', `/units/${id}`, { token: owner.accessToken });
  });

  it('unit types CRUD with amenities and capacity validation', async () => {
    const owner = await login(DEMO.email);
    const list = await api.fetch('GET', '/unit-types', { token: owner.accessToken });
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(6);
    expect(list.body.amenities.length).toBe(8);
    const created = await api.fetch('POST', '/unit-types', {
      token: owner.accessToken,
      body: { branch_id: TENANT_IDS.BRANCH_RUH, code: `TST${Date.now().toString().slice(-5)}`, name_ar: 'نوع اختبار', beds: 3, max_guests: 5, base_guests: 3, amenity_ids: [AMENITY_WIFI, AMENITY_AC], images: ['https://example.com/1.jpg'] },
    });
    expect(created.status).toBe(201);
    const id = created.body.id;
    const detail = await api.fetch('GET', `/unit-types/${id}`, { token: owner.accessToken });
    expect(detail.body.amenities.length).toBe(2);
    expect(detail.body.images).toEqual(['https://example.com/1.jpg']);

    const bad = await api.fetch('PATCH', `/unit-types/${id}`, { token: owner.accessToken, body: { base_guests: 6, max_guests: 4 } });
    expect(bad.status).toBe(422);

    const delUsed = await api.fetch('DELETE', `/unit-types/${UT_STANDARD}`, { token: owner.accessToken });
    expect(delUsed.status).toBe(409);
    const del = await api.fetch('DELETE', `/unit-types/${id}`, { token: owner.accessToken });
    expect(del.status).toBe(200);
  });

  it('buildings and floors CRUD with delete protection', async () => {
    const owner = await login(DEMO.email);
    const code = `PB${Date.now().toString().slice(-6)}`;
    const b = await api.fetch('POST', '/buildings', { token: owner.accessToken, body: { branch_id: TENANT_IDS.BRANCH_RUH, code, name_ar: 'مبنى اختبار', floors_count: 2 } });
    expect(b.status).toBe(201);
    const bid = b.body.id;
    const fl = await api.fetch('POST', '/floors', { token: owner.accessToken, body: { building_id: bid, floor_number: 1 } });
    expect(fl.status).toBe(201);
    const delBusy = await api.fetch('DELETE', `/buildings/${BUILDING_RUH}`, { token: owner.accessToken });
    expect(delBusy.status).toBe(409);
    const del = await api.fetch('DELETE', `/buildings/${bid}`, { token: owner.accessToken });
    expect(del.status).toBe(200);
  });

  it('pricing quote: nightly, promotion cap, season, monthly, invalid range', async () => {
    const owner = await login(DEMO.email);
    const q1 = await api.fetch('POST', '/pricing/quote', { token: owner.accessToken, body: { unitTypeId: UT_STANDARD, checkIn: '2026-06-07', checkOut: '2026-06-09' } });
    expect(q1.status).toBe(200);
    expect(q1.body.roomSubtotal).toBe(700);
    expect(q1.body.promotion.code).toBe('WEEKEND10');
    expect(q1.body.promotionDiscount).toBe(70);
    expect(q1.body.grandTotal).toBe(724.5);

    const q2 = await api.fetch('POST', '/pricing/quote', { token: owner.accessToken, body: { unitTypeId: UT_STANDARD, checkIn: '2026-06-07', checkOut: '2026-06-09', promoCode: 'NOPE' } });
    expect(q2.body.promotionDiscount).toBe(0);
    expect(q2.body.grandTotal).toBe(805);

    const q3 = await api.fetch('POST', '/pricing/quote', { token: owner.accessToken, body: { unitTypeId: UT_STANDARD, checkIn: '2026-03-01', checkOut: '2026-03-03', promoCode: 'NOPE' } });
    expect(q3.body.seasonAdjustmentTotal).toBe(175);
    expect(q3.body.grandTotal).toBe(1006.25);

    const q4 = await api.fetch('POST', '/pricing/quote', { token: owner.accessToken, body: { unitTypeId: UT_STANDARD, checkIn: '2026-06-01', checkOut: '2026-07-01', rentalMode: 'monthly', promoCode: 'NOPE' } });
    expect(q4.body.roomSubtotal).toBe(8000);
    expect(q4.body.grandTotal).toBe(9200);

    const bad = await api.fetch('POST', '/pricing/quote', { token: owner.accessToken, body: { unitTypeId: UT_STANDARD, checkIn: '2026-06-09', checkOut: '2026-06-07' } });
    expect(bad.status).toBe(422);
  });

  it('pricing CRUD: rate plans, seasons, promotions, tax profiles + permissions', async () => {
    const owner = await login(DEMO.email);
    const code = `RP-T-${Date.now().toString().slice(-5)}`;
    const rp = await api.fetch('POST', '/pricing/rate-plans', {
      token: owner.accessToken,
      body: { branch_id: TENANT_IDS.BRANCH_RUH, unit_type_id: UT_STANDARD, code, name_ar: 'خطة اختبار', base_price: 300, weekly_price: 1800, weekend_price: 380 },
    });
    expect(rp.status).toBe(201);
    const rpUpd = await api.fetch('PATCH', `/pricing/rate-plans/${rp.body.id}`, { token: owner.accessToken, body: { base_price: 320 } });
    expect(rpUpd.status).toBe(200);
    expect(Number(rpUpd.body.base_price)).toBe(320);
    const rpDel = await api.fetch('DELETE', `/pricing/rate-plans/${rp.body.id}`, { token: owner.accessToken });
    expect(rpDel.status).toBe(200);

    const season = await api.fetch('POST', '/pricing/seasons', {
      token: owner.accessToken,
      body: { branch_id: TENANT_IDS.BRANCH_RUH, name: 'موسم اختبار', start_date: '2026-11-01', end_date: '2026-11-05', adjustment_amount_type: true, adjustment_value: 50, unit_type_id: UT_STANDARD },
    });
    expect(season.status).toBe(201);
    const sDel = await api.fetch('DELETE', `/pricing/seasons/${season.body.id}`, { token: owner.accessToken });
    expect(sDel.status).toBe(200);

    const pCode = `PROMO-${Date.now().toString().slice(-5)}`;
    const promo = await api.fetch('POST', '/pricing/promotions', {
      token: owner.accessToken,
      body: { branch_id: TENANT_IDS.BRANCH_JED, code: pCode, name_ar: 'عرض اختبار', discount_type: 'percent', discount_value: 15 },
    });
    expect(promo.status).toBe(201);
    const pBad = await api.fetch('PATCH', `/pricing/promotions/${promo.body.id}`, { token: owner.accessToken, body: { discount_value: 150 } });
    expect(pBad.status).toBe(422);
    await api.fetch('DELETE', `/pricing/promotions/${promo.body.id}`, { token: owner.accessToken });

    const taxBad = await api.fetch('PATCH', `/pricing/tax-profiles/${TAX_RUH}`, { token: owner.accessToken, body: { vat_number: '123' } });
    expect(taxBad.status).toBe(422);

    const rec = await login('reception.ruh@malaz.local');
    const forbidRate = await api.fetch('POST', '/pricing/rate-plans', { token: rec.accessToken, body: { unit_type_id: UT_STANDARD, code: 'X', name_ar: 'x' } });
    expect(forbidRate.status).toBe(403);
  });
});
