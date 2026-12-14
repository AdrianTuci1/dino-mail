/** Creates (or empties) a disposable target database: boot | empty. */
// Import the app (not just mail/db.ts) so the auth schema/columns exist exactly
// like a real first boot: routes import auth/session.js which runs the migration.
import '../src/server/app.ts';
import {db} from '../src/server/mail/db.ts';
import {counts} from './lib.ts';

const mode = process.argv[2] ?? 'boot';
if (mode === 'empty') {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as unknown as Array<{name: string}>;
  db.exec('PRAGMA foreign_keys = OFF');
  for (const {name} of tables) db.exec(`DELETE FROM "${name.replace(/"/g, '""')}"`);
} else if (mode !== 'boot') {
  throw new Error(`unknown mode ${mode}`);
}
console.log(JSON.stringify({mode, counts: counts()}, null, 2));
