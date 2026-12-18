const express = require("express");
const path = require("path");
const fs = require("fs");
const PDFDocument = require("pdfkit");

const { Query } = require("../database/config/db.js");

const router = express.Router();

/*
 * LOAN LEDGER
 *
 * The ledger is built from your existing loans, payments and borrowers
 * tables (no extra table is needed):
 *
 *   DISBURSEMENT  one row per loan        amount = principal      (+ balance)
 *   INTEREST      one row per loan        amount = interest       (+ balance)
 *   PAYMENT       one row per payment     amount = amount paid    (- balance)
 *
 * Voided payments are left out. "Balance After" is the outstanding balance
 * of that loan after the transaction, so the last row of a loan equals
 * total due minus payments (the same figure the dashboard uses).
 */

// Column of the payments table that holds the loan id
const PAYMENT_LOAN_COLUMN = "p_loan_id";

const ALLOWED_TYPES = [
    "DISBURSEMENT",
    "PAYMENT",
    "INTEREST",
    "PENALTY",
    "ADJUSTMENT",
    "WAIVER"
];

// Types that INCREASE / DECREASE what the borrower owes
const INCREASE_TYPES = ["DISBURSEMENT", "INTEREST", "PENALTY"];
const DECREASE_TYPES = ["PAYMENT", "WAIVER"];

const COLORS = {
    red: "#A71920",
    darkRed: "#7F1118",
    darkerRed: "#4F0B10",
    gold: "#C6A15B",
    black: "#202020",
    text: "#292929",
    muted: "#707070",
    light: "#F5F5F5",
    border: "#E5E5E5",
    green: "#16834A",
    debit: "#C9363E",
    white: "#FFFFFF"
};

const round2 = (n) => Math.round(Number(n) * 100) / 100;

/* =========================================
   FILTER VALIDATION
========================================= */

function cleanFilters(query) {
    const filters = {
        q: String(query.q || "").trim().slice(0, 100),
        member: query.member ? Number(query.member) : null,
        type: String(query.type || "").toUpperCase(),
        from: String(query.from || ""),
        to: String(query.to || "")
    };

    if (
        filters.member !== null &&
        (!Number.isInteger(filters.member) || filters.member <= 0)
    ) {
        throw new Error("Invalid member filter.");
    }

    if (filters.type && !ALLOWED_TYPES.includes(filters.type)) {
        throw new Error("Invalid transaction type.");
    }

    function validDate(value) {
        if (!value) return true;

        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
            return false;
        }

        // UTC, so the check does not depend on the server time zone
        const date = new Date(value + "T00:00:00Z");

        return (
            !Number.isNaN(date.getTime()) &&
            date.toISOString().slice(0, 10) === value
        );
    }

    if (!validDate(filters.from) || !validDate(filters.to)) {
        throw new Error("Invalid date filter.");
    }

    if (filters.from && filters.to && filters.from > filters.to) {
        throw new Error("Start date cannot be after end date.");
    }

    return filters;
}

/* =========================================
   LEDGER DATA
========================================= */

