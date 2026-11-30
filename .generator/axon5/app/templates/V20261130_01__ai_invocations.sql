CREATE TABLE medol_ai_invocation (
    invocation_id VARCHAR(512) PRIMARY KEY,
    fingerprint CHAR(64) NOT NULL,
    state TEXT NOT NULL
);
