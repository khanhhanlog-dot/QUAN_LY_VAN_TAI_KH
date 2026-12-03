import type { Metadata } from "next";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";
import { requirePagePermission } from "@/lib/auth/session";
import { formatDate, todayVN } from "@/lib/format";
import { PageHeader } from "@/components/layout/page-header";
import { ImportRevenueCost } from "./import-revenue-cost";

export const metadata: Metadata = { title: "Nhập doanh thu và chi phí từ Excel" };

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const YMD = /^\d{4}-\d{2}-\d{2}$/;

export default async function Page({ searchParams }: { searchParams: Promise<SP> }) {
  await requirePagePermission("reports.view", "receivables.view", "expenses.view");
  const raw = await searchParams;
  const today = todayVN();
  const tu = YMD.test(one(raw.tu) ?? "") ? one(raw.tu)! : `${today.slice(0, 8)}01`;
  const den = YMD.test(one(raw.den) ?? "") ? one(raw.den)! : today;
  const a = raw.a === undefined ? [] : Array.isArray(raw.a) ? raw.a : [raw.a];
  const filters = { tu, den, kh: one(raw.kh), xe: one(raw.xe), tx: one(raw.tx), q: one(raw.q), a };
  const back = new URLSearchParams();
  for (const [k, v] of Object.entries(raw)) for (const x of Array.isArray(v) ? v : v ? [v] : []) back.append(k, x);
  const backHref = `/bao-cao/nhap-thu-chi${back.size ? `?${back.toString()}` : ""}`;
  const rangeText = tu === den ? `ngày ${formatDate(tu)}` : `từ ${formatDate(tu)} đến ${formatDate(den)}`;
  const filtered = Boolean(filters.kh || filters.xe || filters.tx || filters.q || a.length);

  return (
    <>
      <Link href={backHref} className="mb-2 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ChevronLeft className="size-4" /> Nhập doanh thu và chi phí
      </Link>
      <PageHeader
        title="Nhập doanh thu và chi phí từ Excel"
        description="Cập nhật đơn giá, % dầu, phí thu khách, chi phí 3PL, chi phí đầu ra và trường bổ sung của các chuyến đã có, tìm theo Mã chuyến. Không giới hạn tháng, chuyến đã hoàn thành vẫn sửa được. Cột công thức (Tiền dầu, Tổng cước, Doanh thu, Chi phí, Lời/lỗ…) phần mềm tự tính, không nhập."
      />
      <ImportRevenueCost filters={filters} rangeText={`${rangeText}${filtered ? " (theo bộ lọc đang chọn)" : ""}`} backHref={backHref} />
    </>
  );
}
