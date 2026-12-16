alter table medol_inference_work add column observation_step integer not null default 0;
alter table medol_inference_work add column hint_sequence bigint not null default -1;
create index medol_inference_observation_due on medol_inference_work(action, lease_until, due_ms);
