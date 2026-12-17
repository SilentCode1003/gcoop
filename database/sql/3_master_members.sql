CREATE TABLE IF NOT EXISTS master_members (
    mm_id            INT AUTO_INCREMENT PRIMARY KEY,
    mm_employee_id   VARCHAR(32)  NOT NULL,
    mm_fullname      VARCHAR(300) NOT NULL,
    mm_address       LONGTEXT     NOT NULL,
    mm_contact_no    VARCHAR(13)  NOT NULL,
    mm_register_date DATETIME     NULL DEFAULT CURRENT_TIMESTAMP,
    mm_register_by   VARCHAR(300) NOT NULL,

    UNIQUE KEY uq_mm_employee_id (mm_employee_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;