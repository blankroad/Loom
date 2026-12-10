import { readFileSync } from 'node:fs';

const { prompt } = JSON.parse(readFileSync(0, 'utf8'));
const namedSkill = /(?:^|[\s`])[/$]task-team(?=$|[\s.,!?`]|으로|로|을|를)/i;
if (typeof prompt === 'string' && (namedSkill.test(prompt) || (/\bherdr\b/i.test(prompt) && /병렬|parallel/i.test(prompt)))) {
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: 'When performing Loom team work, follow the user’s requested execution route and the project task-team skill. For the Herdr route, run scripts/team-preflight.mjs for the named project session, then confirm independent assignments in Herdr foreground panes before tracked implementation edits. Record the actual pane IDs and handoffs. Report blocked workers without silently substituting another route.',
    },
  }));
}
