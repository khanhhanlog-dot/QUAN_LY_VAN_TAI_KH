import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { dispatchExtraColumns } from "@/lib/dispatch-columns";
import { revenueCostColumns } from "@/lib/finance/revenue-cost-columns";
import { formatNumber } from "@/lib/format";
import { formatValue, parseNumberVN } from "@/lib/entities/record";
import type { FieldDef } from "@/lib/entities/types";
import { normalizeHeader, parseDateVN, str, type ImportCell } from "@/lib/import-trips";
import type { ShipmentListRow } from "@/lib/shipments";

/**
 * Nhập Excel cho màn "Nhập doanh thu và chi phí": cột nhập được, đọc giá trị trong ô, so với số đang có.
 * Chỉ các ô nhập tay (đơn giá, % dầu, phí thu khách + số HĐ, chi phí 3PL, chi phí đầu ra, trường bổ sung);
 * cột công thức / tổng hợp (Tiền dầu, Tổng cước, Doanh thu, Chi phí, Lời lỗ…) không nhập.
 */

export type ImportKind = "price" | "fuel" | "fee" | "fee_ref" | "carrier" | "expense" | "custom";

export type ImportCol = {
  /** Khóa cột của bảng (price, fee_<id>, exp_<id>, cf_<key>…) */
  key: string;
  /** Tiêu đề trong file mẫu (đã thêm hậu tố khi trùng tên) */
  header: string;
  /** Tên cột trên màn hình (file "Xuất Excel" dùng tên này) */
  label: string;
  kind: ImportKind;
  refId?: string;
  group: "rev" | "cost" | "custom";
  numeric: boolean;
  hint: string;
  example: string;
  def?: FieldDef;
  source?: "shipment" | "order";
};

/** Cột chỉ để xem trong file mẫu (bỏ qua khi nhập) */
export const INFO_COLUMNS = [
  { key: "pickup", header: "Ngày nhận", width: 12 },
  { key: "customer", header: "Khách hàng", width: 24 },
  { key: "route", header: "Tuyến đường", width: 34 },
  { key: "vehicle", header: "Số xe", width: 12 },
  { key: "driver", header: "Tài xế", width: 18 },
  { key: "order", header: "Số đơn", width: 14 },
] as const;
export const CODE_HEADER = "Mã chuyến";

/** Tên cột chỉ để xem trên màn hình / file Xuất Excel: bỏ qua không báo */
const VIEW_ONLY = [
  "STT", "Mã chuyến", "Số đơn", "Mã đơn", "Ngày nhận", "Ngày giao", "Khách hàng", "Mã khách hàng", "Mã KH", "Tuyến đường", "Tuyến", "Số xe", "Biển số", "Biển số / Số cont",
  "Xe / Tài xế", "Tài xế", "Trạng thái", "Điểm nhận", "Điểm giao", "Hạ rỗng", "Kế hoạch", "Loại xe", "Số lượng", "Đơn vị tính", "Chứng từ",
].map(normalizeHeader);

const TYPED_CUSTOM = ["text", "textarea", "number", "currency", "percent", "phone", "email", "url", "select", "date"];
const NUMERIC_CUSTOM = ["number", "currency", "percent"];

/** Có nhập được trường bổ sung này qua Excel không */
function importableDef(d: FieldDef | undefined): d is FieldDef {
  return Boolean(d && !d.readOnly && TYPED_CUSTOM.includes(d.type));
}

function customHint(d: FieldDef): { hint: string; example: string } {
  const base = d.help ? `${d.help}. ` : "";
  if (d.type === "select") {
    const opts = (d.options ?? []).map((o) => o.label);
    return { hint: `${base}Lựa chọn, gõ đúng một trong: ${opts.join(", ") || "(chưa có lựa chọn)"}.`, example: opts[0] ?? "" };
  }
  if (d.type === "date") return { hint: `${base}Ngày dạng dd/mm/yyyy.`, example: "15/11/2026" };
  if (NUMERIC_CUSTOM.includes(d.type)) return { hint: `${base}Số, dấu phẩy phân cách hàng nghìn.`, example: d.type === "percent" ? "10" : "1,000" };
  return { hint: `${base}Chữ${d.maxLength ? `, tối đa ${d.maxLength} ký tự` : ""}.`, example: d.placeholder ?? (/cont/i.test(d.label) ? "TGHU1234567" : "") };
}

/**
 * Cột nhập được + tên các cột công thức (để báo "bỏ qua").
 * Gọi với rows = các chuyến cần giá trị hiện tại (rỗng nếu chỉ cần danh sách cột).
 */
