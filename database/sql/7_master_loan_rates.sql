CREATE TABLE IF NOT EXISTS master_loan_rates (
    mlr_id        INT AUTO_INCREMENT PRIMARY KEY,
    mlr_name      VARCHAR(300) NOT NULL,
    mlr_loan_rate DECIMAL(4,2) NOT NULL,
    mlr_create_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    mlr_update_at DATETIME     NULL ON UPDATE CURRENT_TIMESTAMP,

    UNIQUE KEY uq_mlr_name (mlr_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO master_loan_rates (mlr_name, mlr_loan_rate) VALUES
    ('Regular Loan (3%)',   3.00),
    ('Short-Term (5%)',     5.00),
    ('Medium-Term (9.08%)', 9.08),
    ('Special Loan (15%)', 15.00);