import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { DispatchExtraColumn, DispatchExtraValues } from "@/lib/dispatch-columns";
import type { ShipmentListRow } from "@/lib/shipments";
import { formatNumber } from "@/lib/format";

type FeeType = { id: string; name: string; fee_group_id: string | null; sort_order: number | null };
type FeeGroup = { id: string; report_role: string; sort_order: number | null };
type ExpCat = { id: string; name: string; code: string | null; legacy_code: string | null; group_sort: number | null };

/** Tổng hợp thu chi của một chuyến (tính ở máy chủ) */
export type TripMoney = {
  revenue: number;
  passThrough: number;
  /** Chi phí trừ lời/lỗ: chi phí đầu ra đã duyệt + cước, chi phí khác trả 3PL */
  cost: number;
  /** Chi phí đầu ra đang chờ Giám đốc duyệt (chưa trừ lời/lỗ) */
  pending: number;
  profit: number;
  hasRevenue: boolean;
  hasCost: boolean;
};

const money = (n: number): [string, number] => [formatNumber(n), n];
const chunks = <T,>(a: T[], n = 200) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

/**
 * Cột của bảng "Nhập doanh thu và chi phí": mỗi khoản thu khách / chi ra hay dùng là một cột nhập trực tiếp.
 * Doanh thu: Đơn giá, % dầu, Tiền dầu, các phí nhóm Phí vận chuyển (neo xe, BOT…) → Tổng cước, phí khác, phí chi hộ (kèm Số HĐ).
 * Chi phí: Cước / Chi hộ / Chi phí khác trả 3PL (chỉ chuyến 3PL), chi phí đầu ra theo hạng mục danh mục.
 * Tổng hợp: Doanh thu, Chi phí, Lời/lỗ (chưa trừ chi phí xe chia về), Tình trạng nhập.
 */
