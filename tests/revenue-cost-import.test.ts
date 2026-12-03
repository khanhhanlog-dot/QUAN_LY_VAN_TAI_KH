import { describe, expect, it, vi } from "vitest";
import ExcelJS from "exceljs";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/auth/session", () => ({
  getCurrentUser: async () => ({
    id: "u1",
    status: "active",
    permissions: new Set(["reports.view", "expenses.view", "expenses.create", "shipments.update", "dispatch.update", "dispatch.view", "receivables.create"]),
  }),
}));

const trip = (id: string, code: string, extra: Record<string, unknown> = {}) => ({
  id,
  shipment_code: code,
  order_id: `o${id}`,
  order_code: `ONOV-${id}`,
  customer_name: "KWE",
  pickup_at: "2026-10-05T08:00:00+07:00",
  pickup_name: "Cát Lái",
  delivery_name: "Sóng Thần",
  plate_number: "61K31295",
  driver_name: "Nguyễn Văn A",
  status: "closed",
  unit_price: 3000000,
  fuel_support_rate: null,
  fuel_support_amount: 0,
  total_revenue: 3000000,
  pass_through_amount: 0,
  custom_fields: {},
  order_custom_fields: {},
  ...extra,
});

const T: Record<string, Record<string, unknown>[]> = {
  fee_types: [
    { id: "f1", name: "Phí neo xe", fee_group_id: "g1", sort_order: 1 },
    { id: "f2", name: "Phí nâng", fee_group_id: "g2", sort_order: 2 },
  ],
  fee_groups: [
    { id: "g1", report_role: "freight", sort_order: 10 },
    { id: "g2", report_role: "pass_through", sort_order: 20 },
  ],
  expense_categories: [
    { id: "e1", name: "Vé cầu đường", code: "CP0001", legacy_code: null, group: { sort_order: 1 } },
    { id: "e2", name: "Phí neo xe", code: "CP0002", legacy_code: null, group: { sort_order: 1 } },
  ],
  shipments: [
    { id: "s1", receivable_id: null, carrier_supplier_id: null, vehicle: { ownership_type: "owned", supplier_id: null } },
    { id: "s2", receivable_id: "rc1", carrier_supplier_id: null, vehicle: { ownership_type: "owned", supplier_id: null } },
  ],
  shipment_fees: [{ shipment_id: "s1", fee_type_id: "f2", amount: 500000, ref_no: "HD01" }],
  shipment_carrier_costs: [],
  expense_list: [{ shipment_id: "s1", category_id: "e1", amount: 120000, status: "approved" }],
  field_definitions: [],
  form_layouts: [],
  // Chuyến tháng 10, đã đóng: vẫn nhập được (không giới hạn tháng / trạng thái)
  shipment_list: [trip("s1", "SOCT-0001"), trip("s2", "SOCT-0002"), trip("s3", "SOCT-0003", { status: "cancelled" })],
};
function q(table: string) {
  const api: Record<string, unknown> = {};
  const chain = () => api;
  for (const m of ["select", "eq", "neq", "order", "limit", "gte", "lt", "in", "or", "is", "ilike", "maybeSingle"]) api[m] = chain;
  api.then = (res: (v: unknown) => void) => res({ data: T[table] ?? [], error: null });
  return api;
}
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ from: q, rpc: async () => ({ data: null, error: null }) }) }));

const { downloadRevenueCostTemplate, previewRevenueCostImport } = await import("@/app/(app)/bao-cao/nhap-thu-chi/nhap-excel/actions");