// Every ledger event of every loan, oldest first inside each loan.
// Dates are returned as plain text (YYYY-MM-DD HH:MM:SS) so time zones
// cannot shift them. The time part is the time the record was entered.
const EVENTS_SQL = `
    SELECT *
    FROM (

        /* DISBURSEMENT: the principal released to the borrower */
        SELECT
            l.l_loan_id AS loanId,
            l.l_loan_code AS loanNo,
            b.b_borrower_id AS memberId,
            b.b_full_name AS memberName,
            COALESCE(b.b_phone, b.b_email) AS employeeId,
            'DISBURSEMENT' AS transactionType,
            l.l_principal_amount AS amount,
            1 AS seq,
            l.l_loan_id AS sourceId,
            l.l_loan_code AS referenceNo,
            COALESCE(NULLIF(l.l_remarks, ''), 'Loan released') AS description,
            COALESCE(NULLIF(l.l_created_by, ''), 'System') AS createdBy,
            DATE_FORMAT(
                TIMESTAMP(
                    COALESCE(l.l_release_date, DATE(l.l_created_at)),
                    TIME(l.l_created_at)
                ),
                '%Y-%m-%d %H:%i:%s'
            ) AS createdDate
        FROM loans l
        INNER JOIN borrowers b
            ON b.b_borrower_id = l.l_borrower_id

        UNION ALL

        /* INTEREST: the interest added to the loan */
        SELECT
            l.l_loan_id,
            l.l_loan_code,
            b.b_borrower_id,
            b.b_full_name,
            COALESCE(b.b_phone, b.b_email),
            'INTEREST',
            l.l_interest_amount,
            2,
            l.l_loan_id,
            CONCAT(l.l_loan_code, '-INT'),
            CONCAT('Interest at ', l.l_interest_rate, '%'),
            COALESCE(NULLIF(l.l_created_by, ''), 'System'),
            DATE_FORMAT(
                TIMESTAMP(
                    COALESCE(l.l_release_date, DATE(l.l_created_at)),
                    TIME(l.l_created_at)
                ),
                '%Y-%m-%d %H:%i:%s'
            )
        FROM loans l
        INNER JOIN borrowers b
            ON b.b_borrower_id = l.l_borrower_id
        WHERE l.l_interest_amount > 0

        UNION ALL

        /* PAYMENT: money received from the borrower (voided ones excluded) */
        SELECT
            l.l_loan_id,
            l.l_loan_code,
            b.b_borrower_id,
            b.b_full_name,
            COALESCE(b.b_phone, b.b_email),
            'PAYMENT',
            p.p_amount_paid,
            3,
            p.p_payment_id,
            p.p_receipt_no,
            COALESCE(NULLIF(p.p_notes, ''), 'Loan payment'),
            COALESCE(NULLIF(p.p_received_by, ''), 'System'),
            DATE_FORMAT(
                TIMESTAMP(p.p_payment_date, TIME(p.p_created_at)),
                '%Y-%m-%d %H:%i:%s'
            )
        FROM payments p
        INNER JOIN loans l
            ON l.l_loan_id = p.${PAYMENT_LOAN_COLUMN}
        INNER JOIN borrowers b
            ON b.b_borrower_id = l.l_borrower_id
        WHERE p.p_is_voided = 0

    ) events
    ORDER BY loanId ASC, createdDate ASC, seq ASC, sourceId ASC
`;

function getDirection(row) {
    const type = String(row.transactionType || "").toUpperCase();

    if (INCREASE_TYPES.includes(type)) return "increase";
    if (DECREASE_TYPES.includes(type)) return "decrease";

    if (row.previousBalance !== null && row.previousBalance !== undefined) {
        const difference =
            Number(row.balanceAfter || 0) - Number(row.previousBalance || 0);

        if (difference > 0) return "increase";
        if (difference < 0) return "decrease";
    }

    return "neutral";
}

// All events with their running balance (per loan)
async function getAllEvents() {
    const rows = await Query(EVENTS_SQL, []);
    const list = Array.isArray(rows) ? rows : [];

    const balances = new Map();

    return list.map((row) => {
        const amount = round2(row.amount || 0);
        const hasPrevious = balances.has(row.loanId);
        const previous = hasPrevious ? balances.get(row.loanId) : 0;

        const direction = getDirection({ transactionType: row.transactionType });

        const balanceAfter = round2(
            direction === "increase"
                ? previous + amount
                : direction === "decrease"
                    ? previous - amount
                    : previous
        );

        balances.set(row.loanId, balanceAfter);

        return {
            id: row.transactionType + "-" + row.sourceId,
            loanId: row.loanId,
            loanNo: row.loanNo,
            memberId: row.memberId,
            memberName: row.memberName,
            employeeId: row.employeeId,
            transactionType: row.transactionType,
            amount,
            balanceAfter,
            previousBalance: hasPrevious ? previous : null,
            referenceNo: row.referenceNo,
            description: row.description,
            createdBy: row.createdBy,
            createdDate: row.createdDate,
            _seq: Number(row.seq),
            _source: Number(row.sourceId)
        };
    });
}

