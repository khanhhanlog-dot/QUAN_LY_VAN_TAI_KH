"use server";
import { refresh, revalidatePath } from "next/cache";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { ActionError, requirePermission, runAction, type ActionResult } from "@/lib/auth/action";
import { isUuid, parseNumberVN } from "@/lib/entities/record";
import { formatNumber } from "@/lib/format";
import type { ShipmentFee } from "@/app/(app)/chuyen-xe/[id]/fees-dialog";
import type { CarrierCost } from "@/components/finance/carrier-dialogs";
import type { TripCost } from "@/app/(app)/chuyen-xe/[id]/trip-costs-card";

/** Dữ liệu cho khung "Nhập cước" nhanh: giá, phí thu khách, chi phí 3PL của một chuyến */
export type QuickFreight = {
  id: string;
  code: string;
  status: string;
  version: number;
  /** Số lần lưu chuyến (khóa sửa 0061); null = CSDL chưa nâng cấp, không khóa */
  rev: number | null;
  customerName: string | null;
  routeLabel: string | null;
  pickupAt: string;
  unitPrice: number;
  pricingUnit: string;
  quantity: number;
  surcharge: number;
  fuelRate: number | null;
  fuelBase: string | null;
  fuelAmount: number;
  /** Đã lập công nợ phải thu: không sửa giá, phí thu khách */
  billed: boolean;
  canEditFees: boolean;
  fees: ShipmentFee[];
  feeDocs: Record<string, number>;
  /** Chuyến chạy nhà xe 3PL (xe thuê ngoài / xe có nhà xe / chuyến đã ghi nhà xe) hoặc đã có khoản 3PL */
  carrier: null | {
    canEdit: boolean;
    supplierId: string | null;
    supplierName: string | null;
    invoiceNo: string | null;
    dueDate: string | null;
    paidAmount: number;
    costs: CarrierCost[];
  };
};

const FEE_COLS =
  "line_no, fee_type_id, fee_kind, amount, note, declaration_type_id, ref_no, quantity, unit_price, declaration:declaration_types(name), fee_type:fee_types(name, sort_order, fee_group:fee_groups(id, name, report_role, sort_order))";

