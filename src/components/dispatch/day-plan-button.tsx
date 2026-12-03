"use client";
import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import { toast } from "sonner";
import { CalendarDays, Download, FilterX, ImageIcon, Loader2, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input, Label } from "@/components/ui/input";
import { exportDayPlan, loadDayPlan } from "@/app/(app)/dieu-phoi/day-plan-actions";
import {
  C20_INDEX,
  DAY_PLAN_ADDRESS,
  DAY_PLAN_COLUMNS,
  DAY_PLAN_MAX_DAYS,
  DAY_PLAN_TITLE,
  dayPlanDateLabel,
  dayPlanTotals,
  type DayPlan,
  type DayPlanRow,
} from "@/lib/day-plan";
import { SortButton, SortStatus, useTableSort } from "@/components/grid/sort-header";
import type { SortVal } from "@/lib/table-sort";
import { cellText, drawPlan } from "./day-plan-image";
import { MultiFilter, type FilterOption } from "./multi-filter";

const STORE = "dayPlanHeader.v1";
const FILTER_STORE = "dayPlanFilters.v1";
function dayVN(offset: number): string {
  const now = new Date(Date.now() + 7 * 3600_000);
  now.setUTCDate(now.getUTCDate() + offset);
  return now.toISOString().slice(0, 10);
}
const tomorrowVN = () => dayVN(1);
const isYmd = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);
const EMPTY = "\u0000";

/** Các ô lọc chọn nhiều: giá trị của dòng, nhãn hiển thị */
const FILTERS: { key: string; label: string; hint: string; get: (r: DayPlanRow) => string; text?: (v: string) => string }[] = [
  { key: "customer", label: "Khách hàng", hint: "Chọn một hoặc nhiều khách hàng. Để trống = tất cả khách.", get: (r) => r.customer },
  { key: "driver", label: "Tài xế", hint: "Chọn một hoặc nhiều tài xế. (Trống) = chuyến chưa có tài xế.", get: (r) => r.driver },
  { key: "plate", label: "Số xe", hint: "Chọn một hoặc nhiều xe. (Trống) = chuyến chưa có xe.", get: (r) => r.plate },
  { key: "kind", label: "Loại hình", hint: "Nhập / Xuất... lấy từ trường bổ sung Loại hình của chuyến hoặc đơn.", get: (r) => r.kind },
  {
    key: "cont",
    label: "Loại cont",
    hint: "Cont 20 hoặc 40 (45 tính vào 40), lấy theo Loại cont của chuyến.",
    get: (r) => (r.c20 ? "20" : r.c40 ? "40" : ""),
    text: (v) => `Cont ${v}`,
  },
  { key: "pickup", label: "Nơi lấy cont", hint: "Lọc theo nơi lấy cont (Điểm nhận).", get: (r) => r.pickup },
  { key: "stuffing", label: "Nơi đóng hàng", hint: "Lọc theo nơi đóng hàng (Điểm giao).", get: (r) => r.stuffing },
  { key: "dropoff", label: "Nơi hạ", hint: "Lọc theo nơi hạ (Điểm hạ rỗng).", get: (r) => r.dropoff },
  {
    key: "crew",
    label: "Phân công",
    hint: "Chuyến đã có xe hoặc tài xế, hay còn chưa phân công.",
    get: (r) => (r.driver || r.plate ? "yes" : "no"),
    text: (v) => (v === "yes" ? "Đã có xe/tài xế" : "Chưa có xe/tài xế"),
  },
];
type Filters = Record<string, string[]>;

