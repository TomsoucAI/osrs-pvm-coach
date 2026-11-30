// What the two entry points share: the UI page's default port and the Boss notes folder.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The port of `npm run ui` when `--port` is not given. */
export const DEFAULT_UI_PORT = 4780;

/** The repo's top-level boss-notes/ folder, from an entry point bundled at dist/<entry>.js (pass its `import.meta.url`). */
export const bossNotesDir = (entryUrl: string) => join(dirname(fileURLToPath(entryUrl)), '..', '..', 'boss-notes');