export async function loadQuickFreight(shipmentId: string): Promise<ActionResult<QuickFreight>> {
  return runAction(async () => {
    const me = await requirePermission("dispatch.update", "shipments.update", "receivables.create");
    if (!isUuid(shipmentId)) throw new ActionError("Dữ liệu không hợp lệ.");
    const has = (k: string) => me.permissions.has(k as never);
    const canSeeCarrier = ["dispatch.view", "receivables.view", "reports.view", "expenses.view"].some(has);
    const supabase = await createClient();
    const [rowRes, extraRes, feeRes, docRes, carrierRes, payRes, lockRes] = await Promise.all([
      supabase
        .from("shipment_list")
        .select("id, shipment_code, status, version, customer_name, route_label, pickup_name, delivery_name, pickup_at, unit_price, pricing_unit, quantity, surcharge_amount, fuel_support_rate, fuel_support_base, fuel_support_amount")
        .eq("id", shipmentId)
        .maybeSingle(),
      supabase
        .from("shipments")
        .select("receivable_id, carrier_supplier_id, carrier:suppliers(name), vehicle:vehicles(ownership_type, supplier_id, supplier:suppliers(name))")
        .eq("id", shipmentId)
        .maybeSingle(),
      supabase.from("shipment_fees").select(FEE_COLS).eq("shipment_id", shipmentId).order("line_no"),
      supabase.from("documents").select("fee_type_id").eq("entity_type", "shipment_fee").eq("entity_id", shipmentId).is("archived_at", null),
      canSeeCarrier
        ? supabase.from("shipment_carrier_costs").select("line_no, cost_kind, fee_type_id, description, quantity, unit_price, amount, ref_no, note, fee_type:fee_types(name)").eq("shipment_id", shipmentId).order("line_no")
        : Promise.resolve({ data: [], error: null }),
      canSeeCarrier
        ? supabase.from("payables").select("paid_amount, due_date, invoice_no").eq("shipment_id", shipmentId).eq("kind", "carrier").neq("status", "cancelled").maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      supabase.rpc("shipment_edit_status", { p_shipment_id: shipmentId }),
    ]);
    for (const r of [rowRes, extraRes, feeRes, carrierRes]) if (r.error) throw r.error;
    const s = rowRes.data as Record<string, unknown> | null;
    const x = extraRes.data as unknown as {
      receivable_id: string | null;
      carrier_supplier_id: string | null;
      carrier: { name: string } | null;
      vehicle: { ownership_type: string | null; supplier_id: string | null; supplier: { name: string } | null } | null;
    } | null;
    if (!s || !x) throw new ActionError("Không tìm thấy chuyến.");
    const status = String(s.status);
    const canUpdate = has("dispatch.update") || has("shipments.update");
    const costs = (carrierRes.data ?? []) as unknown as CarrierCost[];
    const is3pl = x.vehicle?.ownership_type === "outsourced" || Boolean(x.vehicle?.supplier_id) || Boolean(x.carrier_supplier_id);
    const pay = (payRes.error ? null : payRes.data) as { paid_amount: number; due_date: string | null; invoice_no: string | null } | null;
    const feeDocs: Record<string, number> = {};
    for (const d of (docRes.data ?? []) as { fee_type_id: string | null }[]) if (d.fee_type_id) feeDocs[d.fee_type_id] = (feeDocs[d.fee_type_id] ?? 0) + 1;
    return {
      id: String(s.id),
      code: String(s.shipment_code),
      status,
      version: Number(s.version),
      rev: lockRes.error ? null : Number((lockRes.data as { rev?: number } | null)?.rev ?? 0),
      customerName: (s.customer_name as string | null) ?? null,
      routeLabel: (s.route_label as string | null) ?? (s.pickup_name && s.delivery_name ? `${s.pickup_name} → ${s.delivery_name}` : null),
      pickupAt: String(s.pickup_at),
      unitPrice: Number(s.unit_price ?? 0),
      pricingUnit: String(s.pricing_unit ?? "trip"),
      quantity: Number(s.quantity ?? 1),
      surcharge: Number(s.surcharge_amount ?? 0),
      fuelRate: s.fuel_support_rate === null || s.fuel_support_rate === undefined ? null : Number(s.fuel_support_rate),
      fuelBase: (s.fuel_support_base as string | null) ?? null,
      fuelAmount: Number(s.fuel_support_amount ?? 0),
      billed: Boolean(x.receivable_id),
      canEditFees: canUpdate && status !== "cancelled" && !x.receivable_id,
      fees: (feeRes.data ?? []) as unknown as ShipmentFee[],
      feeDocs,
      carrier:
        canSeeCarrier && (is3pl || costs.length)
          ? {
              canEdit: (canUpdate || has("receivables.create")) && status !== "cancelled",
              supplierId: x.carrier_supplier_id ?? x.vehicle?.supplier_id ?? null,
              supplierName: x.carrier?.name ?? x.vehicle?.supplier?.name ?? null,
              invoiceNo: pay?.invoice_no ?? null,
              dueDate: pay?.due_date ?? null,
              paidAmount: Number(pay?.paid_amount ?? 0),
              costs,
            }
          : null,
    };
  });
}

const priceSchema = z.object({
  id: z.uuid(),
  version: z.number().int(),
  unitPrice: z.number().min(0, "Đơn giá không được âm").max(100_000_000_000),
  surchargeAmount: z.number().min(0, "Phụ phí không được âm").max(100_000_000_000),
  fuelSupportRate: z.number().min(0, "Tỷ lệ hỗ trợ dầu từ 0 đến 100").max(100, "Tỷ lệ hỗ trợ dầu từ 0 đến 100").nullable(),
});

