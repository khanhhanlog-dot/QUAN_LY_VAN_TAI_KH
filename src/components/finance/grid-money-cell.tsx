"use client";
import { useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2, Save, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { saveRevenueCostDrafts } from "@/lib/finance/revenue-cost-actions";
import { formatNumber } from "@/lib/format";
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

/* ---------- Ô đã gõ, chưa lưu (dùng chung cho cả bảng) ---------- */
type Draft = { key: string; kind: GridMoneyKind; shipmentId: string; refId?: string; value: string; code: string; label: string; error?: string };
let drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
const emit = () => {
  drafts = new Map(drafts);
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const snapshot = () => drafts;
const EMPTY = new Map<string, Draft>();
function useDrafts() {
  return useSyncExternalStore(subscribe, snapshot, () => EMPTY);
}

/** Các ô của bảng theo dòng (dòng = <tr>), để Enter xuống dòng dưới và dán khối từ Excel */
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
 * Enter xuống dòng dưới, Tab sang phải, Esc thôi. Gõ xong CHƯA lưu: ô tô vàng đậm,
 * bấm nút "Lưu" trên bảng để lưu tất cả một lần. Dán nhiều dòng / cột từ Excel điền xuống, sang phải.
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
  const skipBlur = useRef(false);
  const ref = useRef<HTMLDivElement>(null);
  const all = useDrafts();
  const key = `${kind}|${shipmentId}|${refId ?? ""}`;
  const draft = all.get(key);
  const isRef = kind === "fee_ref";
  const isPct = kind === "fuel";
  const original = isRef ? text : value === null || value === undefined ? "" : isPct ? String(value) : formatNumber(value);
  const canEdit = editable && !locked;

  const clean = (s: string) => {
    if (isRef) return s.slice(0, 100);
    if (isPct) return decimal(s).slice(0, 6);
    const d = digits(s).slice(0, 13);
    return d ? formatNumber(Number(d)) : "";
  };

  /** Ghi vào danh sách chờ lưu (gõ lại đúng số cũ thì bỏ khỏi danh sách) */
  function put(next: string) {
    const v = clean(next.trim()).trim();
    if (v === original.trim()) drafts.delete(key);
    else drafts.set(key, { key, kind, shipmentId, refId, value: v, code, label });
    emit();
  }

  // Ô khác dán dữ liệu xuống ô này
  useEffect(() => {
    const el = ref.current;
    if (!el || !canEdit) return;
    const on = (e: Event) => put(String((e as CustomEvent<string>).detail ?? ""));
    el.addEventListener(EVT, on);
    return () => el.removeEventListener(EVT, on);
  });

  function move(dr: number) {
    const g = ref.current && gridCells(ref.current);
    g?.rows[g.r + dr]?.[g.c]?.querySelector<HTMLElement>("button, input")?.focus();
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
          put(cell);
        } else target.dispatchEvent(new CustomEvent(EVT, { detail: cell.trim() }));
        n++;
      }),
    );
    toast.info(`Đã dán ${n} ô. Bấm Lưu để lưu.`, { duration: 2500 });
  }

  const shownText = draft ? draft.value : text;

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
          inputMode={isRef ? undefined : isPct ? "decimal" : "numeric"}
          placeholder={isRef ? "Ví dụ: 0001234" : isPct ? "Ví dụ: 10" : "Ví dụ: 1,200,000"}
          onFocus={(e) => e.target.select()}
          onChange={(e) => setVal(clean(e.target.value))}
          onPaste={paste}
          onBlur={() => {
            if (skipBlur.current) return void (skipBlur.current = false);
            setEditing(false);
            put(val);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              skipBlur.current = true;
              setEditing(false);
              put(val);
              move(e.key === "ArrowUp" ? -1 : 1);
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
          title={
            draft?.error
              ? `Chưa lưu được: ${draft.error}`
              : draft
                ? `Đã gõ, chưa lưu (số cũ: ${original || "trống"}). Bấm Lưu trên bảng để lưu.`
                : `${label} chuyến ${code}: bấm hoặc Tab tới để gõ${pending ? " · khoản đang chờ Giám đốc duyệt" : ""}`
          }
          onFocus={() => {
            skipBlur.current = false;
            setVal(draft ? draft.value : original);
            setEditing(true);
          }}
          className={cn(
            "flex h-7 w-full min-w-0 items-center rounded border border-dashed px-1 hover:border-muted-foreground/50",
            isRef ? "justify-start" : "justify-end tabular-nums",
            draft?.error
              ? "border-solid border-destructive bg-destructive/10 font-semibold text-destructive"
              : draft
                ? "border-solid border-amber-500 bg-amber-200/70 font-semibold text-amber-950 dark:bg-amber-800/50 dark:text-amber-50"
                : cn("bg-amber-50/70 dark:bg-amber-950/20", text ? "border-transparent" : "border-muted-foreground/25"),
            !draft && pending && "text-amber-700 dark:text-amber-400",
          )}
        >
          <span className={cn("truncate", !shownText && "text-xs text-muted-foreground/70")}>{shownText || (draft ? "(xóa)" : "Nhập")}</span>
        </button>
      )}
    </div>
  );
}

