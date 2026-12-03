"use client";
import { useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { CheckCircle2, FileSpreadsheet, Loader2, Search, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { saveRevenueCostDrafts, type DraftResult } from "@/lib/finance/revenue-cost-actions";
import { downloadRevenueCostTemplate, previewRevenueCostImport, type ImportPreview, type ImportRow } from "./actions";

type Filters = { tu: string; den: string; kh?: string; xe?: string; tx?: string; q?: string; a: string[] };
type Outcome = { saved: number; trips: number; failed: { rowNo: number; code: string; label: string; error: string }[]; notes: string[] };

const BATCH = 300;
const lc = (s: string) => s.toLowerCase().normalize("NFC");

function download(file: { filename: string; base64: string }) {
  const bytes = Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = file.filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Nhập Excel cho màn Nhập doanh thu và chi phí: tải mẫu → chọn file kiểm tra → xem thay đổi → Nhập */
export function ImportRevenueCost({ filters, rangeText, backHref }: { filters: Filters; rangeText: string; backHref: string }) {
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [skip, setSkip] = useState<Set<number>>(new Set());
  const [view, setView] = useState<"changes" | "errors" | "all">("changes");
  const [q, setQ] = useState("");
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const fileRef = useRef<HTMLInputElement>(null);

  const rows = useMemo(() => preview?.rows ?? [], [preview]);
  const changeRows = rows.filter((r) => !r.errors.length && r.changes.length);
  const errorRows = rows.filter((r) => r.errors.length || r.cellErrors.length);
  const chosen = changeRows.filter((r) => !skip.has(r.rowNo));
  const chosenCells = chosen.reduce((s, r) => s + r.changes.length, 0);
  const unchangedRows = rows.filter((r) => !r.errors.length && !r.changes.length && !r.cellErrors.length).length;

  const shown = useMemo(() => {
    const base = view === "changes" ? rows.filter((r) => r.changes.length || r.cellErrors.length) : view === "errors" ? errorRows : rows;
    const k = lc(q.trim());
    if (!k) return base;
    return base.filter((r) =>
      lc([r.rowNo, r.code, ...Object.values(r.info), ...r.changes.map((c) => `${c.label} ${c.oldText} ${c.newText}`), ...r.errors, ...r.cellErrors, ...r.warnings].join(" ")).includes(k),
    );
  }, [rows, errorRows, view, q]);

  const getTemplate = (empty: boolean) =>
    start(async () => {
      const r = await downloadRevenueCostTemplate({ ...filters, empty });
      if (r.ok && r.data) download(r.data);
      else if (!r.ok) toast.error(r.error);
    });

  const check = (file: File) => {
    const fd = new FormData();
    fd.set("file", file);
    setOutcome(null);
    start(async () => {
      const r = await previewRevenueCostImport(fd);
      if (r.ok && r.data) {
        setPreview(r.data);
        setSkip(new Set());
        setView("changes");
      } else if (!r.ok) {
        setPreview(null);
        toast.error(r.error);
      }
    });
  };

  const commit = () => {
    if (!preview) return;
    const byKey = new Map(chosen.flatMap((r) => r.changes.map((c) => [c.key, { r, c }] as const)));
    start(async () => {
      const results: DraftResult[] = [];
      // Gửi từng phần, giữ các ô của cùng một chuyến trong cùng một phần
      const parts: ImportRow["changes"][] = [];
      let cur: ImportRow["changes"] = [];
      for (const r of chosen) {
        if (cur.length && cur.length + r.changes.length > BATCH) {
          parts.push(cur);
          cur = [];
        }
        cur.push(...r.changes);
      }
      if (cur.length) parts.push(cur);
      for (let i = 0; i < parts.length; i++) {
        setProgress(`Đang lưu phần ${i + 1}/${parts.length}…`);
        const res = await saveRevenueCostDrafts(
          parts[i].map((c) => ({ key: c.key, kind: c.kind, shipmentId: c.shipmentId, orderId: c.orderId, refId: c.refId, value: c.value })),
        );
        if (!res.ok) {
          for (const c of parts[i]) results.push({ key: c.key, ok: false, error: res.error });
        } else results.push(...(res.data ?? []));
      }
      setProgress(null);
      const failed = results
        .filter((x) => !x.ok)
        .map((x) => {
          const m = byKey.get(x.key);
          return { rowNo: m?.r.rowNo ?? 0, code: m?.r.code ?? "", label: m?.c.label ?? x.key, error: x.error ?? "Lỗi" };
        })
        .sort((a, b) => a.rowNo - b.rowNo);
      const ok = results.filter((x) => x.ok);
      const out: Outcome = {
        saved: ok.length,
        trips: new Set(ok.map((x) => byKey.get(x.key)?.r.rowNo)).size,
        failed,
        notes: [...new Set(ok.map((x) => x.note).filter(Boolean) as string[])],
      };
      setOutcome(out);
      if (failed.length) toast.warning(`Đã cập nhật ${out.saved} ô, ${failed.length} ô bị lỗi. Xem chi tiết bên dưới.`);
      else toast.success(`Đã cập nhật ${out.saved} ô của ${out.trips} chuyến.`);
      setPreview(null);
      if (fileRef.current) fileRef.current.value = "";
    });
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">1. Tải file mẫu, sửa số trong Excel</CardTitle>
            <CardDescription>
              File mẫu điền sẵn các chuyến nhận hàng {rangeText} kèm số đang có. Sửa hoặc điền số vào ô rồi lưu file. Rê chuột vào tiêu đề cột để xem cách nhập; sheet &quot;Hướng dẫn&quot;
              giải thích từng cột.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" disabled={pending} onClick={() => getTemplate(false)}>
                <FileSpreadsheet /> Tải file mẫu kèm chuyến đang xem
              </Button>
              <Button variant="ghost" disabled={pending} onClick={() => getTemplate(true)}>
                <FileSpreadsheet /> File mẫu trống
              </Button>
            </div>
            <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
              <li>
                Tìm chuyến theo <b className="text-foreground">Mã chuyến</b>: chuyến tháng nào, đã hoàn thành hay đã đóng đều sửa được. Muốn sửa chuyến tháng khác: chọn khoảng ngày khác ở màn
                hình trước rồi tải lại mẫu, hoặc dán thêm mã chuyến vào file.
              </li>
              <li>
                <b className="text-foreground">Ô trống = giữ nguyên.</b> Gõ 0 hoặc XÓA để xóa một khoản. Chỉ ô có số khác với phần mềm mới được cập nhật.
              </li>
              <li>
                <b className="text-foreground">Cột công thức không nhập</b> (Tiền dầu, Tổng cước, Doanh thu, Chi phí, Lời/lỗ, Tình trạng nhập): phần mềm tự tính lại.
              </li>
              <li>File tải bằng nút &quot;Xuất Excel&quot; trên màn hình cũng nhập lại được.</li>
            </ul>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">2. Chọn file để kiểm tra</CardTitle>
            <CardDescription>Chỉ đọc và so với số trong phần mềm, chưa lưu. Sửa lỗi trong Excel rồi chọn lại file để kiểm tra lại.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx"
              aria-label="Chọn tệp Excel"
              className="block w-full text-sm file:mr-2 file:rounded-md file:border file:bg-card file:px-3 file:py-1.5 file:text-sm"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) check(f);
              }}
            />
            {pending ? (
              <p className="flex items-center gap-2 text-muted-foreground">
                <Loader2 className="size-4 animate-spin" /> {progress ?? "Đang xử lý…"}
              </p>
            ) : null}
          </CardContent>
        </Card>
      </div>

      {outcome ? <OutcomeCard outcome={outcome} backHref={backHref} /> : null}

      {preview ? (
        <Card>
          <CardHeader className="gap-2">
            <CardTitle className="text-base">3. Kết quả kiểm tra: {preview.fileName}</CardTitle>
            <div className="flex flex-wrap gap-2 text-sm">
              <Badge variant="muted">{rows.length} dòng</Badge>
              <Badge variant="info">{changeRows.length} chuyến có thay đổi</Badge>
              <Badge variant="success">Sẽ cập nhật {chosenCells} ô</Badge>
              <Badge variant="muted">{unchangedRows} chuyến không đổi</Badge>
              <Badge variant={errorRows.length ? "destructive" : "muted"}>{errorRows.length} dòng có lỗi</Badge>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            <Alert>
              <AlertDescription>
                Cột nhập: {preview.matched.join(", ")}.
                {preview.ignoredFormula.length ? <span className="block">Bỏ qua cột công thức (tự tính): {preview.ignoredFormula.join(", ")}.</span> : null}
                {preview.unknownHeaders.length ? <span className="block">Bỏ qua cột không có trong mẫu: {preview.unknownHeaders.join(", ")}.</span> : null}
                {preview.duplicatedHeaders.length ? <span className="block text-destructive">Cột bị lặp, chỉ lấy cột đầu tiên: {preview.duplicatedHeaders.join(", ")}.</span> : null}
              </AlertDescription>
            </Alert>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="absolute top-2.5 left-2 size-4 text-muted-foreground" />
                <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Tìm mã chuyến, khách, cột, lỗi…" className="h-9 w-72 pl-8" />
              </div>
              {(
                [
                  ["changes", `Có thay đổi (${rows.filter((r) => r.changes.length || r.cellErrors.length).length})`],
                  ["errors", `Có lỗi (${errorRows.length})`],
                  ["all", `Tất cả (${rows.length})`],
                ] as const
              ).map(([k, label]) => (
                <Button key={k} size="sm" variant={view === k ? "default" : "outline"} onClick={() => setView(k)}>
                  {label}
                </Button>
              ))}
            </div>
            <div className="max-h-[60vh] overflow-auto rounded-md border">
              <table className="w-full border-collapse text-xs">
                <thead className="sticky top-0 z-10 bg-slate-800 text-white">
                  <tr className="text-left">
                    <th className="border-r border-white/30 px-2 py-1.5">
                      <input
                        type="checkbox"
                        aria-label="Chọn tất cả chuyến có thay đổi"
                        checked={chosen.length > 0 && chosen.length === changeRows.length}
                        onChange={(e) => setSkip(e.target.checked ? new Set() : new Set(changeRows.map((r) => r.rowNo)))}
                      />
                    </th>
                    {["Dòng", "Mã chuyến", "Khách hàng", "Ngày nhận", "Tuyến", "Xe", "Trạng thái", "Thay đổi (cũ → mới)", "Kiểm tra"].map((h) => (
                      <th key={h} className="border-r border-white/30 px-2 py-1.5 font-bold whitespace-nowrap last:border-r-0">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {shown.slice(0, 1000).map((r) => (
                    <PreviewLine
                      key={r.rowNo}
                      r={r}
                      skipped={skip.has(r.rowNo)}
                      onToggle={(on) =>
                        setSkip((s) => {
                          const n = new Set(s);
                          if (on) n.delete(r.rowNo);
                          else n.add(r.rowNo);
                          return n;
                        })
                      }
                    />
                  ))}
                  {!shown.length ? (
                    <tr>
                      <td colSpan={10} className="px-2 py-6 text-center text-muted-foreground">
                        {view === "changes" ? "File không có ô nào khác với số trong phần mềm." : "Không có dòng nào khớp."}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">Dòng lỗi (không tìm thấy mã chuyến, chuyến hủy…) không được nhập; ô lỗi bị bỏ qua, các ô khác cùng dòng vẫn nhập. Bỏ chọn chuyến nào không muốn nhập.</p>
              <Button disabled={pending || !chosenCells} onClick={commit}>
                {pending ? <Loader2 className="animate-spin" /> : <Upload />} Cập nhật {chosenCells} ô ({chosen.length} chuyến)
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

function PreviewLine({ r, skipped, onToggle }: { r: ImportRow; skipped: boolean; onToggle: (on: boolean) => void }) {
  const can = !r.errors.length && r.changes.length > 0;
  return (
    <tr className={cn("border-t align-top [&>td]:border-r [&>td:last-child]:border-r-0", r.errors.length ? "bg-destructive/5" : skipped && "opacity-50")}>
      <td className="px-2 py-1">
        <input type="checkbox" aria-label={`Nhập dòng ${r.rowNo}`} disabled={!can} checked={can && !skipped} onChange={(e) => onToggle(e.target.checked)} />
      </td>
      <td className="px-2 py-1 tabular-nums">{r.rowNo}</td>
      <td className="px-2 py-1 font-medium whitespace-nowrap">{r.code || <span className="text-muted-foreground">(trống)</span>}</td>
      <td className="max-w-44 px-2 py-1">{r.info.customer}</td>
      <td className="px-2 py-1 whitespace-nowrap">{r.info.pickup}</td>
      <td className="max-w-56 px-2 py-1">{r.info.route}</td>
      <td className="px-2 py-1 whitespace-nowrap">{r.info.vehicle}</td>
      <td className="px-2 py-1 whitespace-nowrap">{r.info.status}</td>
      <td className="min-w-64 px-2 py-1">
        {r.changes.map((c) => (
          <p key={c.key}>
            <span className="text-muted-foreground">{c.label}:</span> <span className="line-through opacity-60">{c.oldText || "trống"}</span> →{" "}
            <b className="tabular-nums">{c.newText}</b>
          </p>
        ))}
        {!r.changes.length && !r.errors.length ? <span className="text-muted-foreground">Không đổi{r.unchanged ? ` (${r.unchanged} ô giống phần mềm)` : ""}</span> : null}
      </td>
      <td className="min-w-56 px-2 py-1">
        {[...r.errors, ...r.cellErrors].map((e) => (
          <p key={e} className="text-destructive">
            • {e}
          </p>
        ))}
        {[...new Set(r.warnings)].map((w) => (
          <p key={w} className="text-amber-700 dark:text-amber-400">
            • {w}
          </p>
        ))}
        {!r.errors.length && !r.cellErrors.length && !r.warnings.length ? <span className="text-emerald-700">Hợp lệ</span> : null}
      </td>
    </tr>
  );
}

function OutcomeCard({ outcome, backHref }: { outcome: Outcome; backHref: string }) {
  return (
    <Card className={outcome.failed.length ? "border-amber-300" : "border-emerald-300"}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <CheckCircle2 className="size-5 text-emerald-600" /> Đã cập nhật {outcome.saved} ô của {outcome.trips} chuyến
        </CardTitle>
        <CardDescription>
          Xem lại ở{" "}
          <Link href={backHref} className="text-primary underline">
            Nhập doanh thu và chi phí
          </Link>
          . Tiền dầu, Tổng cước, Doanh thu, Lời/lỗ đã tự tính lại.
        </CardDescription>
      </CardHeader>
      {outcome.failed.length || outcome.notes.length ? (
        <CardContent className="space-y-2 text-sm">
          {outcome.notes.map((n) => (
            <p key={n} className="text-muted-foreground">
              {n}
            </p>
          ))}
          {outcome.failed.length ? (
            <Alert variant="destructive">
              <AlertDescription>
                <p className="font-medium">{outcome.failed.length} ô chưa cập nhật:</p>
                {outcome.failed.slice(0, 300).map((f, i) => (
                  <p key={i}>
                    Dòng {f.rowNo} ({f.code}) – {f.label}: {f.error}
                  </p>
                ))}
              </AlertDescription>
            </Alert>
          ) : null}
        </CardContent>
      ) : null}
    </Card>
  );
}