describe("nhập doanh thu và chi phí từ Excel", () => {
  it("file mẫu điền sẵn số đang có → sửa → kiểm tra chỉ ra ô thay đổi", async () => {
    const t = await downloadRevenueCostTemplate({ tu: "2026-10-01", den: "2026-10-31", a: [] });
    if (!t.ok) throw new Error(t.error);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(t.data!.base64, "base64") as unknown as ArrayBuffer);
    const ws = wb.getWorksheet("Nhập thu chi")!;
    const headers = (ws.getRow(1).values as string[]).slice(1);
    // Trùng tên phí thu khách / hạng mục chi phí → thêm hậu tố; không có cột công thức
    expect(headers).toContain("Phí neo xe (thu khách)");
    expect(headers).toContain("Phí neo xe (chi ra)");
    expect(headers).not.toContain("Doanh thu");
    expect(headers).not.toContain("Tiền dầu");
    expect(ws.getRow(1).getCell(1).note).toBeTruthy();
    const col = (h: string) => headers.findIndex((x) => x.replace(" *", "") === h) + 1;
    expect(ws.getRow(2).getCell(col("Đơn giá cước")).value).toBe(3000000);
    expect(ws.getRow(2).getCell(col("Phí nâng")).value).toBe(500000);
    expect(ws.getRow(2).getCell(col("Số HĐ nâng")).value).toBe("HD01");

    const put = (r: number, vals: Record<string, unknown>) => Object.entries(vals).forEach(([h, v]) => (ws.getRow(r).getCell(col(h)).value = v as ExcelJS.CellValue));
    put(2, { "Đơn giá cước": "3,500,000", "% dầu": 10, "Phí nâng": 0, "Vé cầu đường": 120000, "Phí neo xe (chi ra)": "200,000" });
    put(3, { "Đơn giá cước": 4000000, "% dầu": 12 }); // chuyến đã lập công nợ
    ws.addRow([]);
    put(4, { "Mã chuyến": "SOCT-0003", "Đơn giá cước": 1 });
    put(5, { "Mã chuyến": "XXX-1", "Đơn giá cước": 1 });
    put(6, { "Mã chuyến": "soct-0001", "% dầu": 200 });
    const buf = await wb.xlsx.writeBuffer();
    const fd = new FormData();
    fd.set("file", new File([buf as ArrayBuffer], "thu-chi.xlsx"));
    const p = await previewRevenueCostImport(fd);
    if (!p.ok) throw new Error(p.error);
    const [r1, r2, r3, r4, r5] = p.data!.rows;

    expect(r1.errors).toEqual([]);
    expect(r1.changes.map((c) => [c.label, c.oldText, c.newText, c.value])).toEqual([
      ["Đơn giá cước", "3,000,000", "3,500,000", "3500000"],
      ["% dầu", "", "10", "10"],
      ["Phí nâng", "500,000", "(xóa)", null],
      ["Phí neo xe (chi ra)", "", "200,000", "200000"],
    ]);
    expect(r1.unchanged).toBeGreaterThanOrEqual(2); // vé cầu đường + số HĐ giống phần mềm

    // Đã lập công nợ: không sửa đơn giá, % dầu vẫn được
    expect(r2.changes.map((c) => c.kind)).toEqual(["fuel"]);
    expect(r2.cellErrors.join()).toContain("đã lập công nợ");

    expect(r3.errors.join()).toContain("đã hủy");
    expect(r4.errors.join()).toContain("Không tìm thấy chuyến XXX-1");
    expect(r5.errors.join()).toContain("trùng với dòng 2");
  });

  it("nhận file Xuất Excel: bỏ qua cột công thức và cột chỉ xem", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Doanh thu");
    ws.addRow(["NHẬP DOANH THU VÀ CHI PHÍ"]);
    ws.addRow(["STT", "Mã chuyến", "Khách hàng", "Đơn giá cước", "Tiền dầu", "Tổng cước", "Doanh thu", "Lời / lỗ", "Cột lạ"]);
    ws.addRow([1, "SOCT-0001", "KWE", 3200000, 0, 0, 0, 0, "x"]);
    const fd = new FormData();
    fd.set("file", new File([(await wb.xlsx.writeBuffer()) as ArrayBuffer], "xuat.xlsx"));
    const p = await previewRevenueCostImport(fd);
    if (!p.ok) throw new Error(p.error);
    expect(p.data!.matched).toEqual(["Đơn giá cước"]);
    expect(p.data!.ignoredFormula).toEqual(["Tiền dầu", "Tổng cước", "Doanh thu", "Lời / lỗ"]);
    expect(p.data!.unknownHeaders).toEqual(["Cột lạ"]);
    expect(p.data!.rows[0].changes).toHaveLength(1);
  });
});