/** Lưu đơn giá, phụ phí, % hỗ trợ dầu của chuyến (khung Nhập cước nhanh); tiền dầu do CSDL tự tính lại */
export async function saveQuickFreightPrice(input: z.input<typeof priceSchema>): Promise<ActionResult> {
  return runAction(async () => {
    await requirePermission("shipments.update", "dispatch.update");
    const p = priceSchema.safeParse(input);
    if (!p.success) throw new ActionError(p.error.issues[0]?.message ?? "Dữ liệu không hợp lệ.");
    const d = p.data;
    const supabase = await createClient();
    const { data: cur, error: curErr } = await supabase.from("shipments").select("status, fuel_support_base, receivable_id").eq("id", d.id).maybeSingle();
    if (curErr) throw curErr;
    if (!cur) throw new ActionError("Không tìm thấy chuyến.");
    if (cur.status === "cancelled") throw new ActionError("Chuyến đã hủy, không sửa được giá.");
    if (cur.receivable_id) throw new ActionError("Chuyến đã lập công nợ phải thu, không sửa được giá.");
    const patch: Record<string, unknown> = { unit_price: d.unitPrice, surcharge_amount: d.surchargeAmount, fuel_support_rate: d.fuelSupportRate };
    // Nhập % dầu cho chuyến chưa có cơ sở tính: mặc định tính trên doanh thu cước (đơn giá × số lượng)
    if (d.fuelSupportRate === null) Object.assign(patch, { fuel_support_base: null, fuel_support_amount: 0 });
    else if (!cur.fuel_support_base) patch.fuel_support_base = "freight_revenue";
    const { data, error } = await supabase.from("shipments").update(patch).eq("id", d.id).eq("version", d.version).select("id");
    if (error) throw error;
    if (!data?.length) throw new ActionError("Chuyến vừa được người khác sửa. Đóng khung rồi mở lại để lấy bản mới.");
    revalidatePath(`/chuyen-xe/${d.id}`);
    revalidatePath("/chuyen-xe");
    revalidatePath("/dieu-phoi", "layout");
    refresh();
  }, "Đã lưu giá chuyến.");
}

/** Dữ liệu tab "Chi phí đầu ra" trong khung nhập (giống thẻ Chi phí đầu ra ở chi tiết chuyến) */
export type TripCostsData = {
  costs: TripCost[];
  approvable: Record<string, Record<string, unknown>>;
  canCreate: boolean;
  canCancel: boolean;
  canCancelOwnPending: boolean;
  outsource: { id: string; label: string } | null;
};

export async function loadTripCosts(shipmentId: string): Promise<ActionResult<TripCostsData | null>> {
  return runAction(async () => {
    const me = await requirePermission("expenses.view");
    if (!isUuid(shipmentId)) throw new ActionError("Dữ liệu không hợp lệ.");
    const has = (k: string) => me.permissions.has(k as never);
    const supabase = await createClient();
    const [expRes, sRes, outRes] = await Promise.all([
      supabase
        .from("expense_list")
        .select("id, code, category_name, group_name, group_sort, amount, status, paid_by, incurred_at, file_count, note, ref_no, approval_request_id, payroll_id")
        .eq("shipment_id", shipmentId)
        .order("incurred_at")
        .order("code"),
      supabase.from("shipments").select("status").eq("id", shipmentId).maybeSingle(),
      supabase.from("expense_categories").select("id, name").or("code.eq.OUTSOURCE,legacy_code.eq.OUTSOURCE").eq("is_active", true).limit(1).maybeSingle(),
    ]);
    if (expRes.error) throw expRes.error;
    if (sRes.error) throw sRes.error;
    if (!sRes.data) throw new ActionError("Không tìm thấy chuyến.");
    const costs = (expRes.data ?? []) as TripCost[];
    const pendingIds = costs.filter((e) => e.status === "pending" && e.approval_request_id).map((e) => e.approval_request_id!);
    const approvable: Record<string, Record<string, unknown>> = {};
    if (pendingIds.length) {
      const { data } = await supabase.from("approval_list").select("id, code, amount, can_approve, entity_type, entity_id").in("id", pendingIds);
      for (const r of data ?? []) if (r.can_approve) approvable[r.id as string] = { ...r, file_count: 0 };
    }
    const out = outRes.error ? null : (outRes.data as { id: string; name: string } | null);
    return {
      costs,
      approvable,
      canCreate: has("expenses.create") && sRes.data.status !== "cancelled",
      canCancel: has("expenses.update") || has("expenses.delete"),
      canCancelOwnPending: has("expenses.create"),
      outsource: out ? { id: String(out.id), label: String(out.name) } : null,
    };
  });
}