/** Sắp xếp nhanh: chọn một cách sắp, hoặc bấm tiêu đề cột (Shift để sắp nhiều cột) */
const SORT_PRESETS: { value: string; label: string; rules: { id: string; desc: boolean }[] }[] = [
  { value: "", label: "Mặc định: Ngày → Khách hàng → Số xe → Thứ tự chuyến", rules: [] },
  { value: "customer", label: "Khách hàng (A → Z)", rules: [{ id: "customer", desc: false }] },
  { value: "driver", label: "Tài xế (A → Z)", rules: [{ id: "driver", desc: false }] },
  { value: "plate", label: "Số xe", rules: [{ id: "plate", desc: false }] },
  { value: "kind", label: "Loại hình (Nhập / Xuất)", rules: [{ id: "kind", desc: false }] },
  { value: "pickup", label: "Nơi lấy cont", rules: [{ id: "pickup", desc: false }] },
  { value: "stuffing", label: "Nơi đóng hàng", rules: [{ id: "stuffing", desc: false }] },
  { value: "dropoff", label: "Nơi hạ", rules: [{ id: "dropoff", desc: false }] },
  { value: "cont", label: "Loại cont (20 trước, 40 sau)", rules: [{ id: "c40", desc: false }] },
];
const colLabel = (id: string) => (id === "date" ? "Ngày" : DAY_PLAN_COLUMNS.find((c) => c.key === id)?.label);
const sortValue = (r: DayPlanRow, id: string): SortVal => {
  if (id === "date") return r.ymd ?? r.date;
  const v = r[id as keyof DayPlanRow];
  return typeof v === "number" || typeof v === "string" ? v : null;
};

/**
 * Nút "Kế hoạch xe ngày mai" ở Điều phối: chọn khoảng ngày (mặc định ngày mai), lọc theo khách hàng,
 * tài xế, số xe, loại hình, loại cont, nơi lấy/đóng/hạ, tìm nhanh và sắp xếp; xem trước,
 * xuất Excel đúng mẫu Bảng phân công lịch vận chuyển, hoặc chép ảnh bảng để dán Zalo.
 * Excel và ảnh lấy đúng các dòng đang hiện (đã lọc + sắp xếp).
 */
