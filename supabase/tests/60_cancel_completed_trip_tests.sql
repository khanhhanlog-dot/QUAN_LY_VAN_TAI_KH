-- 0079: hủy chuyến đã hoàn thành (chạy trùng), chặn khi công nợ / bảng lương, khôi phục đúng trạng thái
create temp table t_cc as
select s.id, s.status, s.driver_id, s.vehicle_id, s.completed_at, s.pickup_at
from public.shipments s
where s.status in ('driver_completed', 'closed') and s.receivable_id is null and s.driver_id is not null and s.failed_delivery_at is null
  and s.redelivery_of is null
  and not exists (select 1 from public.payables ap where ap.shipment_id = s.id and ap.status <> 'cancelled' and ap.paid_amount > 0)
  and not exists (select 1 from public.driver_payrolls p where p.driver_id = s.driver_id and p.status not in ('cancelled', 'rejected')
                    and p.period_month in (date_trunc('month', coalesce(s.completed_at, s.pickup_at) at time zone 'Asia/Ho_Chi_Minh')::date,
                                           date_trunc('month', s.pickup_at at time zone 'Asia/Ho_Chi_Minh')::date))
order by s.created_at limit 1;
grant select on t_cc to authenticated;
select tests.assert((select count(*) from t_cc) = 1, 'Có chuyến đã giao chưa lập công nợ, chưa có bảng lương để kiểm thử');

select tests.login('00000000-0000-0000-0000-0000000000c1'); -- kế toán: không có quyền hủy
set role authenticated;
select tests.assert_fails($$select public.cancel_shipment((select id from t_cc), 'Chạy trùng chuyến')$$, 'Kế toán không hủy được chuyến đã giao');
reset role;

-- Bảng lương tháng đó đã lập thì chặn
insert into public.driver_payrolls (code, driver_id, period_month)
select 'BL-TEST-79', driver_id, date_trunc('month', coalesce(completed_at, pickup_at) at time zone 'Asia/Ho_Chi_Minh')::date from t_cc;
select tests.login('00000000-0000-0000-0000-0000000000d1'); -- điều phối
set role authenticated;
select tests.assert_fails($$select public.cancel_shipment((select id from t_cc), 'Chạy trùng chuyến')$$, 'Bảng lương tháng đã lập thì không hủy được');

reset role;
update public.driver_payrolls set status = 'cancelled', cancel_reason = 'Kiểm thử' where driver_id = (select driver_id from t_cc) and status = 'pending';

select tests.login('00000000-0000-0000-0000-0000000000d1');
set role authenticated;
select tests.assert_fails($$select public.cancel_shipment((select id from t_cc), 'ab')$$, 'Lý do quá ngắn bị chặn');
select public.cancel_shipment((select id from t_cc), 'Điều phối tạo trùng chuyến, chuyến sau đã giao');
select tests.assert((select status = 'cancelled' and cancelled_from_status = (select status from t_cc) and cancel_reason like 'Điều phối tạo trùng%'
                     and driver_id = (select driver_id from t_cc) and vehicle_id is not distinct from (select vehicle_id from t_cc)
                     from public.shipments where id = (select id from t_cc)), 'Chuyến đã giao chuyển sang Đã hủy, giữ xe, tài xế, nhớ trạng thái cũ');
select tests.assert_fails($$select public.cancel_shipment((select id from t_cc), 'Hủy lần hai')$$, 'Không hủy hai lần');

-- Khôi phục: trở lại đúng trạng thái đã giao / đã đóng
select public.restore_shipment((select id from t_cc));
select tests.assert((select status = (select status from t_cc) and cancelled_from_status is null and cancel_reason is null
                     and driver_id = (select driver_id from t_cc) from public.shipments where id = (select id from t_cc)),
  'Khôi phục trả chuyến về trạng thái đã giao, giữ tài xế');
reset role;

-- Chuyến đã lập công nợ thì chặn
select tests.assert(exists (select 1 from public.receivables), 'Có phiếu công nợ để kiểm thử');
update public.shipments set receivable_id = (select id from public.receivables limit 1) where id = (select id from t_cc);
select tests.login('00000000-0000-0000-0000-0000000000d1');
set role authenticated;
select tests.assert_fails($$select public.cancel_shipment((select id from t_cc), 'Chạy trùng chuyến')$$, 'Chuyến đã lập công nợ thì không hủy được');
reset role;
update public.shipments set receivable_id = null where id = (select id from t_cc);

-- Chuyến chưa chạy vẫn hủy như cũ, khôi phục về nháp
select tests.login('00000000-0000-0000-0000-0000000000d1');
set role authenticated;
select public.cancel_shipment((select id from public.shipments where status = 'draft' order by created_at desc limit 1), 'Khách hủy');
reset role;
drop table t_cc;
do $$ begin raise notice 'TẤT CẢ KIỂM THỬ HỦY CHUYẾN ĐÃ HOÀN THÀNH ĐỀU ĐẠT'; end $$;