const fieldSchema = z.object({
  shipmentId: z.uuid(),
  field: z.enum(["unit_price", "fuel_support_rate"]),
  /** Chữ người dùng gõ (có dấu phẩy hàng nghìn); trống = bỏ */
  value: z.string().max(30).nullable(),
});

/**
 * Nhập MỘT ô Đơn giá hoặc % hỗ trợ dầu ngay trên bảng Nhập doanh thu và chi phí.
 * Cùng quy tắc với khung Nhập cước: chặn chuyến hủy / đã lập công nợ; tiền dầu do CSDL tự tính lại.
 */
export async function setTripPriceField(input: z.input<typeof fieldSchema>): Promise<ActionResult<string | void>> {
  return runAction(async () => {
    await requirePermission("shipments.update", "dispatch.update");
    const p = fieldSchema.safeParse(input);
    if (!p.success) throw new ActionError(p.error.issues[0]?.message ?? "Dữ liệu không hợp lệ.");
    const { shipmentId, field } = p.data;
    const text = p.data.value?.trim() ?? "";
    const isRate = field === "fuel_support_rate";
    let v: number | null = null;
    if (text) {
      v = isRate ? parseNumberVN(text) : parseNumberVN(text, true);
      if (v === null || Number.isNaN(v) || v < 0) throw new ActionError(isRate ? "% hỗ trợ dầu không hợp lệ. Ví dụ: 10 hoặc 12.5" : "Đơn giá không hợp lệ. Ví dụ: 3,800,000");
      if (isRate && v > 100) throw new ActionError("% hỗ trợ dầu từ 0 đến 100");
      if (!isRate && v > 100_000_000_000) throw new ActionError("Đơn giá quá lớn");
    }
    const supabase = await createClient();
    const { data: cur, error: curErr } = await supabase.from("shipments").select("status, version, fuel_support_base, receivable_id").eq("id", shipmentId).maybeSingle();
    if (curErr) throw curErr;
    if (!cur) throw new ActionError("Không tìm thấy chuyến.");
    if (cur.status === "cancelled") throw new ActionError("Chuyến đã hủy, không sửa được giá.");
    if (cur.receivable_id) {
      if (!isRate) throw new ActionError("Chuyến đã lập công nợ phải thu, không sửa được đơn giá.");
      // % dầu sai từ trước (mặc định 39%): cho sửa, phiếu công nợ tự cộng/trừ phần chênh lệch tiền dầu (0077)
      const { data: fx, error: fxErr } = await supabase.rpc("set_billed_shipment_fuel_rate", { p_shipment_id: shipmentId, p_rate: v });
      if (fxErr) {
        if (fxErr.code === "PGRST202" || /set_billed_shipment_fuel_rate/.test(fxErr.message))
          throw new ActionError("Cơ sở dữ liệu chưa nâng cấp để sửa % dầu chuyến đã lập công nợ. Báo quản trị chạy tệp nâng cấp.");
        throw fxErr;
      }
      revalidatePath(`/chuyen-xe/${shipmentId}`);
      revalidatePath("/bao-cao", "layout");
      refresh();
      revalidatePath("/cong-no");
      const r = fx as { receivable_code: string; receivable_amount: number };
      return `Công nợ ${r.receivable_code} cập nhật còn ${formatNumber(Number(r.receivable_amount))} đ.`;
    }
    const patch: Record<string, unknown> = {};
    if (!isRate) patch.unit_price = v ?? 0;
    else if (v === null) Object.assign(patch, { fuel_support_rate: null, fuel_support_base: null, fuel_support_amount: 0 });
    else Object.assign(patch, { fuel_support_rate: v }, cur.fuel_support_base ? {} : { fuel_support_base: "freight_revenue" });
    const { data, error } = await supabase.from("shipments").update(patch).eq("id", shipmentId).eq("version", cur.version).select("id");
    if (error) throw error;
    if (!data?.length) throw new ActionError("Chuyến vừa được người khác sửa. Tải lại trang rồi nhập lại.");
    revalidatePath(`/chuyen-xe/${shipmentId}`);
    revalidatePath("/chuyen-xe");
    revalidatePath("/dieu-phoi", "layout");
    revalidatePath("/bao-cao", "layout");
    refresh();
  }, "Đã lưu giá chuyến.");
}

