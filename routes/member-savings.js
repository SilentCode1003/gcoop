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
 *                         (all-or-nothing; unknown names become new members)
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
const DEFAULT_ADDRESS = "N/A";
const DEFAULT_CONTACT = "N/A";

const TOTAL_LABELS = ["TOTAL CREDITS (+)", "TOTAL DEBITS (-)", "NET TOTAL"];

const round2 = (n) => Math.round(Number(n) * 100) / 100;

const normName = (s) =>
    String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();

const placeholders = (list) => list.map(() => "?").join(",");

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
function referencePrefix(date) {
    return (
        "P" +
        date.getFullYear() +
        String(date.getMonth() + 1).padStart(2, "0") +
        "-"
    );
}

// Highest sequence already used this month (length-aware, so 10000 > 9999)
async function lastSequence(prefix) {
    const rows = await Query(
        `SELECT sl_reference_no
         FROM savings_ledger
         WHERE sl_reference_no LIKE ?
         ORDER BY LENGTH(sl_reference_no) DESC, sl_reference_no DESC
         LIMIT 1`,
        [prefix + "%"]
    );

    if (!rows.length) return 0;

    const last = parseInt(String(rows[0].sl_reference_no).split("-")[1], 10);

    return Number.isInteger(last) ? last : 0;
}