export async function revenueCostColumns(supabase: SupabaseClient, perms: Set<string>, rows: ShipmentListRow[]) {
  const ids = rows.map((r) => r.id);
  const canExp = perms.has("expenses.view");
  const [tRes, gRes, cRes, metaLines, feeLines, carrierLines, expLines] = await Promise.all([
    supabase.from("fee_types").select("id, name, fee_group_id, sort_order").eq("is_active", true).order("sort_order").order("name"),
    supabase.from("fee_groups").select("id, report_role, sort_order").eq("is_active", true),
    canExp
      ? supabase.from("expense_categories").select("id, name, code, legacy_code, group:expense_groups(sort_order)").eq("is_active", true).order("sort_order").order("name")
      : Promise.resolve({ data: [], error: null }),
    collect(ids, (part) => supabase.from("shipments").select("id, receivable_id, carrier_supplier_id, vehicle:vehicles(ownership_type, supplier_id)").in("id", part)),
    collect(ids, (part) => supabase.from("shipment_fees").select("shipment_id, fee_type_id, amount, ref_no").in("shipment_id", part)),
    collect(ids, (part) => supabase.from("shipment_carrier_costs").select("shipment_id, cost_kind, amount").in("shipment_id", part)),
    canExp
      ? collect(ids, (part) => supabase.from("expense_list").select("shipment_id, category_id, amount, status").in("shipment_id", part).in("status", ["pending", "approved"]))
      : Promise.resolve([]),
  ]);
  const types = (tRes.data ?? []) as FeeType[];
  const groups = new Map(((gRes.data ?? []) as FeeGroup[]).map((g) => [g.id, g]));
  const cats = ((cRes.data ?? []) as unknown as (Omit<ExpCat, "group_sort"> & { group: { sort_order: number | null } | null })[])
    .map((c) => ({ ...c, group_sort: c.group?.sort_order ?? 9999 }))
    // Thuê xe ngoài (3-PL) nhập ở cột Cước trả 3PL (tránh tính 2 lần)
    .filter((c) => c.code !== "OUTSOURCE" && c.legacy_code !== "OUTSOURCE" && !/3-?pl|thuê xe ngoài/i.test(c.name))
    .sort((a, b) => a.group_sort - b.group_sort);

  // Chuyến 3PL, đã lập công nợ
  const meta = new Map(
    (metaLines as { id: string; receivable_id: string | null; carrier_supplier_id: string | null; vehicle: { ownership_type: string | null; supplier_id: string | null } | null }[]).map((m) => [
      m.id,
      { billed: Boolean(m.receivable_id), is3pl: m.vehicle?.ownership_type === "outsourced" || Boolean(m.vehicle?.supplier_id) || Boolean(m.carrier_supplier_id) },
    ]),
  );
  for (const r of rows) {
    const m = meta.get(r.id);
    r.is_3pl = Boolean(m?.is3pl);
    r.billed = Boolean(m?.billed);
  }

  const values: DispatchExtraValues = Object.fromEntries(ids.map((id) => [id, {}]));
  const set = (sid: string, key: string, v: [string, string | number | null]) => ((values[sid] ??= {})[key] = v);

  // Phí thu khách theo loại
  const feeAgg = new Map<string, { amount: number; refs: string[]; count: number }>();
  for (const l of feeLines as { shipment_id: string; fee_type_id: string; amount: number | string; ref_no: string | null }[]) {
    const k = `${l.shipment_id}|${l.fee_type_id}`;
    const a = feeAgg.get(k) ?? { amount: 0, refs: [], count: 0 };
    a.amount += Number(l.amount) || 0;
    a.count++;
    if (l.ref_no) a.refs.push(l.ref_no);
    feeAgg.set(k, a);
  }
  const usedFee = new Set([...feeAgg.keys()].map((k) => k.split("|")[1]));
  const role = (t: FeeType) => groups.get(t.fee_group_id ?? "")?.report_role ?? "other";
  const gsort = (t: FeeType) => groups.get(t.fee_group_id ?? "")?.sort_order ?? 9999;
  const feeCols = (t: FeeType, withRef: boolean, visible: boolean): DispatchExtraColumn[] => {
    for (const sid of ids) {
      const a = feeAgg.get(`${sid}|${t.id}`);
      if (!a) continue;
      set(sid, `fee_${t.id}`, money(a.amount));
      const ref = a.refs.join(", ");
      set(sid, `feeref_${t.id}`, [ref, ref || null]);
      if (a.count > 1) set(sid, `feemulti_${t.id}`, ["", a.count]);
    }
    const cols: DispatchExtraColumn[] = [
      { key: `fee_${t.id}`, label: t.name, numeric: true, source: "shipment", visible, tone: "rev", fee: { feeTypeId: t.id, part: "amount", name: t.name } },
    ];
    if (withRef)
      cols.push({
        key: `feeref_${t.id}`,
        label: `Số HĐ ${t.name.replace(/^phí\s+/i, "")}`,
        numeric: false,
        source: "shipment",
        visible,
        tone: "rev",
        fee: { feeTypeId: t.id, part: "ref", name: t.name },
      });
    return cols;
  };
  const byGroup = [...types].sort((a, b) => gsort(a) - gsort(b) || (a.sort_order ?? 0) - (b.sort_order ?? 0));

  // Chi phí 3PL
  const car = new Map<string, { freight: number; pass_through: number; other: number; count: number }>();
  for (const l of carrierLines as { shipment_id: string; cost_kind: "freight" | "pass_through" | "other"; amount: number | string }[]) {
    const a = car.get(l.shipment_id) ?? { freight: 0, pass_through: 0, other: 0, count: 0 };
    a[l.cost_kind] += Number(l.amount) || 0;
    a.count++;
    car.set(l.shipment_id, a);
  }
  // Chi phí đầu ra theo hạng mục
  const exp = new Map<string, { amount: number; pending: number; count: number }>();
  const expTotal = new Map<string, { approved: number; pending: number; count: number }>();
  for (const l of expLines as { shipment_id: string; category_id: string; amount: number | string; status: string }[]) {
    const k = `${l.shipment_id}|${l.category_id}`;
    const n = Number(l.amount) || 0;
    const a = exp.get(k) ?? { amount: 0, pending: 0, count: 0 };
    a.amount += n;
    if (l.status === "pending") a.pending += n;
    a.count++;
    exp.set(k, a);
    const t = expTotal.get(l.shipment_id) ?? { approved: 0, pending: 0, count: 0 };
    if (l.status === "pending") t.pending += n;
    else t.approved += n;
    t.count++;
    expTotal.set(l.shipment_id, t);
  }
  const usedCat = new Set([...exp.keys()].map((k) => k.split("|")[1]));

  const totals: Record<string, TripMoney> = {};
  for (const r of rows) {
    const c = car.get(r.id);
    const e = expTotal.get(r.id);
    const revenue = Number(r.total_revenue) || 0;
    const cost = (e?.approved ?? 0) + (c ? c.freight + c.other : 0);
    totals[r.id] = {
      revenue,
      passThrough: Number(r.pass_through_amount) || 0,
      cost,
      pending: e?.pending ?? 0,
      profit: revenue - cost,
      hasRevenue: revenue > 0,
      hasCost: Boolean(e?.count || c?.count),
    };
    set(r.id, "price", r.unit_price ? money(Number(r.unit_price)) : ["", null]);
    set(r.id, "fuel", r.fuel_support_rate === null || r.fuel_support_rate === undefined ? ["", null] : [formatNumber(Number(r.fuel_support_rate)), Number(r.fuel_support_rate)]);
    set(r.id, "fuel_amount", r.fuel_support_amount ? money(Number(r.fuel_support_amount)) : ["", null]);
    set(r.id, "transport_total", money(Number(r.transport_fee ?? Number(r.freight_amount) + Number(r.surcharge_amount) + Number(r.fuel_support_amount))));
    set(r.id, "revenue_total", money(revenue));
    set(r.id, "pass_total", r.pass_through_amount ? money(Number(r.pass_through_amount)) : ["", null]);
    if (c) {
      if (c.freight) set(r.id, "c3_freight", money(c.freight));
      if (c.pass_through) set(r.id, "c3_pass_through", money(c.pass_through));
      if (c.other) set(r.id, "c3_other", money(c.other));
    }
    for (const cat of cats) {
      const a = exp.get(`${r.id}|${cat.id}`);
      if (!a) continue;
      set(r.id, `exp_${cat.id}`, money(a.amount));
      if (a.count > 1) set(r.id, `expmulti_${cat.id}`, ["", a.count]);
      if (a.pending) set(r.id, `exppend_${cat.id}`, ["", a.pending]);
    }
    const t = totals[r.id];
    set(r.id, "cost_total", [t.pending ? `${formatNumber(t.cost)} (+${formatNumber(t.pending)} chờ duyệt)` : formatNumber(t.cost), t.cost]);
    set(r.id, "profit", t.hasRevenue || t.cost ? money(t.profit) : ["", null]);
    const st = t.hasRevenue && t.hasCost ? "Đã nhập đủ" : !t.hasRevenue && !t.hasCost ? "Chưa nhập" : !t.hasRevenue ? "Thiếu doanh thu" : "Thiếu chi phí";
    set(r.id, "entry_state", [st, st]);
  }

  const calc = (key: string, label: string, tone: DispatchExtraColumn["tone"], hint?: string, numeric = true): DispatchExtraColumn => ({
    key,
    label,
    numeric,
    source: "shipment",
    visible: true,
    tone,
    hint,
  });
  const columns: DispatchExtraColumn[] = [
    { key: "price", label: "Đơn giá cước", numeric: true, source: "shipment", visible: true, tone: "rev", money: { kind: "price" }, hint: "Đơn giá theo đơn vị tính của chuyến. Gõ số, Enter để xuống dòng dưới. Ví dụ: 3,800,000" },
    { key: "fuel", label: "% dầu", numeric: true, source: "shipment", visible: true, tone: "rev", money: { kind: "fuel" }, hint: "% hỗ trợ dầu khách cho, tính trên doanh thu cước. Để trống nếu khách không hỗ trợ. Ví dụ: 10" },
    calc("fuel_amount", "Tiền dầu", "rev", "Tự tính: doanh thu cước × % dầu"),
  ];
  // Phí nhóm Phí vận chuyển (neo xe, BOT, phụ thu vé…) cộng vào Tổng cước: luôn hiện
  for (const t of byGroup.filter((t) => role(t) === "freight")) columns.push(...feeCols(t, false, true));
  columns.push(calc("transport_total", "Tổng cước", "rev", "Đơn giá × số lượng + phụ phí + tiền dầu + các phí nhóm Phí vận chuyển (neo xe…)"));
  // Phí tính doanh thu khác (tờ khai, bốc xếp…): hiện khi có chuyến đang dùng
  for (const t of byGroup.filter((t) => !["freight", "pass_through"].includes(role(t)))) columns.push(...feeCols(t, false, usedFee.has(t.id)));
  // Phí chi hộ (nâng, hạ, cược cont…) kèm số hóa đơn
  for (const t of byGroup.filter((t) => role(t) === "pass_through")) columns.push(...feeCols(t, true, true));
  columns.push(
    calc("revenue_total", "Doanh thu", "rev", "Tổng cước + các phí tính doanh thu (không gồm chi hộ)"),
    calc("pass_total", "Chi hộ thu khách", "rev", "Tổng phí chi hộ thu lại của khách, không tính lời/lỗ"),
    { key: "c3_freight", label: "Cước trả 3PL", numeric: true, source: "shipment", visible: true, tone: "cost", money: { kind: "carrier", refId: "freight" }, hint: "Chỉ chuyến xe thuê ngoài 3PL. Trừ vào lời/lỗ, tự lập công nợ phải trả nhà xe." },
    { key: "c3_pass_through", label: "Chi hộ trả 3PL", numeric: true, source: "shipment", visible: true, tone: "cost", money: { kind: "carrier", refId: "pass_through" }, hint: "Nâng, hạ… nhà xe 3PL trả thay. Không trừ lời/lỗ vì đã thu lại khách." },
    { key: "c3_other", label: "Chi phí khác trả 3PL", numeric: true, source: "shipment", visible: false, tone: "cost", money: { kind: "carrier", refId: "other" }, hint: "Neo xe, bốc xếp… trả nhà xe 3PL. Trừ vào lời/lỗ." },
  );
  if (canExp)
    for (const c of cats)
      columns.push({
        key: `exp_${c.id}`,
        label: c.name,
        numeric: true,
        source: "shipment",
        visible: usedCat.has(c.id),
        tone: "cost",
        money: { kind: "expense", refId: c.id },
        hint: `Chi phí đầu ra "${c.name}" (Chi bởi công ty). Khoản mới chờ Giám đốc duyệt; chỉ khoản đã duyệt trừ lời/lỗ. Sửa số = hủy khoản cũ, nhập khoản mới.`,
      });
  columns.push(
    calc("cost_total", "Chi phí", "sum", "Chi phí đầu ra đã duyệt + cước và chi phí khác trả 3PL. Số trong ngoặc là khoản chờ duyệt."),
    calc("profit", "Lời / lỗ", "sum", "Doanh thu trừ Chi phí (chưa trừ chi phí xe chia về theo tháng)"),
    calc("entry_state", "Tình trạng nhập", "sum", "Đã nhập đủ / Thiếu doanh thu / Thiếu chi phí / Chưa nhập", false),
  );
  return { columns, values, totals };
}

/** Đọc theo từng phần 200 chuyến (giới hạn độ dài URL) */
async function collect<T>(ids: string[], q: (part: string[]) => PromiseLike<{ data: unknown; error: unknown }>): Promise<T[]> {
  const out: T[] = [];
  for (const part of chunks(ids)) {
    const { data, error } = await q(part);
    if (error) throw error;
    out.push(...((data ?? []) as T[]));
  }
  return out;
}
