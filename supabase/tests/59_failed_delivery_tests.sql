-- 0078: khách không nhận – giao lại: chuyến cũ giữ trạng thái đã giao, bỏ cước, tạo chuyến giao lại nháp; hoàn tác được
create temp table t_fd as
select s.id, s.order_id, s.status, s.unit_price, s.surcharge_amount, s.fuel_support_amount, s.freight_amount, s.custom_fields,
       (select count(*) from public.shipment_items i where i.shipment_id = s.id) as items
from public.shipments s
where s.status in ('driver_completed', 'closed') and s.receivable_id is null and s.unit_price > 0
order by s.created_at limit 1;
grant select on t_fd to authenticated;
select tests.assert((select count(*) from t_fd) = 1, 'Có chuyến đã giao chưa lập công nợ để kiểm thử');

select tests.login('00000000-0000-0000-0000-0000000000d1'); -- điều phối
set role authenticated;
select tests.assert_fails($$select public.mark_failed_delivery((select id from t_fd), 'ab')$$, 'Lý do quá ngắn bị chặn');
select tests.assert_fails($$select public.mark_failed_delivery((select id from public.shipments where status = 'draft' limit 1), 'Khách không nhận')$$,
  'Chuyến chưa giao không ghi khách không nhận được');
select public.mark_failed_delivery((select id from t_fd), 'Kho đóng cửa, khách hẹn mai');
select tests.assert((select status from public.shipments where id = (select id from t_fd)) = (select status from t_fd), 'Chuyến cũ giữ nguyên trạng thái đã giao');
select tests.assert((select failed_delivery_at is not null and delivery_result = 'failed' and unit_price = 0 and surcharge_amount = 0
                     and fuel_support_amount = 0 and freight_amount = 0 from public.shipments where id = (select id from t_fd)),
  'Chuyến cũ ghi Giao không thành, bỏ cước khách');
select tests.assert((select count(*) from public.shipments where redelivery_of = (select id from t_fd)) = 1, 'Tạo đúng một chuyến giao lại');
select tests.assert((select status = 'draft' and driver_id is null and vehicle_id is null and order_id = (select order_id from t_fd)
                     and unit_price = (select unit_price from t_fd) and fuel_support_amount = (select fuel_support_amount from t_fd)
                     and custom_fields = (select custom_fields from t_fd) and dispatch_approval = 'not_required'
                     and pickup_at > now()
                     from public.shipments where redelivery_of = (select id from t_fd)),
  'Chuyến giao lại: nháp, cùng đơn, chuyển cước, giữ trường bổ sung, ngày mai');
select tests.assert((select count(*) from public.shipment_items i join public.shipments n on n.id = i.shipment_id
                     where n.redelivery_of = (select id from t_fd)) = (select items from t_fd), 'Chép hàng hóa sang chuyến giao lại');
select tests.assert((select redelivery_code is not null and failed_delivery_reason is not null from public.shipment_list where id = (select id from t_fd)),
  'Danh sách chuyến thấy mã chuyến giao lại');
select tests.assert((select redelivery_of_code is not null from public.shipment_list where redelivery_of = (select id from t_fd)),
  'Chuyến giao lại thấy mã chuyến gốc');
select tests.assert_fails($$select public.mark_failed_delivery((select id from t_fd), 'Ghi lần hai')$$, 'Không ghi Giao không thành hai lần');

-- Hoàn tác
select public.undo_failed_delivery((select id from t_fd));
select tests.assert((select failed_delivery_at is null and unit_price = (select unit_price from t_fd)
                     and fuel_support_amount = (select fuel_support_amount from t_fd) and coalesce(delivery_result, '') <> 'failed'
                     from public.shipments where id = (select id from t_fd)), 'Hoàn tác: chuyến cũ lấy lại cước');
select tests.assert((select bool_and(status = 'cancelled') from public.shipments where redelivery_of = (select id from t_fd)),
  'Hoàn tác: chuyến giao lại sang Chuyến hủy');
select tests.assert_fails($$select public.undo_failed_delivery((select id from t_fd))$$, 'Không hoàn tác khi chưa ghi');

-- Ghi lại, chuyến giao lại đã chạy thì không hoàn tác
select public.mark_failed_delivery((select id from t_fd), 'Khách không nhận lần 2', now() + interval '1 day');
reset role;
update public.shipments set status = 'assigned', driver_id = (select id from public.drivers limit 1)
 where redelivery_of = (select id from t_fd) and status = 'draft';
update public.shipments set status = 'accepted' where redelivery_of = (select id from t_fd) and status = 'assigned';
update public.shipments set status = 'in_transit' where redelivery_of = (select id from t_fd) and status = 'accepted';
select tests.login('00000000-0000-0000-0000-0000000000d1');
set role authenticated;
select tests.assert_fails($$select public.undo_failed_delivery((select id from t_fd))$$, 'Chuyến giao lại đã chạy thì không hoàn tác');
reset role;

select tests.login('00000000-0000-0000-0000-0000000000b1'); -- tài xế / người không có quyền sửa chuyến
set role authenticated;
select tests.assert_fails($$select public.mark_failed_delivery((select id from public.shipments where status = 'driver_completed' and failed_delivery_at is null limit 1), 'Khách không nhận')$$,
  'Không có quyền sửa chuyến thì không ghi được');
reset role;
drop table t_fd;
do $$ begin raise notice 'TẤT CẢ KIỂM THỬ KHÁCH KHÔNG NHẬN – GIAO LẠI ĐỀU ĐẠT'; end $$;
