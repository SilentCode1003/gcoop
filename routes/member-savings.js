var express = require("express");
var router = express.Router();
const crypto = require("crypto");
const ExcelJS = require("exceljs");
const multer = require("multer");

const { Query } = require("../database/config/db.js");

/*
 * Member savings accounts are created automatically with the member
 * (see routes/members.js). Money moves through POST /transact, which
 * updates the balance and writes the ledger entry together.
 *
 * Bulk upload:
 *   GET  /template     -> Excel template pre-filled with every member
 *   POST /bulk-upload  -> validates the whole file, then records every row
 *
 * Install the extra packages once:  npm install exceljs multer
 */

const allowedTypes = [
    "DEPOSIT",
    "WITHDRAWAL",
    "INTEREST_PAYOUT",
    "PENALTY",
    "ADJUSTMENT",
    "TRANSFER"
];

const MAX_BULK_ROWS = 1000;
const SPARE_ROWS = 20; // empty rows under the member list for extra transactions

const round2 = (n) => Math.round(Number(n) * 100) / 100;

function getSignedAmount(type, amount) {
    switch (type) {
        case "DEPOSIT":
        case "INTEREST_PAYOUT":
        case "ADJUSTMENT":
        case "TRANSFER":
            return Number(amount);

        case "WITHDRAWAL":
        case "PENALTY":
            return -Number(amount);

        default:
            throw new Error("Invalid transaction type.");
    }
}

function validateTransaction(body) {
    const memberId = Number(body.memberId);
    const type = String(body.transactionType || "").trim();
    const amount = Number(body.amount);
    const description = String(body.description || "").trim();

    if (!Number.isInteger(memberId) || memberId <= 0) {
        return { error: "Valid member is required." };
    }

    if (!allowedTypes.includes(type)) {
        return { error: "Invalid transaction type." };
    }

    if (!Number.isFinite(amount) || amount <= 0) {
        return { error: "Amount must be greater than zero." };
    }

    if (round2(amount) !== amount) {
        return { error: "Amount can only have up to 2 decimal places." };
    }

    if (description.length > 1000) {
        return { error: "Description cannot exceed 1,000 characters." };
    }

    return { value: { memberId, type, amount, description } };
}

// Format: P + YYYYMM + - + 4 digits  (e.g. P202611-0001)
async function generateReferenceNo() {
    const now = new Date();
    const prefix =
        "P" +
        now.getFullYear() +
        String(now.getMonth() + 1).padStart(2, "0") +
        "-";

    const rows = await Query(
        `SELECT sl_reference_no
         FROM savings_ledger
         WHERE sl_reference_no LIKE ?
         ORDER BY sl_reference_no DESC
         LIMIT 1`,
        [prefix + "%"]
    );

    let next = 1;

    if (rows.length) {
        const last = parseInt(
            String(rows[0].sl_reference_no).split("-")[1],
            10
        );

        if (Number.isInteger(last)) {
            next = last + 1;
        }
    }

    return prefix + String(next).padStart(4, "0");
}

async function getBalance(memberId) {
    const rows = await Query(
        `SELECT ms_current_balance
         FROM member_savings
         WHERE ms_member_id = ?`,
        [memberId]
    );

    return rows.length ? Number(rows[0].ms_current_balance) : null;
}

