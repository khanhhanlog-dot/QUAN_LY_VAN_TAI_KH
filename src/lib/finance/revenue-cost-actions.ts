"use server";
import { z } from "zod";
import { requirePermission, runAction, type ActionResult } from "@/lib/auth/action";
import { setTripCustomValue, setTripFee } from "@/app/(app)/dieu-phoi/inline-actions";
import { setCarrierCostAmount } from "@/lib/finance/carrier-actions";
import { setTripExpenseAmount, setTripPriceField } from "@/lib/finance/quick-freight-actions";

const changeSchema = z.object({
  key: z.string().max(200),
  kind: z.enum(["price", "fuel", "fee", "fee_ref", "carrier", "expense", "custom"]),
  shipmentId: z.uuid(),
  /** Trường bổ sung của đơn hàng (nhập Excel): id đơn */
  orderId: z.uuid().optional(),
  /** custom: "shipment:<khóa trường>" hoặc "order:<khóa trường>" */
  refId: z.string().max(120).optional(),
  value: z.string().max(1000).nullable(),
});
const batchSchema = z.array(changeSchema).min(1).max(2000);

export type DraftResult = { key: string; ok: boolean; error?: string; note?: string };

/** Lưu một ô (dùng lại đúng các hàm nhập từng ô: kiểm tra quyền, khóa công nợ, khóa sửa chuyến) */
async function saveOne(c: z.infer<typeof changeSchema>): Promise<ActionResult<unknown>> {
  if (c.kind === "price" || c.kind === "fuel") return setTripPriceField({ shipmentId: c.shipmentId, field: c.kind === "price" ? "unit_price" : "fuel_support_rate", value: c.value });
  if (c.kind === "fee" || c.kind === "fee_ref") return setTripFee({ shipmentId: c.shipmentId, feeTypeId: c.refId ?? "", part: c.kind === "fee_ref" ? "ref" : "amount", value: c.value });
  if (c.kind === "custom") {
    const ref = c.refId ?? "";
    const source = ref.slice(0, ref.indexOf(":"));
    const key = ref.slice(ref.indexOf(":") + 1);
    if (source === "order") {
      if (!c.orderId) return { ok: false, error: "Thiếu đơn hàng" };
      return setTripCustomValue({ source: "order", id: c.orderId, key, value: c.value });
    }
    return setTripCustomValue({ source: "shipment", id: c.shipmentId, key, value: c.value });
  }
  if (c.kind === "carrier") return setCarrierCostAmount({ shipmentId: c.shipmentId, kind: c.refId as "freight" | "pass_through" | "other", value: c.value });
  return setTripExpenseAmount({ shipmentId: c.shipmentId, categoryId: c.refId ?? "", value: c.value });
}

/**
 * Nút "Lưu" của bảng Nhập doanh thu và chi phí: lưu mọi ô đã gõ trong MỘT lần gửi.
 * Các chuyến khác nhau lưu song song (6 chuyến một lúc), các ô cùng chuyến lưu lần lượt.
 * Trả kết quả từng ô: ô lỗi giữ lại trên bảng để sửa rồi lưu lại.
 */
export async function saveRevenueCostDrafts(input: z.input<typeof batchSchema>): Promise<ActionResult<DraftResult[]>> {
  return runAction(async () => {
    await requirePermission("shipments.update", "dispatch.update", "receivables.create", "expenses.create");
    const changes = batchSchema.parse(input);
    const byTrip = new Map<string, typeof changes>();
    for (const c of changes) byTrip.set(c.shipmentId, [...(byTrip.get(c.shipmentId) ?? []), c]);
    const groups = [...byTrip.values()];
    const results: DraftResult[] = [];
    let next = 0;
    const worker = async () => {
      while (next < groups.length) {
        const g = groups[next++];
        for (const c of g) {
          const r = await saveOne(c);
          results.push(r.ok ? { key: c.key, ok: true, note: typeof r.data === "string" ? r.data : undefined } : { key: c.key, ok: false, error: r.error });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, groups.length) }, worker));
    return results;
  });
}
