-- 0077: sửa % dầu của chuyến đã lập công nợ, công nợ tự cộng/trừ phần chênh lệch
create temp table t_bf as
select s.id, s.receivable_id, s.fuel_support_amount as old_fuel, r.amount as old_amount, round(s.unit_price * s.quantity, 0) as freight
from public.shipments s join public.receivables r on r.id = s.receivable_id
where r.status in ('open', 'partial') and s.unit_price > 0
order by s.created_at limit 1;
grant select on t_bf to authenticated;
select tests.assert((select count(*) from t_bf) = 1, 'Có chuyến đã lập công nợ để kiểm thử');

select tests.login('00000000-0000-0000-0000-0000000000a2'); -- admin
set role authenticated;
-- Sửa thẳng vẫn bị khóa như cũ
select tests.assert_fails($$update public.shipments set fuel_support_rate = 5, fuel_support_base = 'freight_revenue' where id = (select id from t_bf)$$, 'Sửa giá thẳng chuyến đã lập công nợ vẫn bị chặn');
select public.set_billed_shipment_fuel_rate((select id from t_bf), 10);
select tests.assert((select fuel_support_rate from public.shipments where id = (select id from t_bf)) = 10, 'Đổi % dầu thành 10');
select tests.assert((select fuel_support_amount from public.shipments where id = (select id from t_bf)) = round((select freight from t_bf) * 10 / 100, 0), 'Tiền dầu tính lại theo 10%');
select tests.assert(
  (select amount from public.receivables where id = (select receivable_id from t_bf))
  = (select old_amount - old_fuel + round(freight * 10 / 100, 0) from t_bf), 'Công nợ cộng/trừ đúng phần chênh lệch tiền dầu');
select public.set_billed_shipment_fuel_rate((select id from t_bf), null);
select tests.assert((select fuel_support_rate is null and fuel_support_amount = 0 from public.shipments where id = (select id from t_bf)), 'Bỏ hỗ trợ dầu');
select tests.assert(
  (select amount from public.receivables where id = (select receivable_id from t_bf)) = (select old_amount - old_fuel from t_bf), 'Công nợ trừ hết tiền dầu');
select tests.assert_fails($$select public.set_billed_shipment_fuel_rate((select id from t_bf), 150)$$, '% dầu quá 100 bị chặn');
-- Cờ bỏ qua khóa không còn sau khi hàm chạy xong
select tests.assert_fails($$update public.shipments set unit_price = unit_price + 1 where id = (select id from t_bf)$$, 'Sau khi sửa % dầu, giá vẫn bị khóa');
reset role;

select tests.login('00000000-0000-0000-0000-0000000000d1'); -- điều phối (không có quyền lập công nợ)
set role authenticated;
select tests.assert_fails($$select public.set_billed_shipment_fuel_rate((select id from t_bf), 10)$$, 'Không có quyền công nợ thì không sửa được');
reset role;
drop table t_bf;
