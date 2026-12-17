#!/usr/bin/env bash
# Deploys the ranking + diagnostics Worker, its D1 database (schema.sql) and its daily cron trigger
# (deletes diagnostics older than 90 days) with the Cloudflare REST API. Safe to re-run.
# Credentials come from the environment only (never commit them):
#   CLOUDFLARE_API_TOKEN (preferred: a token with Workers Scripts:Edit + D1:Edit)
#   or CLOUDFLARE_API_KEY + CLOUDFLARE_EMAIL (global key)
# Optional: CLOUDFLARE_ACCOUNT_ID (defaults to the first account).
set -euo pipefail
cd "$(dirname "$0")"
API=https://api.cloudflare.com/client/v4
NAME=steelwake-ranking
if [[ -n "${CLOUDFLARE_API_TOKEN:-}" ]]; then
  AUTH=(-H "Authorization: Bearer $CLOUDFLARE_API_TOKEN")
else
  AUTH=(-H "X-Auth-Email: $CLOUDFLARE_EMAIL" -H "X-Auth-Key: $CLOUDFLARE_API_KEY")
fi
cf() { curl -sS --fail-with-body "${AUTH[@]}" "$@"; }
jqpy() { python3 -c "import json,sys; d=json.load(sys.stdin); $1"; }

ACC=${CLOUDFLARE_ACCOUNT_ID:-$(cf "$API/accounts" | jqpy "print(d['result'][0]['id'])")}

DB=$(cf "$API/accounts/$ACC/d1/database?name=$NAME" | jqpy "r=[x for x in d['result'] if x['name']=='$NAME']; print(r[0]['uuid'] if r else '')")
if [[ -z "$DB" ]]; then
  DB=$(cf -X POST "$API/accounts/$ACC/d1/database" -H 'Content-Type: application/json' --data "{\"name\":\"$NAME\"}" | jqpy "print(d['result']['uuid'])")
  echo "created D1 database $DB"
fi
python3 -c "import json; print(json.dumps({'sql': open('schema.sql').read()}))" |
  cf -X POST "$API/accounts/$ACC/d1/database/$DB/query" -H 'Content-Type: application/json' --data @- | jqpy "print('schema:', d['success'])"

META=$(python3 -c "import json; print(json.dumps({'main_module':'worker.js','compatibility_date':'2026-12-01','bindings':[{'type':'d1','name':'DB','id':'$DB'}]}))")
cf -X PUT "$API/accounts/$ACC/workers/scripts/$NAME" \
  -F "metadata=$META;type=application/json" \
  -F "worker.js=@worker.js;type=application/javascript+module" | jqpy "print('upload:', d['success'])"
cf -X PUT "$API/accounts/$ACC/workers/scripts/$NAME/schedules" -H 'Content-Type: application/json' \
  --data '[{"cron":"23 3 * * *"}]' | jqpy "print('cron:', d['success'], [s['cron'] for s in d['result']['schedules']])"
cf -X POST "$API/accounts/$ACC/workers/scripts/$NAME/subdomain" -H 'Content-Type: application/json' \
  --data '{"enabled":true,"previews_enabled":false}' | jqpy "print('workers.dev:', d['success'])"
SUB=$(cf "$API/accounts/$ACC/workers/subdomain" | jqpy "print(d['result']['subdomain'])")
echo "https://$NAME.$SUB.workers.dev"
