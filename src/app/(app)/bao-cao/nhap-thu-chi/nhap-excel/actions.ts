"use server";
import ExcelJS from "exceljs";
import { createClient } from "@/lib/supabase/server";
import { ActionError, requirePermission, runAction, type ActionResult } from "@/lib/auth/action";
import { formatDate, todayVN } from "@/lib/format";
import { isUuid } from "@/lib/entities/record";
import { cellToRaw, str } from "@/lib/import-trips";
import type { ShipmentListRow } from "@/lib/shipments";
import { applyShipmentFilters, parseShipmentFilters, shipmentCustomFields } from "@/lib/shipments-query";
import { CODE_HEADER, INFO_COLUMNS, PERMS, currentValue, importColumns, matchHeaders, parseCell, type ImportCol, type ImportKind } from "@/lib/finance/revenue-cost-import";

const SHEET = "Nhập thu chi";
const MAX_ROWS = 2000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const VIEW_PERMS = ["reports.view", "receivables.view", "expenses.view"] as const;
const EDIT_PERMS = ["shipments.update", "dispatch.update", "receivables.create", "expenses.create"] as const;

export type FileResult = { filename: string; base64: string };

export type ImportChange = {
  key: string;
  col: string;
  label: string;
  kind: ImportKind;
  refId?: string;
  shipmentId: string;
  /** Id đơn hàng khi sửa trường bổ sung của đơn */
  orderId?: string;
  oldText: string;
  newText: string;
  value: string | null;
};
export type ImportRow = {
  rowNo: number;
  code: string;
  shipmentId: string | null;
  info: { customer: string; pickup: string; route: string; vehicle: string; status: string };
  changes: ImportChange[];
  /** Lỗi cả dòng: không nhập dòng này */
  errors: string[];
  /** Lỗi từng ô: bỏ ô đó, các ô khác vẫn nhập */
  cellErrors: string[];
  warnings: string[];
  unchanged: number;
};
export type ImportPreview = {
  fileName: string;
  rows: ImportRow[];
  matched: string[];
  ignoredFormula: string[];
  unknownHeaders: string[];
  duplicatedHeaders: string[];
};

type TemplateFilters = { tu?: string; den?: string; kh?: string; xe?: string; tx?: string; q?: string; a?: string[]; empty?: boolean };

const STATUS_VI: Record<string, string> = {
  draft: "Chờ phân công",
  assigned: "Đã phân công",
  accepted: "Đã nhận",
  in_transit: "Đang chạy",
  driver_completed: "Tài xế hoàn thành",
  closed: "Đã đóng",
  cancelled: "Đã hủy",
};
const routeOf = (r: ShipmentListRow) => r.route_label ?? [r.pickup_name, r.delivery_name].filter(Boolean).join(" → ");

/**
 * File mẫu: sheet nhập (điền sẵn các chuyến đang lọc trên màn hình, kèm số đang có), sheet Hướng dẫn.
 * Mỗi tiêu đề cột có ghi chú: kiểu dữ liệu, bắt buộc hay không, ví dụ.
 */
