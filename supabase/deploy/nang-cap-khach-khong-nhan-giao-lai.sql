-- =============================================================================
-- KHÁNH HÀ TMS – NÂNG CẤP CƠ SỞ DỮ LIỆU: Khách không nhận hàng: ghi Giao không thành, tạo chuyến giao lại, hoàn tác
-- Dán toàn bộ tệp vào Supabase → SQL Editor → Run. Chạy MỘT LẦN trên CSDL đang dùng.
-- Không xóa và không thêm dữ liệu nghiệp vụ. Tệp được ghép tự động – không sửa tay.
-- =============================================================================
begin;

do $$ begin
  if to_regprocedure('public.mark_failed_delivery(uuid,text,timestamptz)') is not null then
    raise exception 'CSDL đã được nâng cấp Khách không nhận hàng: ghi Giao không thành, tạo chuyến giao lại, hoàn tác trước đó, không cần chạy lại.';
  end if;
end $$;

-- >>> 20261201000078_failed_delivery_redeliver.sql
-- 0078: Khách không nhận hàng – giao lại (người dùng 2026-12-01).
-- Tài xế đã bấm hoàn thành nhưng khách không nhận, xe chở về, hôm sau tài xế khác giao lại.
-- Điều phối tự bấm "Khách không nhận – giao lại" trên chuyến đã giao:
--   * Chuyến cũ GIỮ NGUYÊN trạng thái đã giao (vẫn tính chi phí, lương chuyến tài xế đầu), ghi "Giao không thành",
--     bỏ cước khách (đơn giá, phụ phí, hỗ trợ dầu = 0). Phí thu khách / chi hộ đã nhập trên chuyến cũ giữ nguyên.
--   * Tự tạo chuyến giao lại cùng đơn: cùng khách, tuyến, hàng, trường bổ sung (số cont...), cước chuyển sang;
--     chưa có xe, tài xế (nháp) để điều phối phân công, Giám đốc duyệt như chuyến thường.
--   * Hoàn tác được khi chuyến giao lại chưa chạy: chuyến giao lại chuyển sang Chuyến hủy, chuyến cũ lấy lại cước.

alter table public.shipments
  add column if not exists failed_delivery_at timestamptz,
  add column if not exists failed_delivery_by uuid references public.profiles (id),
  add column if not exists failed_delivery_reason text,
  add column if not exists failed_delivery_prev jsonb,
  add column if not exists redelivery_of uuid references public.shipments (id);

create index if not exists shipments_redelivery_of_idx on public.shipments (redelivery_of) where redelivery_of is not null;

comment on column public.shipments.failed_delivery_at is 'Khách không nhận hàng: lúc điều phối ghi Giao không thành (chuyến vẫn ở trạng thái đã giao)';
comment on column public.shipments.failed_delivery_prev is 'Cước của chuyến trước khi ghi Giao không thành (để hoàn tác)';
comment on column public.shipments.redelivery_of is 'Chuyến giao lại: chuyến giao không thành gốc';

/**
 * Ghi chuyến đã giao là "Giao không thành" và tạo chuyến giao lại.
 * p_pickup_at: ngày giờ nhận hàng của chuyến giao lại (trống = 8 giờ sáng ngày mai, giờ Việt Nam).
 * Trả về id, mã chuyến giao lại.
 */
