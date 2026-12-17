CREATE TABLE IF NOT EXISTS member_savings (
    ms_id              CHAR(36)      NOT NULL DEFAULT (UUID()) PRIMARY KEY,
    ms_member_id       INT           NOT NULL,
    ms_current_balance DECIMAL(15,2) NOT NULL DEFAULT 0.00,
    ms_update_at       DATETIME      NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

    UNIQUE KEY uq_ms_member_id (ms_member_id),
    CONSTRAINT fk_ms_member FOREIGN KEY (ms_member_id)
        REFERENCES master_members(mm_id)
        ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;