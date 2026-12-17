import type { SupabaseClient } from "@supabase/supabase-js";
import { formatValue, moduleCustomFields } from "@/lib/entities/record";
import { loadCustomFields, resolveRefLabels, visibleCustomRows } from "@/lib/entities/server";
import { computeFormula } from "@/lib/formula";
import { formulaVars } from "@/lib/entities/definitions";
import type { FieldDef } from "@/lib/entities/types";
import { DROP_OFF_RE, isContainerLabel, type ShipmentListRow } from "@/lib/shipments";
import { tripFeeColumns } from "@/lib/fee-columns";

/** Cột bổ sung (trường người dùng tự thêm) của bảng Điều phối */
export type DispatchExtraColumn = {
  key: string;
  label: string;
  numeric: boolean;
  /** Trường "Loại hình vận chuyển": hiện sẵn, thay cho cột giữ chỗ */
  serviceKind?: boolean;
  /** Trường "Điểm hạ hàng": hiện thêm một dòng "Hạ hàng: ..." trong ô Tuyến đường */
  dropOff?: boolean;
  /** Trường "Số cont": hiện cạnh số xe trong ô Xe / Tài xế */
  container?: boolean;
  source: "shipment" | "order";
  /** Hiện sẵn (mặc định cột bổ sung bị ẩn) */
  visible?: boolean;
  /** Định nghĩa trường để nhập trực tiếp trên bảng (bỏ công thức, chỉ đọc) */
  def?: FieldDef;
  /** Cột phí thu khách (số tiền / số hóa đơn) của một loại phí */
  fee?: { feeTypeId: string; part: "amount" | "ref"; name: string };
  /** Ô nhập tiền trên bảng Nhập doanh thu và chi phí: đơn giá, % dầu, chi phí 3PL, chi phí đầu ra theo hạng mục */
  money?: { kind: "price" | "fuel" | "carrier" | "expense"; refId?: string };
  /** Màu tiêu đề cột: doanh thu (xanh lá), chi phí (cam), tổng hợp */
  tone?: "rev" | "cost" | "sum";
  /** Ghi chú khi rê chuột lên tiêu đề */
  hint?: string;
};
/** Giá trị theo chuyến: [chữ hiển thị, giá trị để sắp xếp] */
export type DispatchExtraValues = Record<string, Record<string, [string, string | number | null]>>;

/** Nhận ra trường "Loại hình vận chuyển" theo tên trường (cùng quy tắc với form tạo đơn) */
export const SERVICE_KIND_RE = /lo[aạ]i\s*h[iì]nh/i;
const NUMERIC = ["number", "currency", "percent", "formula"];

/**
 * Trường bổ sung của chuyến và của đơn hàng thành cột cho bảng Điều phối,
 * tính sẵn chữ hiển thị ở máy chủ (công thức, lựa chọn, tham chiếu danh mục).
 */
export async function dispatchExtraColumns(supabase: SupabaseClient, perms: Set<string>, rows: ShipmentListRow[]) {
  // Phí thu khách theo loại không phụ thuộc trường bổ sung: đọc song song
  const feesP = tripFeeColumns(supabase, rows.map((r) => r.id));
  feesP.catch(() => {});
  const [sRows, oRows] = await Promise.all([loadCustomFields(supabase, "shipments"), loadCustomFields(supabase, "transport_orders")]);
  const sDefs = moduleCustomFields("shipments", visibleCustomRows(sRows, perms), perms).filter((d) => d.type !== "file");
  const oDefs = moduleCustomFields("transport_orders", visibleCustomRows(oRows, perms), perms).filter((d) => d.type !== "file");
  const [sRef, oRef] = await Promise.all([
    resolveRefLabels(supabase, sDefs, rows.map((r) => r.custom_fields ?? {})),
    resolveRefLabels(supabase, oDefs, rows.map((r) => r.order_custom_fields ?? {})),
  ]);
  // Chỉ một cột được coi là "Loại hình vận chuyển": ưu tiên trường của chuyến
  const kind = sDefs.find((d) => SERVICE_KIND_RE.test(d.label)) ?? oDefs.find((d) => SERVICE_KIND_RE.test(d.label));
  const dropOff = sDefs.find((d) => DROP_OFF_RE.test(d.label.normalize("NFC"))) ?? oDefs.find((d) => DROP_OFF_RE.test(d.label.normalize("NFC")));
  const cont = sDefs.find((d) => d.type !== "formula" && isContainerLabel(d.label)) ?? oDefs.find((d) => d.type !== "formula" && isContainerLabel(d.label));
  const columns: DispatchExtraColumn[] = [];
  const values: DispatchExtraValues = Object.fromEntries(rows.map((r) => [r.id, {}]));
  const add = (defs: FieldDef[], source: "shipment" | "order", refs: Record<string, Record<string, string>>) => {
    for (const d of defs) {
      const key = `${source === "shipment" ? "cf" : "ocf"}_${d.key}`;
      columns.push({ key, label: source === "order" && !d.label.toLowerCase().includes("đơn") ? `${d.label} (đơn)` : d.label, numeric: NUMERIC.includes(d.type), serviceKind: d === kind, dropOff: d === dropOff, container: d === cont, source, def: d });
      for (const r of rows) {
        const custom = (source === "shipment" ? r.custom_fields : r.order_custom_fields) ?? {};
        const raw =
          d.type === "formula" ? computeFormula(d.formula, formulaVars(source === "shipment" ? "shipments" : "transport_orders", r as unknown as Record<string, unknown>, custom)) : custom[d.key];
        const text = formatValue(d, raw, d.type === "reference" && typeof raw === "string" ? refs[d.key]?.[raw] : null);
        const sortVal = NUMERIC.includes(d.type) && typeof raw === "number" ? raw : text || null;
        values[r.id][key] = [text, sortVal];
      }
    }
  };
  add(sDefs, "shipment", sRef);
  add(oDefs, "order", oRef);
  // Phí thu khách theo loại (phí nâng, phí hạ, cược cont… kèm số hóa đơn)
  const fees = await feesP;
  columns.push(...fees.columns);
  for (const [id, v] of Object.entries(fees.values)) Object.assign((values[id] ??= {}), v);
  return { columns, values };
}
