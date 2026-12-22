// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// realvirtual WEB - agent files of the customer workspace.
//
// One source for every assistant-facing file a delivered workspace carries besides CLAUDE.md /
// AGENTS.md: the vendor-neutral recipes `update` and `connect-setup`, and the thin adapters that
// point an assistant at a recipe or at a `web_help(topic)` guide. Each adapter is written twice
// from the same text - `.claude/commands/<name>.md` for Claude Code and
// `.agents/skills/<name>/SKILL.md` for Codex and every other tool that reads Agent Skills - so the
// two assistants can never drift apart. The adapters stay thin on purpose: the domain guides are
// served by the running viewer through `web_help`, travel with the viewer version and therefore
// never go stale in a delivered repository.
//
// Everything written here must stay printable ASCII (customer-workspace test "ASCII only").

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CONNECT_MCP_URL = 'http://localhost:5100/mcp';
const LLMS_TXT = 'https://realvirtual.io/doc/web/llms.txt';

//! The two canonical recipes this module owns, keyed by file name under `recipes/`.
export function agentRecipes() {
  return {
    'update.md': `# Update the workspace to a new version\n\n` +
      `## Goal and outcome\n\nTake a new realvirtual release into this workspace without losing your own work: your projects stay as they are, everything outside \`projects/\` is replaced by the release, and the workspace starts again at http://localhost:5100.\n\n` +
      `## When to use\n\nUse this recipe when realvirtual has pushed a new release to your repository, or when you want to check whether one is available.\n\n` +
      `## Prerequisites\n\n- Git with Git LFS, in a clone of the delivered repository.\n- No running build or delivery job in this workspace.\n\n` +
      `## Steps\n\n` +
      `1. See what is coming, without changing anything: \`git fetch\`, then \`git log --oneline 'HEAD..@{u}'\` (the quotes keep PowerShell from reading the braces). If nothing is listed, the workspace is already current and the recipe ends here.\n` +
      `2. Check the state: \`git status\` and \`git diff --cached --name-only\`. Everything under \`projects/\` that you want to keep must be committed. Changes outside \`projects/\` are replaced by the update; move anything you want to keep into a project first. If a path outside \`projects/\` is already staged, unstage it with \`git restore --staged <path>\` (this keeps the file as it is).\n` +
      `3. Commit your work: add your project paths one by one (\`git add projects/<your-project>\`), confirm with \`git diff --cached --name-only\` that only those paths are staged, then \`git commit -m \"<what you changed>\"\`. An assistant asks before it commits and never adds the whole tree.\n` +
      `4. Take the update: \`git pull --no-rebase\`. realvirtual never force-pushes this branch, so the pull is an ordinary fast-forward or merge; \`--no-rebase\` keeps it that way whatever your Git configuration says. Never rebase, reset or force-push the delivered branch.\n` +
      `5. If the update changed the dependencies or a new realvirtual CONNECT is published, run \`powershell -NoProfile -ExecutionPolicy Bypass -File .\\setup.ps1\` (Linux: \`./setup.sh\`) once. It is safe to run when nothing changed.\n` +
      `6. Start the workspace as before: \`powershell -NoProfile -ExecutionPolicy Bypass -File .\\start.ps1\` (Linux: \`./start.sh\`), and open http://localhost:5100.\n` +
      `7. Read what changed: \`delivery-manifest.json\` names the delivered version, and the release notes at https://realvirtual.io/doc/web/release-notes/ list the changes of that version.\n\n` +
      `## Acceptance criteria\n\n- \`git status\` is clean apart from your own new work.\n- \`delivery-manifest.json\` shows the new version.\n- The Viewer starts at http://localhost:5100 and your project opens without new errors in the browser console.\n\n` +
      `## Rollback\n\nThe update is an ordinary commit. To go back, check out the commit before the pull on a branch of your own (\`git switch -c before-update <commit>\`) and run \`setup.ps1\` again. Do not rewrite the delivered branch itself. To keep an earlier CONNECT only, follow "Going back to an earlier realvirtual CONNECT" in the [README](../README.md).\n\n` +
      `## Common problems\n\n- **Pull refused because of local changes:** commit your work under \`projects/\` first. A local change outside \`projects/\` blocks the pull; save a copy of anything you need, then discard it with \`git restore <path>\`. This discard cannot be undone, so an assistant does it only after the user said yes for that path.\n- **The start hangs while installing the dependencies:** see the README section on the dependency archive.\n- **The Viewer is empty after the update:** follow [Troubleshoot the runtime](troubleshoot-runtime.md).\n\n` +
      `## Further reading\n\n- [Set up realvirtual CONNECT and the AI connection](connect-setup.md)\n- [README](../README.md), section "Receiving an update"\n`,

    'connect-setup.md': `# Set up realvirtual CONNECT and the AI connection\n\n` +
      `## Goal and outcome\n\nrealvirtual CONNECT runs with a valid licence, serves the Viewer at http://localhost:5100, and an AI assistant (Claude Code, Codex or any other MCP client) reaches the \`web_*\` tools through its MCP endpoint \`${CONNECT_MCP_URL}\`.\n\n` +
      `## When to use\n\nUse this recipe on a new developer machine, after a CONNECT update that asks for a licence again, or when an assistant reports no realvirtual tools.\n\n` +
      `## Prerequisites\n\n- The workspace has been prepared once with \`setup.ps1\` (Linux: \`setup.sh\`), which fetches CONNECT into \`tools/connect/\`.\n- For a commercial licence: the licence key from your e-mail. For a machine without Internet access: a second computer with Internet access.\n- For the AI connection: the assistant's own CLI installed and your own subscription with that provider.\n\n` +
      `## Steps\n\n` +
      `1. Start the workspace: \`powershell -NoProfile -ExecutionPolicy Bypass -File .\\start.ps1\` (Linux: \`./start.sh\`). CONNECT appears as a tray icon and serves the Viewer at http://localhost:5100.\n` +
      `2. Licence. Until a licence is active, every gateway request answers \`LICENSE_REQUIRED\`. For the free tier, register on the card at the top of the CONNECT panel with an e-mail address and confirm the e-mail link. For a commercial licence, open the CONNECT settings, **License > Activate license...**, and enter the key yourself. The key never goes into a chat, a file in this workspace or a commit; an assistant guides this step but does not enter or read the key. Without Internet access, use **No internet on this computer? Activate offline** and exchange the request code in the customer portal. A commercial licence is one seat on one machine; release it there before you move it.\n` +
      `3. Deployment licence. Running the workspace on your own computer is covered by every commercial licence. Serving the HMI from any web server or a company server - internal or external - needs a deployment licence. Clarify this before you follow [Deploy the production web app](deploy-production-web.md) or [Set up the appliance](setup-appliance.md).\n` +
      `4. Switch AI on in the Viewer: **Settings > AI > AI control**. With AI control off, the assistant sees only the gateway tools and every other \`web_*\` call answers \`AI_DISABLED:\`.\n` +
      `5. Register the endpoint in the assistant. The simplest way is the **Set up AI** checklist (AI window or **Settings > AI**): click **Register CONNECT in Claude Code** or **Register CONNECT in Codex** and confirm. CONNECT then runs the CLI's own command, which you can also run yourself. An assistant runs it only after the user agreed, because it changes the assistant's user-wide configuration:\n\n` +
      `   \`\`\`powershell\n   claude mcp add --transport http --scope user realvirtual-CONNECT ${CONNECT_MCP_URL}\n   codex mcp add realvirtual-CONNECT --url ${CONNECT_MCP_URL}\n   \`\`\`\n\n` +
      `   Any other assistant that reads \`.mcp.json\` gets an entry \`"realvirtual-CONNECT": { "type": "http", "url": "${CONNECT_MCP_URL}" }\` under \`mcpServers\`.\n` +
      `6. Start a new session of the assistant in the workspace folder so that it loads the tools, and ask it to call \`web_status\`.\n\n` +
      `## Acceptance criteria\n\n- The CONNECT tray shows the active licence tier.\n- \`web_status\` answers from the assistant with \`aiEnabled: true\`.\n- \`web_help\` without a topic lists the workflow guides.\n\n` +
      `## Rollback\n\nUnder **Set up AI...** in the tray icon, **Remove CONNECT from Claude Code** runs \`claude mcp remove realvirtual-CONNECT -s user\` and **Remove CONNECT from Codex** runs \`codex mcp remove realvirtual-CONNECT\`. To free a commercial seat, use **Deactivate this device** under **License**, or release the machine in the customer portal.\n\n` +
      `## Common problems\n\n- **\`LICENSE_REQUIRED\`:** the registration is not confirmed yet; finish step 2. The tools start working without restarting the assistant.\n- **\`AI_DISABLED:\`:** switch AI control on in that Viewer tab; do not retry the call.\n- **No \`web_*\` tools at all:** no Viewer tab is connected. Open http://localhost:5100 and check the tray line, which distinguishes a switched-off endpoint from one without a browser.\n- **Another port:** if CONNECT runs on another port, use that port in the commands above.\n\n` +
      `## Further reading\n\n- User documentation for AI clients, licensing and server deployment: ${LLMS_TXT} lists every page.\n- [Update the workspace](update.md)\n`,
  };
}

