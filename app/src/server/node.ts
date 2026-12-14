/**
 * Node/VPS entry point: the same Hono app, plus the built client from disk.
 *
 * Docker runs this file as `node dist/server/node.js`; locally `tsx watch`
 * runs it during development.
 */

import {serve} from '@hono/node-server';
import {serveStatic} from '@hono/node-server/serve-static';
import {app} from './app.js';
import {readEnv} from './env.js';
import {startSmtpIn} from './mail/smtp.js';
import {startImapServer} from './mail/imap.js';
import {startSubmissionServer} from './mail/submission.js';
import {describeDkimConfig} from './mail/dkim.js';
import {mailRoutes} from './mail/routes.js';

// API routes first: the static/SPA middleware below is a catch-all and would
// otherwise answer /api/* with index.html once dist/client exists.
// Mail routes live in the Node entry only: they use node:sqlite.
app.route('/', mailRoutes);

// `vite build` writes here. Paths are relative to the process cwd (the image
// runs with WORKDIR /app, so dist/client resolves the same way).
app.use('*', serveStatic({root: './dist/client'}));

// SPA fallback: a path with no matching file gets index.html, and the client
// routes /mail, /calendar, /booking and /admin itself. Never for /api.
const spaFallback = serveStatic({path: './dist/client/index.html'});
app.use('*', (c, next) => (c.req.path.startsWith('/api/') ? next() : spaFallback(c, next)));

const port = Number(readEnv(undefined, 'PORT') ?? 3000);

serve({fetch: app.fetch, port}, info => {
  console.log(`mailmaxxing listening on http://localhost:${info.port}`);
});

// Self-contained mail: inbound SMTP on 2525 in dev, 25 in production.
const smtpPort = Number(process.env.SMTP_IN_PORT ?? 2525);
startSmtpIn({port: smtpPort});
startImapServer();

// Authenticated SMTP submission for mail clients (AUTH PLAIN/LOGIN required).
// Separate from inbound so the public listener never has to accept credentials.
const submissionPort = Number(process.env.SUBMISSION_PORT ?? 2587);
startSubmissionServer({port: submissionPort});

// DKIM is optional: configured through DKIM_DOMAIN/DKIM_SELECTOR/DKIM_PRIVATE_KEY.
console.log(`[dkim] signing ${describeDkimConfig()}`);

// TODO(jobs): start the VPS background timer here (setInterval + clearInterval
// on SIGTERM). Workers use the scheduled handler instead.