/**
 * Thanh "Lưu" của bảng Nhập doanh thu và chi phí: đếm ô đã gõ chưa lưu, lưu tất cả trong một lần gửi
 * (Ctrl+S cũng lưu), bỏ thay đổi, nhắc khi rời trang còn ô chưa lưu.
 */
export function GridSaveBar() {
  const all = useDrafts();
  const [busy, start] = useTransition();
  const router = useRouter();
  const list = [...all.values()];
  const waiting = list.filter((d) => !d.error).length;
  const failed = list.length - waiting;

  function save() {
    if (!list.length || busy) return;
    start(async () => {
      const res = await saveRevenueCostDrafts(list.map(({ key, kind, shipmentId, refId, value }) => ({ key, kind, shipmentId, refId, value: value || null })));
      if (!res.ok || !res.data) return void toast.error(res.ok ? "Chưa lưu được, thử lại." : res.error);
      let ok = 0;
      const notes: string[] = [];
      for (const r of res.data) {
        const d = drafts.get(r.key);
        if (!d) continue;
        if (r.ok) {
          drafts.delete(r.key);
          ok++;
          if (r.note) notes.push(`${d.code}: ${r.note}`);
        } else drafts.set(r.key, { ...d, error: r.error });
      }
      emit();
      router.refresh();
      const bad = res.data.filter((r) => !r.ok).length;
      if (ok) toast.success(`Đã lưu ${ok} ô.${notes.length ? ` ${notes.slice(0, 3).join(" · ")}` : ""}`, { duration: notes.length ? 6000 : 2500 });
      if (bad) toast.error(`${bad} ô chưa lưu được (ô viền đỏ). Rê chuột vào ô để xem lý do, sửa rồi bấm Lưu lại.`, { duration: 8000 });
    });
  }
  function discard() {
    drafts.clear();
    emit();
  }

  // Ctrl+S / Cmd+S để lưu; nhắc khi đóng trang còn ô chưa lưu
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        save();
      }
    };
    const leave = (e: BeforeUnloadEvent) => {
      if (drafts.size) e.preventDefault();
    };
    window.addEventListener("keydown", key);
    window.addEventListener("beforeunload", leave);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("beforeunload", leave);
    };
  });
  // Rời màn hình thì bỏ các ô chưa lưu (tránh lưu nhầm ở lần mở sau)
  useEffect(() => () => void (drafts.clear(), emit()), []);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className={cn("text-xs", list.length ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground")}>
        {list.length ? `${waiting} ô chưa lưu${failed ? `, ${failed} ô lỗi` : ""}` : "Gõ hết các ô rồi bấm Lưu"}
      </span>
      <Button size="sm" disabled={!list.length || busy} onClick={save} title="Lưu tất cả ô đã gõ (Ctrl+S)">
        {busy ? <Loader2 className="animate-spin" /> : <Save />} Lưu{list.length ? ` (${list.length})` : ""}
      </Button>
      {list.length ? (
        <Button size="sm" variant="ghost" disabled={busy} onClick={discard} title="Bỏ các ô đã gõ, trả về số cũ">
          <Undo2 /> Bỏ thay đổi
        </Button>
      ) : null}
    </div>
  );
}
