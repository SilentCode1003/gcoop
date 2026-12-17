CREATE TABLE IF NOT EXISTS master_users (
    mu_id        INT AUTO_INCREMENT PRIMARY KEY,
    mu_fullname  VARCHAR(300) NOT NULL,
    mu_role      INT          NOT NULL,
    mu_username  VARCHAR(300) NOT NULL,
    mu_password  LONGTEXT     NOT NULL,
    mu_create_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    mu_update_at DATETIME     NULL ON UPDATE CURRENT_TIMESTAMP,

    UNIQUE KEY uq_master_users_username (mu_username),
    CONSTRAINT fk_mu_role FOREIGN KEY (mu_role)
        REFERENCES master_roles(mr_id) ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Replace the placeholder password hash with a real bcrypt/argon2 hash from your app
INSERT INTO master_users (mu_fullname, mu_role, mu_username, mu_password)
VALUES (
    'System Administrator',
    (SELECT mr_id FROM master_roles WHERE mr_name = 'Admin'),
    'admin',
    '987cebacbab7ff9c4ac35488f70047e0'
);