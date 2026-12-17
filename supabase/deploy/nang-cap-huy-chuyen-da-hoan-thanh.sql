-- =============================================================================
-- KHÁNH HÀ TMS – NÂNG CẤP CƠ SỞ DỮ LIỆU: Hủy chuyến đã hoàn thành (chạy trùng), khôi phục đúng trạng thái đã giao
-- Dán toàn bộ tệp vào Supabase → SQL Editor → Run. Chạy MỘT LẦN trên CSDL đang dùng.
-- Không xóa và không thêm dữ liệu nghiệp vụ. Tệp được ghép tự động – không sửa tay.
-- =============================================================================
begin;

do $$ begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'shipments' and column_name = 'cancelled_from_status') then
    raise exception 'CSDL đã được nâng cấp Hủy chuyến đã hoàn thành (chạy trùng), khôi phục đúng trạng thái đã giao trước đó, không cần chạy lại.';
  end if;
end $$;

-- >>> 20261217000079_cancel_completed_trip.sql
-- =============================================================================
-- KHÁNH HÀ TMS - 0079: Hủy chuyến đã hoàn thành (17/12/2026)
-- Người dùng: tài xế đã bấm hoàn thành nhưng giao không được, hôm sau điều phối tạo thêm 1 chuyến khác
-- giao thành công -> chuyến đầu bị trùng, cần hủy.
--   * Nút Hủy chuyến dùng được cả với chuyến Đã giao / Đã đóng. Bắt buộc lý do, ghi nhật ký.
--   * Chặn khi chuyến đã lập công nợ khách, đã trả tiền nhà xe 3PL, hoặc bảng lương tài xế của tháng
--     hoàn thành chuyến (hay tháng nhận hàng) đã lập.
--   * Chuyến hủy KHÔNG tính cước khách và KHÔNG tính lương chuyến tài xế.
--     Chi phí tài xế đã ứng/chi cho chuyến (dầu, bốc xếp, vá vỏ...) GIỮ NGUYÊN: vẫn được hoàn vào lương
--     vì tiền đã thực chi. Muốn bỏ khoản nào thì hủy khoản chi phí đó riêng trên chuyến.
--     Tạm ứng không gắn chuyến nên không đổi. Công nợ 3PL chưa trả của chuyến tự hủy.
--   * Cont đã chở xong nên KHÔNG trả về Lập kế hoạch.
--   * Khôi phục (danh sách Chuyến hủy): chuyến trở lại đúng trạng thái Đã giao / Đã đóng, giữ xe, tài xế.
-- =============================================================================

alter table public.shipments add column if not exists cancelled_from_status text;
comment on column public.shipments.cancelled_from_status is 'Trạng thái trước khi hủy, chỉ ghi khi hủy chuyến đã giao / đã đóng (để khôi phục đúng)';

