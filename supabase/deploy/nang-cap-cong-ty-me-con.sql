-- =============================================================================
-- KHÁNH HÀ TMS – NÂNG CẤP CƠ SỞ DỮ LIỆU: Khách hàng công ty mẹ / công ty con, bảng kê cước in gộp theo công ty mẹ
-- Dán toàn bộ tệp vào Supabase → SQL Editor → Run. Chạy MỘT LẦN trên CSDL đang dùng.
-- Không xóa và không thêm dữ liệu nghiệp vụ. Tệp được ghép tự động – không sửa tay.
-- =============================================================================
begin;

do $$ begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'customers' and column_name = 'parent_customer_id') then
    raise exception 'CSDL đã được nâng cấp Khách hàng công ty mẹ / công ty con, bảng kê cước in gộp theo công ty mẹ trước đó, không cần chạy lại.';
  end if;
end $$;

-- >>> 20261220000080_customer_parent.sql
-- =============================================================================
-- KHÁNH HÀ TMS - 0080: Khách hàng công ty mẹ / công ty con (20/12/2026)
-- Người dùng: chạy cho 2 công ty con nhưng bảng kê cước phải in gộp theo công ty mẹ -> lúc lập bảng kê
-- chọn in gộp cả nhóm hoặc in riêng từng công ty con.
--   * customers.parent_customer_id: công ty mẹ của khách hàng (để trống = khách độc lập hoặc là công ty mẹ).
--   * Chỉ 2 cấp: công ty mẹ không được có công ty mẹ; khách đã có công ty con không được làm công ty con.
--   * Không chọn chính mình làm công ty mẹ. Không xóa được công ty mẹ khi còn công ty con.
-- Không đổi dữ liệu đang có.
-- =============================================================================

alter table public.customers add column if not exists parent_customer_id uuid references public.customers (id) on delete restrict;
comment on column public.customers.parent_customer_id is 'Công ty mẹ (trống = khách độc lập hoặc là công ty mẹ). Bảng kê cước in gộp theo công ty mẹ.';
alter table public.customers drop constraint if exists customers_parent_not_self;
alter table public.customers add constraint customers_parent_not_self check (parent_customer_id is null or parent_customer_id <> id);
create index if not exists customers_parent_idx on public.customers (parent_customer_id) where parent_customer_id is not null;

create or replace function private.customers_check_parent()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.parent_customer_id is null then
    return new;
  end if;
  if new.parent_customer_id = new.id then
    raise exception 'Không chọn chính khách hàng này làm công ty mẹ.' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.customers p where p.id = new.parent_customer_id and p.parent_customer_id is not null) then
    raise exception 'Công ty mẹ đã chọn đang là công ty con của khách khác. Chỉ chọn công ty mẹ ở cấp trên cùng.'
      using errcode = 'P0001';
  end if;
  if exists (select 1 from public.customers c where c.parent_customer_id = new.id) then
    raise exception 'Khách hàng này đang là công ty mẹ của khách khác nên không thể làm công ty con.'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists customers_check_parent on public.customers;
create trigger customers_check_parent
  before insert or update of parent_customer_id on public.customers
  for each row execute function private.customers_check_parent();

commit;
