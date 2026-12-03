import type { Metadata } from "next";
import Link from "next/link";
import type { LucideIcon } from "lucide-react";
import { AlertCircle, FileUp, PiggyBank, Receipt, TrendingUp, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { requirePagePermission } from "@/lib/auth/session";
import { createClient } from "@/lib/supabase/server";
import { addDaysYMD, formatDate, formatVND, todayVN } from "@/lib/format";
import { isUuid } from "@/lib/entities/record";
import { loadTableView } from "@/lib/entities/server";
import { SHIPMENT_ADV_FIELDS, type ShipmentListRow } from "@/lib/shipments";
import { advRefLabels, applyShipmentFilters, parseShipmentFilters, shipmentCustomFields } from "@/lib/shipments-query";
import { dispatchExtraColumns } from "@/lib/dispatch-columns";
import { revenueCostColumns } from "@/lib/finance/revenue-cost-columns";
import { PageHeader } from "@/components/layout/page-header";
import { CompactDensity } from "@/components/layout/compact-density";
import { Card, CardContent } from "@/components/ui/card";
import { DispatchTable } from "@/components/dispatch/dispatch-table";
import { DispatchFilterBar } from "@/components/dispatch/dispatch-filter-bar";
import { TabLink } from "@/components/dispatch/tab-link";
import { toneVar, type Tone } from "@/lib/tones";

export const metadata: Metadata = { title: "Nhập doanh thu và chi phí" };

const MAX_ROWS = 1000;
const MAX_SPAN = 186;
type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const TABS = [
  { key: "", label: "Tất cả" },
  { key: "chua-thu", label: "Chưa nhập doanh thu" },
  { key: "chua-chi", label: "Chưa nhập chi phí" },
  { key: "3pl", label: "Xe thuê ngoài 3PL" },
  { key: "lo", label: "Chuyến lỗ" },
] as const;

/**
 * Báo cáo → Nhập doanh thu và chi phí: mọi chuyến trong khoảng ngày, mỗi chuyến một dòng,
 * kế toán gõ thẳng các khoản thu khách / chi ra vào ô (kiểu Excel), bấm Mã chuyến mở khung nhập đủ.
 */
export default async function Page({ searchParams }: { searchParams: Promise<SP> }) {
  const me = await requirePagePermission("reports.view", "receivables.view", "expenses.view");
  const raw = await searchParams;
  const today = todayVN();
  const supabase = await createClient();
  const custom = await shipmentCustomFields(supabase, me.permissions);
  const f = parseShipmentFilters({ ...raw, tu: one(raw.tu) ?? `${today.slice(0, 8)}01`, den: one(raw.den) ?? today }, custom.adv, custom.searchCols);
  if (f.den > addDaysYMD(f.tu, MAX_SPAN - 1)) f.den = addDaysYMD(f.tu, MAX_SPAN - 1);
  const xe = isUuid(one(raw.xe) ?? "") ? one(raw.xe)! : "";
  const tx = isUuid(one(raw.tx) ?? "") ? one(raw.tx)! : "";
  const loc = TABS.some((t) => t.key === one(raw.loc)) ? (one(raw.loc) as string) : "";
  const advFields = [...SHIPMENT_ADV_FIELDS, ...custom.adv];

  let q = applyShipmentFilters(supabase.from("shipment_list").select("*"), { ...f, tt: "" }).neq("status", "cancelled");
  if (xe) q = q.eq("vehicle_id", xe);
  if (tx) q = q.eq("driver_id", tx);
  const [listRes, view, advLabels] = await Promise.all([
    q.order("pickup_at").order("shipment_code").limit(MAX_ROWS),
    loadTableView(supabase, "revenue_cost_entry", me.id),
    advRefLabels(supabase, f.adv, advFields),
  ]);
  if (listRes.error) throw listRes.error;
  const all = (listRes.data ?? []) as ShipmentListRow[];
  const [money, custom2] = await Promise.all([revenueCostColumns(supabase, me.permissions, all), dispatchExtraColumns(supabase, me.permissions, all)]);
  const t = money.totals;
  const match: Record<string, (r: ShipmentListRow) => boolean> = {
    "": () => true,
    "chua-thu": (r) => !t[r.id]?.hasRevenue,
    "chua-chi": (r) => !t[r.id]?.hasCost,
    "3pl": (r) => Boolean(r.is_3pl),
    lo: (r) => Boolean(t[r.id]?.hasRevenue && t[r.id].profit < 0),
  };
  const rows = all.filter(match[loc]);
  const sum = (k: "revenue" | "cost" | "pending" | "passThrough" | "profit") => rows.reduce((a, r) => a + (t[r.id]?.[k] ?? 0), 0);
  const missing = all.filter((r) => !t[r.id]?.hasRevenue || !t[r.id]?.hasCost).length;

  // Trường bổ sung của chuyến/đơn (số cont, điểm hạ hàng…) cho chọn hiện thêm; bỏ cột phí (đã có ở trên)
  const extras = custom2.columns.filter((c) => !c.fee).map((c) => ({ ...c, visible: false }));
  const values = custom2.values;
  for (const [id, v] of Object.entries(money.values)) Object.assign((values[id] ??= {}), v);

  const href = (k: string) => {
    const p = new URLSearchParams({ tu: f.tu, den: f.den });
    if (f.kh) p.set("kh", f.kh);
    if (xe) p.set("xe", xe);
    if (tx) p.set("tx", tx);
    if (f.q) p.set("q", f.q);
    for (const a of f.adv) p.append("a", a);
    if (k) p.set("loc", k);
    return `/bao-cao/nhap-thu-chi?${p.toString()}`;
  };
  const rangeText = f.tu === f.den ? `ngày ${formatDate(f.tu)}` : `từ ${formatDate(f.tu)} đến ${formatDate(f.den)}`;
  const importHref = href(loc).replace("/bao-cao/nhap-thu-chi?", "/bao-cao/nhap-thu-chi/nhap-excel?");
  const canImport = ["shipments.update", "dispatch.update", "receivables.create", "expenses.create"].some((k) => me.permissions.has(k as never));
  const canFreight = me.permissions.has("shipments.update") || me.permissions.has("dispatch.update") || me.permissions.has("receivables.create");

  return (
    <>
      <CompactDensity />
      <PageHeader
        title="Nhập doanh thu và chi phí"
        description={`Chuyến nhận hàng ${rangeText}. Gõ thẳng vào ô (Enter xuống dòng, Tab sang phải, dán được cả khối từ Excel); bấm Mã chuyến để nhập đủ mọi khoản, chứng từ, ghi chú.`}
        actions={
          canImport ? (
            <Button asChild>
              <Link href={importHref} title="Cập nhật đơn giá, % dầu, phí, chi phí của nhiều chuyến từ file Excel (tìm theo Mã chuyến, không giới hạn tháng)">
                <FileUp /> Nhập từ Excel
              </Link>
            </Button>
          ) : null
        }
      />
      <div className="mb-3 grid grid-cols-2 gap-3 lg:grid-cols-5 [&>*]:min-w-0">
        <Kpi icon={TrendingUp} tone="blue" label="Doanh thu" value={formatVND(sum("revenue"))} note={`${rows.length} chuyến đang xem`} />
        <Kpi icon={Receipt} tone="amber" label="Chi phí" value={formatVND(sum("cost"))} note={sum("pending") ? `Thêm ${formatVND(sum("pending"))} chờ GĐ duyệt` : "Đã duyệt + chi phí 3PL"} />
        <Kpi icon={PiggyBank} tone="green" label="Lời / lỗ" value={formatVND(sum("profit"))} note="Chưa trừ chi phí xe chia về" />
        <Kpi icon={Wallet} tone="teal" label="Chi hộ thu khách" value={formatVND(sum("passThrough"))} note="Không tính lời/lỗ" />
        <Kpi icon={AlertCircle} tone="red" label="Chuyến chưa nhập đủ" value={`${missing} / ${all.length}`} note="Thiếu doanh thu hoặc chi phí" />
      </div>

      <DispatchFilterBar keepRange filters={{ tu: f.tu, den: f.den, kh: f.kh, xe, tx, q: f.q, adv: f.adv, xem: "" }} today={today} advFields={advFields} advLabels={advLabels} />

      <Card className="overflow-hidden">
        <div className="flex flex-wrap gap-1 border-b px-4 py-3" role="tablist">
          {TABS.map((x) => (
            <TabLink key={x.key} href={href(x.key)} active={loc === x.key} label={x.label} count={all.filter(match[x.key]).length} tone={x.key === "chua-thu" || x.key === "chua-chi" ? "warning" : x.key === "lo" ? "destructive" : undefined} />
          ))}
          {canImport ? (
            <Button asChild size="sm" variant="outline" className="ml-auto border-emerald-600 text-emerald-700 dark:text-emerald-400">
              <Link href={importHref} title="Cập nhật nhiều chuyến từ file Excel">
                <FileUp /> Nhập từ Excel
              </Link>
            </Button>
          ) : null}
        </div>
        <CardContent className="border-b px-4 py-2 text-xs text-muted-foreground">
          Tiêu đề <b className="text-emerald-700 dark:text-emerald-400">xanh lá</b> = doanh thu thu khách, <b className="text-orange-700 dark:text-orange-400">cam</b> = chi phí chi ra, <b className="text-sky-700 dark:text-sky-400">xanh dương</b> = tổng hợp. Ô gạch chéo = không áp dụng (ví dụ cước 3PL với xe công ty). Hạng mục chi phí khác, phí tờ khai, bốc xếp… bật thêm ở nút Cột.
        </CardContent>
        {all.length >= MAX_ROWS ? <p className="border-b bg-warning/10 px-4 py-2 text-xs">Chỉ hiển thị {MAX_ROWS} chuyến đầu tiên. Thu hẹp khoảng ngày hoặc thêm điều kiện lọc.</p> : null}
        <DispatchTable
          mode="finance"
          tableKey="revenue_cost_entry"
          view={view}
          rows={rows}
          extraColumns={[...money.columns, ...extras]}
          extraValues={values}
          canAssign={false}
          canCancel={false}
          canFreight={canFreight}
          exportName={{ filename: `doanh-thu-chi-phi-${f.tu}_${f.den}`, title: `NHẬP DOANH THU VÀ CHI PHÍ – Chuyến nhận hàng ${rangeText}` }}
          emptyText={loc ? "Không có chuyến nào trong mục này." : `Chưa có chuyến nào nhận hàng ${rangeText}.`}
        />
      </Card>
    </>
  );
}

function Kpi({ icon: Icon, tone, label, value, note }: { icon: LucideIcon; tone: Tone; label: string; value: string; note: string }) {
  return (
    <Card className="h-full">
      <CardContent>
        <div className="flex items-start justify-between gap-2">
          <div className="pt-0.5 text-sm text-muted-foreground">{label}</div>
          <div className="flex size-9 shrink-0 items-center justify-center rounded-xl text-white shadow-sm" style={{ background: toneVar(tone) }}>
            <Icon className="size-5" />
          </div>
        </div>
        <div className="-mt-1 text-lg font-bold tabular-nums sm:text-xl">{value}</div>
        <div className="mt-1 text-xs text-muted-foreground">{note}</div>
      </CardContent>
    </Card>
  );
}
