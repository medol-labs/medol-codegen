alter table if exists user_account_catalog
    add column if not exists display_name varchar(255),
    add column if not exists contact_email varchar(255);