//! The recipe index lines for the two recipes above, appended to `recipes/README.md`.
export const AGENT_RECIPE_INDEX =
  `\n## Setup and maintenance\n\n` +
  `- [Set up realvirtual CONNECT and the AI connection](connect-setup.md) - licence, deployment licence, AI control and the MCP registration for Claude Code, Codex and other clients.\n` +
  `- [Update the workspace to a new version](update.md) - commit your work, pull the release, prepare and start again, read the release notes.\n`;

// A guide adapter: "call web_help(topic), then ...". `up` is the relative path back to the
// workspace root from the folder the adapter is written into.
const guide = (topics, then) => (up) =>
  `This is an adapter. The canonical guide is served by the running Viewer: call the MCP tool \`web_help\` with ${topics.map((t) => `topic \`${t}\``).join(', then with ')} and follow it. It always matches the delivered version. If \`web_help\` is not available, CONNECT is not running, no Viewer tab is connected, or AI control is off - follow [Set up realvirtual CONNECT and the AI connection](${up}recipes/connect-setup.md) first.\n\n` +
  `${then}\n\n` +
  `Start read-only, describe the change you intend before you make it, and do not save a document unless the user asks for it. Model changes go through \`web_execute\` / \`web_batch\`, so each one can be undone and recorded.\n`;