export async function importColumns(supabase: SupabaseClient, perms: Set<string>, rows: ShipmentListRow[]) {
  const [money, extra] = await Promise.all([revenueCostColumns(supabase, perms, rows), dispatchExtraColumns(supabase, perms, [])]);
  const cols: Omit<ImportCol, "header">[] = [];
  const formula: string[] = [];
  for (const c of money.columns) {
    const hint = c.hint ?? "";
    if (c.money) {
      const kind = c.money.kind;
      cols.push({
        key: c.key,
        label: c.label,
        kind,
        refId: c.money.refId,
        group: c.tone === "cost" ? "cost" : "rev",
        numeric: true,
        hint: hint.replace(/ Gõ số, Enter để xuống dòng dưới\./, "").replace(/ Sửa số = hủy khoản cũ, nhập khoản mới\./, " Sửa số = phần mềm hủy khoản cũ, nhập khoản mới."),
        example: kind === "fuel" ? "10" : kind === "price" ? "3,800,000" : "250,000",
      });
    } else if (c.fee) {
      const ref = c.fee.part === "ref";
      cols.push({
        key: c.key,
        label: c.label,
        kind: ref ? "fee_ref" : "fee",
        refId: c.fee.feeTypeId,
        group: "rev",
        numeric: !ref,
        hint: ref ? `Số hóa đơn của phí "${c.fee.name}" (chữ, tối đa 100 ký tự).` : `Số tiền phí "${c.fee.name}" thu khách.`,
        example: ref ? "0001234" : "500,000",
      });
    } else formula.push(c.label);
  }
  for (const c of extra.columns) {
    if (c.fee || !importableDef(c.def)) {
      if (c.def?.type === "formula") formula.push(c.label);
      continue;
    }
    const d = c.def;
    cols.push({ key: c.key, label: c.label, kind: "custom", refId: d.key, group: "custom", numeric: NUMERIC_CUSTOM.includes(d.type), def: d, source: c.source, ...customHint(d) });
  }
  // Tiêu đề trùng tên (ví dụ "Phí neo xe" vừa là phí thu khách vừa là chi phí): thêm hậu tố cho rõ
  const count = new Map<string, number>();
  for (const c of cols) count.set(normalizeHeader(c.label), (count.get(normalizeHeader(c.label)) ?? 0) + 1);
  const suffix = { rev: " (thu khách)", cost: " (chi ra)", custom: " (trường bổ sung)" } as const;
  const out: ImportCol[] = cols.map((c) => ({ ...c, header: (count.get(normalizeHeader(c.label)) ?? 0) > 1 ? `${c.label}${suffix[c.group]}` : c.label }));
  return { columns: out, formula, money };
}

/** Ghép tiêu đề trong file với cột nhập được; cột công thức / chỉ xem bỏ qua */
export function matchHeaders(headers: string[], columns: ImportCol[], formula: string[]) {
  const exact = new Map<string, ImportCol>();
  const byLabel = new Map<string, ImportCol | null>();
  for (const c of columns) {
    exact.set(normalizeHeader(c.header), c);
    const k = normalizeHeader(c.label);
    byLabel.set(k, byLabel.has(k) ? null : c);
  }
  const formulaSet = new Set(formula.map(normalizeHeader));
  let codeCol = -1;
  const map = new Map<number, ImportCol>();
  const used = new Set<string>();
  const ignoredFormula: string[] = [];
  const unknown: string[] = [];
  const duplicated: string[] = [];
  headers.forEach((h, i) => {
    const n = normalizeHeader(h ?? "");
    if (!n) return;
    if (n === normalizeHeader(CODE_HEADER) || n === "ma chuyen xe") {
      if (codeCol < 0) codeCol = i;
      return;
    }
    const c = exact.get(n) ?? byLabel.get(n) ?? null;
    if (c) {
      if (used.has(c.key)) duplicated.push(h);
      else {
        map.set(i, c);
        used.add(c.key);
      }
    } else if (formulaSet.has(n)) ignoredFormula.push(h);
    else if (!VIEW_ONLY.includes(n)) unknown.push(h);
  });
  return { codeCol, map, ignoredFormula, unknown, duplicated };
}

const CLEAR = new Set(["xoa", "xóa", "-"]);
const isClear = (v: ImportCell) => typeof v === "string" && CLEAR.has(v.trim().toLowerCase());

export type CellParse = { skip: true } | { skip?: false; error: string } | { skip?: false; error?: undefined; value: string | null; text: string; cmp: string | number | null };

/**
 * Đọc một ô: trống = giữ nguyên (skip). "0" (số tiền) hoặc "XÓA" = xóa khoản đó.
 * value = chữ gửi cho hàm lưu từng ô; cmp = giá trị để so với số đang có.
 */
