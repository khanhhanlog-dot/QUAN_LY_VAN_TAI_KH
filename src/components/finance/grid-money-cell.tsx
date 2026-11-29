"use client";
import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { setTripFee } from "@/app/(app)/dieu-phoi/inline-actions";
import { setCarrierCostAmount } from "@/lib/finance/carrier-actions";
import { setTripExpenseAmount, setTripPriceField } from "@/lib/finance/quick-freight-actions";
import { formatNumber } from "@/lib/format";
import type { ActionResult } from "@/lib/auth/action";
import { cn } from "@/lib/utils";

export type GridMoneyKind = "price" | "fuel" | "fee" | "fee_ref" | "carrier" | "expense";

const digits = (v: string) => v.replace(/[^0-9]/g, "");
/** % dầu: số và một dấu chấm thập phân */
const decimal = (v: string) => {
  const s = v.replace(/,/g, ".").replace(/[^0-9.]/g, "");
  const i = s.indexOf(".");
  return i < 0 ? s : `${s.slice(0, i + 1)}${s.slice(i + 1).replace(/\./g, "")}`;
};
const EVT = "grid-money-set";

// Lưu xong nhiều ô liền nhau (gõ nhanh, dán từ Excel) chỉ tải lại bảng một lần
let refreshTimer: number | undefined;
function scheduleRefresh(refresh: () => void) {
  window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(refresh, 700);
}

/** Các ô nhập của bảng theo dòng (dòng = <tr>), để Enter xuống dòng dưới và dán khối từ Excel */
function gridCells(from: HTMLElement) {
  const table = from.closest("table");
  if (!table) return null;
  const rows = [...table.querySelectorAll("tbody tr")].map((tr) => [...tr.querySelectorAll<HTMLElement>("[data-grid-cell]")]);
  const r = rows.findIndex((cells) => cells.includes(from));
  if (r < 0) return null;
  return { rows, r, c: rows[r].indexOf(from) };
}

/**
 * Ô nhập kiểu Excel trên bảng Nhập doanh thu và chi phí: bấm hoặc Tab tới là gõ ngay,
 * Enter lưu rồi xuống dòng dưới, Tab lưu rồi sang ô bên phải, Esc thôi, xóa trống = bỏ khoản.
 * Dán nhiều dòng / nhiều cột từ Excel thì điền xuống các ô bên dưới, bên phải.
 */
