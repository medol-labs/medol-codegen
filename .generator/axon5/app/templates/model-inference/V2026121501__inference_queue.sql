create table if not exists medol_inference_work (
    task_id uuid not null,
    attempt_id uuid not null,
    action varchar(16) not null,
    due_ms bigint not null,
    lease_id uuid,
    lease_until bigint not null default 0,
    cancel_at varchar(40),
    receipt text,
    primary key (task_id, attempt_id)
);
create index if not exists medol_inference_due on medol_inference_work(due_ms, lease_until);
