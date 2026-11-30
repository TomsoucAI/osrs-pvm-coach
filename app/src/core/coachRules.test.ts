// The Coach's rules: the static text that the MCP server sends as `instructions` and at the top of the Briefing tool.
// Run with: npm run build && node --test dist/core.test.js (from app/)
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { COACH_RULES } from './coachRules';

test('the rules refuse a question asked during a fight with "ask me after the kill"', () => {
  assert.match(COACH_RULES, /never during a fight/i);
  assert.match(COACH_RULES, /"Ask me after the kill\."/);
  assert.match(COACH_RULES, /pray/i);
  assert.match(COACH_RULES, /attack/i);
  assert.match(COACH_RULES, /stand/i);
});

test('the rules answer from the Boss notes, cite them, and label anything else as unverified', () => {
  assert.match(COACH_RULES, /answer from the Boss notes/i);
  assert.match(COACH_RULES, /cite/i);
  assert.match(COACH_RULES, /"unverified, not in my Boss notes"/);
  assert.match(COACH_RULES, /notes are missing/i);
});

test('the rules say when notes are a draft and link to the Mechanic on the page', () => {
  assert.match(COACH_RULES, /draft/i);
  assert.match(COACH_RULES, /#slam/);
});

test('the rules give the veteran voice: direct, ranked methods, the reason, the mistake, the truth', () => {
  for (const word of [/direct/i, /rank/i, /reason/i, /mistake/i, /wrong/i]) assert.match(COACH_RULES, word);
});
