/** Minimal disposable HTTP server: the shared app + Node-only mail routes. */
import {serve} from '@hono/node-server';
import {app} from '../src/server/app.ts';
import {mailRoutes} from '../src/server/mail/routes.ts';

app.route('/', mailRoutes);
const port = Number(process.env.PORT ?? 3123);
serve({fetch: app.fetch, port}, info => {
  console.log(`ready http://127.0.0.1:${info.port}`);
});