//! Every adapter the workspace carries. `body(up)` returns the Markdown after the title.
const ADAPTERS = [
  {
    name: 'kinematize',
    title: 'Kinematize a CAD import',
    description: 'Turn a raw CAD import in the asset editor into named, grouped, materialized parts with kinematic axes that are proven to move.',
    body: (up) => `This is an adapter; [recipes/kinematize-cad-import.md](${up}recipes/kinematize-cad-import.md) is canonical. The perception phase consumes a lot of context; with Claude Code use the \`kinematize\` subagent, other assistants work through the recipe in a fresh session. The recipe starts from an asset editor that is already open on an imported assembly - confirm that with \`web_editor_status\` first. It does not import and does not save.\n`,
  },
  {
    name: 'dev',
    title: 'Start development',
    description: 'Start the workspace: realvirtual CONNECT serves the Viewer at http://localhost:5100 and runs the development server.',
    body: (up) => `This is an adapter; the [workspace recipes](${up}recipes/README.md) are canonical. From the workspace root, run \`powershell -NoProfile -ExecutionPolicy Bypass -File .\\start.ps1\` (Linux: \`./start.sh\`). realvirtual CONNECT starts the development server itself and serves the Viewer at http://localhost:5100. After a \`git pull\` that changed the dependencies, run \`setup.ps1\` once. For model replacement or live signals, follow the linked recipe. Do not stop unrelated Node processes; if a port is occupied, pass \`-ConnectPort\` and \`-WebPort\` explicitly.\n`,
  },
  {
    name: 'build',
    title: 'Verify and build',
    description: 'Typecheck and build the workspace before a change is submitted or deployed.',
    body: (up) => `This is an adapter; follow [Create a custom plugin](${up}recipes/create-custom-plugin.md) for development checks and [Deploy the production web app](${up}recipes/deploy-production-web.md) for deployment. From the workspace root, run \`cd realvirtual-web\`, then \`npx tsc --noEmit\`, then \`npm run build\`. Report either failure without changing unrelated files.\n`,
  },
  {
    name: 'publish',
    title: 'Publish a project',
    description: 'Publish a project of this workspace to its hosted project URL, dry run first.',
    body: (up) => `This is an adapter; [Publishing a project](${up}realvirtual-web/doc-publishing.md) is canonical, and [Deploy the production web app](${up}recipes/deploy-production-web.md) covers self-hosting on customer infrastructure instead.\n\nFrom \`realvirtual-web/\`, run \`npm run publish:project -- --list\` to see the projects of this workspace, then \`npm run publish:project -- --project "<name>" --dry-run\` and read the printed plan back to the user BEFORE publishing for real.\n\nPublishing needs \`BUNNY_STORAGE_ZONE\` and \`BUNNY_STORAGE_KEY\` in a gitignored \`.env\`. Never put either value on a command line, into a commit, or into a chat message. A publish REPLACES what is on that project URL, so confirm the project name with the user first.\n`,
  },
  {
    name: 'deploy-server',
    title: 'Set up a server',
    description: 'Set up a company server or appliance that serves the HMI, or deploy to an existing web server.',
    body: (up) => `This is an adapter. Ask the user which route to take. [recipes/setup-appliance.md](${up}recipes/setup-appliance.md) is canonical for the reference installer. [recipes/deploy-production-web.md](${up}recipes/deploy-production-web.md) is canonical for an existing web server or reverse proxy. A server that serves the HMI over the network needs a deployment licence; see [the CONNECT setup recipe](${up}recipes/connect-setup.md).\n\nFor the reference installer, first confirm that \`appliance/\` exists in the workspace. It ships only from the commercial tier. If it is missing, tell the user the recipe does not apply to this delivery and stop. From the workspace root, run \`cd realvirtual-web\`, then \`npm run build\`. Create \`dist.zip\` with forward-slash entry names as described in the recipe. Run only the preflight and report every finding before making any server changes.\n\nFor either route, never run the install or any command that changes the server without the user's explicit yes for that step. Never read, print or store the operator password, the generated secrets or the \`.env\` file.\n\nWhen needed, fetch the user documentation at ${LLMS_TXT} with the web fetch tool.\n`,
  },
  {
    name: 'debug',
    title: 'Read-only diagnosis',
    description: 'Diagnose the running Viewer, CONNECT and signals read-only before anything is changed.',
    body: (up) => `This is an adapter; follow [Troubleshoot the runtime](${up}recipes/troubleshoot-runtime.md) as the canonical runbook. Start with read-only inspection. Read \`http://127.0.0.1:5100/__api/debug\` or use the read-only \`web_*\` MCP tools documented in \`realvirtual-web/webviewer.mcp.md\`. Do not change signals, scene state, files, or processes unless the user explicitly requests a mutation.\n`,
  },
  {
    name: 'update',
    title: 'Update the workspace',
    description: 'Take a new realvirtual release into this workspace: commit your work, pull, prepare, start, read the release notes.',
    body: (up) => `This is an adapter; [recipes/update.md](${up}recipes/update.md) is canonical. Show the user \`git status\` first and ask before you commit anything; commit only paths under \`projects/\`, one by one. Never force, reset or rebase the delivered branch. After the pull, report the new version from \`delivery-manifest.json\` and the matching release notes.\n`,
  },
  {
    name: 'connect-setup',
    title: 'Set up CONNECT and the AI connection',
    description: 'Licence realvirtual CONNECT, switch AI control on and register the MCP endpoint in Claude Code, Codex or another client.',
    body: (up) => `This is an adapter; [recipes/connect-setup.md](${up}recipes/connect-setup.md) is canonical. Licence activation and the AI control switch are done by the user in the CONNECT panel and the Viewer settings - guide them, do not try to click through them. Never ask for, print or store a licence key in a chat or a file. Run an \`mcp add\` command only after the user agreed, and prefer the **Set up AI** checklist, which shows the exact command for this machine.\n`,
  },
  {
    name: 'robot',
    title: 'Teach and check a robot path',
    description: 'Rig a robot, teach targets and paths, check reachability and collisions, and run the program in the Viewer.',
    body: guide(['robot'], `Then work the path step by step as the guide describes: rig and verify the robot, teach targets with full node paths or addresses, check every path before you run it, and report unreachable targets, joint limits and collisions as findings instead of hiding them.`),
  },
  {
    name: 'plc',
    title: 'Program the virtual PLC',
    description: 'Write and run Structured Text on the virtual PLC of the Viewer for virtual commissioning.',
    body: guide(['plc', 'plc-dialect'], `Then write the Structured Text, deploy it to the virtual PLC and check its signals as the guide describes. The \`plc-dialect\` guide covers the realvirtual JSON type; code that uses it is not portable to CODESYS or TwinCAT, so say so whenever you use it. Never deploy to or write signals of a real controller from this command.`),
  },
  {
    name: 'commissioning-test',
    title: 'Write and run commissioning tests',
    description: 'Write automated commissioning test cases that drive signals and check the model response, then run them.',
    body: guide(['testing'], `Then write the cases in the case format of the guide, run them, and report every failing step with the signal values you observed. Never change model behaviour, logic or timeouts just to make a test pass; a failing test is a finding for the user.`),
  },
  {
    name: 'operator-panel',
    title: 'Build an operator panel',
    description: 'Build an operator panel or station board as a WebOperatorPanel definition bound to existing signals.',
    body: guide(['operator-panel'], `Then build the panel as the guide describes, bind its elements only to signals that exist in the model, and check each signal direction (PLC outputs are read, PLC inputs are written) before you wire a button.`),
  },
  {
    name: 'des',
    title: 'Run a discrete event simulation',
    description: 'Set up and run a discrete event simulation (DES) and read its statistics and bottlenecks.',
    body: guide(['des'], `Then set up and run the simulation and report statistics and bottlenecks as the guide describes. The experiment manager (matrix, replications, batch runs, comparison) is a commercial module: \`web_help\` with topic \`experiments\` exists only where it is installed, see \`FEATURES.md\`. Where \`experiment.*\` answers \`commercial-feature\`, tell the user the module is not part of this delivery; do not work around it with hand-rolled batch runs.`),
  },
  {
    name: 'library',
    title: 'Build a parametric part family',
    description: 'Build a parametric part family from a catalogue page and place it with your own values.',
    body: guide(['parametric'], `Then build the base design and the rule part, define the family and place it with the user's values as the guide describes. Use only catalogue data and CAD the user is entitled to use.`),
  },
];

