// The Briefing as Markdown, for the MCP server's osrs_get_briefing tool: the Boss notes with a source per fact and a
// page link per Mechanic, and the Player profile.
import { DEFAULT_UI_PORT } from '../defaults';
import type { BossNotes } from './briefing';
import { PROFILE_FILE, readProfile, viewProfile } from './playerProfile';

/** The page of `npm run ui` on its default port: the MCP server cannot know a `--port` given to the UI. */
const PAGE = `http://127.0.0.1:${DEFAULT_UI_PORT}/`;

const pageLink = (boss: string, id?: string) => `${PAGE}?${new URLSearchParams({ tab: 'briefing', boss })}${id ? `#${id}` : ''}`;

/** A fact's sources, by their key in the notes' source list: "[wiki-strategy]", or "[a: says x] [b: says y]" when they disagree. */
const cite = (sources: { ref: string; says?: string }[]) => sources.map((s) => `[${s.ref}${s.says ? `: says ${s.says}` : ''}]`).join(' ');

export function mdBriefing(n: BossNotes): string {
  const link = (id: string) => pageLink(n.boss, id);
  const mechanic = (m: BossNotes['mechanics'][number]) => [
    `### ${m.name} (${m.style}${m.prayer ? `, prayer: ${m.prayer}` : ''}, boss HP ${m.from}% → ${m.to}%)`,
    `Page: ${link(m.id)}`,
    `- Tell: ${m.tell}`,
    `- Do: ${m.do}`,
    `- Miss: ${m.miss}${m.missDamage ? ` (${m.missDamage} damage)` : ''}`,
    `- Why: ${m.why}`,
    `- Sources: ${cite(m.sources)}`,
  ].join('\n');
  const inventories = Object.entries(n.inventory).flatMap(([style, inv]) => (inv
    ? [`- ${style}: ${inv.note} Items: ${inv.items.map((i) => i.item).join(', ')}. ${cite(inv.sources)}`] : []));
  return [
    `# Briefing: ${n.boss}`,
    n.status === 'draft'
      ? `Boss notes: Draft, checked on ${n.checkedOn}. Not reviewed yet: say so when you use them.`
      : `Boss notes: Reviewed, checked on ${n.checkedOn}.`,
    `Page: ${pageLink(n.boss)}`,
    `Credit: ${n.credit}`,
    '',
    '## Sources',
    ...Object.entries(n.sources).map(([ref, s]) => `- [${ref}] ${s.name}, ${s.date}: ${s.url}`),
    '',
    '## Cheat sheet: the Mechanics that kill you, the worst first',
    ...n.killers.map((id, i) => `${i + 1}. ${n.mechanics.find((m) => m.id === id)!.name}: ${link(id)}`),
    '',
    '## Phases',
    ...n.phases.map((p) => `- **${p.name}** (boss HP ${p.from}% → ${p.to}%): ${p.summary} Top mistake: ${p.topMistake} ${cite(p.sources)}`),
    '',
    '## Mechanics',
    ...n.mechanics.map(mechanic),
    '',
    '## Attack styles',
    `Attacks: ${n.styles.attacks.join(', ')}. Weakness: ${n.styles.weakness}. ${n.styles.detail} ${cite(n.styles.sources)}`,
    '',
    '## Methods, ranked',
    ...[...n.methods].sort((a, b) => a.rank - b.rank).map((m) => `${m.rank}. **${m.name}**: ${m.summary} ${cite(m.sources)}`),
    '',
    '## Gear principles',
    ...n.gearPrinciples.map((g) => `- ${g.principle} Why: ${g.why} ${cite(g.sources)}`),
    '',
    '## What to bring',
    ...inventories,
    '',
    '## Common mistakes',
    ...n.mistakes.map((m) => `- ${m.mistake} Fix: ${m.fix} ${cite(m.sources)}`),
    '',
    '## Combat achievements',
    ...n.combatAchievements.map((c) => `- ${c.name} (${c.tier}): ${c.task} Tip: ${c.tip} ${cite(c.sources)}`),
    '',
    '## Drops',
    ...n.drops.map((d) => `- ${d.item}: 1/${d.oneIn}${d.note ? ` (${d.note})` : ''} ${cite(d.sources)}`),
  ].join('\n');
}

/** The Player profile as the profile reader gives it (account type, Goals with the dry math, kc), or why it is not readable. */
export async function mdProfile(): Promise<string> {
  try {
    // The Briefing never reads the state file (legality condition), so it has no current player name: it shows the
    // last Hiscores answer for the name that the answer carries.
    const profile = await readProfile(PROFILE_FILE);
    return ['## Player profile', '```json', JSON.stringify(viewProfile(profile, profile.hiscores?.name ?? null), null, 2), '```'].join('\n');
  } catch (e) {
    return `## Player profile\nNot readable: ${(e as Error).message}`;
  }
}