export function DayPlanButton() {
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState(tomorrowVN);
  const [to, setTo] = useState(tomorrowVN);
  const [address, setAddress] = useState(DAY_PLAN_ADDRESS);
  const [title, setTitle] = useState(DAY_PLAN_TITLE);
  const [plan, setPlan] = useState<DayPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>({});
  const [q, setQ] = useState("");
  const [loading, startLoad] = useTransition();
  const [exporting, startExport] = useTransition();
  const [copying, setCopying] = useState(false);

  const saveHeader = (a: string, t: string) => {
    try {
      localStorage.setItem(STORE, JSON.stringify({ address: a, title: t }));
    } catch {}
  };
  useEffect(() => {
    if (!open) return;
    try {
      localStorage.setItem(FILTER_STORE, JSON.stringify(filters));
    } catch {}
  }, [filters, open]);

  const load = (f: string, t: string) => {
    let a = f;
    let b = t;
    if (isYmd(a) && isYmd(b) && b < a) b = a;
    setFrom(a);
    setTo(b);
    if (!isYmd(a) || !isYmd(b)) return;
    if (b < a) [a, b] = [b, a];
    startLoad(async () => {
      const r = await loadDayPlan(a, b);
      if (!r.ok || !r.data) {
        setPlan(null);
        setError(r.ok ? "Không tải được dữ liệu" : r.error);
      } else {
        setPlan(r.data);
        setError(null);
      }
    });
  };

  const openDialog = () => {
    try {
      const s = JSON.parse(localStorage.getItem(STORE) ?? "null") as { address?: string; title?: string } | null;
      if (s?.address) setAddress(s.address);
      if (s?.title) setTitle(s.title);
      const f = JSON.parse(localStorage.getItem(FILTER_STORE) ?? "null") as Filters | null;
      if (f && typeof f === "object") setFilters(Object.fromEntries(Object.entries(f).filter(([, v]) => Array.isArray(v))));
    } catch {}
    setOpen(true);
    load(from, to);
  };

  const allRows = useMemo(() => plan?.rows ?? [], [plan]);

  /** Danh sách lựa chọn cho từng ô lọc, kèm số chuyến */
  const options = useMemo(() => {
    const out: Record<string, FilterOption[]> = {};
    for (const f of FILTERS) {
      const counts = new Map<string, number>();
      for (const r of allRows) {
        const v = f.get(r).trim() || EMPTY;
        counts.set(v, (counts.get(v) ?? 0) + 1);
      }
      // Giữ cả mục đang chọn mà ngày này không có (để bỏ chọn được)
      for (const v of filters[f.key] ?? []) if (!counts.has(v)) counts.set(v, 0);
      out[f.key] = [...counts.entries()]
        .map(([value, count]) => ({ value, count, label: value === EMPTY ? "(Trống)" : f.text ? f.text(value) : value }))
        .sort((a, b) => (a.value === EMPTY ? 1 : b.value === EMPTY ? -1 : a.label.localeCompare(b.label, "vi", { numeric: true })));
    }
    return out;
  }, [allRows, filters]);

  const filtered = useMemo(() => {
    const k = q.trim().toLocaleLowerCase("vi");
    const active = FILTERS.filter((f) => (filters[f.key] ?? []).length > 0).map((f) => ({ f, set: new Set(filters[f.key]) }));
    return allRows.filter((r) => {
      for (const { f, set } of active) if (!set.has(f.get(r).trim() || EMPTY)) return false;
      if (!k) return true;
      return [r.date, r.customer, r.driver, r.plate, r.containerNo, r.kind, r.pickup, r.stuffing, r.dropoff, r.code ?? ""]
        .join(" ")
        .toLocaleLowerCase("vi")
        .includes(k);
    });
  }, [allRows, filters, q]);

  const valueOf = useCallback(sortValue, []);
  const sort = useTableSort(filtered, valueOf, { storageKey: "day_plan" });
  const rows = useMemo(() => sort.sorted.map((r, i) => ({ ...r, stt: i + 1 })), [sort.sorted]);
  const preset = SORT_PRESETS.find((p) => JSON.stringify(p.rules) === JSON.stringify(sort.rules))?.value;

  const activeCount = FILTERS.reduce((n, f) => n + ((filters[f.key] ?? []).length ? 1 : 0), 0) + (q.trim() ? 1 : 0);
  const clearFilters = () => {
    setFilters({});
    setQ("");
  };

  const dateLabel = isYmd(from) && isYmd(to) ? dayPlanDateLabel(from, to) : "";
  const busy = loading || !plan;
  const fileStem = from === to ? from : `${from}_den_${to}`;

  const doExport = () =>
    startExport(async () => {
      const r = await exportDayPlan(from, to, address, title, rows);
      if (!r.ok || !r.data) return void toast.error(r.ok ? "Không tạo được tệp" : r.error);
      const bytes = Uint8Array.from(atob(r.data.base64), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = r.data.filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(`Đã xuất kế hoạch ${dateLabel.toLocaleLowerCase("vi")}: ${r.data.count} chuyến.`);
    });

  const doCopy = async () => {
    if (!plan) return;
    setCopying(true);
    try {
      const cv = drawPlan({ ...plan, rows }, address || DAY_PLAN_ADDRESS, title || DAY_PLAN_TITLE, dateLabel);
      const blob = new Promise<Blob>((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error("toBlob"))), "image/png"));
      try {
        if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) throw new Error("no clipboard");
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        toast.success("Đã chép ảnh kế hoạch. Mở Zalo hoặc email rồi bấm Ctrl+V để dán.");
      } catch {
        // Trình duyệt không cho chép ảnh (Firefox cũ, iPhone): tải ảnh về máy
        const url = URL.createObjectURL(await blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `ke-hoach-xe_${fileStem}.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast.info("Trình duyệt không cho chép ảnh, đã tải ảnh kế hoạch về máy.");
      }
    } catch {
      toast.error("Không tạo được ảnh kế hoạch.");
    } finally {
      setCopying(false);
    }
  };

  const quick = [
    { label: "Hôm nay", f: dayVN(0), t: dayVN(0) },
    { label: "Ngày mai", f: dayVN(1), t: dayVN(1) },
    { label: "Hôm nay + mai", f: dayVN(0), t: dayVN(1) },
    { label: "7 ngày tới", f: dayVN(1), t: dayVN(7) },
  ];
  const th = (key: string, label: string, extra: object = {}) => (
    <th key={key} className="border border-black/60 px-1 py-1" {...extra}>
      {key === "stt" ? label : <SortButton wrap label={label} dir={sort.dirOf(key)} index={sort.indexOf(key)} onClick={(e) => sort.toggle(key, e)} />}
    </th>
  );

  return (
    <>
      <Button variant="outline" onClick={openDialog}>
        <CalendarDays /> Kế hoạch xe ngày mai
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-6xl">
          <DialogHeader>
            <DialogTitle>Kế hoạch xe theo ngày</DialogTitle>
            <DialogDescription>
              Bảng phân công các chuyến nhận hàng trong khoảng ngày đã chọn (mặc định ngày mai, không tính chuyến đã hủy). Lọc, sắp xếp rồi xuất Excel hoặc chép ảnh để gửi tài xế, khách hàng: Excel và ảnh lấy đúng các dòng đang hiện.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-[150px_150px_1fr]">
            <div className="grid gap-1">
              <Label htmlFor="dp-from">Từ ngày</Label>
              <Input id="dp-from" type="date" value={from} title="Ngày nhận hàng bắt đầu" onChange={(e) => load(e.target.value, to)} />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="dp-to">Đến ngày</Label>
              <Input id="dp-to" type="date" value={to} min={from} title={`Ngày nhận hàng kết thúc (tối đa ${DAY_PLAN_MAX_DAYS} ngày)`} onChange={(e) => load(from, e.target.value)} />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="dp-addr">Địa chỉ công ty (dòng đầu)</Label>
              <Input
                id="dp-addr"
                value={address}
                placeholder={DAY_PLAN_ADDRESS}
                onChange={(e) => setAddress(e.target.value)}
                onBlur={() => saveHeader(address, title)}
              />
            </div>
            <div className="flex flex-wrap items-center gap-1 sm:col-span-2">
              {quick.map((x) => (
                <button
                  key={x.label}
                  type="button"
                  onClick={() => load(x.f, x.t)}
                  className={`rounded-full border px-2 py-0.5 text-xs hover:bg-muted ${from === x.f && to === x.t ? "border-primary bg-primary/10 font-medium text-primary" : ""}`}
                >
                  {x.label}
                </button>
              ))}
            </div>
            <div className="grid gap-1">
              <Label htmlFor="dp-title">Tiêu đề</Label>
              <Input id="dp-title" value={title} placeholder={DAY_PLAN_TITLE} onChange={(e) => setTitle(e.target.value)} onBlur={() => saveHeader(address, title)} />
            </div>
          </div>

          <div className="grid gap-2 rounded-md border bg-muted/30 p-2">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
              {FILTERS.map((f) => (
                <MultiFilter
                  key={f.key}
                  label={f.label}
                  hint={f.hint}
                  options={options[f.key] ?? []}
                  value={filters[f.key] ?? []}
                  onChange={(v) => setFilters((cur) => ({ ...cur, [f.key]: v }))}
                />
              ))}
              <div className="grid gap-1">
                <span className="text-xs font-medium text-muted-foreground">Tìm nhanh</span>
                <div className="relative">
                  <Search className="pointer-events-none absolute top-2.5 left-2 size-4 opacity-50" />
                  <Input className="pl-7" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Số cont, mã chuyến, địa điểm..." title="Tìm trong mọi cột: số cont, mã chuyến, khách, tài xế, số xe, địa điểm" />
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <label className="flex items-center gap-1">
                <span className="font-medium text-muted-foreground">Sắp xếp:</span>
                <select
                  className="h-8 rounded-md border bg-background px-2 text-xs"
                  value={preset ?? "custom"}
                  title="Chọn cách sắp xếp, hoặc bấm tiêu đề cột trong bảng (bấm lần nữa để đảo chiều, giữ Shift để sắp theo nhiều cột)"
                  onChange={(e) => sort.setRules(SORT_PRESETS.find((p) => p.value === e.target.value)?.rules ?? [])}
                >
                  {preset === undefined ? <option value="custom">Theo tiêu đề cột đã bấm</option> : null}
                  {SORT_PRESETS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
              <SortStatus rules={sort.rules} label={colLabel} onClear={sort.clear} hint="Bấm tiêu đề cột để sắp xếp tăng/giảm (giữ Shift để sắp theo nhiều cột)." />
              <span className="ml-auto text-muted-foreground">
                Đang hiện <b className="text-foreground">{rows.length}</b> / {allRows.length} chuyến
              </span>
              {activeCount > 0 ? (
                <Button size="sm" variant="ghost" className="h-7" onClick={clearFilters}>
                  <FilterX /> Bỏ lọc ({activeCount})
                </Button>
              ) : null}
            </div>
          </div>

          <div className="overflow-x-auto rounded-md border">
            {error ? (
              <p className="p-4 text-sm text-destructive">{error}</p>
            ) : loading || !plan ? (
              <p className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" /> Đang tải...
              </p>
            ) : (
              <table className="w-full min-w-[900px] border-collapse text-center text-xs">
                <thead className="bg-[#95B3D7] font-semibold text-black">
                  <tr>
                    {DAY_PLAN_COLUMNS.map((c, i) =>
                      !c.group ? (
                        th(c.key === "date" ? "date" : c.key, c.label, { rowSpan: 2 })
                      ) : DAY_PLAN_COLUMNS[i - 1]?.group !== c.group ? (
                        <th key={c.key} colSpan={DAY_PLAN_COLUMNS.filter((d) => d.group === c.group).length} className="border border-black/60 px-1 py-1">
                          {c.group}
                        </th>
                      ) : null,
                    )}
                  </tr>
                  <tr>{DAY_PLAN_COLUMNS.filter((c) => c.group).map((c) => th(c.key, c.label))}</tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={r.code ?? i}>
                      {DAY_PLAN_COLUMNS.map((c) => (
                        <td key={c.key} className="border border-black/30 px-1 py-1">
                          {cellText(r, c.key)}
                        </td>
                      ))}
                    </tr>
                  ))}
                  {rows.length === 0 ? (
                    <tr>
                      <td colSpan={DAY_PLAN_COLUMNS.length} className="p-4 text-muted-foreground">
                        {allRows.length === 0 ? `Chưa có chuyến nào nhận hàng ${dateLabel.toLocaleLowerCase("vi")}.` : "Không có chuyến nào khớp bộ lọc. Bấm “Bỏ lọc” để xem tất cả."}
                      </td>
                    </tr>
                  ) : null}
                  {(() => {
                    const sum = dayPlanTotals(rows);
                    const rest = DAY_PLAN_COLUMNS.length - C20_INDEX - 2;
                    const td = "border border-black/60 bg-[#DCE6F1] px-1 py-1 font-semibold";
                    return (
                      <>
                        <tr>
                          <td colSpan={C20_INDEX} className={td}>Tổng</td>
                          <td className={td}>{sum.c20}</td>
                          <td className={td}>{sum.c40}</td>
                          {rest > 0 ? <td colSpan={rest} className={td} /> : null}
                        </tr>
                        <tr>
                          <td colSpan={C20_INDEX} className={td}>TOTAL</td>
                          <td colSpan={2} className={td}>{sum.total}</td>
                          {rest > 0 ? <td colSpan={rest} className={td} /> : null}
                        </tr>
                      </>
                    );
                  })()}
                </tbody>
              </table>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Nơi lấy cont = Điểm nhận, Nơi đóng hàng = Điểm giao, Nơi hạ = Điểm hạ rỗng (hoặc hạ rỗng trái tuyến). Cont 20/40 lấy theo Loại cont, dòng Total = tổng cont 20 + tổng cont 40. Loại hình và Số cont lấy từ trường bổ sung &quot;Loại hình...&quot; và &quot;Số cont&quot; của chuyến hoặc đơn (nếu chưa có trường Số cont, hệ thống tìm số cont trong hàng hóa và ghi chú). Bộ lọc và cách sắp xếp được nhớ trên máy này cho lần mở sau.
          </p>
          <DialogFooter className="gap-2">
            <Button variant="outline" disabled={busy || copying || rows.length === 0} onClick={doCopy}>
              {copying ? <Loader2 className="animate-spin" /> : <ImageIcon />} Copy hình ảnh
            </Button>
            <Button disabled={busy || exporting || rows.length === 0} onClick={doExport}>
              {exporting ? <Loader2 className="animate-spin" /> : <Download />} Xuất Excel
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
