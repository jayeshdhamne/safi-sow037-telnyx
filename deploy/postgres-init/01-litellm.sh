#!/bin/bash
# Runs once, on the first start of an empty Postgres volume.
# Creates a separate database + user for LiteLLM (virtual keys, spend logs).
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
  CREATE USER litellm WITH PASSWORD '${LITELLM_DB_PASSWORD}';
  CREATE DATABASE litellm OWNER litellm;
EOSQL