// The reference number is the primary key, so retry if two users collide
async function insertLedger(entry) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const referenceNo = await generateReferenceNo();
        let select_member_savings = `SELECT ms_id FROM member_savings WHERE ms_member_id = ${entry.memberId}`;
        let member_savings = await Query(select_member_savings);
        const { ms_id } = member_savings[0];

        try {
            await Query(
                `INSERT INTO savings_ledger (
                    sl_id,
                    sl_savings_id,
                    sl_transaction_type,
                    sl_amount,
                    sl_balance_after,
                    sl_reference_no,
                    sl_description,
                    sl_create_by,
                    sl_create_date
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    crypto.randomUUID(),
                    ms_id,
                    entry.type,
                    entry.amount,
                    entry.balanceAfter,
                    referenceNo,
                    entry.description || null,
                    entry.createdBy,
                    entry.createdAt || new Date()
                ]
            );

            return referenceNo;
        } catch (err) {
            if (err.code !== "ER_DUP_ENTRY") throw err;
        }
    }

    throw new Error("Unable to generate a unique reference number.");
}

// Returns the logged-in user's id if it is valid, otherwise null
async function getCreatedBy(req) {
    const createdBy = Number(req.session && req.session.userId);

    if (!Number.isInteger(createdBy) || createdBy <= 0) return null;

    const user = await Query(
        `SELECT mu_id FROM master_users WHERE mu_id = ?`,
        [createdBy]
    );

    return user.length ? createdBy : null;
}

// Records one transaction (balance + ledger entry). Used by the bulk upload.
async function applyTransaction(entry) {
    if ((await getBalance(entry.memberId)) === null) {
        await Query(
            `INSERT INTO member_savings (
                ms_id, ms_member_id, ms_current_balance, ms_update_at
             ) VALUES (?, ?, 0, ?)`,
            [crypto.randomUUID(), entry.memberId, new Date()]
        );
    }

    const signed = getSignedAmount(entry.type, entry.amount);

    const update = await Query(
        `UPDATE member_savings
         SET ms_current_balance = ms_current_balance + ?,
             ms_update_at = ?
         WHERE ms_member_id = ?
           AND ms_current_balance + ? >= 0`,
        [signed, new Date(), entry.memberId, signed]
    );

    if (!update.affectedRows) {
        const error = new Error("Insufficient balance.");
        error.code = "INSUFFICIENT";
        throw error;
    }

    try {
        const balanceAfter = round2(await getBalance(entry.memberId));

        const referenceNo = await insertLedger({
            memberId: entry.memberId,
            type: entry.type,
            amount: entry.amount,
            balanceAfter,
            description: entry.description,
            createdBy: entry.createdBy,
            createdAt: entry.createdAt
        });

        return { referenceNo, balanceAfter };
    } catch (err) {
        // Undo the balance change if the ledger entry couldn't be saved
        try {
            await Query(
                `UPDATE member_savings
                 SET ms_current_balance = ms_current_balance - ?,
                     ms_update_at = ?
                 WHERE ms_member_id = ?`,
                [signed, new Date(), entry.memberId]
            );
        } catch (rollbackErr) {
            console.error("Bulk rollback:", rollbackErr);
        }

        throw err;
    }
}

// ==========================
// EXCEL HELPERS
// ==========================

const EXCEL_MIME =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// Plain value of a cell (handles formulas, rich text and hyperlinks)
function cellValue(cell) {
    const v = cell.value;

    if (v && typeof v === "object") {
        if (v.result !== undefined) return v.result;
        if (Array.isArray(v.richText)) {
            return v.richText.map((part) => part.text).join("");
        }
        if (v.text !== undefined) return v.text;
        if (v instanceof Date) return v;
    }

    return v;
}

function isBlank(value) {
    return value === null || value === undefined || String(value).trim() === "";
}

function parseAmount(raw) {
    if (typeof raw === "number") return raw;

    const text = String(raw ?? "")
        .replace(/php|₱|,|\s/gi, "")
        .trim();

    if (!/^\d+(\.\d+)?$/.test(text)) return NaN;

    return Number(text);
}

function normalizeType(raw) {
    return String(raw ?? "")
        .trim()
        .toUpperCase()
        .replace(/[\s-]+/g, "_");
}

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024, files: 1 },
    fileFilter: function (req, file, cb) {
        if (!/\.xlsx$/i.test(file.originalname)) {
            return cb(new Error("Only .xlsx Excel files are allowed."));
        }

        cb(null, true);
    }
});

function receiveFile(req, res, next) {
    upload.single("file")(req, res, function (err) {
        if (!err) return next();

        res.status(400).json({
            success: false,
            message:
                err.code === "LIMIT_FILE_SIZE"
                    ? "The file is too large. The maximum size is 2 MB."
                    : err.message || "Unable to read the uploaded file."
        });
    });
}

// ==========================
// PAGE
// ==========================

router.get("/", function (req, res) {
    res.render("layout/main-layout", {
        body: "../pages/membersavings-page.ejs",
        title: "Member Savings",
        pageStyle: "savings-ledger.css",
        pageScript: "../scripts/membersavings-script.ejs",
        roleName: req.session.roleName
    });
});

// ==========================
// LOAD MEMBER SAVINGS
// (every member is listed, even one without an account yet)
// ==========================

router.get("/load-savings", async function (req, res) {
    try {
        const data = await Query(
            `SELECT
                mm.mm_id                          AS memberId,
                mm.mm_employee_id                 AS employeeId,
                mm.mm_fullname                    AS memberName,
                COALESCE(ms.ms_current_balance, 0) AS balance,
                ms.ms_update_at                   AS updatedAt,
                (
                    SELECT COUNT(*)
                    FROM savings_ledger sl
                    WHERE sl.sl_savings_id = mm.mm_id
                ) AS transactionCount
             FROM master_members mm
             LEFT JOIN member_savings ms
                    ON ms.ms_member_id = mm.mm_id
             ORDER BY mm.mm_fullname ASC`
        );

        res.json(
            data.map(function (row) {
                return {
                    ...row,
                    balance: Number(row.balance || 0),
                    transactionCount: Number(row.transactionCount || 0)
                };
            })
        );
    } catch (err) {
        console.error("Load Member Savings:", err);

        res.status(500).json({
            success: false,
            message: "Unable to load member savings."
        });
    }
});

// ==========================
// MEMBER TRANSACTION HISTORY
// (all ledger entries of one member, newest first)
// ==========================

router.get("/history/:memberId", async function (req, res) {
    try {
        const memberId = Number(req.params.memberId);

        if (!Number.isInteger(memberId) || memberId <= 0) {
            return res.status(400).json({
                success: false,
                message: "Valid member is required."
            });
        }

        const rows = await Query(
            `SELECT
                sl_id               AS id,
                sl_reference_no     AS referenceNo,
                sl_transaction_type AS type,
                sl_amount           AS amount,
                sl_balance_after    AS balanceAfter,
                sl_description      AS description,
                sl_create_date      AS createdAt
             FROM savings_ledger
             WHERE sl_savings_id = ?
             ORDER BY sl_create_date DESC, sl_reference_no DESC`,
            [memberId]
        );

        res.json(
            rows.map(function (row) {
                return {
                    ...row,
                    amount: Number(row.amount || 0),
                    balanceAfter: Number(row.balanceAfter || 0)
                };
            })
        );
    } catch (err) {
        console.error("Load Member History:", err);

        res.status(500).json({
            success: false,
            message: "Unable to load transaction history."
        });
    }
});

// ==========================
// EXCEL TEMPLATE
// (one row per member, ready to fill in)
// ==========================

router.get("/template", async function (req, res) {
    try {
        const members = await Query(
            `SELECT
                mm_employee_id AS employeeId,
                mm_fullname    AS memberName
             FROM master_members
             ORDER BY mm_fullname ASC`
        );

        const workbook = new ExcelJS.Workbook();
        workbook.creator = "5L Solutions Coop";
        workbook.created = new Date();

        /* ---------- TRANSACTIONS SHEET ---------- */

        const sheet = workbook.addWorksheet("Transactions", {
            views: [{ state: "frozen", ySplit: 1 }]
        });

        sheet.columns = [
            { header: "Employee ID", key: "employeeId", width: 16 },
            { header: "Member Name", key: "memberName", width: 34 },
            { header: "Transaction Type", key: "type", width: 22 },
            { header: "Amount", key: "amount", width: 16 },
            { header: "Description", key: "description", width: 42 }
        ];

        // Keep Employee ID as text so values like 001 are not changed by Excel
        sheet.getColumn("employeeId").numFmt = "@";
        sheet.getColumn("amount").numFmt = "#,##0.00";

        const header = sheet.getRow(1);
        header.height = 24;

        header.eachCell(function (cell) {
            cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
            cell.fill = {
                type: "pattern",
                pattern: "solid",
                fgColor: { argb: "FFA71920" }
            };
            cell.alignment = { vertical: "middle", horizontal: "left" };
        });

        members.forEach(function (member) {
            const row = sheet.addRow({
                employeeId: String(member.employeeId ?? ""),
                memberName: member.memberName || ""
            });

            [1, 2].forEach(function (col) {
                row.getCell(col).fill = {
                    type: "pattern",
                    pattern: "solid",
                    fgColor: { argb: "FFF3F4F3" }
                };
                row.getCell(col).font = { color: { argb: "FF555555" } };
            });
        });

        // Dropdown + amount rules, with spare rows for extra transactions
        const lastRow = members.length + 1 + SPARE_ROWS;

        for (let r = 2; r <= lastRow; r++) {
            sheet.getCell("C" + r).dataValidation = {
                type: "list",
                allowBlank: true,
                formulae: ['"' + allowedTypes.join(",") + '"'],
                showErrorMessage: true,
                errorTitle: "Invalid transaction type",
                error: "Choose a transaction type from the list."
            };

            sheet.getCell("D" + r).dataValidation = {
                type: "decimal",
                operator: "greaterThan",
                allowBlank: true,
                formulae: [0],
                showErrorMessage: true,
                errorTitle: "Invalid amount",
                error: "Enter an amount greater than zero."
            };

            sheet.getCell("D" + r).numFmt = "#,##0.00";
        }

        /* ---------- TOTALS (calculated from the transactions above) ---------- */

        const sumTypes = function (types) {
            return types
                .map(function (type) {
                    return (
                        'SUMIF($C$2:$C$' + lastRow + ',"' + type + '",' +
                        "$D$2:$D$" + lastRow + ")"
                    );
                })
                .join("+");
        };

        const creditsRow = lastRow + 2;
        const debitsRow = lastRow + 3;
        const netRow = lastRow + 4;

        const totals = [
            {
                row: creditsRow,
                label: "TOTAL CREDITS (+)",
                formula: sumTypes([
                    "DEPOSIT",
                    "INTEREST_PAYOUT",
                    "ADJUSTMENT",
                    "TRANSFER"
                ]),
                color: "FF16834A"
            },
            {
                row: debitsRow,
                label: "TOTAL DEBITS (-)",
                formula: sumTypes(["WITHDRAWAL", "PENALTY"]),
                color: "FFC9363E"
            },
            {
                row: netRow,
                label: "NET TOTAL",
                formula: "D" + creditsRow + "-D" + debitsRow,
                color: "FF202020"
            }
        ];

        totals.forEach(function (item) {
            const label = sheet.getCell("B" + item.row);
            const value = sheet.getCell("D" + item.row);

            label.value = item.label;
            label.font = { bold: true, color: { argb: item.color } };
            label.alignment = { horizontal: "right" };

            value.value = { formula: item.formula, result: 0 };
            value.numFmt = "#,##0.00";
            value.font = { bold: true, size: 12, color: { argb: item.color } };
            value.alignment = { horizontal: "right" };

            ["A", "B", "C", "D", "E"].forEach(function (col) {
                const cell = sheet.getCell(col + item.row);

                cell.fill = {
                    type: "pattern",
                    pattern: "solid",
                    fgColor: { argb: "FFF3F4F3" }
                };

                if (item.row === creditsRow) {
                    cell.border = {
                        top: { style: "medium", color: { argb: "FFA71920" } }
                    };
                }
            });
        });

        /* ---------- INSTRUCTIONS SHEET ---------- */

        const guide = workbook.addWorksheet("Instructions");
        guide.getColumn(1).width = 100;

        const lines = [
            ["HOW TO USE THIS TEMPLATE", true],
            ["", false],
            ["1. Every member is already listed in the Transactions sheet.", false],
            ["2. For each transaction, choose a Transaction Type from the dropdown and enter the Amount.", false],
            ["3. Description is optional. If left blank it is saved as \"Bulk upload\".", false],
            ["4. Rows where Transaction Type and Amount are both blank are skipped.", false],
            ["5. To add more than one transaction for the same member, copy the Employee ID into one of the empty rows under the member list (insert more rows above the TOTAL rows if you run out).", false],
            ["6. The Member Name column is only for reference. Members are matched by Employee ID, so do not change it.", false],
            ["7. Amounts must be greater than zero with at most 2 decimal places. Do not enter negative numbers.", false],
            ["8. Withdrawal and Penalty subtract from the balance. All other types add to it.", false],
            ["9. A withdrawal or penalty cannot take a balance below zero.", false],
            ["10. The whole file is checked first. If any row has an error, nothing is imported.", false],
            ["11. Maximum " + MAX_BULK_ROWS + " transactions per file.", false],
            ["12. The TOTAL rows at the bottom are calculated automatically from the Transaction Type and Amount columns. They are ignored when you upload.", false],
            ["", false],
            ["TRANSACTION TYPES", true],
            ["DEPOSIT (+), INTEREST_PAYOUT (+), ADJUSTMENT (+), TRANSFER (+), WITHDRAWAL (-), PENALTY (-)", false]
        ];

        lines.forEach(function (line, index) {
            const cell = guide.getCell("A" + (index + 1));
            cell.value = line[0];
            cell.alignment = { wrapText: true, vertical: "top" };

            if (line[1]) {
                cell.font = { bold: true, color: { argb: "FFA71920" }, size: 12 };
            }
        });

        workbook.views = [{ activeTab: 0 }];

        const buffer = await workbook.xlsx.writeBuffer();

        res.setHeader("Content-Type", EXCEL_MIME);
        res.setHeader(
            "Content-Disposition",
            'attachment; filename="5L_Bulk_Transactions_Template.xlsx"'
        );

        res.send(Buffer.from(buffer));
    } catch (err) {
        console.error("Template:", err);

        res.status(500).json({
            success: false,
            message: "Unable to generate the Excel template."
        });
    }
});

// ==========================
// BULK UPLOAD
// 1. read the file  2. validate every row  3. record them in order
// ==========================

router.post("/bulk-upload", receiveFile, async function (req, res) {
    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "Please choose an Excel (.xlsx) file."
            });
        }

        const createdBy = await getCreatedBy(req);

        if (!createdBy) {
            return res.status(401).json({
                success: false,
                message: "User session is invalid. Please log in again."
            });
        }

        /* ---------- READ THE FILE ---------- */

        const workbook = new ExcelJS.Workbook();

        try {
            await workbook.xlsx.load(req.file.buffer);
        } catch (readErr) {
            return res.status(400).json({
                success: false,
                message: "The file could not be read. Please upload a valid .xlsx file."
            });
        }

        const sheet =
            workbook.getWorksheet("Transactions") || workbook.worksheets[0];

        if (!sheet) {
            return res.status(400).json({
                success: false,
                message: "The Excel file has no worksheet."
            });
        }

        const cols = {};

        sheet.getRow(1).eachCell(function (cell, colNumber) {
            const text = String(cellValue(cell) ?? "").trim().toLowerCase();

            if (text.startsWith("employee id")) cols.employee = colNumber;
            else if (text.startsWith("member name")) cols.name = colNumber;
            else if (text.startsWith("transaction type")) cols.type = colNumber;
            else if (text.startsWith("amount")) cols.amount = colNumber;
            else if (text.startsWith("description")) cols.description = colNumber;
        });

        if (!cols.employee || !cols.type || !cols.amount) {
            return res.status(400).json({
                success: false,
                message:
                    "The columns were not found. Please download a fresh template and use it."
            });
        }

        const entries = [];
        const lastRow = Math.min(sheet.rowCount, 10000);

        for (let r = 2; r <= lastRow; r++) {
            const row = sheet.getRow(r);

            const rawEmployee = cellValue(row.getCell(cols.employee));
            const rawType = cellValue(row.getCell(cols.type));
            const rawAmount = cellValue(row.getCell(cols.amount));
            const rawDescription = cols.description
                ? cellValue(row.getCell(cols.description))
                : "";

            // The calculated TOTAL rows at the bottom of the template are skipped
            if (
                cols.name &&
                /^total\b|^net total/i.test(
                    String(cellValue(row.getCell(cols.name)) ?? "").trim()
                )
            ) {
                continue;
            }

            // Untouched rows (type and amount both empty) are skipped
            if (isBlank(rawType) && isBlank(rawAmount)) continue;

            entries.push({
                row: r,
                employeeId: String(rawEmployee ?? "").trim(),
                rawType,
                rawAmount,
                description: String(rawDescription ?? "").trim()
            });
        }

        if (!entries.length) {
            return res.status(400).json({
                success: false,
                message:
                    "No transactions found. Fill in the Transaction Type and Amount columns."
            });
        }

        if (entries.length > MAX_BULK_ROWS) {
            return res.status(400).json({
                success: false,
                message:
                    "Too many transactions (" +
                    entries.length +
                    "). The maximum is " +
                    MAX_BULK_ROWS +
                    " per file."
            });
        }

        /* ---------- VALIDATE EVERY ROW ---------- */

        const members = await Query(
            `SELECT
                mm.mm_id                           AS memberId,
                mm.mm_employee_id                  AS employeeId,
                mm.mm_fullname                     AS memberName,
                COALESCE(ms.ms_current_balance, 0) AS balance
             FROM master_members mm
             LEFT JOIN member_savings ms
                    ON ms.ms_member_id = mm.mm_id`
        );

        const byEmployee = new Map();
        const running = new Map();

        members.forEach(function (member) {
            const key = String(member.employeeId ?? "").trim();

            if (!byEmployee.has(key)) byEmployee.set(key, []);
            byEmployee.get(key).push(member);

            running.set(member.memberId, Number(member.balance || 0));
        });

        const errors = [];
        const valid = [];

        entries.forEach(function (entry) {
            const problems = [];

            let member = null;

            if (!entry.employeeId) {
                problems.push("Employee ID is required.");
            } else {
                const matches = byEmployee.get(entry.employeeId) || [];

                if (!matches.length) {
                    problems.push("Employee ID not found.");
                } else if (matches.length > 1) {
                    problems.push("Employee ID matches more than one member.");
                } else {
                    member = matches[0];
                }
            }

            const type = normalizeType(entry.rawType);

            if (!type) {
                problems.push("Transaction Type is required.");
            } else if (!allowedTypes.includes(type)) {
                problems.push("Invalid Transaction Type.");
            }

            let amount = parseAmount(entry.rawAmount);

            if (isBlank(entry.rawAmount)) {
                problems.push("Amount is required.");
            } else if (!Number.isFinite(amount) || amount <= 0) {
                problems.push("Amount must be a number greater than zero.");
            } else if (Math.abs(round2(amount) - amount) > 1e-9) {
                problems.push("Amount can only have up to 2 decimal places.");
            } else {
                amount = round2(amount);
            }

            if (entry.description.length > 1000) {
                problems.push("Description cannot exceed 1,000 characters.");
            }

            // Balance check, in file order, per member
            if (!problems.length) {
                const next = round2(
                    running.get(member.memberId) + getSignedAmount(type, amount)
                );

                if (next < 0) {
                    problems.push(
                        "Insufficient balance. Balance at this point would be -₱" +
                        Math.abs(next).toFixed(2) +
                        "."
                    );
                } else {
                    running.set(member.memberId, next);
                }
            }

            if (problems.length) {
                errors.push({
                    row: entry.row,
                    employeeId: entry.employeeId,
                    message: problems.join(" ")
                });
                return;
            }

            valid.push({
                row: entry.row,
                memberId: member.memberId,
                type,
                amount,
                description: entry.description || "Bulk upload"
            });
        });

        if (errors.length) {
            return res.status(400).json({
                success: false,
                message:
                    errors.length +
                    " row(s) have errors. Fix them and upload again.",
                totalErrors: errors.length,
                errors: errors.slice(0, 200)
            });
        }

        /* ---------- RECORD THE TRANSACTIONS ---------- */

        const baseTime = Date.now();

        let imported = 0;
        let credits = 0;
        let debits = 0;

        for (let i = 0; i < valid.length; i++) {
            const item = valid[i];

            try {
                await applyTransaction({
                    memberId: item.memberId,
                    type: item.type,
                    amount: item.amount,
                    description: item.description,
                    createdBy,
                    // 1 ms apart so same-member rows keep their file order
                    createdAt: new Date(baseTime + i)
                });
            } catch (applyErr) {
                console.error("Bulk upload row " + item.row + ":", applyErr);

                return res.status(500).json({
                    success: false,
                    message:
                        "The import stopped at row " +
                        item.row +
                        ". " +
                        imported +
                        " of " +
                        valid.length +
                        " transaction(s) were already saved. Check the ledger before uploading again so nothing is recorded twice."
                });
            }

            imported++;

            if (getSignedAmount(item.type, item.amount) > 0) credits += item.amount;
            else debits += item.amount;
        }

        res.status(201).json({
            success: true,
            message: "Bulk upload completed.",
            data: {
                imported,
                credits: round2(credits),
                debits: round2(debits)
            }
        });
    } catch (err) {
        console.error("Bulk upload:", err);

        res.status(500).json({
            success: false,
            message: "Unable to process the bulk upload."
        });
    }
});

// ==========================
// TRANSACT (balance + ledger entry)
// ==========================

router.post("/transact", async function (req, res) {
    let applied = false;
    let memberId = null;
    let signed = 0;

    try {
        const { error, value } = validateTransaction(req.body);

        if (error) {
            return res.status(400).json({ success: false, message: error });
        }

        memberId = value.memberId;

        // Must match your actual session property.
        const createdBy = Number(req.session.userId);

        if (!Number.isInteger(createdBy) || createdBy <= 0) {
            return res.status(401).json({
                success: false,
                message: "User session is invalid. Please log in again."
            });
        }

        const user = await Query(
            `SELECT mu_id FROM master_users WHERE mu_id = ?`,
            [createdBy]
        );

        if (!user.length) {
            return res.status(400).json({
                success: false,
                message: "Invalid created-by user."
            });
        }

        const member = await Query(
            `SELECT mm_id FROM master_members WHERE mm_id = ?`,
            [memberId]
        );

        if (!member.length) {
            return res.status(400).json({
                success: false,
                message: "Member not found."
            });
        }

        // Create the account on the first transaction if it doesn't exist yet
        if ((await getBalance(memberId)) === null) {
            await Query(
                `INSERT INTO member_savings (
                    ms_id, ms_member_id, ms_current_balance, ms_update_at
                 ) VALUES (?, ?, 0, ?)`,
                [crypto.randomUUID(), memberId, new Date()]
            );
        }

        signed = getSignedAmount(value.type, value.amount);

        // Atomic: the balance can never go below zero
        const update = await Query(
            `UPDATE member_savings
             SET ms_current_balance = ms_current_balance + ?,
                 ms_update_at = ?
             WHERE ms_member_id = ?
               AND ms_current_balance + ? >= 0`,
            [signed, new Date(), memberId, signed]
        );

        if (!update.affectedRows) {
            const balance = (await getBalance(memberId)) ?? 0;

            return res.status(400).json({
                success: false,
                message:
                    "Insufficient balance. Current balance is ₱" +
                    balance.toFixed(2) + "."
            });
        }

        applied = true;

        const balanceAfter = round2(await getBalance(memberId));

        const referenceNo = await insertLedger({
            memberId,
            type: value.type,
            amount: value.amount,
            balanceAfter,
            description: value.description,
            createdBy
        });

        res.status(201).json({
            success: true,
            message: "Transaction recorded.",
            data: { referenceNo, balanceAfter }
        });
    } catch (err) {
        console.error("Transact:", err);

        // Undo the balance change if the ledger entry couldn't be saved
        if (applied) {
            try {
                await Query(
                    `UPDATE member_savings
                     SET ms_current_balance = ms_current_balance - ?,
                         ms_update_at = ?
                     WHERE ms_member_id = ?`,
                    [signed, new Date(), memberId]
                );
            } catch (rollbackErr) {
                console.error("Transact rollback:", rollbackErr);
            }
        }

        res.status(500).json({
            success: false,
            message: "Unable to record the transaction."
        });
    }
});

module.exports = router;