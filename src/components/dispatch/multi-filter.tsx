"use client";
import { useMemo, useState } from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export type FilterOption = { value: string; label: string; count?: number };

/**
 * Ô lọc chọn nhiều giá trị: bấm mở danh sách có ô tìm, tích nhiều mục, "Chọn hết" / "Bỏ chọn".
 * Không chọn gì = không lọc (lấy tất cả).
 */
export function MultiFilter({
  label,
  options,
  value,
  onChange,
  hint,
  className,
}: {
  label: string;
  options: FilterOption[];
  value: string[];
  onChange: (v: string[]) => void;
  hint?: string;
  className?: string;
}) {
  const [q, setQ] = useState("");
  const shown = useMemo(() => {
    const k = q.trim().toLocaleLowerCase("vi");
    return k ? options.filter((o) => o.label.toLocaleLowerCase("vi").includes(k)) : options;
  }, [options, q]);
  const set = new Set(value);
  const summary =
    value.length === 0
      ? "Tất cả"
      : value.length === 1
        ? (options.find((o) => o.value === value[0])?.label ?? value[0])
        : `${value.length} mục đã chọn`;
  const toggle = (v: string) => onChange(set.has(v) ? value.filter((x) => x !== v) : [...value, v]);

  return (
    <div className={cn("grid gap-1", className)}>
      <span className="text-xs font-medium text-muted-foreground" title={hint}>
        {label}
      </span>
      <Popover onOpenChange={(o) => !o && setQ("")}>
        <PopoverTrigger asChild>
          <button
            type="button"
            title={hint}
            className={cn(
              "flex h-9 w-full items-center gap-1 rounded-md border bg-background px-2 text-left text-sm",
              value.length > 0 && "border-primary bg-primary/5 font-medium text-primary",
            )}
          >
            <span className="flex-1 truncate">{summary}</span>
            {value.length > 0 ? (
              <span
                role="button"
                tabIndex={-1}
                aria-label={`Bỏ lọc ${label}`}
                className="rounded p-0.5 hover:bg-muted"
                onClick={(e) => {
                  e.stopPropagation();
                  onChange([]);
                }}
              >
                <X className="size-3.5" />
              </span>
            ) : null}
            <ChevronDown className="size-4 shrink-0 opacity-50" />
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-72 p-0">
          <div className="flex items-center gap-2 border-b px-2">
            <Search className="size-4 opacity-50" />
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={`Tìm ${label.toLocaleLowerCase("vi")}...`}
              className="h-9 flex-1 bg-transparent text-sm outline-none"
            />
          </div>
          <div className="flex justify-between border-b px-2 py-1 text-xs">
            <button type="button" className="text-primary hover:underline" onClick={() => onChange([...new Set([...value, ...shown.map((o) => o.value)])])}>
              Chọn hết{q ? " (đang tìm)" : ""}
            </button>
            <button type="button" className="text-muted-foreground hover:underline" onClick={() => onChange([])}>
              Bỏ chọn
            </button>
          </div>
          <div className="max-h-72 overflow-y-auto py-1">
            {shown.length === 0 ? <p className="px-3 py-2 text-xs text-muted-foreground">Không có mục phù hợp.</p> : null}
            {shown.map((o) => (
              <button
                type="button"
                key={o.value}
                onClick={() => toggle(o.value)}
                className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-sm hover:bg-muted"
              >
                <span className={cn("flex size-4 shrink-0 items-center justify-center rounded border", set.has(o.value) && "border-primary bg-primary text-primary-foreground")}>
                  {set.has(o.value) ? <Check className="size-3" /> : null}
                </span>
                <span className="flex-1 truncate" title={o.label}>
                  {o.label}
                </span>
                {o.count !== undefined ? <span className="text-xs text-muted-foreground">{o.count}</span> : null}
              </button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
