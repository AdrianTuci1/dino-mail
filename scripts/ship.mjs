#!/usr/bin/env node
/**
 * One command, two deploy targets:
 *
 *   pnpm ship vps      build the UI + server and run the Node stack (Docker)
 *   pnpm ship worker   build the UI and deploy the Worker (UI + API, Durable Object SQLite)
 *
 * Both targets come from the same source tree: the shared Hono app in
 * src/server/app.ts is mounted by src/server/node.ts on a VPS and by
 * src/server/worker.ts + the MailStore Durable Object on Cloudflare.
 *
 * Environment:
 *   VPS_HOST=user@host   copy the app over SSH and rebuild docker compose there
 *                        (without it, `ship vps` builds and starts compose locally)
 *   DEPLOY_TARGET        default target when the argument is omitted (vps|worker)
 *
 * The script never deploys a stale bundle: it rebuilds the client first and
 * fails fast on a typecheck error.
 */

import {spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, rmSync, statSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(root, 'app');

function run(command, args, options = {}) {
  const printable = [command, ...args].join(' ');
  console.log(`\n$ ${printable}`);
  const env = {...process.env};
  if (command === 'pnpm') {
    // Keep pnpm from aborting on ignored dependency build scripts.
    env.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN = 'false';
  }
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    stdio: 'inherit',
    env,
  });
  if (result.error) {
    console.error(`failed to start ${command}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`\ncommand failed (${result.status}): ${printable}`);
    process.exit(result.status ?? 1);
  }
}

function nodeModulesPresent() {
  return existsSync(path.join(appDir, 'node_modules'));
}

function buildClient() {
  run('pnpm', ['exec', 'vite', 'build'], {cwd: appDir});
}

function typecheck() {
  run('pnpm', ['exec', 'tsc', '-p', 'tsconfig.json', '--noEmit'], {cwd: appDir});
  run('pnpm', ['exec', 'tsc', '-p', 'tsconfig.server.json', '--noEmit'], {cwd: appDir});
}

function shipWorker({dryRun}) {
  if (!existsSync(path.join(appDir, 'dist', 'client', 'index.html'))) {
    throw new Error('client build missing; run the build first');
  }
  const args = ['exec', 'wrangler', 'deploy'];
  if (dryRun) args.push('--dry-run');
  run('pnpm', args, {cwd: appDir});
  if (dryRun) {
    console.log('\nDry run: bundle built, nothing uploaded.');
    return;
  }
  console.log('\nWorker deployed. Next: `wrangler secret put SESSION_SECRET`, `RESEND_API_KEY`,');
  console.log('and an Email Routing rule pointing at this Worker (see docs/deploy.md).');
}

/** First run on a fresh checkout: compose needs `.env` to exist. */
function ensureEnvFile() {
  const envPath = path.join(root, '.env');
  const example = path.join(root, '.env.example');
  if (existsSync(envPath) || !existsSync(example)) return;
  cpSync(example, envPath);
  console.log('\ncreated .env from .env.example — edit SESSION_SECRET, APP_URL, provider keys.');
}

function shipVps({dryRun}) {
  typecheck();
  ensureEnvFile();
  if (dryRun) {
    run('docker', ['compose', 'config', '-q'], {cwd: root});
    console.log('\nDry run: server typecheck clean, docker compose config valid.');
    return;
  }
  const host = process.env.VPS_HOST;
  if (!host) {
    // The usual self-host: this machine is the VPS (or a dev box with Docker).
    run('docker', ['compose', 'up', '-d', '--build'], {cwd: root});
    console.log('\nNode stack is up on this machine (see docker-compose.yml).');
    return;
  }

  // Remote VPS: copy the app without build output/data, then rebuild there.
  // The remote directory keeps its pre-rename name (`~/morrow`) so an existing
  // VPS install is updated in place instead of starting a second, empty copy.
  const staging = path.join(root, '.ship');
  rmSync(staging, {recursive: true, force: true});
  mkdirSync(staging, {recursive: true});
  for (const entry of ['app', 'docker-compose.yml', 'Caddyfile', '.env.example', 'README.md', 'docs']) {
    const source = path.join(root, entry);
    if (!existsSync(source)) continue;
    const target = path.join(staging, entry);
    if (statSync(source).isDirectory()) {
      cpSync(source, target, {
        recursive: true,
        filter: file => {
          const rel = path.relative(source, file);
          return !rel.split(path.sep).some(part => ['.git', 'node_modules', 'dist', 'data', '.wrangler'].includes(part));
        },
      });
    } else {
      cpSync(source, target);
    }
  }
  run('bash', [
    '-c',
    `tar czf - -C ${JSON.stringify(staging)} . | ssh ${host} 'mkdir -p ~/morrow && tar xzf - -C ~/morrow && cd ~/morrow && docker compose up -d --build'`,
  ], {cwd: root});
  rmSync(staging, {recursive: true, force: true});
  console.log(`\nNode stack is up on ${host} (docker compose).`);
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run') || args.includes('--check');
  const targetArg = args.find(arg => !arg.startsWith('--'));
  const target = (targetArg ?? process.env.DEPLOY_TARGET ?? 'vps').toLowerCase();
  if (target !== 'vps' && target !== 'worker') {
    console.error(`unknown target "${target}". Use: pnpm ship vps | pnpm ship worker`);
    process.exit(1);
  }
  if (!nodeModulesPresent()) {
    run('pnpm', ['install'], {cwd: appDir});
  }

  console.log(`\nDino-Mail — deploy target: ${target}${dryRun ? ' (dry run)' : ''}`);
  if (target === 'worker') {
    buildClient();
    shipWorker({dryRun});
  } else {
    buildClient();
    shipVps({dryRun});
  }
}

try {
  main();
} catch (error) {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
