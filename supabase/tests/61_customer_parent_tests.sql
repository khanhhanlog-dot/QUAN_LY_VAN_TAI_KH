-- 0080: khách hàng công ty mẹ / công ty con (2 cấp, không tự trỏ mình)
insert into public.customers (code, name) values ('KH-ME-80', 'Công ty mẹ thử'), ('KH-CON1-80', 'Công ty con 1 thử'), ('KH-CON2-80', 'Công ty con 2 thử'), ('KH-CHAU-80', 'Cấp 3 thử');
update public.customers set parent_customer_id = (select id from public.customers where code = 'KH-ME-80') where code in ('KH-CON1-80', 'KH-CON2-80');
select tests.assert((select count(*) from public.customers where parent_customer_id = (select id from public.customers where code = 'KH-ME-80')) = 2, 'Gắn 2 công ty con vào công ty mẹ');
select tests.assert_fails($$update public.customers set parent_customer_id = id where code = 'KH-CHAU-80'$$, 'Không chọn chính mình làm công ty mẹ');
select tests.assert_fails($$update public.customers set parent_customer_id = (select id from public.customers where code = 'KH-CON1-80') where code = 'KH-CHAU-80'$$, 'Công ty con không làm công ty mẹ được (chỉ 2 cấp)');
select tests.assert_fails($$update public.customers set parent_customer_id = (select id from public.customers where code = 'KH-CHAU-80') where code = 'KH-ME-80'$$, 'Công ty mẹ đang có con không làm công ty con được');
select tests.assert_fails($$delete from public.customers where code = 'KH-ME-80'$$, 'Không xóa công ty mẹ khi còn công ty con');
update public.customers set parent_customer_id = null where code in ('KH-CON1-80', 'KH-CON2-80');
delete from public.customers where code in ('KH-ME-80', 'KH-CON1-80', 'KH-CON2-80', 'KH-CHAU-80');
select tests.assert(not exists (select 1 from public.customers where code like 'KH-%-80'), 'Dọn dữ liệu thử');