create or replace function public.mark_failed_delivery(p_shipment_id uuid, p_reason text, p_pickup_at timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.shipments;
  n public.shipments;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_pickup timestamptz;
  v_seq integer;
begin
  if not (private.has_perm('dispatch.update') or private.has_perm('shipments.update')) then
    raise exception 'Bạn không có quyền sửa chuyến' using errcode = '42501';
  end if;
  if length(v_reason) < 3 then
    raise exception 'Nhập lý do (ít nhất 3 ký tự), ví dụ: Kho đóng cửa, khách hẹn giao lại ngày mai' using errcode = '22023';
  end if;
  select * into s from public.shipments where id = p_shipment_id for update;
  if s.id is null then
    raise exception 'Không tìm thấy chuyến' using errcode = 'P0001';
  end if;
  if s.status not in ('driver_completed', 'closed') then
    raise exception 'Chỉ ghi khách không nhận cho chuyến tài xế đã bấm hoàn thành. Chuyến chưa giao thì dùng nút Hủy chuyến hoặc Hủy nhận / đổi xe.' using errcode = '22023';
  end if;
  if s.failed_delivery_at is not null then
    raise exception 'Chuyến % đã ghi Giao không thành trước đó', s.shipment_code using errcode = '22023';
  end if;
  if s.receivable_id is not null then
    raise exception 'Chuyến % đã lập công nợ phải thu. Hủy phiếu công nợ trước rồi mới ghi khách không nhận.', s.shipment_code using errcode = '42501';
  end if;

  v_pickup := coalesce(p_pickup_at,
    ((((now() at time zone 'Asia/Ho_Chi_Minh')::date + 1)::timestamp + interval '8 hours') at time zone 'Asia/Ho_Chi_Minh'));
  select coalesce(max(sequence_in_order), 0) + 1 into v_seq from public.shipments where order_id = s.order_id;

  perform set_config('gha.audit_reason', 'Khách không nhận – giao lại: ' || left(v_reason, 400), true);

  insert into public.shipments (
    order_id, sequence_in_order, pickup_at, pickup_location_id, delivery_location_id,
    route_id, vehicle_type_id, price_list_id, unit_price, pricing_unit, quantity, surcharge_amount,
    fuel_support_rate, fuel_support_base, fuel_support_amount, fuel_support_rule_id, pricing_snapshot, notes, custom_fields,
    empty_return_location_id, offroute_return_location_id, pickup_phone, delivery_phone, pod_photo_required, redelivery_of
  ) values (
    s.order_id, v_seq, v_pickup, s.pickup_location_id, s.delivery_location_id,
    s.route_id, s.vehicle_type_id, s.price_list_id, s.unit_price, s.pricing_unit, s.quantity, s.surcharge_amount,
    s.fuel_support_rate, s.fuel_support_base, s.fuel_support_amount, s.fuel_support_rule_id, s.pricing_snapshot,
    left('Giao lại chuyến ' || s.shipment_code || ' (khách không nhận: ' || v_reason || ')' || coalesce(E'\n' || s.notes, ''), 2000),
    s.custom_fields,
    s.empty_return_location_id, s.offroute_return_location_id, s.pickup_phone, s.delivery_phone, s.pod_photo_required, s.id
  )
  returning * into n;

  insert into public.shipment_items (shipment_id, line_no, item_code, item_name, quantity, unit, note, custom_fields)
  select n.id, i.line_no, i.item_code, i.item_name, i.quantity, i.unit, i.note, i.custom_fields
  from public.shipment_items i where i.shipment_id = s.id;

  update public.shipments
     set failed_delivery_at = now(),
         failed_delivery_by = auth.uid(),
         failed_delivery_reason = left(v_reason, 500),
         failed_delivery_prev = jsonb_build_object(
           'unit_price', s.unit_price, 'surcharge_amount', s.surcharge_amount,
           'fuel_support_amount', s.fuel_support_amount, 'delivery_result', s.delivery_result),
         unit_price = 0,
         surcharge_amount = 0,
         fuel_support_amount = 0,
         delivery_result = 'failed'
   where id = s.id;

  update public.transport_orders set status = 'open' where id = s.order_id and status = 'completed';

  return jsonb_build_object('ok', true, 'id', n.id, 'shipment_code', n.shipment_code);
end;
$$;
revoke all on function public.mark_failed_delivery(uuid, text, timestamptz) from public, anon;
grant execute on function public.mark_failed_delivery(uuid, text, timestamptz) to authenticated;

/**
 * Hoàn tác "Giao không thành" (bấm nhầm): chuyến giao lại chưa chạy thì chuyển sang Chuyến hủy, chuyến cũ lấy lại cước.
 */
create or replace function public.undo_failed_delivery(p_shipment_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.shipments;
  r public.shipments;
  v_prev jsonb;
begin
  if not (private.has_perm('dispatch.update') or private.has_perm('shipments.update')) then
    raise exception 'Bạn không có quyền sửa chuyến' using errcode = '42501';
  end if;
  select * into s from public.shipments where id = p_shipment_id for update;
  if s.id is null or s.failed_delivery_at is null then
    raise exception 'Chuyến chưa ghi Giao không thành' using errcode = '22023';
  end if;
  if s.receivable_id is not null then
    raise exception 'Chuyến % đã lập công nợ phải thu, không hoàn tác được. Hủy phiếu công nợ trước.', s.shipment_code using errcode = '42501';
  end if;
  select * into r from public.shipments
   where redelivery_of = s.id and status <> 'cancelled'
   order by created_at desc limit 1 for update;
  if r.id is not null and r.status not in ('draft', 'assigned', 'accepted') then
    raise exception 'Chuyến giao lại % đã chạy hoặc đã giao, không hoàn tác được', r.shipment_code using errcode = '22023';
  end if;
  if r.id is not null and r.receivable_id is not null then
    raise exception 'Chuyến giao lại % đã lập công nợ, không hoàn tác được', r.shipment_code using errcode = '42501';
  end if;

  perform set_config('gha.audit_reason', 'Hoàn tác giao không thành chuyến ' || s.shipment_code, true);

  if r.id is not null then
    update public.shipment_assignments set response = 'superseded', responded_at = now()
     where shipment_id = r.id and response in ('pending', 'accepted');
    update public.shipments
       set status = 'cancelled', cancel_reason = 'Hoàn tác giao không thành chuyến ' || s.shipment_code
     where id = r.id;
  end if;

  v_prev := coalesce(s.failed_delivery_prev, '{}'::jsonb);
  update public.shipments
     set unit_price = coalesce((v_prev ->> 'unit_price')::numeric, unit_price),
         surcharge_amount = coalesce((v_prev ->> 'surcharge_amount')::numeric, surcharge_amount),
         fuel_support_amount = coalesce((v_prev ->> 'fuel_support_amount')::numeric, fuel_support_amount),
         delivery_result = case when v_prev ? 'delivery_result' then v_prev ->> 'delivery_result' else delivery_result end,
         failed_delivery_at = null,
         failed_delivery_by = null,
         failed_delivery_reason = null,
         failed_delivery_prev = null
   where id = s.id;

  return jsonb_build_object('ok', true, 'cancelled_code', r.shipment_code);
end;
$$;
revoke all on function public.undo_failed_delivery(uuid) from public, anon;
grant execute on function public.undo_failed_delivery(uuid) to authenticated;

-- Danh sách chuyến (Điều phối, Quản lý chuyến): thêm Giao không thành / Giao lại (cột mới đặt cuối view)
create or replace view public.shipment_list with (security_invoker = true) as
select
  s.id, s.shipment_code, s.order_id, o.order_code, s.sequence_in_order,
  o.customer_id, c.name as customer_name, c.code as customer_code,
  s.pickup_at, s.expected_delivery_at,
  s.pickup_location_id, pl.name as pickup_name,
  s.delivery_location_id, dl.name as delivery_name,
  s.vehicle_type_id, vt.name as vehicle_type_name,
  s.vehicle_id, v.plate_number,
  s.driver_id, d.full_name as driver_name, d.code as driver_code,
  s.price_list_id, s.unit_price, s.pricing_unit, s.quantity, s.freight_amount, s.surcharge_amount,
  s.fuel_support_rate, s.fuel_support_base, s.fuel_support_amount,
  s.freight_amount + s.surcharge_amount + s.fuel_support_amount + s.extra_fee_amount as total_revenue,
  s.status, s.document_status, s.settlement_status,
  s.notes, s.version, s.created_at, s.updated_at,
  s.custom_fields, o.custom_fields as order_custom_fields,
  s.vehicle_day_order,
  s.extra_fee_amount, s.pass_through_amount,
  s.freight_amount + s.surcharge_amount + s.fuel_support_amount + s.extra_fee_amount + s.pass_through_amount as amount_due,
  s.dispatch_approval, s.dispatch_approval_request_id,
  s.dispatch_reject_reason,
  (s.dispatch_approval = 'pending' and s.dispatch_approval_request_id is not null
     and private.can_approve(s.dispatch_approval_request_id)) as can_approve_dispatch,
  coalesce(ft.transport_fee, s.freight_amount + s.surcharge_amount + s.fuel_support_amount) as transport_fee,
  coalesce(ft.pass_through_fee, 0) as pass_through_fee,
  coalesce(ft.declaration_fee, 0) as declaration_fee,
  coalesce(ft.loading_fee, 0) as loading_fee,
  coalesce(ft.other_fee, 0) as other_fee,
  pl.name || ' → ' || dl.name as route_label,
  s.trip_order,
  s.empty_return_location_id, er.name as empty_return_name,
  s.offroute_return_location_id, orl.name as offroute_return_name,
  s.plan_id, tp.code as plan_code,
  coalesce(s.pickup_phone, pl.phone) as pickup_phone,
  coalesce(s.delivery_phone, dl.phone) as delivery_phone,
  s.delivery_days,
  private.shipment_work_days(s.pickup_at, s.expected_delivery_at, s.delivery_days) as work_days,
  s.failed_delivery_at, s.failed_delivery_reason,
  s.redelivery_of, rof.shipment_code as redelivery_of_code,
  rd.id as redelivery_id, rd.shipment_code as redelivery_code
from public.shipments s
join public.transport_orders o on o.id = s.order_id
left join public.customers c on c.id = o.customer_id
left join public.locations pl on pl.id = s.pickup_location_id
left join public.locations dl on dl.id = s.delivery_location_id
left join public.vehicle_types vt on vt.id = s.vehicle_type_id
left join public.vehicles v on v.id = s.vehicle_id
left join public.drivers d on d.id = s.driver_id
left join public.locations er on er.id = s.empty_return_location_id
left join public.locations orl on orl.id = s.offroute_return_location_id
left join public.transport_plans tp on tp.id = s.plan_id
left join public.shipments rof on rof.id = s.redelivery_of
left join lateral (
  select x.id, x.shipment_code from public.shipments x
  where x.redelivery_of = s.id and x.status <> 'cancelled'
  order by x.created_at desc limit 1
) rd on s.failed_delivery_at is not null
left join lateral (select * from public.shipment_fee_role_totals t where t.shipment_id = s.id) ft on true;

commit;
