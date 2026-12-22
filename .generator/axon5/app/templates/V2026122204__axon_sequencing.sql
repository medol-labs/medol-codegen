-- Epoch is per processor, independent of process generations and allocation versions.
create table medol_axon_sequencing (
    cluster_id varchar(128) not null,
    application_id varchar(128) not null,
    processor_name text not null check (processor_name <> ''),
    effective_mode varchar(16) not null check (effective_mode in ('LEGACY','KEYED','SERIAL')),
    effective_digest varchar(64) not null check (effective_digest ~ '^[0-9a-f]{64}$'),
    epoch bigint not null check (epoch > 0),
    blocked boolean not null default false,
    primary key (cluster_id, application_id, processor_name)
);

alter table medol_axon_node add column sequencing_contracts jsonb;
alter table medol_axon_node add column sequencing_incarnation_id uuid;
-- Do not validate historical rows during upgrade. Every subsequent READY write
-- must attest the current process, including reuse of a stopped logical node.
alter table medol_axon_node add constraint medol_axon_ready_contracts check (
    state <> 'READY' or (sequencing_contracts is not null and sequencing_incarnation_id is not null
        and sequencing_incarnation_id=incarnation_id)
) not valid;

-- A block fences renewal. Reopening (including rollback) requires a new epoch
-- after the previous consumers have stopped. Never reset history by deleting a row.
create function medol_axon_guard_epoch() returns trigger language plpgsql as $$
begin
    if tg_op = 'DELETE' then
        raise exception 'Axon sequencing history cannot be deleted';
    end if;
    if (new.cluster_id,new.application_id,new.processor_name) is distinct from
       (old.cluster_id,old.application_id,old.processor_name) then
        raise exception 'Axon sequencing scope is immutable';
    end if;
    if new.blocked and (new.epoch,new.effective_mode,new.effective_digest) =
       (old.epoch,old.effective_mode,old.effective_digest) then
        return new;
    end if;
    if not old.blocked or new.blocked or new.epoch <> old.epoch + 1 then
        raise exception 'Axon sequencing requires a block and the next epoch';
    end if;
    if exists (
        select 1 from medol_axon_node
        where cluster_id=old.cluster_id and application_id=old.application_id
          and state in ('READY','DRAINING') and expires_at>clock_timestamp()
          and (sequencing_incarnation_id is distinct from incarnation_id or sequencing_contracts is null or jsonb_exists(sequencing_contracts,old.processor_name))
    ) then
        raise exception 'Axon sequencing still has live consumers';
    end if;
    return new;
end
$$;

create trigger medol_axon_guard_epoch before update or delete on medol_axon_sequencing
    for each row execute function medol_axon_guard_epoch();