async function generateReferenceNo() {
    const prefix = referencePrefix(new Date());
    const next = (await lastSequence(prefix)) + 1;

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
                    entry.memberId,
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
             ORDER BY sl_create_date DESC,
                      LENGTH(sl_reference_no) DESC,
                      sl_reference_no DESC`,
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
// - one row per member, plain white rows to keep typing under them
// - totals live in row 1 (always visible) and read whole columns,
//   so any row added anywhere is counted automatically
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
            { header: "Description", key: "description", width: 42 },
            { width: 3 },  // F: spacer
            { width: 22 }, // G: total credits label
            { width: 16 }, // H: total credits value
            { width: 22 }, // I: total debits label
            { width: 16 }, // J: total debits value
            { width: 14 }, // K: net total label
            { width: 16 }  // L: net total value
        ];

        // Keep Employee ID as text so values like 001 are not changed by Excel
        sheet.getColumn("employeeId").numFmt = "@";
        sheet.getColumn("amount").numFmt = "#,##0.00";

        const header = sheet.getRow(1);
        header.height = 24;

        // Style only the five table headers (A-E)
        for (let c = 1; c <= 5; c++) {
            const cell = header.getCell(c);

            cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
            cell.fill = {
                type: "pattern",
                pattern: "solid",
                fgColor: { argb: "FFA71920" }
            };
            cell.alignment = { vertical: "middle", horizontal: "left" };
        }

        // Existing members: reference columns in light grey, everything else white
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

        /* ---------- RULES FOR ROWS (existing and still-empty) ---------- */

        // Applied well past the member list so new rows get them too,
        // without painting any colour on the empty rows.
        const lastRule = members.length + 1 + MAX_BULK_ROWS;

        for (let r = 2; r <= lastRule; r++) {
            sheet.getCell("A" + r).numFmt = "@";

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

        /* ---------- TOTALS (row 1, whole-column formulas) ---------- */

        const sumTypes = function (types) {
            return types
                .map(function (type) {
                    return 'SUMIF($C:$C,"' + type + '",$D:$D)';
                })
                .join("+");
        };

        const totals = [
            {
                labelCell: "G1",
                valueCell: "H1",
                label: TOTAL_LABELS[0],
                formula: sumTypes([
                    "DEPOSIT",
                    "INTEREST_PAYOUT",
                    "ADJUSTMENT",
                    "TRANSFER"
                ]),
                color: "FF16834A"
            },
            {
                labelCell: "I1",
                valueCell: "J1",
                label: TOTAL_LABELS[1],
                formula: sumTypes(["WITHDRAWAL", "PENALTY"]),
                color: "FFC9363E"
            },
            {
                labelCell: "K1",
                valueCell: "L1",
                label: TOTAL_LABELS[2],
                formula: "H1-J1",
                color: "FF202020"
            }
        ];

        totals.forEach(function (item) {
            const label = sheet.getCell(item.labelCell);
            const value = sheet.getCell(item.valueCell);

            label.value = item.label;
            label.font = { bold: true, size: 9, color: { argb: "FFFFFFFF" } };
            label.fill = {
                type: "pattern",
                pattern: "solid",
                fgColor: { argb: item.color }
            };
            label.alignment = { vertical: "middle", horizontal: "center" };

            value.value = { formula: item.formula, result: 0 };
            value.numFmt = "#,##0.00";
            value.font = { bold: true, size: 12, color: { argb: item.color } };
            value.fill = {
                type: "pattern",
                pattern: "solid",
                fgColor: { argb: "FFF3F4F3" }
            };
            value.alignment = { vertical: "middle", horizontal: "right" };
        });

        /* ---------- INSTRUCTIONS SHEET ---------- */

        const guide = workbook.addWorksheet("Instructions");
        guide.getColumn(1).width = 100;

        const lines = [
            ["HOW TO USE THIS TEMPLATE", true],
            ["", false],
            ["1. Every existing member is already listed in the Transactions sheet.", false],
            ["2. For each transaction, choose a Transaction Type from the dropdown and enter the Amount.", false],
            ["3. Description is optional. If left blank it is saved as \"Bulk upload\".", false],
            ["4. Rows where Transaction Type and Amount are both blank are skipped.", false],
            ["5. For a second transaction of the same member, type their Employee ID (or Member Name) in the next empty row under the list.", false],
            ["6. NEW MEMBERS: type the name (and Employee ID, if they have one) in the next empty row under the list, then the Transaction Type and Amount. The member is created automatically with the transaction and balance. Their address and contact are saved as N/A, and the user who uploads the file is saved as the one who registered them.", false],
            ["7. Existing members are matched by Employee ID first, then by exact Member Name. For a new member with a blank Employee ID, the name must not already exist.", false],
            ["8. If an Employee ID is new but the name already exists under another Employee ID, the row is rejected so no duplicate member is created.", false],
            ["9. Amounts must be greater than zero with at most 2 decimal places. Do not enter negative numbers.", false],
            ["10. Withdrawal and Penalty subtract from the balance. All other types add to it.", false],
            ["11. A withdrawal or penalty cannot take a balance below zero (a new member starts at 0).", false],
            ["12. The whole file is checked first. If any row has an error, nothing is imported. If saving fails midway, everything is undone.", false],
            ["13. Maximum " + MAX_BULK_ROWS + " transactions per file.", false],
            ["14. The totals at the top right (Total Credits, Total Debits, Net Total) update by themselves for every row you add, no matter where it is. They are ignored on upload.", false],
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
// 1. read the file  2. validate every row (balances tracked per member)
// 3. create new members  4. write ledger rows  5. update + verify balances
// Any failure in 3-5 undoes everything.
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
            const rawName = cols.name ? cellValue(row.getCell(cols.name)) : "";
            const rawType = cellValue(row.getCell(cols.type));
            const rawAmount = cellValue(row.getCell(cols.amount));
            const rawDescription = cols.description
                ? cellValue(row.getCell(cols.description))
                : "";

            // Totals rows from an older template are skipped
            if (
                TOTAL_LABELS.includes(
                    String(rawName ?? "").trim().toUpperCase()
                )
            ) {
                continue;
            }

            // Untouched rows (type and amount both empty) are skipped
            if (isBlank(rawType) && isBlank(rawAmount)) continue;

            entries.push({
                row: r,
                employeeId: String(rawEmployee ?? "").trim(),
                memberName: String(rawName ?? "").trim().replace(/\s+/g, " "),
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
        const byName = new Map();
        const running = new Map(); // member key -> balance as of this row
        const newMembers = new Map(); // key -> member that will be created

        members.forEach(function (m) {
            const member = {
                key: "M" + m.memberId,
                isNew: false,
                memberId: m.memberId,
                employeeId: String(m.employeeId ?? "").trim(),
                name: m.memberName || ""
            };

            if (member.employeeId) {
                if (!byEmployee.has(member.employeeId)) {
                    byEmployee.set(member.employeeId, []);
                }
                byEmployee.get(member.employeeId).push(member);
            }

            const nameKey = normName(member.name);

            if (nameKey) {
                if (!byName.has(nameKey)) byName.set(nameKey, []);
                byName.get(nameKey).push(member);
            }

            running.set(member.key, Number(m.balance || 0));
        });

        function registerNew(key, employeeId, name) {
            if (!newMembers.has(key)) {
                newMembers.set(key, {
                    key,
                    isNew: true,
                    memberId: null,
                    employeeId,
                    name
                });
                running.set(key, 0);
            }

            return newMembers.get(key);
        }

        const errors = [];
        const valid = [];

        entries.forEach(function (entry) {
            const problems = [];
            const nameKey = normName(entry.memberName);

            let member = null;

            if (entry.employeeId) {
                const matches = byEmployee.get(entry.employeeId) || [];

                if (matches.length > 1) {
                    problems.push("Employee ID matches more than one member.");
                } else if (matches.length === 1) {
                    member = matches[0];
                } else if (!entry.memberName) {
                    problems.push(
                        "Employee ID not found. Enter a Member Name to add a new member."
                    );
                } else {
                    const sameName = byName.get(nameKey) || [];

                    if (sameName.length) {
                        problems.push(
                            "Member Name already exists under Employee ID " +
                                (sameName[0].employeeId || "(none)") +
                                ". Use that Employee ID."
                        );
                    } else {
                        member = registerNew(
                            "E:" + entry.employeeId,
                            entry.employeeId,
                            entry.memberName
                        );
                    }
                }
            } else if (!entry.memberName) {
                problems.push("Employee ID or Member Name is required.");
            } else {
                const matches = byName.get(nameKey) || [];

                if (matches.length > 1) {
                    problems.push(
                        "Member Name matches more than one member. Use the Employee ID."
                    );
                } else if (matches.length === 1) {
                    member = matches[0];
                } else {
                    member = registerNew("N:" + nameKey, "", entry.memberName);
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
            let balanceAfter = null;

            if (!problems.length) {
                const next = round2(
                    running.get(member.key) + getSignedAmount(type, amount)
                );

                if (next < 0) {
                    problems.push(
                        "Insufficient balance. Balance at this point would be -₱" +
                            Math.abs(next).toFixed(2) +
                            "."
                    );
                } else {
                    running.set(member.key, next);
                    balanceAfter = next;
                }
            }

            if (problems.length) {
                errors.push({
                    row: entry.row,
                    employeeId: entry.employeeId,
                    memberName: entry.memberName,
                    message: problems.join(" ")
                });
                return;
            }

            valid.push({
                row: entry.row,
                member,
                type,
                amount,
                balanceAfter,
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

        /* ---------- RECORD EVERYTHING (all-or-nothing) ---------- */

        const createdMemberIds = [];
        const createdAccountIds = [];
        const ledgerIds = [];
        const appliedNet = new Map(); // memberId -> net change already added

        let currentRow = null;

        async function undo() {
            for (const [memberId, net] of appliedNet) {
                try {
                    await Query(
                        `UPDATE member_savings
                         SET ms_current_balance = ms_current_balance - ?,
                             ms_update_at = ?
                         WHERE ms_member_id = ?`,
                        [net, new Date(), memberId]
                    );
                } catch (e) {
                    console.error("Bulk undo balance:", e);
                }
            }

            if (ledgerIds.length) {
                try {
                    await Query(
                        `DELETE FROM savings_ledger
                         WHERE sl_id IN (${placeholders(ledgerIds)})`,
                        ledgerIds
                    );
                } catch (e) {
                    console.error("Bulk undo ledger:", e);
                }
            }

            const accountMembers = createdAccountIds.concat(createdMemberIds);

            if (accountMembers.length) {
                try {
                    await Query(
                        `DELETE FROM member_savings
                         WHERE ms_member_id IN (${placeholders(accountMembers)})`,
                        accountMembers
                    );
                } catch (e) {
                    console.error("Bulk undo accounts:", e);
                }
            }

            if (createdMemberIds.length) {
                try {
                    await Query(
                        `DELETE FROM master_members
                         WHERE mm_id IN (${placeholders(createdMemberIds)})`,
                        createdMemberIds
                    );
                } catch (e) {
                    console.error("Bulk undo members:", e);
                }
            }
        }

        try {
            // 1. Create new members (and their savings account)
            const idByKey = new Map();

            for (const nm of newMembers.values()) {
                const inserted = await Query(
                    `INSERT INTO master_members (
                        mm_employee_id,
                        mm_fullname,
                        mm_address,
                        mm_contact_no,
                        mm_register_by
                     )
                     VALUES (?, ?, ?, ?, ?)`,
                    [
                        nm.employeeId || null,
                        nm.name,
                        DEFAULT_ADDRESS,
                        DEFAULT_CONTACT,
                        createdBy // the user who uploaded the file
                    ]
                );

                const newId = Number(inserted && inserted.insertId);

                if (!Number.isInteger(newId) || newId <= 0) {
                    throw new Error("Unable to create member " + nm.name + ".");
                }

                createdMemberIds.push(newId);
                idByKey.set(nm.key, newId);

                await Query(
                    `INSERT INTO member_savings (
                        ms_id, ms_member_id, ms_current_balance, ms_update_at
                     ) VALUES (?, ?, 0, ?)`,
                    [crypto.randomUUID(), newId, new Date()]
                );
            }

            const memberIdOf = (item) =>
                item.member.isNew
                    ? idByKey.get(item.member.key)
                    : item.member.memberId;

            // 2. Make sure every existing member has a savings account
            const existingIds = new Set();

            valid.forEach(function (item) {
                if (!item.member.isNew) existingIds.add(item.member.memberId);
            });

            for (const memberId of existingIds) {
                if ((await getBalance(memberId)) === null) {
                    await Query(
                        `INSERT INTO member_savings (
                            ms_id, ms_member_id, ms_current_balance, ms_update_at
                         ) VALUES (?, ?, 0, ?)`,
                        [crypto.randomUUID(), memberId, new Date()]
                    );

                    createdAccountIds.push(memberId);
                }
            }

            // 3. Ledger rows (reference numbers handed out in order)
            const baseTime = Date.now();
            const prefix = referencePrefix(new Date());
            let seq = await lastSequence(prefix);

            const net = new Map();
            let credits = 0;
            let debits = 0;

            for (let i = 0; i < valid.length; i++) {
                const item = valid[i];
                const memberId = memberIdOf(item);
                const signed = getSignedAmount(item.type, item.amount);

                currentRow = item.row;

                let saved = false;

                for (let attempt = 0; attempt < 5 && !saved; attempt++) {
                    seq += 1;

                    const ledgerId = crypto.randomUUID();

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
                                ledgerId,
                                memberId,
                                item.type,
                                item.amount,
                                item.balanceAfter,
                                prefix + String(seq).padStart(4, "0"),
                                item.description,
                                createdBy,
                                new Date(baseTime + i)
                            ]
                        );

                        ledgerIds.push(ledgerId);
                        saved = true;
                    } catch (err) {
                        if (err.code !== "ER_DUP_ENTRY") throw err;

                        // Someone else took this number: re-read and try again
                        seq = await lastSequence(prefix);
                    }
                }

                if (!saved) {
                    throw new Error("Unable to generate a unique reference number.");
                }

                net.set(memberId, round2((net.get(memberId) || 0) + signed));

                if (signed > 0) credits += item.amount;
                else debits += item.amount;
            }

            currentRow = null;

            // 4. Update each member's balance once
            for (const [memberId, change] of net) {
                const update = await Query(
                    `UPDATE member_savings
                     SET ms_current_balance = ms_current_balance + ?,
                         ms_update_at = ?
                     WHERE ms_member_id = ?
                       AND ms_current_balance + ? >= 0`,
                    [change, new Date(), memberId, change]
                );

                if (!update.affectedRows) {
                    throw new Error(
                        "A balance changed while importing (member #" +
                            memberId +
                            "). Please try again."
                    );
                }

                appliedNet.set(memberId, change);
            }

            // 5. Verify: every balance must equal what the file produced
            const expected = new Map();

            valid.forEach(function (item) {
                expected.set(memberIdOf(item), running.get(item.member.key));
            });

            for (const [memberId, wanted] of expected) {
                const actual = await getBalance(memberId);

                if (actual === null || Math.abs(actual - wanted) > 0.005) {
                    throw new Error(
                        "Balance check failed for member #" +
                            memberId +
                            " (expected ₱" +
                            wanted.toFixed(2) +
                            ", found ₱" +
                            (actual === null ? "none" : actual.toFixed(2)) +
                            ")."
                    );
                }
            }

            res.status(201).json({
                success: true,
                message: "Bulk upload completed.",
                data: {
                    imported: valid.length,
                    credits: round2(credits),
                    debits: round2(debits),
                    newMembers: createdMemberIds.length
                }
            });
        } catch (applyErr) {
            console.error("Bulk upload failed, rolling back:", applyErr);

            await undo();

            res.status(500).json({
                success: false,
                message:
                    "The import failed" +
                    (currentRow ? " at row " + currentRow : "") +
                    " and was fully undone. Nothing was saved. Reason: " +
                    (applyErr.sqlMessage || applyErr.message || "unknown error")
            });
        }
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