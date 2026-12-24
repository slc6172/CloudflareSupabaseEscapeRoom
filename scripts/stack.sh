#!/usr/bin/env bash
# 本機測試堆疊:Postgres + PostgREST(取代本機 Supabase 的資料庫與 REST 層)。
# 用法:scripts/stack.sh start | stop | stop-rest | start-rest | reset
# 注意:這不含 Realtime、Edge Functions、Storage、Auth;那些需要 Docker 或雲端專案(見 P1、P2、P8、第 17 張)。
# 只有「資料庫端」的替身(scripts/test-stubs.sql):auth.jwt()、realtime.messages、realtime.send、realtime.topic。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGDATA="${PGDATA:-/tmp/escape-room-pgdata-utf8}"
PGPORT="${PGPORT:-14329}"
# 埠號刻意避開 Linux 的臨時埠範圍(32768–60999):否則測試途中的對外連線可能剛好占住埠,讓服務啟動失敗。
REST_PORT="${REST_PORT:-14330}"
JWT_SECRET="${JWT_SECRET:-local-test-jwt-secret-at-least-32-characters-long}"
PGBIN="$(ls -d /usr/lib/postgresql/*/bin | tail -1)"
RUN_AS=""
if [ "$(id -u)" = "0" ]; then RUN_AS="runuser -u postgres --"; fi
# 以下都可由環境變數覆寫:災難復原演練(test/s1/dr-drill.test.ts)在同一個 Postgres 上另外建一個「全新的專案」
# (新資料庫、新 PostgREST、新 JWT 密鑰),不影響測試用的主堆疊。
DB_NAME="${DB_NAME:-app_test}"
REST_PID="${REST_PID:-/tmp/escape-room-postgrest.pid}"
REST_CONF="${REST_CONF:-/tmp/escape-room-postgrest.conf}"

pg()   { $RUN_AS "$PGBIN/$1" "${@:2}"; }
export PGCLIENTENCODING=UTF8
psqlq() { $RUN_AS "$PGBIN/psql" -h 127.0.0.1 -p "$PGPORT" -U postgres -v ON_ERROR_STOP=1 -q "$@"; }

start_pg() {
  if [ ! -d "$PGDATA" ]; then
    mkdir -p "$PGDATA"; [ -n "$RUN_AS" ] && chown postgres "$PGDATA"
    # 與 Supabase 一致:UTF-8 編碼(C 語系的預設是 SQL_ASCII,會讓字元長度與正規表示式的行為失真)。
    pg initdb -D "$PGDATA" -U postgres --auth=trust -E UTF8 --locale=C.UTF-8 >/dev/null
  fi
  if ! pg pg_ctl -D "$PGDATA" status >/dev/null 2>&1; then
    pg pg_ctl -D "$PGDATA" -o "-p $PGPORT -k /tmp -c listen_addresses=127.0.0.1" -l /tmp/escape-room-pg.log -w start >/dev/null
  fi
}

migrate() {
  # 重建 Supabase 預設角色(本機不是 Supabase,所以自己建)。
  psqlq -d postgres -f "$ROOT/scripts/bootstrap-roles.sql"
  psqlq -d postgres -c "drop database if exists ${DB_NAME}" -c "create database ${DB_NAME} template template0 encoding 'UTF8' lc_collate 'C.UTF-8' lc_ctype 'C.UTF-8'"
  psqlq -d ${DB_NAME} -f "$ROOT/scripts/test-stubs.sql"
  shopt -s nullglob
  for f in "$ROOT"/supabase/migrations/*.sql; do psqlq -d ${DB_NAME} -f "$f"; done
}

start_rest() {
  cat > "$REST_CONF" <<CONF
db-uri = "postgres://authenticator@127.0.0.1:$PGPORT/${DB_NAME}"
db-schemas = "public"
db-anon-role = "anon"
jwt-secret = "$JWT_SECRET"
server-host = "127.0.0.1"
server-port = $REST_PORT
CONF
  if [ -f "$REST_PID" ] && kill -0 "$(cat $REST_PID)" 2>/dev/null; then return; fi
  nohup "${POSTGREST_BIN:-/opt/bin/postgrest}" "$REST_CONF" > /tmp/escape-room-postgrest.log 2>&1 &
  echo $! > "$REST_PID"
  # 必須等到 200(結構快取載入完成);啟動初期會先回 503 PGRST002。
  for i in $(seq 1 150); do
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$REST_PORT/" || true)"
    [ "$code" = "200" ] && return
    sleep 0.2
  done
  echo "PostgREST 啟動失敗" >&2; cat /tmp/escape-room-postgrest.log >&2; exit 1
}

stop_rest() {
  if [ -f "$REST_PID" ]; then
    pid="$(cat "$REST_PID")"
    kill "$pid" 2>/dev/null || true
    # 等到程序真的結束(連接埠關閉),否則緊接著的請求可能仍被舊程序處理。
    for i in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    kill -9 "$pid" 2>/dev/null || true
    rm -f "$REST_PID"
  fi
}

# 對測試資料庫執行一段 SQL(以資料庫擁有者身分,模擬儀表板 SQL Editor 的緊急修改)。
run_sql() { psqlq -d ${DB_NAME} -At -c "$1"; }

case "${1:-}" in
  sql)        run_sql "$2" ;;
  dump)       $RUN_AS "$PGBIN/pg_dump" -h 127.0.0.1 -p "$PGPORT" -U postgres -d ${DB_NAME} --data-only ;;
  start)      start_pg; migrate; start_rest ;;
  reset)      stop_rest; start_pg; migrate; start_rest ;;
  start-rest) start_rest ;;
  stop-rest)  stop_rest ;;
  stop)       stop_rest; pg pg_ctl -D "$PGDATA" -m fast stop >/dev/null 2>&1 || true ;;
  *) echo "usage: $0 start|reset|start-rest|stop-rest|stop" >&2; exit 2 ;;
esac
