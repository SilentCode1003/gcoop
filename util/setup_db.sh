#!/usr/bin/env bash
set -euo pipefail

# Resolve ../database/sql relative to this script's location
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SQL_DIR="$(cd "$SCRIPT_DIR/../database/sql" 2>/dev/null && pwd || true)"

if [[ -z "$SQL_DIR" || ! -d "$SQL_DIR" ]]; then
  echo "Error: SQL directory not found at $SCRIPT_DIR/../database/sql" >&2
  exit 1
fi

if ! command -v mysql >/dev/null 2>&1; then
  echo "Error: 'mysql' client not found. Install it (e.g., sudo apt install mysql-client)." >&2
  exit 1
fi

# 1. Prompt for database schema name and connection details
read -rp "Enter database schema name to create: " DB_NAME
if [[ -z "$DB_NAME" || ! "$DB_NAME" =~ ^[a-zA-Z0-9_]+$ ]]; then
  echo "Error: Schema name must be non-empty and contain only letters, numbers, and underscores." >&2
  exit 1
fi

read -rp "MySQL host [127.0.0.1]: " DB_HOST
DB_HOST="${DB_HOST:-127.0.0.1}"

read -rp "MySQL port [3306]: " DB_PORT
DB_PORT="${DB_PORT:-3306}"

read -rp "MySQL user [root]: " DB_USER
DB_USER="${DB_USER:-root}"

read -rsp "MySQL password: " DB_PASS
echo

export MYSQL_PWD="$DB_PASS"
trap 'unset MYSQL_PWD' EXIT

# 2. Load all .sql files from the directory, sorted alphabetically
mapfile -t FILES < <(find "$SQL_DIR" -maxdepth 1 -type f -name '*.sql' | sort)
if [[ ${#FILES[@]} -eq 0 ]]; then
  echo "Error: No .sql files found in: $SQL_DIR" >&2
  exit 1
fi

# 3. Create database schema
echo "Creating schema '$DB_NAME' (if not exists)..."
mysql -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER" \
  -e "CREATE DATABASE IF NOT EXISTS \`$DB_NAME\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"

# 4. Execute each SQL file
for file in "${FILES[@]}"; do
  echo "Executing $(basename "$file")..."
  mysql -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER" "$DB_NAME" < "$file"
done

echo "Done! Executed ${#FILES[@]} SQL file(s) into schema '$DB_NAME'."