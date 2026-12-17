CREATE TABLE IF NOT EXISTS master_denomination (
    md_id        INT AUTO_INCREMENT PRIMARY KEY,
    md_name      VARCHAR(300) NOT NULL,
    md_value     INT          NOT NULL,
    md_create_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    md_update_at DATETIME     NULL ON UPDATE CURRENT_TIMESTAMP,

    UNIQUE KEY uq_md_value (md_value)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO master_denomination (md_name, md_value) VALUES
    ('1 Peso Coin',    1),
    ('5 Pesos Coin',   5),
    ('10 Pesos Coin', 10),
    ('20 Pesos Coin', 20),
    ('50 Pesos Bill', 50),
    ('100 Pesos Bill', 100),
    ('200 Pesos Bill', 200),
    ('500 Pesos Bill', 500),
    ('1000 Pesos Bill', 1000);