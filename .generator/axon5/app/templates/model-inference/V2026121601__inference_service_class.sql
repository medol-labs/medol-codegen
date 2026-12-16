alter table if exists inference_task_list add column if not exists service_class varchar(32) default 'BATCH';
alter table if exists inference_task_detail add column if not exists service_class varchar(32) default 'BATCH';
alter table if exists inference_attempt_history add column if not exists service_class varchar(32) default 'BATCH';
alter table if exists inference_observation_catalog add column if not exists service_class varchar(32) default 'BATCH';
alter table if exists inference_result add column if not exists service_class varchar(32) default 'BATCH';
