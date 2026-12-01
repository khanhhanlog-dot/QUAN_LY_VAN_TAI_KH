"use client";
import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2, PackageX, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input, Label, Textarea } from "@/components/ui/input";
import { markFailedDelivery, undoFailedDelivery } from "@/app/(app)/dieu-phoi/actions";

/** 8 giờ sáng ngày mai theo giờ máy người dùng, dạng ô datetime-local */
function tomorrowMorning(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T08:00`;
}

/** Khách không nhận hàng: chuyến đã giao ghi Giao không thành, tạo chuyến giao lại */
export function FailedDeliveryDialog({ shipmentId, shipmentCode, compact }: { shipmentId: string; shipmentCode: string; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [pickup, setPickup] = useState("");
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className={compact ? "h-7 px-2 text-orange-700" : "text-orange-700"}
        onClick={() => {
          setReason("");
          setPickup(tomorrowMorning());
          setOpen(true);
        }}
        title="Khách không nhận hàng, xe chở về: ghi Giao không thành và tạo chuyến giao lại"
        aria-label="Khách không nhận – giao lại"
      >
        <PackageX />
        {compact ? " Giao lại" : " Khách không nhận – giao lại"}
      </Button>
      <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Khách không nhận hàng – chuyến {shipmentCode}</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-1.5 text-sm">
                <p>
                  Chuyến <b>{shipmentCode}</b> vẫn giữ trong danh sách, ghi <b>Giao không thành</b>. Chi phí đã nhập và lương chuyến của tài xế chạy chuyến này vẫn được
                  tính. Cước khách (đơn giá, phụ phí, hỗ trợ dầu) chuyển sang chuyến giao lại. Phí thu khách, chi hộ đã nhập trên chuyến này giữ nguyên, sửa tay nếu cần.
                </p>
                <p>
                  Phần mềm tạo <b>chuyến giao lại</b> trong cùng đơn (cùng khách, tuyến, số cont, hàng hóa), chưa có xe, tài xế. Phân công tài xế như chuyến thường, Giám
                  đốc duyệt nếu đang bật duyệt chuyến.
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor={`fd-reason-${shipmentId}`}>Lý do khách không nhận *</Label>
              <Textarea
                id={`fd-reason-${shipmentId}`}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={500}
                placeholder="Ví dụ: Kho đóng cửa, khách hẹn giao lại sáng mai"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`fd-pickup-${shipmentId}`}>Ngày giờ chạy chuyến giao lại</Label>
              <Input id={`fd-pickup-${shipmentId}`} type="datetime-local" value={pickup} onChange={(e) => setPickup(e.target.value)} />
              <p className="text-xs text-muted-foreground">Mặc định 8 giờ sáng ngày mai, sửa được sau ở chuyến giao lại.</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              Đóng
            </Button>
            <Button
              disabled={pending || reason.trim().length < 3}
              onClick={() =>
                start(async () => {
                  const at = pickup ? new Date(pickup) : null;
                  const r = await markFailedDelivery({
                    shipmentId,
                    reason,
                    pickupAt: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null,
                  });
                  if (!r.ok) return void toast.error(r.error);
                  toast.success(r.data?.shipment_code ? `Đã tạo chuyến giao lại ${r.data.shipment_code}. Phân công xe, tài xế cho chuyến này.` : r.message);
                  setOpen(false);
                  router.refresh();
                })
              }
            >
              {pending ? <Loader2 className="animate-spin" /> : <PackageX />} Ghi giao không thành, tạo chuyến giao lại
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Hoàn tác Giao không thành (bấm nhầm): chuyến giao lại chưa chạy chuyển sang Chuyến hủy, chuyến cũ lấy lại cước */
export function UndoFailedDeliveryButton({
  shipmentId,
  shipmentCode,
  redeliveryCode,
  compact,
}: {
  shipmentId: string;
  shipmentCode: string;
  redeliveryCode?: string | null;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className={compact ? "h-7 px-2" : undefined}
        onClick={() => setOpen(true)}
        title="Hoàn tác Giao không thành (bấm nhầm)"
        aria-label="Hoàn tác giao không thành"
      >
        <Undo2 />
        {compact ? null : " Hoàn tác giao không thành"}
      </Button>
      <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Hoàn tác giao không thành – {shipmentCode}</DialogTitle>
            <DialogDescription>
              Chuyến {shipmentCode} lấy lại cước khách như trước.
              {redeliveryCode ? ` Chuyến giao lại ${redeliveryCode} chuyển sang Chuyến hủy.` : ""} Chỉ hoàn tác được khi chuyến giao lại chưa chạy.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              Đóng
            </Button>
            <Button
              disabled={pending}
              onClick={() =>
                start(async () => {
                  const r = await undoFailedDelivery({ shipmentId });
                  if (!r.ok) return void toast.error(r.error);
                  toast.success(r.message);
                  setOpen(false);
                  router.refresh();
                })
              }
            >
              {pending ? <Loader2 className="animate-spin" /> : <Undo2 />} Hoàn tác
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Nhãn trên ô Trạng thái: Giao không thành → chuyến giao lại; chuyến giao lại → chuyến gốc */
export function FailedDeliveryNote({
  failedAt,
  reason,
  redeliveryId,
  redeliveryCode,
  redeliveryOf,
  redeliveryOfCode,
}: {
  failedAt?: string | null;
  reason?: string | null;
  redeliveryId?: string | null;
  redeliveryCode?: string | null;
  redeliveryOf?: string | null;
  redeliveryOfCode?: string | null;
}) {
  if (!failedAt && !redeliveryOf) return null;
  return (
    <div className="mt-0.5 basis-full space-y-0.5 text-xs">
      {failedAt ? (
        <div className="text-orange-700" title={reason ?? undefined}>
          Khách không nhận{reason ? `: ${reason}` : ""}
          {redeliveryId && redeliveryCode ? (
            <>
              {" · giao lại "}
              <Link href={`/chuyen-xe/${redeliveryId}`} className="font-medium underline">
                {redeliveryCode}
              </Link>
            </>
          ) : null}
        </div>
      ) : null}
      {redeliveryOf && redeliveryOfCode ? (
        <div className="text-orange-700">
          {"Giao lại của "}
          <Link href={`/chuyen-xe/${redeliveryOf}`} className="font-medium underline">
            {redeliveryOfCode}
          </Link>
        </div>
      ) : null}
    </div>
  );
}
