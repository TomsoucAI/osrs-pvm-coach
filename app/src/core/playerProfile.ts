// Player profile core (spec #72, module 3): the Goals and a typed kc per boss, in one local JSON file per player.
// The file lives next to the app's other local data (`~/.osrs-pvm-coach/`), outside the repo: it is private.
// This module hides the read, the atomic write, the schema check and the dry math, so the page computes nothing.
// Account type and the Hiscores kc come from the last Hiscores answer, kept in the file as a cache with its time.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import * as z from 'zod/v4';

/** The Player profile file of the player on this PC. */
export const PROFILE_FILE = join(homedir(), '.osrs-pvm-coach', 'profile.json');

const name = z.string().trim().min(1).max(100);

const Goal = z.discriminatedUnion('kind', [
  /** An item drop, picked from the boss's Boss notes, with its drop rate: 1 in `oneIn` kills. */
  z.strictObject({
    kind: z.literal('item'), boss: name, item: name, oneIn: z.number().min(1).max(10_000_000), done: z.boolean(),
  }),
  /** A combat achievement, picked from the boss's Boss notes. The player marks it done by hand (v1). */
  z.strictObject({
    kind: z.literal('combatAchievement'), boss: name, name, done: z.boolean(),
  }),
]);

const kcByBoss = z.record(name, z.number().int().min(0).max(1_000_000));

/** The part of the profile that the player sets: the Goals and the typed kc. */
const profileFields = {
  goals: z.array(Goal).max(200),
  /** The kc that the player typed, by boss name. */
  kc: kcByBoss,
};

// A Goal is listed once.
const goalsOnce = (profile: { goals: z.infer<typeof Goal>[] }, ctx: z.RefinementCtx) => {
  const seen = new Set<string>();
  profile.goals.forEach((goal, i) => {
    const key = JSON.stringify([goal.kind, goal.boss, goal.kind === 'item' ? goal.item : goal.name]);
    if (seen.has(key)) ctx.addIssue({ code: 'custom', message: 'this Goal is listed twice', path: ['goals', i] });
    seen.add(key);
  });
};

/** What the page may write. The Hiscores cache is never in it: only the server writes the cache. */
const PlayerProfileSchema = z.strictObject(profileFields).superRefine(goalsOnce);

/** One Hiscores answer: the account type and the kc per boss. A boss with no entry is not listed. */
const HiscoresAnswerSchema = z.strictObject({
  name,
  accountType: z.enum(['unknown', 'main', 'ironman', 'hardcore ironman', 'ultimate ironman']),
  // A Hiscores score can pass the typed kc's limit, so it gets none.
  kc: z.record(name, z.number().int().min(0)),
  readAt: z.number().int().min(0),
});

/** The file: what the page writes, plus the last Hiscores answer as a cache with its time (ticket #80). */
const ProfileFileSchema = z.strictObject({
  ...profileFields,
  hiscores: HiscoresAnswerSchema.optional(),
}).superRefine(goalsOnce);

export type HiscoresAnswer = z.infer<typeof HiscoresAnswerSchema>;
export type AccountType = HiscoresAnswer['accountType'];
export type PlayerProfile = z.infer<typeof PlayerProfileSchema>;
export type ProfileFile = z.infer<typeof ProfileFileSchema>;
export type Goal = PlayerProfile['goals'][number];

/** The dry math of an item Goal: the kc it uses (Hiscores, else typed; null when neither), the expected kills, and the chance by now. */
export interface Dry { kc: number | null; expectedKills: number; chance: number | null }

/** What the profile endpoint returns: the profile with the dry math done. */
export interface ProfileView {
  /** From the last Hiscores answer; "unknown" when there is none. */
  accountType: AccountType;
  /** The typed kc only. */
  kc: PlayerProfile['kc'];
  /** The last Hiscores answer: the kc per boss, and how long ago it was read. Null when there is none. */
  hiscores: { kc: Record<string, number>; ageMs: number } | null;
  goals: (Goal & { dry?: Dry })[];
}

const EMPTY: ProfileFile = { goals: [], kc: {} };

/** For a drop of 1 in `oneIn`: the expected kills to get it, and the chance to have had it by `kc` kills. */
export function dryMath(oneIn: number, kc: number): { expectedKills: number; chance: number } {
  return { expectedKills: oneIn, chance: 1 - (1 - 1 / oneIn) ** kc };
}

/** A body checked against the profile schema: the profile, or a message safe to show. */
export function checkProfile(body: unknown): { ok: true; profile: PlayerProfile } | { ok: false; message: string } {
  const parsed = PlayerProfileSchema.safeParse(body);
  return parsed.success ? { ok: true, profile: parsed.data } : { ok: false, message: z.prettifyError(parsed.error) };
}

/** The profile on disk. No file yet is an empty profile. Throws when the file is malformed: it is never overwritten by a read. */
export async function readProfile(file: string): Promise<ProfileFile> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY;
    throw e;
  }
  const parsed = ProfileFileSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`Player profile ${file} is malformed:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** Writes the profile atomically: a temporary file in the same folder, then a rename over the old file. */
export async function writeProfile(file: string, profile: ProfileFile): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(profile, null, 2)}\n`, 'utf8');
    await rename(temp, file);
  } catch (e) {
    await rm(temp, { force: true });
    throw e;
  }
}

/**
 * The profile with the dry math done for each item Goal: from the Hiscores kc of its boss, else the typed kc.
 * The last Hiscores answer is used only when it is for `playerName`: an answer for another player is not shown.
 */
export function viewProfile(profile: ProfileFile, playerName: string | null, now: number = Date.now()): ProfileView {
  const hiscores = profile.hiscores?.name === playerName ? profile.hiscores : undefined;
  return {
    accountType: hiscores?.accountType ?? 'unknown',
    kc: profile.kc,
    hiscores: hiscores ? { kc: hiscores.kc, ageMs: Math.max(0, now - hiscores.readAt) } : null,
    goals: profile.goals.map((goal) => {
      if (goal.kind !== 'item') return goal;
      const kc = hiscores?.kc[goal.boss] ?? profile.kc[goal.boss] ?? null;
      const { expectedKills, chance } = dryMath(goal.oneIn, kc ?? 0);
      return { ...goal, dry: { kc, expectedKills, chance: kc === null ? null : chance } };
    }),
  };
}