export function parseCell(col: ImportCol, v: ImportCell): CellParse {
  if (v === null || (typeof v === "string" && v.trim() === "")) return { skip: true };
  if (isClear(v)) return { value: null, text: "(xóa)", cmp: null };
  if (col.kind === "custom") return parseCustom(col.def!, v);
  if (col.kind === "fee_ref") {
    const s = str(v);
    if (s.length > 100) return { error: "Số hóa đơn tối đa 100 ký tự" };
    return { value: s, text: s, cmp: s };
  }
  const isRate = col.kind === "fuel";
  const n = parseNumberVN(v, !isRate);
  if (n === null) return { skip: true };
  if (Number.isNaN(n)) return { error: `"${str(v)}" không phải số. Ví dụ: ${col.example}` };
  if (n < 0) return { error: "Không nhập số âm" };
  if (isRate && n > 100) return { error: "% dầu từ 0 đến 100" };
  if (!isRate && n > 100_000_000_000) return { error: "Số tiền quá lớn" };
  const x = isRate ? Math.round(n * 100) / 100 : Math.round(n);
  if (x === 0) return { value: col.kind === "price" ? "0" : null, text: col.kind === "price" ? "0" : "(xóa)", cmp: null };
  return { value: String(x), text: formatNumber(x), cmp: x };
}

function parseCustom(d: FieldDef, v: ImportCell): CellParse {
  if (NUMERIC_CUSTOM.includes(d.type)) {
    const n = parseNumberVN(v, d.type === "currency");
    if (n === null) return { skip: true };
    if (Number.isNaN(n)) return { error: `"${str(v)}" không phải số` };
    return { value: String(n), text: formatNumber(n), cmp: n };
  }
  if (d.type === "date") {
    const ymd = parseDateVN(v);
    if (ymd === "invalid") return { error: `"${str(v)}" không phải ngày (dd/mm/yyyy)` };
    if (!ymd) return { skip: true };
    return { value: ymd, text: `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}`, cmp: ymd };
  }
  if (d.type === "select") {
    const s = normalizeHeader(str(v));
    const o = (d.options ?? []).find((x) => normalizeHeader(x.label) === s || normalizeHeader(x.value) === s);
    if (!o) return { error: `"${str(v)}" không có trong lựa chọn của ${d.label} (${(d.options ?? []).map((x) => x.label).join(", ")})` };
    return { value: o.value, text: o.label, cmp: o.value };
  }
  let s = str(v);
  if (typeof v === "number") s = String(v);
  if (d.compactUpper) s = s.toUpperCase().replace(/[^0-9A-Z]/g, "");
  const max = d.maxLength ?? (d.type === "textarea" ? 1000 : 500);
  if (s.length > max) return { error: `${d.label} tối đa ${max} ký tự` };
  return { value: s, text: s, cmp: s };
}

/** Giá trị đang có của một ô (để so và hiện "cũ → mới") */
export function currentValue(col: ImportCol, row: ShipmentListRow, values: Record<string, [string, string | number | null]> | undefined): { cmp: string | number | null; text: string } {
  if (col.kind === "custom") {
    const raw = (col.source === "order" ? row.order_custom_fields : row.custom_fields)?.[col.refId!];
    if (raw === null || raw === undefined || raw === "") return { cmp: null, text: "" };
    const d = col.def!;
    if (NUMERIC_CUSTOM.includes(d.type)) {
      const n = typeof raw === "number" ? raw : parseNumberVN(raw);
      return { cmp: n === null || Number.isNaN(n) ? null : n, text: formatValue(d, raw, null) };
    }
    return { cmp: d.type === "date" ? String(raw).slice(0, 10) : String(raw), text: formatValue(d, raw, null) };
  }
  const v = values?.[col.key];
  if (!v) return { cmp: null, text: "" };
  if (col.kind === "fee_ref") return { cmp: v[1] === null ? null : String(v[1]), text: v[0] };
  const n = typeof v[1] === "number" ? v[1] : null;
  return { cmp: n === 0 ? null : n, text: v[0] };
}

export const PERMS: Record<ImportKind, string[]> = {
  price: ["shipments.update", "dispatch.update"],
  fuel: ["shipments.update", "dispatch.update"],
  fee: ["dispatch.create", "dispatch.update", "shipments.update"],
  fee_ref: ["dispatch.create", "dispatch.update", "shipments.update"],
  carrier: ["dispatch.update", "shipments.update", "receivables.create"],
  expense: ["expenses.create"],
  custom: ["shipments.update", "dispatch.update"],
};