-- Chuyển trạng thái: thêm "đã giao / đã đóng -> đã hủy" (chỉ qua cancel_shipment) và chiều khôi phục ngược lại
create or replace function private.shipment_transition_allowed(from_s text, to_s text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select from_s = to_s or (from_s, to_s) in (
    ('draft', 'assigned'), ('draft', 'cancelled'),
    ('assigned', 'accepted'), ('assigned', 'draft'), ('assigned', 'cancelled'),
    ('accepted', 'in_transit'), ('accepted', 'assigned'), ('accepted', 'draft'), ('accepted', 'cancelled'),
    ('in_transit', 'driver_completed'), ('in_transit', 'cancelled'),
    ('driver_completed', 'in_transit'), ('driver_completed', 'closed'),
    ('closed', 'driver_completed')
  ) or (from_s = 'cancelled' and to_s = 'draft' and coalesce(current_setting('app.shipment_restore', true), '') = 'on')
    or (from_s = 'in_transit' and to_s = 'assigned' and coalesce(current_setting('app.shipment_unaccept', true), '') = 'on')
    or (from_s in ('driver_completed', 'closed') and to_s = 'cancelled' and coalesce(current_setting('app.cancel_completed', true), '') = 'on')
    or (from_s = 'cancelled' and to_s in ('driver_completed', 'closed') and coalesce(current_setting('app.shipment_restore', true), '') = 'on');
$$;

-- Bảng lương đã lập của tài xế cho tháng hoàn thành hoặc tháng nhận hàng của chuyến: trả "MM/YYYY của <tên>"
create or replace function private.completed_trip_payroll_lock(s public.shipments)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select to_char(p.period_month, 'MM/YYYY') || ' của tài xế ' || d.full_name
  from public.driver_payrolls p join public.drivers d on d.id = p.driver_id
  where s.driver_id is not null and p.driver_id = s.driver_id
    and p.status not in ('cancelled', 'rejected')
    and p.period_month in (
      date_trunc('month', coalesce(s.completed_at, s.pickup_at) at time zone 'Asia/Ho_Chi_Minh')::date,
      date_trunc('month', s.pickup_at at time zone 'Asia/Ho_Chi_Minh')::date)
  order by p.period_month
  limit 1;
$$;
revoke all on function private.completed_trip_payroll_lock(public.shipments) from public, anon;

create or replace function private.shipments_plan_on_cancel()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.transport_plans;
  r public.transport_plans;
  v_active integer;
begin
  -- Hủy chuyến đã hoàn thành (chạy trùng): cont đã chở xong, không trả về Lập kế hoạch
  if coalesce(current_setting('app.cancel_completed', true), '') = 'on' then
    return null;
  end if;
  select * into p from public.transport_plans where id = new.plan_id for update;
  if p.id is null or p.status <> 'ordered' then
    return null;
  end if;
  select count(*) into v_active from public.shipments where plan_id = p.id and status <> 'cancelled';
  -- Dòng "trả về" đang chờ của kế hoạch này (nếu đã có thì gom vào)
  select * into r from public.transport_plans where source_plan_id = p.id and status = 'planned' order by created_at limit 1 for update;

  perform set_config('app.plan_ordering', 'on', true);
  if v_active = 0 then
    -- Hủy hết: kế hoạch gốc trở về chưa tạo đơn với đủ số cont đã hủy
    update public.transport_plans
       set status = 'planned', container_qty = 1 + coalesce(r.container_qty, 0),
           order_count = 0, order_codes = null, ordered_at = null, ordered_by = null, order_pickup_date = null
     where id = p.id;
    if r.id is not null then
      update public.shipments set plan_id = p.id where plan_id = r.id;
      delete from public.transport_plans where id = r.id;
    end if;
  else
    if r.id is null then
      insert into public.transport_plans (customer_id, delivery_date, vehicle_type_id, payer_customer_id, empty_return_location_id, supplier_id,
        offroute_return_location_id, container_qty, pickup_location_id, delivery_location_id, route_name, trip_order, pickup_phone, delivery_phone,
        notes, custom_fields, source_plan_id)
      values (p.customer_id, p.delivery_date, p.vehicle_type_id, p.payer_customer_id, p.empty_return_location_id, p.supplier_id,
        p.offroute_return_location_id, 1, p.pickup_location_id, p.delivery_location_id, p.route_name, p.trip_order, p.pickup_phone, p.delivery_phone,
        concat_ws(' · ', 'Trả về từ kế hoạch ' || p.code || ' do hủy đơn', p.notes), p.custom_fields, p.id)
      returning * into r;
    else
      update public.transport_plans set container_qty = container_qty + 1 where id = r.id;
    end if;
    update public.shipments set plan_id = r.id where id = new.id;
  end if;
  perform set_config('app.plan_ordering', 'off', true);
  perform private.plan_sync_ordered(p.id);
  return null;
end;
$$;

-- Hủy chuyến (bắt buộc lý do, không xóa). Chuyến đã giao / đã đóng: kiểm tra công nợ, nhà xe, bảng lương.
create or replace function public.cancel_shipment(p_shipment_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.shipments;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_name text;
begin
  if not (private.has_perm('dispatch.delete') or private.has_perm('shipments.delete')) then
    raise exception 'Bạn không có quyền hủy chuyến' using errcode = '42501';
  end if;
  if length(v_reason) < 3 then
    raise exception 'Vui lòng nhập lý do hủy chuyến' using errcode = '22023';
  end if;
  select * into s from public.shipments where id = p_shipment_id for update;
  if s.id is null then
    raise exception 'Không tìm thấy chuyến' using errcode = 'P0001';
  end if;

  if s.status in ('draft', 'assigned', 'accepted', 'in_transit') then
    update public.shipment_assignments set response = 'superseded', responded_at = now()
    where shipment_id = s.id and response in ('pending', 'accepted');
    update public.shipments set status = 'cancelled', cancel_reason = v_reason, cancelled_from_status = null where id = s.id;
    return;
  end if;

  if s.status not in ('driver_completed', 'closed') then
    raise exception 'Chuyến % đã hủy rồi', s.shipment_code using errcode = '22023';
  end if;
  if s.receivable_id is not null then
    raise exception 'Chuyến % đã lập công nợ khách hàng, không hủy được. Hủy phiếu công nợ trước.', s.shipment_code using errcode = '22023';
  end if;
  if exists (select 1 from public.payables ap where ap.shipment_id = s.id and ap.status <> 'cancelled'
               and (ap.paid_amount > 0 or ap.status in ('partial', 'paid'))) then
    raise exception 'Chuyến % đã trả tiền cho nhà xe (công nợ phải trả), không hủy được. Hủy phiếu chi trả trước.', s.shipment_code using errcode = '22023';
  end if;
  v_name := private.completed_trip_payroll_lock(s);
  if v_name is not null then
    raise exception 'Bảng lương % đã lập (tính cả chuyến %). Hủy bảng lương đó trước rồi mới hủy chuyến.', v_name, s.shipment_code
      using errcode = '22023';
  end if;

  perform set_config('app.cancel_completed', 'on', true);
  perform set_config('gha.audit_reason', 'Hủy chuyến đã hoàn thành: ' || v_reason, true);
  update public.shipments
     set status = 'cancelled', cancel_reason = v_reason, cancelled_from_status = s.status
   where id = s.id;
  perform set_config('gha.audit_reason', '', true);
  perform set_config('app.cancel_completed', 'off', true);
  update public.shipment_status_history h set note = 'Hủy chuyến đã hoàn thành: ' || v_reason
   where h.id = (select max(id) from public.shipment_status_history where shipment_id = s.id and status_field = 'status' and to_status = 'cancelled');
end;
$$;
revoke all on function public.cancel_shipment(uuid, text) from public, anon;
grant execute on function public.cancel_shipment(uuid, text) to authenticated;

create or replace function public.restore_shipment(p_shipment_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.shipments;
  q public.transport_plans;
  parent public.transport_plans;
  v_code text;
  v_name text;
begin
  if not (private.has_perm('dispatch.delete') or private.has_perm('shipments.delete')) then
    raise exception 'Bạn không có quyền khôi phục chuyến' using errcode = '42501';
  end if;
  select * into s from public.shipments where id = p_shipment_id for update;
  if s.id is null then
    raise exception 'Không tìm thấy chuyến' using errcode = 'P0001';
  end if;
  if s.status <> 'cancelled' then
    raise exception 'Chuyến % không ở trạng thái đã hủy', s.shipment_code using errcode = '22023';
  end if;
  if s.receivable_id is not null then
    raise exception 'Chuyến % đã gắn công nợ, không khôi phục được', s.shipment_code using errcode = '22023';
  end if;

  -- Chuyến hoàn thành bị hủy (chạy trùng): trả về đúng trạng thái đã giao / đã đóng, giữ xe, tài xế
  if s.cancelled_from_status in ('driver_completed', 'closed') then
    v_name := private.completed_trip_payroll_lock(s);
    if v_name is not null then
      raise exception 'Bảng lương % đã lập. Khôi phục chuyến % sẽ làm thay đổi lương chuyến. Hủy bảng lương đó trước rồi mới khôi phục.',
        v_name, s.shipment_code using errcode = '22023';
    end if;
    update public.transport_orders set status = 'open' where id = s.order_id and status = 'cancelled';
    perform set_config('app.shipment_restore', 'on', true);
    update public.shipments
       set status = s.cancelled_from_status, cancelled_from_status = null,
           cancel_reason = null, cancelled_at = null, cancelled_by = null
     where id = s.id;
    perform set_config('app.shipment_restore', 'off', true);
    update public.shipment_status_history h set note = 'Khôi phục chuyến đã hoàn thành bị hủy'
     where h.id = (select max(id) from public.shipment_status_history where shipment_id = s.id and status_field = 'status' and to_status = s.cancelled_from_status);
    return jsonb_build_object('shipment_code', s.shipment_code, 'status', s.cancelled_from_status);
  end if;

  -- Cont đã trở về kế hoạch: lấy lại (chặn nếu kế hoạch đó đã tạo đơn mới cho cont này)
  if s.plan_id is not null then
    select * into q from public.transport_plans where id = s.plan_id for update;
    -- Chặn khi cont đã trở về kế hoạch và được tích tạo đơn lại (kế hoạch tạo đơn SAU lúc chuyến bị hủy).
    -- Chuyến hủy trước bản 0046 vẫn gắn kế hoạch "đã tạo đơn" cũ: cho khôi phục.
    if q.status = 'ordered' and q.ordered_at > coalesce(s.cancelled_at, '-infinity'::timestamptz) then
      raise exception 'Cont của chuyến % đã được tạo đơn lại từ kế hoạch % (%). Không khôi phục để tránh trùng đơn.', s.shipment_code, q.code, q.order_codes
        using errcode = '22023';
    end if;
  end if;

  update public.transport_orders set status = 'open' where id = s.order_id and status = 'cancelled';

  perform set_config('app.shipment_restore', 'on', true);
  update public.shipments
     set status = 'draft', driver_id = null, vehicle_id = null, vehicle_day_order = null,
         cancel_reason = null, cancelled_at = null, cancelled_by = null
   where id = s.id;
  perform set_config('app.shipment_restore', 'off', true);
  update public.shipment_status_history h set note = 'Khôi phục chuyến đã hủy'
   where h.id = (select max(id) from public.shipment_status_history where shipment_id = s.id and status_field = 'status' and to_status = 'draft');

  if q.id is not null and q.status = 'ordered' then
    perform private.plan_sync_ordered(q.id);
  elsif q.id is not null and q.status = 'planned' then
    if q.source_plan_id is not null then
      select * into parent from public.transport_plans where id = q.source_plan_id for update;
    end if;
    perform set_config('app.plan_ordering', 'on', true);
    if parent.id is not null and parent.status = 'ordered' then
      -- Gắn lại vào kế hoạch gốc đang chạy
      update public.shipments set plan_id = parent.id where id = s.id;
      if q.container_qty <= 1 then
        if not exists (select 1 from public.shipments where plan_id = q.id) then
          delete from public.transport_plans where id = q.id;
        end if;
      else
        update public.transport_plans set container_qty = container_qty - 1 where id = q.id;
      end if;
      perform set_config('app.plan_ordering', 'off', true);
      perform private.plan_sync_ordered(parent.id);
    elsif q.container_qty <= 1 then
      select order_code into v_code from public.transport_orders where id = s.order_id;
      update public.transport_plans
         set status = 'ordered', ordered_at = now(), ordered_by = auth.uid(), order_pickup_date = (s.pickup_at at time zone 'Asia/Ho_Chi_Minh')::date
       where id = q.id;
      perform set_config('app.plan_ordering', 'off', true);
      perform private.plan_sync_ordered(q.id);
    else
      update public.transport_plans set container_qty = container_qty - 1 where id = q.id;
      update public.shipments set plan_id = null where id = s.id;
      perform set_config('app.plan_ordering', 'off', true);
    end if;
  end if;

  return jsonb_build_object('shipment_code', s.shipment_code);
end;
$$;
revoke all on function public.restore_shipment(uuid) from public, anon;
grant execute on function public.restore_shipment(uuid) to authenticated;

commit;
