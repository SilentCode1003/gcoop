CREATE TABLE IF NOT EXISTS savings_ledger (
    sl_id               CHAR(36)      NOT NULL DEFAULT (UUID()) PRIMARY KEY,
    sl_savings_id       CHAR(36)      NOT NULL,
    sl_transaction_type ENUM(
                            'DEPOSIT',
                            'WITHDRAWAL',
                            'INTEREST_PAYOUT',
                            'PENALTY',
                            'ADJUSTMENT',
                            'TRANSFER'
                        )             NOT NULL,
    sl_amount           DECIMAL(15,2) NOT NULL,
    sl_balance_after    DECIMAL(15,2) NOT NULL,
    sl_reference_no     VARCHAR(50)   NOT NULL,
    sl_description      TEXT          NULL,
    sl_create_by        INT           NOT NULL,
    sl_create_date      DATETIME      NULL DEFAULT CURRENT_TIMESTAMP,

    UNIQUE KEY uq_sl_reference_no (sl_reference_no),
    INDEX idx_sl_savings_id (sl_savings_id),
    INDEX idx_sl_create_date (sl_create_date),
    CONSTRAINT fk_sl_savings FOREIGN KEY (sl_savings_id)
        REFERENCES member_savings(ms_id)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_sl_create_by FOREIGN KEY (sl_create_by)
        REFERENCES master_users(mu_id)
        ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;