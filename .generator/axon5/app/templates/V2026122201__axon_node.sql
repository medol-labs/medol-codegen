-- One current process per logical node. Expiry is evaluated using the registry database clock.
create table if not exists medol_axon_node (
    cluster_id varchar(128) not null,
    application_id varchar(128) not null,
    node_id varchar(128) not null,
    generation bigint not null check (generation > 0),
    incarnation_id uuid not null,
    state varchar(16) not null check (state in ('STARTING', 'READY', 'DRAINING', 'STOPPED')),
    roles varchar(1024) not null,
    weight integer not null check (weight > 0),
    processor_catalog_digest varchar(64) not null,
    started_at timestamp with time zone not null,
    heartbeat_at timestamp with time zone not null,
    expires_at timestamp with time zone not null,
    primary key (cluster_id, application_id, node_id)
);