// Applies the page filters; newest first
function filterEvents(events, filters) {
    const term = filters.q.toLowerCase();

    return events
        .filter((row) => {
            if (filters.member && Number(row.memberId) !== filters.member) {
                return false;
            }

            if (filters.type && row.transactionType !== filters.type) {
                return false;
            }

            const day = String(row.createdDate || "").slice(0, 10);

            if (filters.from && day < filters.from) return false;
            if (filters.to && day > filters.to) return false;

            if (term) {
                const haystack = [
                    row.referenceNo,
                    row.description,
                    row.memberName,
                    row.employeeId,
                    row.loanNo
                ]
                    .map((value) => String(value ?? "").toLowerCase())
                    .join(" | ");

                if (!haystack.includes(term)) return false;
            }

            return true;
        })
        .sort(
            (a, b) =>
                String(b.createdDate).localeCompare(String(a.createdDate)) ||
                b._seq - a._seq ||
                b._source - a._source
        );
}

// Removes the internal sorting fields before sending rows to the page
function publicRow({ _seq, _source, ...row }) {
    return row;
}

/* =========================================
   HELPERS
========================================= */

function formatMoney(value) {
    return "PHP " + Number(value || 0).toLocaleString("en-PH", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    });
}

function formatDate(value) {
    if (!value) return "-";

    const date = new Date(String(value).replace(" ", "T"));

    if (Number.isNaN(date.getTime())) {
        return String(value);
    }

    return date.toLocaleString("en-PH", {
        year: "numeric",
        month: "short",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit"
    });
}

/* =========================================
   PAGE
========================================= */

router.get("/", (req, res) => {
    res.render("layout/main-layout", {
        title: "Loan Ledger",
        body: "../pages/loanledger-page.ejs",
        pageStyle: "savings-ledger.css",
        pageScript: "../scripts/loanledger-script.ejs",
        roleName: req.session?.roleName
    });
});

/* =========================================
   LOAD MEMBERS (borrowers)
========================================= */

router.get("/load-member", async (req, res) => {
    try {
        const rows = await Query(
            `SELECT
                b_borrower_id AS id,
                b_full_name AS name
             FROM borrowers
             ORDER BY b_full_name ASC`,
            []
        );

        res.json(Array.isArray(rows) ? rows : []);

    } catch (error) {
        console.error("Load members error:", error);

        res.status(500).json({
            message: "Unable to load members."
        });
    }
});

/* =========================================
   LOAD LEDGER
========================================= */

router.get("/load-ledger", async (req, res) => {
    try {
        const filters = cleanFilters(req.query);
        const events = await getAllEvents();

        res.json(filterEvents(events, filters).map(publicRow));

    } catch (error) {
        console.error("Load loan ledger error:", error);

        res.status(400).json({
            message: error.message || "Unable to load transactions."
        });
    }
});

/* =========================================
   GENERATE PDF REPORT
========================================= */

