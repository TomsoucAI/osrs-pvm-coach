// Hiscores reader (spec #72, module 4; ADR 1): kc per boss and the account type, from Jagex's public Hiscores.
// The account type comes from which Hiscores table answers for the name. An account is on the main table and on
// every table of its kind; a dead hardcore, a de-ironed or a de-ulted account keeps its old entry, frozen
// (method of osrs-json-hiscores `getStats`: it compares the overall xp across the tables).
//
// Privacy: the request names only the player, from the plugin's state file. It carries one header, a generic
// User-Agent: no contact data, no cookie.
import { z } from 'zod';

const HISCORES = 'https://secure.runescape.com/m=';
const USER_AGENT = 'osrs-pvm-coach (Hiscores read)';
const FETCH_TIMEOUT_MS = 5_000;
/** The Hiscores are asked again at most this often. */
const READ_INTERVAL_MS = 5 * 60_000;

export type AccountType = 'unknown' | 'main' | 'ironman' | 'hardcore ironman' | 'ultimate ironman';

/** One Hiscores answer: the account type and the kc per boss. A boss with no entry is not listed. */
export interface HiscoresAnswer { name: string; accountType: AccountType; kc: Record<string, number>; readAt: number }

// index_lite.json: `skills` (Overall first) and `activities`. An activity with no entry has score -1.
const LiteSchema = z.object({
  skills: z.array(z.object({ name: z.string(), xp: z.number() })),
  activities: z.array(z.object({ name: z.string(), score: z.number().int() })),
});
type Lite = { xp: number; kc: Record<string, number> };

type Table = 'hiscore_oldschool' | 'hiscore_oldschool_ironman' | 'hiscore_oldschool_hardcore_ironman' | 'hiscore_oldschool_ultimate';

export interface HiscoresReader {
  /** The answer for `name`, or null when the Hiscores cannot be read (no network, an error, an unknown name). */
  read(name: string): Promise<HiscoresAnswer | null>;
}

export function createHiscoresReader(fetchHiscores: typeof fetch, now: () => number): HiscoresReader {
  /** One table's entry, or null when the table has none for the name (404). Throws on any other failure. */
  async function table(name: string, which: Table): Promise<Lite | null> {
    const url = `${HISCORES}${which}/index_lite.json?player=${encodeURIComponent(name)}`;
    // `redirect: 'error'`: the request never leaves Jagex's host.
    const reply = await fetchHiscores(url, {
      headers: { 'User-Agent': USER_AGENT }, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (reply.status === 404) return null;
    if (!reply.ok) throw new Error(`Hiscores answered ${reply.status}`);
    const lite = LiteSchema.parse(await reply.json());
    const kc = Object.fromEntries(lite.activities.filter((a) => a.score >= 0).map((a) => [a.name, a.score]));
    return { xp: lite.skills.find((s) => s.name === 'Overall')?.xp ?? -1, kc };
  }

  async function ask(name: string): Promise<HiscoresAnswer | null> {
    const main = await table(name, 'hiscore_oldschool');
    if (!main) return null;
    const answer = (accountType: AccountType) => ({ name, accountType, kc: main.kc, readAt: now() });
    const ironman = await table(name, 'hiscore_oldschool_ironman');
    if (!ironman || ironman.xp !== main.xp) return answer('main');
    const hardcore = await table(name, 'hiscore_oldschool_hardcore_ironman');
    if (hardcore) return answer(hardcore.xp === ironman.xp ? 'hardcore ironman' : 'ironman');
    const ultimate = await table(name, 'hiscore_oldschool_ultimate');
    return answer(ultimate?.xp === ironman.xp ? 'ultimate ironman' : 'ironman');
  }

  // In-process memoization: one read per name per interval, failed or not, and one at a time.
  let last: { name: string; at: number; answer: Promise<HiscoresAnswer | null> } | null = null;

  return {
    read(name) {
      const at = now();
      if (last && last.name === name && at - last.at < READ_INTERVAL_MS) return last.answer;
      // No network, a timeout, a 5xx or a malformed answer: null, and the last answer stays in use.
      const answer = ask(name).catch(() => null);
      last = { name, at, answer };
      return answer;
    },
  };
}
