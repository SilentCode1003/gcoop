CREATE TABLE IF NOT EXISTS master_routes (
    mr_id        INT AUTO_INCREMENT PRIMARY KEY,
    mr_name      VARCHAR(300) NOT NULL,
    mr_create_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    mr_update_at DATETIME     NULL ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_master_routes_name (mr_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO master_routes (mr_name) VALUES
    ('Members'),
    ('Users'),
    ('Roles'),
    ('Routes'),
    ('Loan Rates'),
    ('Denominations'),
    ('Member Savings'),
    ('Savings Ledger');