export function GridMoneyCell({
  kind,
  shipmentId,
  code,
  refId,
  label,
  value,
  text,
  editable,
  locked,
  pending,
}: {
  kind: GridMoneyKind;
  shipmentId: string;
  code: string;
  /** Loại phí / hạng mục chi phí / loại chi phí 3PL */
  refId?: string;
  label: string;
  value: number | null;
  text: string;
  editable: boolean;
  /** Có lý do không sửa trên bảng (nhiều khoản cùng loại…): rê chuột để xem */
  locked?: string | null;
  /** Khoản đang chờ Giám đốc duyệt */
  pending?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState("");
  const [busy, start] = useTransition();
  const skipBlur = useRef(false);
  const ref = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const isRef = kind === "fee_ref";
  const isPct = kind === "fuel";
  const original = isRef ? text : value === null || value === undefined ? "" : isPct ? String(value) : formatNumber(value);
  const canEdit = editable && !locked;

  const clean = (s: string) => (isRef ? s.slice(0, 100) : isPct ? decimal(s).slice(0, 6) : (() => {
    const d = digits(s).slice(0, 13);
    return d ? formatNumber(Number(d)) : "";
  })());

  function save(next: string, after?: () => void) {
    const v = next.trim();
    if ((isRef ? v : clean(v)) === original.trim()) return after?.();
    start(async () => {
      let res: ActionResult<unknown>;
      const value = v || null;
      if (kind === "price" || kind === "fuel") res = await setTripPriceField({ shipmentId, field: kind === "price" ? "unit_price" : "fuel_support_rate", value });
      else if (kind === "fee" || kind === "fee_ref") res = await setTripFee({ shipmentId, feeTypeId: refId!, part: isRef ? "ref" : "amount", value });
      else if (kind === "carrier") res = await setCarrierCostAmount({ shipmentId, kind: refId as "freight" | "pass_through" | "other", value });
      else res = await setTripExpenseAmount({ shipmentId, categoryId: refId!, value });
      if (!res.ok) return void toast.error(`${code} · ${label}: ${res.error}`);
      const note = typeof res.data === "string" ? ` ${res.data}` : "";
      toast.success(`${code}: đã lưu ${label.toLowerCase()}.${note}`, { duration: note ? 5000 : 1500 });
      scheduleRefresh(() => router.refresh());
      after?.();
    });
  }

  // Ô khác dán dữ liệu xuống ô này
  useEffect(() => {
    const el = ref.current;
    if (!el || !canEdit) return;
    const on = (e: Event) => save(clean(String((e as CustomEvent<string>).detail ?? "")));
    el.addEventListener(EVT, on);
    return () => el.removeEventListener(EVT, on);
  });

  function move(dr: number, dc: number) {
    const g = ref.current && gridCells(ref.current);
    const target = g?.rows[g.r + dr]?.[g.c + dc];
    target?.querySelector<HTMLElement>("button, input")?.focus();
  }

  function paste(e: React.ClipboardEvent<HTMLInputElement>) {
    const raw = e.clipboardData.getData("text").replace(/\r/g, "");
    const lines = raw.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    if (lines.length <= 1 && !raw.includes("\t")) return;
    e.preventDefault();
    const g = ref.current && gridCells(ref.current);
    if (!g) return;
    let n = 0;
    lines.forEach((line, i) =>
      line.split("\t").forEach((cell, j) => {
        const target = g.rows[g.r + i]?.[g.c + j];
        if (!target || target.dataset.gridCell !== "on") return;
        if (i === 0 && j === 0) {
          skipBlur.current = true;
          setEditing(false);
          save(clean(cell));
        } else target.dispatchEvent(new CustomEvent(EVT, { detail: cell.trim() }));
        n++;
      }),
    );
    toast.info(`Đang lưu ${n} ô dán từ Excel…`, { duration: 2000 });
  }

  const shown = busy ? <Loader2 className="size-3 animate-spin" /> : <span className={cn("truncate", !text && "text-xs text-muted-foreground/70")}>{text || (canEdit ? "Nhập" : "")}</span>;

  return (
    <div ref={ref} data-grid-cell={canEdit ? "on" : "off"} className="-mx-1">
      {!canEdit ? (
        <div
          className={cn("flex h-7 items-center px-1", !isRef && "justify-end tabular-nums", pending && "text-amber-700 dark:text-amber-400", !editable && "bg-[repeating-linear-gradient(45deg,transparent_0_6px,var(--border)_6px_7px)]")}
          title={locked ?? (pending ? "Chờ Giám đốc duyệt, chưa trừ lời/lỗ" : undefined)}
        >
          {text}
        </div>
      ) : editing ? (
        <input
          autoFocus
          aria-label={`${label} chuyến ${code}`}
          value={val}
          disabled={busy}
          inputMode={isRef ? undefined : isPct ? "decimal" : "numeric"}
          placeholder={isRef ? "Ví dụ: 0001234" : isPct ? "Ví dụ: 10" : "Ví dụ: 1,200,000"}
          onFocus={(e) => e.target.select()}
          onChange={(e) => setVal(clean(e.target.value))}
          onPaste={paste}
          onBlur={() => {
            if (skipBlur.current) return void (skipBlur.current = false);
            setEditing(false);
            save(val);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              skipBlur.current = true;
              setEditing(false);
              save(val);
              move(e.key === "ArrowUp" ? -1 : 1, 0);
            } else if (e.key === "Escape") {
              skipBlur.current = true;
              setEditing(false);
            }
          }}
          className={cn("h-7 w-full min-w-0 rounded border border-ring bg-background px-1.5 text-sm outline-none", !isRef && "text-right tabular-nums")}
        />
      ) : (
        <button
          type="button"
          disabled={busy}
          title={`${label} chuyến ${code}: bấm hoặc Tab tới để gõ${pending ? " · khoản đang chờ Giám đốc duyệt" : ""}`}
          onFocus={() => {
            skipBlur.current = false;
            setVal(original);
            setEditing(true);
          }}
          className={cn(
            "flex h-7 w-full min-w-0 items-center rounded border border-dashed px-1 hover:border-muted-foreground/50 hover:bg-background",
            "bg-amber-50/70 dark:bg-amber-950/20",
            isRef ? "justify-start" : "justify-end tabular-nums",
            text ? "border-transparent" : "border-muted-foreground/25",
            pending && "text-amber-700 dark:text-amber-400",
          )}
        >
          {shown}
        </button>
      )}
    </div>
  );
}
