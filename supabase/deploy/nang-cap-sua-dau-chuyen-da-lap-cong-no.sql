-- =============================================================================
-- KHÁNH HÀ TMS – NÂNG CẤP CƠ SỞ DỮ LIỆU: Sửa tỷ lệ hỗ trợ dầu của chuyến đã lập công nợ, công nợ tự cập nhật
-- Dán toàn bộ tệp vào Supabase → SQL Editor → Run. Chạy MỘT LẦN trên CSDL đang dùng.
-- Không xóa và không thêm dữ liệu nghiệp vụ. Tệp được ghép tự động – không sửa tay.
-- =============================================================================
begin;

do $$ begin
  if to_regprocedure('public.set_billed_shipment_fuel_rate(uuid,numeric)') is not null then
    raise exception 'CSDL đã được nâng cấp Sửa tỷ lệ hỗ trợ dầu của chuyến đã lập công nợ, công nợ tự cập nhật trước đó, không cần chạy lại.';
  end if;
end $$;

-- >>> 20261129000077_billed_fuel_rate.sql
-- 0077: Sửa % hỗ trợ dầu của chuyến ĐÃ LẬP CÔNG NỢ (người dùng 2026-11-29: nhiều chuyến cũ bị mặc định sai 39%).
-- Chỉ đổi % dầu (tiền dầu tự tính lại); tiền công nợ phải thu của phiếu tự cộng/trừ đúng phần chênh lệch.
-- Các giá khác của chuyến đã lập công nợ vẫn khóa như cũ (guard_billed_shipment).

-- Trigger khóa giá chuyến đã lập công nợ: bỏ qua khi đang chạy hàm sửa % dầu bên dưới (cờ trong giao dịch).
-- Thêm % dầu và cơ sở tính vào điều kiện khóa (trigger này chạy trước trigger tính tiền dầu nên trước đây đổi % lọt qua).
create or replace function private.guard_billed_shipment()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.receivable_id is not null and new.receivable_id is not distinct from old.receivable_id
     and coalesce(current_setting('app.billed_fuel_fix', true), '') <> 'on' and (
       new.unit_price, new.quantity, new.surcharge_amount, new.fuel_support_amount, new.extra_fee_amount, new.pass_through_amount,
       new.fuel_support_rate, new.fuel_support_base
     ) is distinct from (old.unit_price, old.quantity, old.surcharge_amount, old.fuel_support_amount, old.extra_fee_amount, old.pass_through_amount,
       old.fuel_support_rate, old.fuel_support_base) then
    raise exception 'Chuyến đã lập công nợ, không được sửa giá. Hủy phiếu công nợ trước.' using errcode = '42501';
  end if;
  if new.status = 'cancelled' and old.status <> 'cancelled' and old.receivable_id is not null then
    raise exception 'Chuyến đã lập công nợ, không hủy được. Hủy phiếu công nợ trước.' using errcode = '42501';
  end if;
  return new;
end;
$$;

/**
 * Sửa % hỗ trợ dầu của một chuyến đã lập công nợ phải thu: p_rate null = bỏ hỗ trợ dầu.
 * Tiền công nợ = tiền cũ + (tiền dầu mới − tiền dầu cũ); không cho thấp hơn số đã thu hoặc bằng 0.
 * Trả về mã phiếu công nợ, tiền dầu mới, tiền công nợ mới.
 */
create or replace function public.set_billed_shipment_fuel_rate(p_shipment_id uuid, p_rate numeric)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.shipments;
  r public.receivables;
  v_new_fuel numeric;
  v_amount numeric;
begin
  if not (private.has_perm('receivables.create') and (private.has_perm('shipments.update') or private.has_perm('dispatch.update'))) then
    raise exception 'Bạn không có quyền sửa giá chuyến đã lập công nợ' using errcode = '42501';
  end if;
  if p_rate is not null and (p_rate < 0 or p_rate > 100) then
    raise exception '%% hỗ trợ dầu từ 0 đến 100' using errcode = '22023';
  end if;
  select * into s from public.shipments where id = p_shipment_id for update;
  if not found then
    raise exception 'Không tìm thấy chuyến' using errcode = 'P0002';
  end if;
  if s.receivable_id is null then
    raise exception 'Chuyến chưa lập công nợ, sửa %% dầu như bình thường' using errcode = '22023';
  end if;
  select * into r from public.receivables where id = s.receivable_id for update;
  if r.status = 'cancelled' then
    raise exception 'Phiếu công nợ % đã hủy', r.code using errcode = '22023';
  end if;

  v_new_fuel := case
    when p_rate is null then 0
    else round(case coalesce(s.fuel_support_base, 'freight_revenue')
      when 'unit_price' then s.unit_price
      when 'total_revenue' then round(s.unit_price * s.quantity, 0) + s.surcharge_amount
      else round(s.unit_price * s.quantity, 0)
    end * p_rate / 100, 0)
  end;
  v_amount := r.amount + v_new_fuel - s.fuel_support_amount;
  if v_amount <= 0 then
    raise exception 'Sau khi sửa, phiếu công nợ % còn 0 đồng. Hủy phiếu công nợ rồi lập lại.', r.code using errcode = '22023';
  end if;
  if v_amount < r.paid_amount then
    raise exception 'Phiếu công nợ % đã thu % đồng, nhiều hơn số tiền sau khi sửa (% đồng).', r.code, r.paid_amount, v_amount using errcode = '22023';
  end if;

  perform set_config('app.billed_fuel_fix', 'on', true);
  update public.shipments
     set fuel_support_rate = p_rate,
         fuel_support_base = case when p_rate is null then null else coalesce(fuel_support_base, 'freight_revenue') end,
         fuel_support_amount = v_new_fuel
   where id = p_shipment_id;
  perform set_config('app.billed_fuel_fix', 'off', true);

  update public.receivables
     set amount = v_amount,
         status = case when paid_amount >= v_amount then 'paid' when paid_amount > 0 then 'partial' else 'open' end
   where id = r.id;

  return jsonb_build_object('receivable_code', r.code, 'fuel_amount', v_new_fuel, 'receivable_amount', v_amount);
end;
$$;

revoke all on function public.set_billed_shipment_fuel_rate(uuid, numeric) from public, anon;
grant execute on function public.set_billed_shipment_fuel_rate(uuid, numeric) to authenticated;

commit;