//! Names of all adapters, in delivery order (used by the tests and the workspace guide).
export const AGENT_ADAPTER_NAMES = ADAPTERS.map((adapter) => adapter.name);

//! Writes every adapter as `.claude/commands/<name>.md` and `.agents/skills/<name>/SKILL.md`,
//! plus the Claude Code subagent for the context-heavy kinematize recipe.
export function writeCustomerAgentFiles(root) {
  const commands = join(root, '.claude', 'commands');
  mkdirSync(commands, { recursive: true });
  for (const { name, title, description, body } of ADAPTERS) {
    writeFileSync(join(commands, `${name}.md`), `# ${title}\n\n${body('../../')}`);
    const skill = join(root, '.agents', 'skills', name);
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${title}\n\n${body('../../../')}`);
  }
  writeKinematizeSubagent(root);
}

// The subagent carries no `model:` field on purpose: it then inherits the customer's own session
// model instead of silently overriding their choice on the perception phase, which is the part
// that most rewards a stronger model.
function writeKinematizeSubagent(root) {
  const agents = join(root, '.claude', 'agents');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, 'kinematize.md'), `---\nname: kinematize\ndescription: Turn a raw CAD import in the realvirtual WEB asset editor into a usable asset - named and grouped parts, industrial materials, and kinematic axes with drives that are proven to move. Use after importing a STEP, JT, or GLB assembly whose nodes have no meaningful names.\n---\n\n` +
    `You build kinematic models from raw CAD assemblies in realvirtual WEB, working through the \`web_*\` MCP tools on a single asset document in the editor.\n\n` +
    `**[recipes/kinematize-cad-import.md](../../recipes/kinematize-cad-import.md) is canonical. Read it first and follow it step by step.** This file only frames how you work; the recipe holds every instruction, tool name, and pitfall. Where the two ever disagree, the recipe wins.\n\n` +
    `Your working discipline:\n\n` +
    `- **Perceive before you act.** Do not rename, group, or kinematize until you can describe what the machine does. Raw CAD gives you numbered nodes with no semantics, and every assumption you skip validating becomes a wrong axis someone else has to find.\n` +
    `- **Verify everything you build.** Every axis goes through \`web_editor_verify_drive\` immediately after it is created. Never report an axis as working that you have not seen move.\n` +
    `- **Never trust an \`ok\` flag alone.** Several tools report success for work they silently skipped; the recipe's "Common problems" section lists which, and what to check instead.\n` +
    `- **Leave the CAD alone.** Never rename a CAD node and never move one in the hierarchy. The kinematic model is a separate layer of axis nodes; parts only receive a Group component. Functional naming belongs in the knowledge folder.\n` +
    `- **Keep the knowledge folder current.** Ingest what a human dropped there before you start, and write back what you learned before you finish. Do not save the asset - hand it back dirty.\n\n` +
    `Report concretely and honestly. Name the mechanical evidence behind each decision - dimensions, positions, part numbers - and separate clearly what the geometry proves from what needs process knowledge you do not have. Travel limits, transfer positions, and cycle order are frequently not derivable from CAD. Never present an assumption as a verified fact.\n`);
}
