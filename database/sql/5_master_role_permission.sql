CREATE TABLE IF NOT EXISTS master_role_permissions (
    mrp_id         INT AUTO_INCREMENT PRIMARY KEY,
    mrp_role_id    INT NOT NULL,
    mrp_route_id   INT NOT NULL,
    mrp_permission ENUM('view', 'write', 'all') NOT NULL DEFAULT 'view',
    mrp_create_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    mrp_update_at  DATETIME NULL ON UPDATE CURRENT_TIMESTAMP,

    UNIQUE KEY uq_role_route (mrp_role_id, mrp_route_id),
    CONSTRAINT fk_mrp_role FOREIGN KEY (mrp_role_id)
        REFERENCES master_roles(mr_id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT fk_mrp_route FOREIGN KEY (mrp_route_id)
        REFERENCES master_routes(mr_id) ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Admin gets 'all' on every route
INSERT INTO master_role_permissions (mrp_role_id, mrp_route_id, mrp_permission)
SELECT r.mr_id, rt.mr_id, 'all'
FROM master_roles r
CROSS JOIN master_routes rt
WHERE r.mr_name = 'Admin';

-- Treasurer: write access to core finance routes, view on dashboard
INSERT INTO master_role_permissions (mrp_role_id, mrp_route_id, mrp_permission)
SELECT r.mr_id, rt.mr_id,
    CASE WHEN rt.mr_name IN ('Members', 'Users', 'Roles', 'Routes', 'Loan Rates', 'Denominations', 'Member Savings', 'Savings Ledger') THEN 'write' ELSE 'view' END
FROM master_roles r
JOIN master_routes rt ON rt.mr_name IN ('Members', 'Users', 'Roles', 'Routes', 'Loan Rates', 'Denominations', 'Member Savings', 'Savings Ledger')
WHERE r.mr_name = 'Treasurer';