export async function downloadRevenueCostTemplate(filters: TemplateFilters): Promise<ActionResult<FileResult>> {
  return runAction(async () => {
    const me = await requirePermission(...VIEW_PERMS);
    const supabase = await createClient();
    let rows: ShipmentListRow[] = [];
    let range = "";
    if (!filters.empty) {
      const custom = await shipmentCustomFields(supabase, me.permissions);
      const f = parseShipmentFilters({ tu: filters.tu, den: filters.den, kh: filters.kh, q: filters.q, a: filters.a ?? [] }, custom.adv);
      let q = applyShipmentFilters(supabase.from("shipment_list").select("*"), { ...f, tt: "" }).neq("status", "cancelled");
      if (filters.xe && isUuid(filters.xe)) q = q.eq("vehicle_id", filters.xe);
      if (filters.tx && isUuid(filters.tx)) q = q.eq("driver_id", filters.tx);
      const { data, error } = await q.order("pickup_at").order("shipment_code").limit(MAX_ROWS);
      if (error) throw error;
      rows = (data ?? []) as ShipmentListRow[];
      range = `${f.tu}_${f.den}`;
    }
    const { columns, formula, money } = await importColumns(supabase, me.permissions, rows);

    const wb = new ExcelJS.Workbook();
    wb.creator = "KHÁNH HÀ TMS";
    const ws = wb.addWorksheet(SHEET);
    const guide = wb.addWorksheet("Hướng dẫn");
    const info = INFO_COLUMNS.map((c) => ({ header: c.header, key: c.key, width: c.width }));
    ws.columns = [
      { header: `${CODE_HEADER} *`, key: "code", width: 14 },
      ...info,
      ...columns.map((c) => ({ header: c.header, key: c.key, width: Math.min(Math.max(c.header.length + 2, 12), 26) })),
    ];
    const fill = { code: "FFB45309", info: "FF6B7280", rev: "FF047857", cost: "FFC2410C", custom: "FF1E3A5F" };
    const head = ws.getRow(1);
    head.height = 36;
    const style = (i: number, color: string, note: string) => {
      const cell = head.getCell(i);
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: color } };
      cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
      cell.border = { left: { style: "thin", color: { argb: "FFFFFFFF" } }, right: { style: "thin", color: { argb: "FFFFFFFF" } } };
      cell.note = note;
    };
    style(1, fill.code, "BẮT BUỘC. Mã chuyến trong phần mềm (cột Mã chuyến), ví dụ SNOV-0001. Phần mềm tìm chuyến theo mã này, không phân biệt tháng hay trạng thái.");
    INFO_COLUMNS.forEach((c, i) => style(i + 2, fill.info, `Chỉ để xem cho dễ đối chiếu. Phần mềm KHÔNG nhập cột "${c.header}".`));
    const typeText = (c: ImportCol) =>
      c.kind === "fee_ref" ? "Chữ" : c.kind === "fuel" ? "Số (%)" : c.kind === "custom" ? (c.def?.type === "select" ? "Lựa chọn" : c.def?.type === "date" ? "Ngày" : c.numeric ? "Số" : "Chữ") : "Số tiền";
    columns.forEach((c, i) => {
      const clear = c.kind === "custom" || c.kind === "fee_ref" ? 'Gõ XÓA để xóa giá trị.' : 'Gõ 0 hoặc XÓA để xóa khoản này.';
      style(
        i + 2 + INFO_COLUMNS.length,
        fill[c.group],
        `${c.label}\nKiểu: ${typeText(c)}. Không bắt buộc.\n${c.hint}\nĐể trống = giữ nguyên. ${clear}${c.example ? `\nVí dụ: ${c.example}` : ""}`,
      );
      const col = ws.getColumn(i + 2 + INFO_COLUMNS.length);
      if (c.numeric) col.numFmt = c.kind === "fuel" ? "0.##" : "#,##0";
      if (c.kind === "custom" && c.def?.type === "date") col.numFmt = "dd/mm/yyyy";
    });
    ws.views = [{ state: "frozen", ySplit: 1, xSplit: 1 }];

    for (const r of rows) {
      const v = money.values[r.id];
      const line: Record<string, unknown> = {
        code: r.shipment_code,
        pickup: formatDate(r.pickup_at),
        customer: r.customer_name ?? "",
        route: routeOf(r),
        vehicle: r.plate_number ?? "",
        driver: r.driver_name ?? "",
        order: r.order_code ?? "",
      };
      for (const c of columns) {
        const cur = currentValue(c, r, v);
        if (cur.cmp === null) continue;
        if (c.kind === "custom" && c.def?.type === "select") line[c.key] = cur.text;
        else if (c.kind === "custom" && c.def?.type === "date" && typeof cur.cmp === "string") {
          const [y, m, d] = cur.cmp.split("-").map(Number);
          line[c.key] = new Date(Date.UTC(y, m - 1, d));
        } else line[c.key] = cur.cmp;
      }
      ws.addRow(line);
    }
    // Lựa chọn của trường bổ sung: danh sách thả xuống trong ô
    const dv = (ws as unknown as { dataValidations: { add: (range: string, v: ExcelJS.DataValidation) => void } }).dataValidations;
    columns.forEach((c, i) => {
      const opts = c.def?.type === "select" ? (c.def.options ?? []).map((o) => o.label.replace(/[",]/g, " ")) : [];
      if (!opts.length || opts.join(",").length > 250) return;
      const L = ws.getColumn(i + 2 + INFO_COLUMNS.length).letter;
      dv.add(`${L}2:${L}${MAX_ROWS + 1}`, { type: "list", allowBlank: true, formulae: [`"${opts.join(",")}"`], showErrorMessage: true, errorStyle: "warning", error: "Giá trị không có trong lựa chọn" });
    });

    guide.columns = [
      { header: "Cột", key: "h", width: 32 },
      { header: "Bắt buộc", key: "r", width: 10 },
      { header: "Kiểu", key: "t", width: 12 },
      { header: "Cách nhập", key: "d", width: 90 },
      { header: "Ví dụ", key: "e", width: 16 },
    ];
    const tips = [
      ["MỖI DÒNG = MỘT CHUYẾN", `Nhập ở sheet "${SHEET}". Tìm chuyến theo Mã chuyến, không giới hạn tháng, chuyến đã hoàn thành / đã đóng vẫn sửa được. Không đổi tên tiêu đề cột.`],
      ["Ô trống", "Giữ nguyên số đang có trong phần mềm. Chỉ ô có số khác với phần mềm mới được cập nhật."],
      ["Xóa một khoản", "Gõ 0 (số tiền) hoặc XÓA (mọi cột)."],
      ["Số tiền", "Dấu phẩy là phân cách hàng nghìn (1,200,000), dấu chấm là số lẻ. Ô định dạng số trong Excel cũng được."],
      ["Cột công thức", `Không nhập, phần mềm tự tính: ${formula.join(", ")}.`],
      ["Chuyến đã lập công nợ", "Không sửa đơn giá, phí thu khách (hủy hoặc điều chỉnh phiếu công nợ trước). % dầu vẫn sửa được, phiếu công nợ tự cập nhật phần chênh lệch."],
      ["Chi phí đầu ra", "Khoản mới hoặc khoản sửa chờ Giám đốc duyệt như khi nhập tay. Sửa số = hủy khoản cũ, nhập khoản mới."],
      ["Dùng file Xuất Excel", 'File tải bằng nút "Xuất Excel" trên màn hình cũng nhập lại được: phần mềm tự bỏ qua cột công thức và cột chỉ để xem.'],
    ];
    for (const [h, d] of tips) guide.addRow({ h, d });
    guide.addRow({});
    guide.addRow({ h: `${CODE_HEADER} *`, r: "Có", t: "Chữ", d: "Mã chuyến trong phần mềm.", e: "SNOV-0001" });
    for (const c of INFO_COLUMNS) guide.addRow({ h: c.header, r: "", t: "", d: "Chỉ để xem, không nhập." });
    for (const c of columns) guide.addRow({ h: c.header, r: "Không", t: typeText(c), d: c.hint, e: c.example });
    const gh = guide.getRow(1);
    gh.font = { bold: true, color: { argb: "FFFFFFFF" } };
    gh.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF000000" } };
    gh.alignment = { horizontal: "center", vertical: "middle" };
    guide.getColumn(4).alignment = { wrapText: true, vertical: "top" };
    guide.getColumn(1).font = { bold: true };

    const buf = await wb.xlsx.writeBuffer();
    return { filename: `nhap-thu-chi-${range || todayVN()}.xlsx`, base64: Buffer.from(buf as ArrayBuffer).toString("base64") };
  });
}

/** Đọc tệp, so từng ô với số đang có trong phần mềm; chưa ghi gì vào CSDL */
export async function previewRevenueCostImport(fd: FormData): Promise<ActionResult<ImportPreview>> {
  return runAction(async () => {
    const me = await requirePermission(...EDIT_PERMS);
    const file = fd.get("file") as File | null;
    if (!file || typeof file === "string" || file.size === 0) throw new ActionError("Vui lòng chọn tệp Excel.");
    if (file.size > MAX_FILE_BYTES) throw new ActionError("Tệp quá lớn (tối đa 4 MB). Chia nhỏ tệp rồi nhập nhiều lần.");
    if (!file.name.toLowerCase().endsWith(".xlsx")) throw new ActionError("Chỉ nhận tệp .xlsx (Excel). Tệp .xls cũ: mở bằng Excel rồi Lưu thành .xlsx.");
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(Buffer.from(await file.arrayBuffer()) as unknown as ArrayBuffer);
    } catch {
      throw new ActionError("Không đọc được tệp Excel. Kiểm tra tệp không bị khóa mật khẩu và đúng định dạng .xlsx.");
    }
    const supabase = await createClient();
    // Danh sách cột (chưa cần giá trị) để tìm dòng tiêu đề
    const spec = await importColumns(supabase, me.permissions, []);
    const sheets = [wb.getWorksheet(SHEET), ...wb.worksheets.filter((w) => w.state === "visible")].filter(Boolean) as ExcelJS.Worksheet[];
    type Hit = { ws: ExcelJS.Worksheet; row: number; m: ReturnType<typeof matchHeaders> };
    let found = null as Hit | null;
    for (const ws of sheets) {
      for (let r = 1; r <= Math.min(10, ws.rowCount); r++) {
        const headers: string[] = [];
        ws.getRow(r).eachCell({ includeEmpty: true }, (cell, col) => (headers[col - 1] = str(cellToRaw(cell.value))));
        const m = matchHeaders(headers, spec.columns, spec.formula);
        if (m.codeCol >= 0 && (!found || m.map.size > found.m.map.size)) found = { ws, row: r, m };
      }
      if (found) break;
    }
    if (!found) throw new ActionError(`Không thấy cột "${CODE_HEADER}" trong 10 dòng đầu. Dùng file mẫu và giữ nguyên tên cột.`);
    if (!found.m.map.size) throw new ActionError("Tệp không có cột nào nhập được (đơn giá, % dầu, phí, chi phí…). Dùng file mẫu và giữ nguyên tên cột.");
    const { ws, m } = found;

    type Src = { rowNo: number; code: string; cells: [ImportCol, ReturnType<typeof cellToRaw>][] };
    const src: Src[] = [];
    for (let r = found.row + 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const code = str(cellToRaw(row.getCell(m.codeCol + 1).value)).toUpperCase().replace(/\s+/g, "");
      const cells: Src["cells"] = [...m.map].map(([i, c]) => [c, cellToRaw(row.getCell(i + 1).value)]);
      if (!code && cells.every(([, v]) => v === null || v === "")) continue;
      if (src.length >= MAX_ROWS) throw new ActionError(`Tệp có hơn ${MAX_ROWS} dòng. Chia nhỏ tệp rồi nhập nhiều lần.`);
      src.push({ rowNo: r, code, cells });
    }
    if (!src.length) throw new ActionError("Tệp chưa có dòng dữ liệu nào dưới dòng tiêu đề.");

    // Tìm chuyến theo mã (mọi tháng, mọi trạng thái)
    const codes = [...new Set(src.map((s) => s.code).filter(Boolean))];
    const trips: ShipmentListRow[] = [];
    for (let i = 0; i < codes.length; i += 200) {
      const { data, error } = await supabase.from("shipment_list").select("*").in("shipment_code", codes.slice(i, i + 200));
      if (error) throw error;
      trips.push(...((data ?? []) as ShipmentListRow[]));
    }
    const byCode = new Map(trips.map((t) => [t.shipment_code.toUpperCase(), t]));
    const live = trips.filter((t) => t.status !== "cancelled");
    const { money } = await importColumns(supabase, me.permissions, live);

    const has = (k: string) => me.permissions.has(k as never);
    const seen = new Map<string, number>();
    const orderVals = new Map<string, { rowNo: number; cmp: string | number | null }>();
    const rows: ImportRow[] = src.map((s) => {
      const t = s.code ? byCode.get(s.code) : undefined;
      const row: ImportRow = {
        rowNo: s.rowNo,
        code: s.code,
        shipmentId: t?.id ?? null,
        info: t
          ? { customer: t.customer_name ?? "", pickup: formatDate(t.pickup_at), route: routeOf(t), vehicle: t.plate_number ?? "", status: STATUS_VI[t.status] ?? t.status }
          : { customer: "", pickup: "", route: "", vehicle: "", status: "" },
        changes: [],
        errors: [],
        cellErrors: [],
        warnings: [],
        unchanged: 0,
      };
      if (!s.code) return void row.errors.push(`Thiếu ${CODE_HEADER}`), row;
      if (!t) return void row.errors.push(`Không tìm thấy chuyến ${s.code}`), row;
      if (seen.has(s.code)) return void row.errors.push(`Mã chuyến trùng với dòng ${seen.get(s.code)}: chỉ nhập dòng đầu tiên`), row;
      seen.set(s.code, s.rowNo);
      if (t.status === "cancelled") return void row.errors.push("Chuyến đã hủy, không sửa được"), row;
      const vals = money.values[t.id];
      for (const [c, raw] of s.cells) {
        const p = parseCell(c, raw);
        if (p.skip) continue;
        if (p.error !== undefined) {
          row.cellErrors.push(`${c.header}: ${p.error}`);
          continue;
        }
        const cur = currentValue(c, t, vals);
        if (cur.cmp === p.cmp || (typeof cur.cmp === "string" && typeof p.cmp === "string" && cur.cmp.trim() === p.cmp.trim())) {
          row.unchanged++;
          continue;
        }
        const perms = c.kind === "custom" && c.source === "order" ? ["dispatch.update"] : PERMS[c.kind];
        if (!perms.some(has)) {
          row.cellErrors.push(`${c.header}: bạn không có quyền sửa`);
          continue;
        }
        if (t.billed && (c.kind === "price" || c.kind === "fee" || c.kind === "fee_ref")) {
          row.cellErrors.push(`${c.header}: chuyến đã lập công nợ phải thu, không sửa được (điều chỉnh phiếu công nợ trước)`);
          continue;
        }
        if ((c.kind === "fee" || c.kind === "fee_ref") && vals?.[`feemulti_${c.refId}`]) {
          row.cellErrors.push(`${c.header}: chuyến có nhiều dòng phí này, sửa ở chi tiết chuyến`);
          continue;
        }
        if (c.kind === "expense" && vals?.[`expmulti_${c.refId}`]) {
          row.cellErrors.push(`${c.header}: chuyến có nhiều khoản chi cùng hạng mục, sửa ở chi tiết chuyến`);
          continue;
        }
        if (c.kind === "carrier" && !t.is_3pl && p.cmp !== null) {
          row.cellErrors.push(`${c.header}: chuyến không phải xe thuê ngoài 3PL`);
          continue;
        }
        if (c.kind === "custom" && c.source === "order") {
          const k = `${t.order_id}|${c.key}`;
          const prev = orderVals.get(k);
          if (prev && prev.cmp !== p.cmp) {
            row.cellErrors.push(`${c.header}: trường của đơn hàng, khác với dòng ${prev.rowNo} cùng đơn`);
            continue;
          }
          if (prev) continue;
          orderVals.set(k, { rowNo: s.rowNo, cmp: p.cmp });
        }
        if (c.kind === "fuel" && t.billed) row.warnings.push("Đã lập công nợ: sửa % dầu thì phiếu công nợ tự cập nhật phần chênh lệch");
        if (c.kind === "expense") row.warnings.push(`${c.header}: khoản mới chờ Giám đốc duyệt`);
        row.changes.push({
          key: `${s.rowNo}|${c.key}`,
          col: c.key,
          label: c.header,
          kind: c.kind,
          refId: c.kind === "custom" ? `${c.source}:${c.refId}` : c.refId,
          shipmentId: t.id,
          orderId: c.kind === "custom" && c.source === "order" ? t.order_id : undefined,
          oldText: cur.text,
          newText: p.text,
          value: p.value,
        });
      }
      return row;
    });

    return {
      fileName: file.name,
      rows,
      matched: [...m.map.values()].map((c) => c.header),
      ignoredFormula: m.ignoredFormula,
      unknownHeaders: m.unknown,
      duplicatedHeaders: m.duplicated,
    };
  });
}
