#!/usr/bin/env bash
# Creates .env from .env.example and fills every internal secret with a random value.
# Never overwrites an existing .env. Secrets are never printed.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -f .env ]]; then
  echo ".env already exists — not touching it."
  exit 1
fi

cp .env.example .env
chmod 600 .env

set_var() {   # set_var NAME VALUE
  sed -i "s|^$1=.*|$1=$2|" .env
}

set_var POSTGRES_PASSWORD      "$(openssl rand -hex 24)"
set_var LITELLM_DB_PASSWORD    "$(openssl rand -hex 24)"
set_var LITELLM_MASTER_KEY     "sk-$(openssl rand -hex 24)"
set_var LITELLM_SALT_KEY       "sk-$(openssl rand -hex 24)"
set_var CALNODE_ENCRYPTION_KEY "$(openssl rand -hex 32)"   # Calnode recommends 32 random bytes
set_var N8N_ENCRYPTION_KEY     "$(openssl rand -hex 24)"
set_var N8N_WEBHOOK_SECRET     "$(openssl rand -hex 24)"
set_var SESSION_SECRET         "$(openssl rand -hex 32)"
set_var VOICE_TOOL_SECRET      "$(openssl rand -hex 24)"

echo "Created .env (permissions 600) with random internal secrets."
echo "Now run: nano .env   and fill in the lines marked FILL IN (Telnyx, SUPABASE_DB_URL, HUMAN_PHONE; the rest after section 8)."