const expenseSchema = z.object({
  shipmentId: z.uuid(),
  categoryId: z.uuid(),
  value: z.string().max(30).nullable(),
});

/**
 * Nhập số tiền MỘT hạng mục chi phí đầu ra (vé cầu đường, bồi dưỡng bốc xếp…) ngay trên bảng.
 * Chưa có khoản → thêm khoản mới (Chi bởi công ty, qua duyệt như nhập ở chi tiết chuyến).
 * Có đúng 1 khoản → sửa = hủy khoản cũ rồi nhập khoản mới (quy tắc sửa chi phí hiện có). Nhiều khoản → mở khung.
 */
export async function setTripExpenseAmount(input: z.input<typeof expenseSchema>): Promise<ActionResult> {
  return runAction(async () => {
    await requirePermission("expenses.create");
    const p = expenseSchema.safeParse(input);
    if (!p.success) throw new ActionError(p.error.issues[0]?.message ?? "Dữ liệu không hợp lệ.");
    const { shipmentId, categoryId } = p.data;
    const text = p.data.value?.trim() ?? "";
    let amount = 0;
    if (text) {
      const v = parseNumberVN(text, true);
      if (v === null || Number.isNaN(v) || v < 0) throw new ActionError("Số tiền không hợp lệ. Ví dụ: 180,000");
      if (v > 100_000_000_000) throw new ActionError("Số tiền quá lớn");
      amount = v;
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("expense_list")
      .select("id, amount, status, payroll_id, ref_no, note")
      .eq("shipment_id", shipmentId)
      .eq("category_id", categoryId)
      .in("status", ["pending", "approved"]);
    if (error) throw error;
    const live = (data ?? []) as { id: string; amount: number; status: string; payroll_id: string | null; ref_no: string | null; note: string | null }[];
    if (live.length > 1) throw new ActionError(`Chuyến có ${live.length} khoản chi cùng hạng mục. Bấm Mã chuyến để sửa từng khoản.`);
    const old = live[0];
    if ((old ? Number(old.amount) : 0) === amount) return;
    if (old?.payroll_id) throw new ActionError("Khoản chi này đã vào bảng lương, không sửa được.");
    if (old) {
      const { error: e1 } = await supabase.rpc("cancel_shipment_expense", { p_expense_id: old.id, p_reason: "Sửa số tiền trên màn Nhập doanh thu và chi phí" });
      if (e1) throw e1;
    }
    if (amount > 0) {
      const { error: e2 } = await supabase.rpc("add_shipment_expense", {
        p_shipment_id: shipmentId,
        p_category_id: categoryId,
        p_amount: amount,
        p_incurred_at: null,
        p_note: old?.note ?? null,
        p_paid_by: "company",
        p_driver_id: null,
        p_custom: {},
        p_client_request_id: crypto.randomUUID(),
        p_supplier_id: null,
        p_ref_no: old?.ref_no ?? null,
      });
      if (e2) throw new ActionError(old ? `Đã hủy khoản cũ nhưng chưa nhập được khoản mới: ${e2.message}` : e2.message);
    }
    revalidatePath(`/chuyen-xe/${shipmentId}`);
    revalidatePath("/bao-cao", "layout");
    refresh();
    revalidatePath("/chi-phi");
  }, "Đã lưu chi phí.");
}
