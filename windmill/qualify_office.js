#!/usr/bin/env node
'use strict';
/**
 * npm run deploy:office   (SOW 037 A01: "Windmill deploy/smoke succeeds")
 *
 * 1. Makes sure folder f/safi and script f/safi/qualify_office exist in Windmill
 *    (deploys windmill/qualify_office.ts; a changed file creates a new script version).
 * 2. Runs it as a Windmill JOB on the Office's worker and waits for the result.
 * 3. Prints every check, the Windmill job id (evidence) and READY / NOT READY.
 * Needs WINDMILL_URL, WINDMILL_TOKEN, WINDMILL_WORKSPACE and PUBLIC_BASE_URL in .env.
 */
const fs = require('fs');
const path = require('path');
const settingsMod = require('../telephony/lib/settings');
const axios = require('../telephony/node_modules/axios');

settingsMod.load({ strict: false }); // loads .env
const WM = (process.env.WINDMILL_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '');
const WS = process.env.WINDMILL_WORKSPACE || 'safi';
const TOKEN = process.env.WINDMILL_TOKEN || '';
const PUBLIC = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const SCRIPT_PATH = 'f/safi/qualify_office';

const wm = axios.create({ baseURL: `${WM}/api/w/${WS}`, timeout: 20000, headers: { Authorization: `Bearer ${TOKEN}` }, validateStatus: () => true });

async function ensureScript() {
  await wm.post('/folders/create', { name: 'safi' }); // 400 "already exists" is fine
  const content = fs.readFileSync(path.join(__dirname, 'qualify_office.ts'), 'utf8');
  const cur = await wm.get(`/scripts/get/p/${SCRIPT_PATH}`);
  if (cur.status === 200 && cur.data?.content === content) return { deployed: false, hash: cur.data.hash };
  const r = await wm.post('/scripts/create', {
    path: SCRIPT_PATH,
    parent_hash: cur.status === 200 ? cur.data.hash : undefined,
    summary: 'SAFI Office qualification (SOW 037 A01)',
    description: 'Checks Calnode, n8n, NATS, LiteLLM, Mailpit and the telephony service (+ Supabase, S3) from inside the Office.',
    content,
    language: 'bun',
  });
  if (r.status >= 300) throw new Error(`Windmill refused the script (${r.status}): ${JSON.stringify(r.data).slice(0, 300)}`);
  return { deployed: true, hash: r.data };
}

async function runJob() {
  const start = await wm.post(`/jobs/run/p/${SCRIPT_PATH}`, { public_health_url: `${PUBLIC}/health` });
  if (start.status >= 300) throw new Error(`could not start the job (${start.status}): ${JSON.stringify(start.data).slice(0, 200)}`);
  const jobId = String(start.data).replace(/"/g, '');
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const r = await wm.get(`/jobs_u/completed/get_result_maybe/${jobId}`);
    if (r.status === 200 && r.data?.completed) return { jobId, result: r.data.result, success: r.data.success };
  }
  throw new Error(`job ${jobId} did not finish within 120 s (check Windmill -> Runs)`);
}

(async () => {
  if (!TOKEN) throw new Error('WINDMILL_TOKEN is empty in .env (Windmill -> Workspace settings -> Tokens)');
  if (!PUBLIC.startsWith('https://')) throw new Error('PUBLIC_BASE_URL must be the https:// address');
  console.log('\nSAFI SOW 037 — Office qualification (runs as a Windmill job)\n');
  const s = await ensureScript();
  console.log(`Windmill script ${SCRIPT_PATH} ${s.deployed ? 'deployed (new version)' : 'already current'}`);
  const { jobId, result } = await runJob();
  for (const c of result?.checks || []) console.log(`  ${c.ok ? 'OK  ' : 'FAIL'}  ${c.name.padEnd(36)} ${c.detail}`);
  console.log(`\nWindmill job id: ${jobId}   (${WM}/run/${jobId}?workspace=${WS})`);
  console.log(result?.ready ? '\nOFFICE READY\n' : '\nOFFICE NOT READY — fix the FAIL lines above\n');
  process.exitCode = result?.ready ? 0 : 1;
})().catch((e) => { console.error(`\nQualification could not run: ${e.message}\n`); process.exitCode = 2; });