router.get("/generate-report", async (req, res) => {
    try {
        const filters = cleanFilters(req.query);
        const events = await getAllEvents();
        const rows = filterEvents(events, filters);

        if (!rows.length) {
            return res.status(404).json({
                message: "No transactions found for the selected filters."
            });
        }

        /* =====================================
           MEMBER INFORMATION
           (only when one member is selected)
        ===================================== */

        let memberInfo = null;

        if (filters.member) {
            const own = events.filter(
                (event) => Number(event.memberId) === filters.member
            );

            if (own.length) {
                // outstanding balance = last balance of every loan of the member
                const lastByLoan = new Map();

                own.forEach((event) => lastByLoan.set(event.loanId, event.balanceAfter));

                memberInfo = {
                    memberId: own[0].memberId,
                    memberName: own[0].memberName,
                    contact: own[0].employeeId,
                    loans: lastByLoan.size,
                    outstanding: round2(
                        [...lastByLoan.values()].reduce((sum, value) => sum + value, 0)
                    )
                };
            }
        }

        const filename =
            `5L_Loan_Ledger_Report_${new Date()
                .toISOString()
                .slice(0, 10)}.pdf`;

        const logoPath = path.join(
            __dirname,
            "..",
            "public",
            "images",
            "logo.png"
        );

        const doc = new PDFDocument({
            size: "A4",
            layout: "landscape",
            margins: {
                top: 35,
                bottom: 42,
                left: 35,
                right: 35
            },
            bufferPages: true,
            info: {
                Title: "5L Loan Ledger Report",
                Author: "5L Solutions Coop",
                Subject: "Loan Ledger Transaction Report"
            }
        });

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
            "Content-Disposition",
            `attachment; filename="${filename}"`
        );

        doc.on("error", error => {
            console.error("PDFKit error:", error);

            if (!res.destroyed) {
                res.destroy(error);
            }
        });

        doc.pipe(res);

        const pageWidth = doc.page.width;
        const pageHeight = doc.page.height;

        /* =====================================
           SUMMARY CALCULATIONS
        ===================================== */

        let charges = 0;
        let payments = 0;

        rows.forEach(row => {
            const amount = Math.abs(Number(row.amount || 0));
            const direction = getDirection(row);

            if (direction === "increase") charges += amount;
            if (direction === "decrease") payments += amount;
        });

        const net = charges - payments;

        /* =====================================
           REPORT HEADER
        ===================================== */

        function drawHeader() {
            doc.save();

            doc.rect(0, 0, pageWidth, 100)
                .fill(COLORS.red);

            doc.rect(0, 100, pageWidth, 5)
                .fill(COLORS.gold);

            function drawFallbackLogo() {
                doc.roundedRect(39, 22, 66, 55, 8)
                    .lineWidth(2)
                    .strokeColor(COLORS.white)
                    .stroke();

                doc.fillColor(COLORS.white)
                    .font("Helvetica-Bold")
                    .fontSize(22)
                    .text("5L", 39, 38, {
                        width: 66,
                        align: "center"
                    });
            }

            if (fs.existsSync(logoPath)) {
                try {
                    doc.image(logoPath, 35, 19, {
                        fit: [75, 62],
                        align: "center",
                        valign: "center"
                    });
                } catch (error) {
                    console.error("Logo embedding error:", error);
                    drawFallbackLogo();
                }
            } else {
                console.warn("5L logo not found:", logoPath);
                drawFallbackLogo();
            }

            doc.fillColor(COLORS.white)
                .font("Helvetica-Bold")
                .fontSize(18)
                .text("5L SOLUTIONS COOP", 125, 27);

            doc.font("Helvetica")
                .fontSize(11)
                .text("LOAN LEDGER TRANSACTION REPORT", 125, 52);

            doc.fillColor("#F5D9A0")
                .fontSize(8)
                .text("OFFICIAL FINANCIAL TRANSACTION RECORD", 125, 72);

            doc.fillColor(COLORS.white)
                .font("Helvetica-Bold")
                .fontSize(9)
                .text("OFFICIAL REPORT", pageWidth - 230, 31, {
                    width: 195,
                    align: "right"
                });

            doc.font("Helvetica")
                .fontSize(8)
                .text(
                    "Generated: " + new Date().toLocaleString("en-PH"),
                    pageWidth - 260,
                    51,
                    {
                        width: 225,
                        align: "right"
                    }
                );

            doc.restore();
        }

        /* =====================================
           REPORT FOOTER
        ===================================== */

        function drawFooters() {
            const range = doc.bufferedPageRange();

            for (
                let page = range.start;
                page < range.start + range.count;
                page++
            ) {
                doc.switchToPage(page);

                doc.save();

                doc.moveTo(35, pageHeight - 30)
                    .lineTo(pageWidth - 35, pageHeight - 30)
                    .lineWidth(1)
                    .strokeColor(COLORS.gold)
                    .stroke();

                doc.fillColor(COLORS.muted)
                    .font("Helvetica-Bold")
                    .fontSize(7)
                    .text("5L SOLUTIONS COOP", 35, pageHeight - 21);

                doc.font("Helvetica")
                    .text(
                        "CONFIDENTIAL FINANCIAL RECORD",
                        pageWidth / 2 - 90,
                        pageHeight - 21,
                        {
                            width: 180,
                            align: "center"
                        }
                    );

                doc.text(
                    `Page ${page + 1} of ${range.count}`,
                    pageWidth - 100,
                    pageHeight - 21,
                    {
                        width: 65,
                        align: "right"
                    }
                );

                doc.restore();
            }
        }

        /* =====================================
           FIRST PAGE
        ===================================== */

        drawHeader();

        let y = 120;

        /* MEMBER INFORMATION */

        if (memberInfo) {
            doc.fillColor(COLORS.text)
                .font("Helvetica-Bold")
                .fontSize(10)
                .text("MEMBER INFORMATION", 36, y);

            y += 20;

            const infoHeight = 44;
            const infoWidth = pageWidth - 72;

            doc.roundedRect(36, y, infoWidth, infoHeight, 6)
                .fill("#F3F4F3");

            doc.rect(36, y, 5, infoHeight)
                .fill(COLORS.red);

            const infoFields = [
                {
                    label: "MEMBER NAME",
                    value: memberInfo.memberName || "-",
                    width: infoWidth * 0.32,
                    color: COLORS.text
                },
                {
                    label: "CONTACT",
                    value: String(memberInfo.contact || "-"),
                    width: infoWidth * 0.22,
                    color: COLORS.text
                },
                {
                    label: "LOANS",
                    value: String(memberInfo.loans),
                    width: infoWidth * 0.14,
                    color: COLORS.text
                },
                {
                    label: "OUTSTANDING BALANCE",
                    value: formatMoney(memberInfo.outstanding),
                    width: infoWidth * 0.32,
                    color: memberInfo.outstanding > 0 ? COLORS.debit : COLORS.green
                }
            ];

            let infoX = 36 + 13;

            infoFields.forEach(field => {
                doc.fillColor(COLORS.muted)
                    .font("Helvetica-Bold")
                    .fontSize(7)
                    .text(field.label, infoX, y + 9);

                doc.fillColor(field.color)
                    .font("Helvetica-Bold")
                    .fontSize(11)
                    .text(field.value, infoX, y + 22, {
                        width: field.width - 14,
                        ellipsis: true,
                        lineBreak: false
                    });

                infoX += field.width;
            });

            y += infoHeight + 15;
        }

        /* SUMMARY */

        doc.fillColor(COLORS.text)
            .font("Helvetica-Bold")
            .fontSize(10)
            .text("REPORT SUMMARY", 36, y);

        y += 20;

        const cards = [
            {
                label: "TRANSACTIONS",
                value: String(rows.length),
                color: COLORS.red
            },
            {
                label: "TOTAL DISBURSED & CHARGES",
                value: formatMoney(charges),
                color: COLORS.debit
            },
            {
                label: "TOTAL PAYMENTS",
                value: formatMoney(payments),
                color: COLORS.green
            },
            {
                label: "NET CHANGE",
                value: (net >= 0 ? "+" : "-") + formatMoney(Math.abs(net)),
                color: COLORS.gold
            }
        ];

        const cardGap = 12;
        const cardWidth = (pageWidth - 72 - cardGap * 3) / 4;
        const cardHeight = 44;

        cards.forEach((card, index) => {
            const x = 36 + index * (cardWidth + cardGap);

            doc.roundedRect(x, y, cardWidth, cardHeight, 6)
                .fill("#F3F4F3");

            doc.rect(x, y, 5, cardHeight)
                .fill(card.color);

            doc.fillColor(COLORS.muted)
                .font("Helvetica-Bold")
                .fontSize(7)
                .text(card.label, x + 13, y + 9);

            doc.fillColor(card.color)
                .font("Helvetica-Bold")
                .fontSize(12)
                .text(card.value, x + 13, y + 23, {
                    width: cardWidth - 22,
                    ellipsis: true
                });
        });

        y += 59;

        /* DATE RANGE */

        function formatRangeDate(value) {
            return new Date(value + "T00:00:00Z").toLocaleDateString("en-PH", {
                timeZone: "UTC",
                year: "numeric",
                month: "long",
                day: "numeric"
            });
        }

        let dateRangeText = "All dates";

        if (filters.from && filters.to) {
            dateRangeText =
                filters.from === filters.to
                    ? formatRangeDate(filters.from)
                    : formatRangeDate(filters.from) +
                      "  to  " +
                      formatRangeDate(filters.to);
        } else if (filters.from) {
            dateRangeText = "From " + formatRangeDate(filters.from);
        } else if (filters.to) {
            dateRangeText = "Up to " + formatRangeDate(filters.to);
        }

        doc.roundedRect(36, y, pageWidth - 72, 30, 5)
            .fill("#F8EEEE");

        doc.fillColor(COLORS.red)
            .font("Helvetica-Bold")
            .fontSize(7)
            .text("DATE RANGE", 47, y + 10);

        doc.fillColor(COLORS.text)
            .font("Helvetica")
            .fontSize(8)
            .text(dateRangeText, 130, y + 10, {
                width: pageWidth - 180,
                ellipsis: true
            });

        y += 45;

        /* =====================================
           TRANSACTION TABLE
        ===================================== */

        const columns = [
            { title: "REFERENCE NO.", width: 82 },
            { title: "DATE", width: 88 },
            { title: "MEMBER", width: 92 },
            { title: "LOAN NO.", width: 70 },
            { title: "TYPE", width: 70 },
            { title: "AMOUNT", width: 82 },
            { title: "BALANCE AFTER", width: 86 },
            { title: "DESCRIPTION", width: 110 },
            { title: "CREATED BY", width: 80 }
        ];

        const rightAligned = [5, 6];

        const tableWidth = columns.reduce(
            (sum, column) => sum + column.width,
            0
        );

        const tableX = (pageWidth - tableWidth) / 2;
        const rowHeight = 27;

        function drawTableHeader() {
            doc.rect(tableX, y, tableWidth, 25)
                .fill(COLORS.darkerRed);

            let x = tableX;

            columns.forEach((column, index) => {
                doc.fillColor(COLORS.white)
                    .font("Helvetica-Bold")
                    .fontSize(6.5)
                    .text(column.title, x + 4, y + 9, {
                        width: column.width - 8,
                        align: rightAligned.includes(index) ? "right" : "left",
                        lineBreak: false
                    });

                x += column.width;
            });

            y += 25;
        }

        drawTableHeader();

        rows.forEach((row, index) => {
            if (y + rowHeight > pageHeight - 48) {
                doc.addPage({
                    size: "A4",
                    layout: "landscape",
                    margins: {
                        top: 35,
                        bottom: 42,
                        left: 35,
                        right: 35
                    }
                });

                drawHeader();
                y = 120;
                drawTableHeader();
            }

            if (index % 2 === 0) {
                doc.rect(tableX, y, tableWidth, rowHeight)
                    .fill("#F7F7F7");
            }

            doc.save();

            doc.rect(tableX, y, tableWidth, rowHeight)
                .strokeColor(COLORS.border)
                .lineWidth(.4)
                .stroke();

            const direction = getDirection(row);

            // Payments reduce what is owed (green), charges raise it (red)
            const amountColor =
                direction === "decrease"
                    ? COLORS.green
                    : direction === "increase"
                        ? COLORS.debit
                        : COLORS.text;

            const sign =
                direction === "increase"
                    ? "+"
                    : direction === "decrease"
                        ? "-"
                        : "";

            const values = [
                row.referenceNo || "-",
                formatDate(row.createdDate),
                row.memberName || "-",
                row.loanNo || "-",
                String(row.transactionType || "-").replace(/_/g, " "),
                sign + formatMoney(Math.abs(Number(row.amount || 0))),
                formatMoney(row.balanceAfter),
                row.description || "-",
                row.createdBy || "System"
            ];

            let x = tableX;

            values.forEach((value, columnIndex) => {
                const column = columns[columnIndex];

                doc.fillColor(columnIndex === 5 ? amountColor : COLORS.text)
                    .font(columnIndex === 5 ? "Helvetica-Bold" : "Helvetica")
                    .fontSize(6.5)
                    .text(
                        String(value).replace(/\s+/g, " "),
                        x + 4,
                        y + 9,
                        {
                            width: column.width - 8,
                            height: 10,
                            ellipsis: true,
                            lineBreak: false,
                            align: rightAligned.includes(columnIndex)
                                ? "right"
                                : "left"
                        }
                    );

                x += column.width;
            });

            doc.restore();

            y += rowHeight;
        });

        /* =====================================
           FINISH PDF
        ===================================== */

        drawFooters();

        doc.end();

    } catch (error) {
        console.error("Generate loan ledger PDF error:", error);

        if (!res.headersSent) {
            res.status(400).json({
                message:
                    error.message ||
                    "Unable to generate PDF report."
            });
        } else if (!res.destroyed) {
            res.destroy(error);
        }
    }
});

module.exports = router;