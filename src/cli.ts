import { JiraClient, describeError } from './jira-client.js';

const USAGE = `jira-cli — minimal Jira CLI for pathwise.atlassian.net

USAGE
  npm run cli -- <command> [args]        (or:  node --import tsx src/cli.ts <command>)

READ
  whoami
      Show the authenticated user. Use this first to confirm .env credentials work.

  get <ISSUE-KEY> [--raw]
      Fetch one issue. Default is the slim dev shape (key, status, assignee, description,
      comments, …) — ~95% smaller than raw. Pass --raw for the full Jira payload.
        get <ISSUE-KEY> <field,field,...> --raw   restrict raw output to specific fields

  search "<JQL>" [maxResults] [--all]
      Run a JQL query (default 50, max 100 per page). Prints "KEY  summary" per row.
      --all follows pagination and returns every match (ignores maxResults).

  transitions <ISSUE-KEY>
      List the status transitions available from the issue's current status (id + name).
      Run this to find the <transitionId> for the 'transition' command.

  linktypes
      List available issue link type names (e.g. Blocks, Relates) for the 'link' command.

WRITE
  comment <ISSUE-KEY> "<text>"
      Add a comment. Plain text is wrapped in Atlassian Document Format automatically.

  assign <ISSUE-KEY> [accountId | me | none]
      Assign the issue. Default (or "me") assigns to you; "none" unassigns;
      or pass a specific accountId.

  link <INWARD-KEY> <TYPE> <OUTWARD-KEY> ["comment"]
      Link two issues, e.g. link TRIPS-1 Blocks TRIPS-2  (TRIPS-1 blocks TRIPS-2).
      See 'linktypes' for valid TYPE names.

  transition <ISSUE-KEY> <transitionId> ["comment"]
      Move the issue to a new status (optionally with a comment).
      Get <transitionId> from 'transitions' first.

  help | --help | -h
      Show this help.

EXAMPLES
  npm run cli -- whoami
  npm run cli -- get TRIPS-1267
  npm run cli -- get TRIPS-1267 --raw
  npm run cli -- search "project = TRIPS AND status = 'In Progress' ORDER BY updated DESC" 10
  npm run cli -- comment TRIPS-1267 "Deployed to UAT"
  npm run cli -- transitions TRIPS-1267
  npm run cli -- transition TRIPS-1267 31

SETUP
  Requires .env with JIRA_BASE_URL, JIRA_EMAIL, JIRA_TOKEN (Atlassian Cloud Basic auth).
  Create an API token: https://id.atlassian.com/manage-profile/security/api-tokens
`;

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(USAGE);
    return;
  }

  const jira = new JiraClient();

  switch (cmd) {
    case 'whoami': {
      const me = await jira.whoami();
      console.log(`${me.displayName} <${me.emailAddress ?? 'n/a'}> (accountId: ${me.accountId})`);
      break;
    }
    case 'get': {
      const raw = args.includes('--raw');
      const [key, fields] = args.filter((a) => a !== '--raw');
      if (!key) throw new Error('Usage: get <ISSUE-KEY> [field,field,...] [--raw]');
      const issue = raw
        ? await jira.getIssue(key, fields ? fields.split(',') : undefined)
        : await jira.getIssueSlim(key);
      console.log(JSON.stringify(issue, null, 2));
      break;
    }
    case 'search': {
      const all = args.includes('--all');
      const [jql, max] = args.filter((a) => a !== '--all');
      if (!jql) throw new Error('Usage: search "<JQL>" [maxResults] [--all]');
      if (all) {
        const issues = await jira.searchAll(jql, { fields: ['summary'] });
        console.log(`${issues.length} issue(s) (all pages):`);
        for (const i of issues) console.log(`  ${i.key}  ${(i.fields.summary as string) ?? ''}`);
      } else {
        const res = await jira.search(jql, { maxResults: max ? Number(max) : undefined });
        const more = res.isLast === false ? ' (more available — add --all)' : '';
        console.log(`${res.issues.length} issue(s)${more}:`);
        for (const i of res.issues) console.log(`  ${i.key}  ${(i.fields.summary as string) ?? ''}`);
      }
      break;
    }
    case 'comment': {
      const [key, ...rest] = args;
      const body = rest.join(' ');
      if (!key || !body) throw new Error('Usage: comment <ISSUE-KEY> "<text>"');
      const { id } = await jira.addComment(key, body);
      console.log(`Comment added to ${key} (id: ${id})`);
      break;
    }
    case 'transitions': {
      const [key] = args;
      if (!key) throw new Error('Usage: transitions <ISSUE-KEY>');
      const ts = await jira.listTransitions(key);
      for (const t of ts) console.log(`  ${t.id}  ${t.name}`);
      break;
    }
    case 'transition': {
      const [key, id, ...rest] = args;
      if (!key || !id) throw new Error('Usage: transition <ISSUE-KEY> <transitionId> ["comment"]');
      const comment = rest.join(' ') || undefined;
      await jira.transitionIssue(key, id, { comment });
      console.log(`${key} transitioned (transitionId: ${id})${comment ? ' with comment' : ''}`);
      break;
    }
    case 'linktypes': {
      const types = await jira.listIssueLinkTypes();
      for (const t of types) console.log(`  ${t.name}  (inward: "${t.inward}", outward: "${t.outward}")`);
      break;
    }
    case 'assign': {
      const [key, who] = args;
      if (!key) throw new Error('Usage: assign <ISSUE-KEY> [accountId | me | none]');
      if (!who || who === 'me') {
        const me = await jira.assignToMe(key);
        console.log(`${key} assigned to ${me.displayName}`);
      } else if (who === 'none') {
        await jira.assignIssue(key, null);
        console.log(`${key} unassigned`);
      } else {
        await jira.assignIssue(key, who);
        console.log(`${key} assigned to accountId ${who}`);
      }
      break;
    }
    case 'link': {
      const [inward, type, outward, ...rest] = args;
      if (!inward || !type || !outward)
        throw new Error('Usage: link <INWARD-KEY> <TYPE> <OUTWARD-KEY> ["comment"] (see: linktypes)');
      await jira.linkIssues({ inwardKey: inward, type, outwardKey: outward, comment: rest.join(' ') || undefined });
      console.log(`Linked: ${inward} ${type} ${outward}`);
      break;
    }
    default:
      console.error(`Unknown command: ${cmd}\n`);
      console.log(USAGE);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(describeError(err));
  process.exitCode = 1;
});
