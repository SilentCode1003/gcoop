var express = require("express");
var router = express.Router();
const { Query } = require("./../database/config/db.js");

// Column of the payments table that holds the loan id.
// The schema sheet spelled it p_load_id, but the real column is p_loan_id.
// If it is ever renamed, change it here, in one place.
const PAYMENT_LOAN_COLUMN = "p_loan_id";

router.get("/", function (req, res, next) {
  res.render("layout/main-layout", {
    body: "../pages/dashboard-page.ejs",
    title: "Dashboard",
    pageStyle: "dashboard.css",
    pageScript: "../scripts/dashboard-script.ejs",
    roleName: req.session.roleName
  });
});

// ======================================================
// DASHBOARD: LOAD ALL DASHBOARD DATA
// GET /dashboard/load-dashboard
// ======================================================

router.get("/load-dashboard", async (req, res) => {
    try {

        // Query() returns the rows directly (an array), like in the other routes
        const rowsOf = (result) => (Array.isArray(result) ? result : []);

        const [
            memberRows,
            monthlyRows,
            memberPaymentRows,
            overdueRows,
            balanceRows
        ] = await Promise.all([

            // --------------------------------------------------
            // 1. TOTAL MEMBERS
            // Counted from the master_members table.
            // --------------------------------------------------

            Query(`
                SELECT COUNT(*) AS totalMembers
                FROM master_members
            `, []),


            // --------------------------------------------------
            // 2. MONTHLY DEPOSITS
            // Savings deposits (savings_ledger) for the latest 12
            // calendar months, starting on the 1st of the month so
            // the first month is complete.
            // --------------------------------------------------

            Query(`
                SELECT
                    DATE_FORMAT(sl.sl_create_date, '%b %Y') AS month,
                    DATE_FORMAT(sl.sl_create_date, '%Y-%m') AS monthKey,
                    SUM(sl.sl_amount) AS total

                FROM savings_ledger sl

                WHERE
                    sl.sl_transaction_type = 'DEPOSIT'
                    AND sl.sl_create_date >= DATE_FORMAT(
                        DATE_SUB(CURDATE(), INTERVAL 11 MONTH),
                        '%Y-%m-01'
                    )

                GROUP BY
                    DATE_FORMAT(sl.sl_create_date, '%Y-%m'),
                    DATE_FORMAT(sl.sl_create_date, '%b %Y')

                ORDER BY monthKey ASC
            `, []),


            // --------------------------------------------------
            // 3. DEPOSITS BY MEMBER
            // Total savings deposits of each member (all time).
            // Used by the Deposits by Member pie chart.
            // --------------------------------------------------

            Query(`
                SELECT
                    mm.mm_id AS memberid,
                    mm.mm_fullname AS name,
                    SUM(sl.sl_amount) AS total

                FROM savings_ledger sl

                INNER JOIN master_members mm
                    ON mm.mm_id = sl.sl_savings_id

                WHERE sl.sl_transaction_type = 'DEPOSIT'

                GROUP BY
                    mm.mm_id,
                    mm.mm_fullname

                HAVING SUM(sl.sl_amount) > 0

                ORDER BY total DESC
            `, []),


            // --------------------------------------------------
            // 4. OVERDUE PAYMENTS
            // Open loans with past due dates and unpaid balance.
            // The due date is returned as plain text (YYYY-MM-DD)
            // so time zones can never shift it by a day.
            // --------------------------------------------------

            Query(`
                SELECT
                    b.b_borrower_id AS borrowerid,
                    b.b_full_name AS fullname,
                    COALESCE(b.b_phone, b.b_email) AS contact,

                    l.l_loan_id AS loanid,
                    l.l_loan_code AS loanno,
                    DATE_FORMAT(l.l_due_date, '%Y-%m-%d') AS duedate,

                    DATEDIFF(
                        CURDATE(),
                        l.l_due_date
                    ) AS daysoverdue,

                    GREATEST(
                        l.l_total_due -
                        COALESCE(
                            SUM(
                                CASE
                                    WHEN p.p_is_voided = 0
                                    THEN p.p_amount_paid
                                    ELSE 0
                                END
                            ),
                            0
                        ),
                        0
                    ) AS amountdue

                FROM loans l

                INNER JOIN borrowers b
                    ON b.b_borrower_id = l.l_borrower_id

                LEFT JOIN payments p
                    ON p.${PAYMENT_LOAN_COLUMN} = l.l_loan_id

                WHERE
                    l.l_status = 'OPEN'
                    AND l.l_due_date IS NOT NULL
                    AND l.l_due_date < CURDATE()

                GROUP BY
                    b.b_borrower_id,
                    b.b_full_name,
                    b.b_phone,
                    b.b_email,
                    l.l_loan_id,
                    l.l_loan_code,
                    l.l_due_date,
                    l.l_total_due

                HAVING amountdue > 0

                ORDER BY
                    daysoverdue DESC,
                    amountdue DESC
            `, []),


            // --------------------------------------------------
            // 5. REMAINING LOAN BALANCES
            // --------------------------------------------------

            Query(`
                SELECT
                    b.b_borrower_id AS borrowerid,
                    b.b_full_name AS fullname,
                    COALESCE(b.b_phone, b.b_email) AS contact,

                    l.l_loan_id AS loanid,
                    l.l_loan_code AS loanno,

                    l.l_total_due AS totalloan,
                    DATE_FORMAT(l.l_due_date, '%Y-%m') AS monthKey,
                    DATE_FORMAT(l.l_due_date, '%b %Y') AS dueMonth,
                    DATE_FORMAT(l.l_due_date, '%Y-%m-%d') AS duedate,

                    COALESCE(
                        SUM(
                            CASE
                                WHEN p.p_is_voided = 0
                                THEN p.p_amount_paid
                                ELSE 0
                            END
                        ),
                        0
                    ) AS totalpaid,

                    GREATEST(
                        l.l_total_due -
                        COALESCE(
                            SUM(
                                CASE
                                    WHEN p.p_is_voided = 0
                                    THEN p.p_amount_paid
                                    ELSE 0
                                END
                            ),
                            0
                        ),
                        0
                    ) AS balance

                FROM loans l

                INNER JOIN borrowers b
                    ON b.b_borrower_id = l.l_borrower_id

                LEFT JOIN payments p
                    ON p.${PAYMENT_LOAN_COLUMN} = l.l_loan_id

                WHERE l.l_status = 'OPEN'

                GROUP BY
                    b.b_borrower_id,
                    b.b_full_name,
                    b.b_phone,
                    b.b_email,
                    l.l_loan_id,
                    l.l_loan_code,
                    l.l_total_due,
                    l.l_due_date

                HAVING balance > 0

                ORDER BY balance DESC
            `, [])
        ]);


        // --------------------------------------------------
        // 6. FORMAT DASHBOARD RESPONSE
        // --------------------------------------------------

        const members = rowsOf(memberRows);

        const dashboard = {

            totalMembers: Number(
                members[0]?.totalMembers || 0
            ),

            depositMonthly: rowsOf(monthlyRows).map(row => ({
                month: row.month,
                total: Number(row.total || 0)
            })),

            depositByMember: rowsOf(memberPaymentRows).map(row => ({
                name: row.name,
                total: Number(row.total || 0)
            })),

            overdueMembers: rowsOf(overdueRows).map(row => ({
                fullname: row.fullname,
                // borrowers has no employee id, so the contact (phone or email)
                // is shown under the name. employeeid is kept as an alias so the
                // dashboard script keeps working.
                employeeid: row.contact,
                contact: row.contact,
                loanno: row.loanno,
                duedate: row.duedate,
                daysoverdue: Number(row.daysoverdue || 0),
                amountdue: Number(row.amountdue || 0)
            })),

            balanceMembers: rowsOf(balanceRows).map(row => ({
                fullname: row.fullname,
                // borrowers has no employee id, so the contact (phone or email)
                // is shown under the name. employeeid is kept as an alias so the
                // dashboard script keeps working.
                employeeid: row.contact,
                contact: row.contact,
                loanno: row.loanno,
                monthKey: row.monthKey || "",
                dueMonth: row.dueMonth || "No due date",
                duedate: row.duedate || "",
                totalloan: Number(row.totalloan || 0),
                totalpaid: Number(row.totalpaid || 0),
                balance: Number(row.balance || 0)
            }))

        };


        return res.status(200).json(dashboard);

    } catch (error) {

        console.error("DASHBOARD ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to load dashboard information.",
            error: process.env.NODE_ENV === "development"
                ? error.message
                : undefined
        });

    }
});

module.exports = router;