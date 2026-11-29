create table if not exists iam_admin_setup (
    id integer primary key check (id = 1),
    user_account_id uuid,
    username varchar(255),
    provider_subject varchar(255),
    user_source varchar(16),
    authorization_seeded_at timestamp with time zone,
    completed_at timestamp with time zone
);

insert into iam_admin_setup (id) values (1) on conflict (id) do nothing;

-- Hibernate creates the IAM read-model table after Flyway on a fresh installation.
do $$
begin
    if to_regclass('user_role_assignment_catalog') is not null then
        update iam_admin_setup
        set completed_at = current_timestamp
        where id = 1 and completed_at is null and user_account_id is null
          and exists (select 1 from user_role_assignment_catalog where upper(role_code) = 'ADMIN');
    end if;
end
$$;
