# Core Hub for DeepSeek Harness

`@core-hub/dsh-plugin` links [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
(`dsh`, MIT, developer preview) on your computer to your Core Hub server
([ADR 0033](https://github.com/twuijri/core-hub/blob/main/docs/adr/0033-deepseek-harness-plugin.md)):

- **The hub's models in the harness.** A "Core Hub" provider in the harness's model picker,
  served by the hub's model gateway (its external entrance). Provider keys never leave the hub.
- **Hermes from inside the harness.** `/hermes <message>`, and a tool the harness's own agent can
  call (`corehub_ask_agent`), both answered by the hub's agent with its memory and MCP tools.
  One hub conversation follows one harness session. Hermes often needs minutes: a slow answer
  arrives as a harness background job (its completion notice, or `job_output`), or, where the
  harness offers no jobs, through `corehub_agent_result`. One question per harness session runs
  at a time; asking again while it runs sends nothing new. Messages the harness's agent writes
  start with `↪ DeepSeek Harness:` in the hub conversation.
- **Your computer, for the hub's agents.** The hub reaches the folders you share, the MCP servers
  of your harness profile you switch on, and (macOS) screen tasks — each as you allow it.

It lives beside the Core Hub desktop app; it does not replace it (ADR 0033 §7).

## Supported harness versions

`engines.dsh` is pinned to the release candidate the plugin was tested with: **0.3.0-rc.4**.
The harness refuses to install the plugin into any other version. A newer harness is tried and
the range widened by a change record (`docs/changes/`), never by hope.

Since 0.2.3-alpha.2 the harness itself needs Node.js 24.22.3 or newer in the 24.x line (or
26.13.1+).

**Moving from 0.2.2-rc.5.** The plugin now uses `ctx.tools.getAll()` to list an MCP server's
tools for the hub (`apps`; the harness removed `definitions()` in 0.2.3-alpha.2), and the
screen-task profile uses the root tool registries (0.2.3-alpha.2) and the built-in Computer Use
rows (0.3.0-rc.1, which retired the Computer Use bundle). A harness still on 0.2.2-rc.5 refuses
this version; update the harness first. The format of the link and the settings is unchanged, and
the row is still `corehub`.

## Install

The plugin is on npm as **`@core-hub/dsh-plugin`** (one version with every Core Hub release;
[docs/RELEASING.md](https://github.com/twuijri/core-hub/blob/main/docs/RELEASING.md)).

1. Add it to a harness profile by its name, either on the harness's **Plugins** page
   (**Install**, then type `@core-hub/dsh-plugin`) or with the harness CLI:

   ```sh
   dsh plugin --profile web add @core-hub/dsh-plugin
   ```

   Use the profile you run (`web` for `dsh web`). The DeepSeek Harness desktop app keeps its own
   reserved profile (`desktop`) and manages its plugins with its bundled CLI; install there the
   same way with that CLI and `--profile desktop` (not tried yet — see Limits).

2. Restart the harness if it asks. `/corehub` now answers in the chat, and the plugin's page is
   on the harness's **Plugins** page (open `@core-hub/dsh-plugin`; the same page sits behind the
   **Configure** control of its `corehub` row).

**Updates.** Installed by name, the plugin updates like the harness's other plugins: when a
newer version is on npm, its Plugins page offers **Update** (the harness checks the registry).
After the first version, each Core Hub release puts the plugin on npm by itself (trusted
publishing, with provenance; no manual approval).
The harness installs only a version whose `engines.dsh` names the harness you run (below), so
after a harness update the plugin may wait for a Core Hub release that supports it.

**Without npm (offline).** Core Hub releases on GitHub carry the same package as a file,
`core-hub-dsh-plugin-<version>.tgz` (from the first release after 1.1.11); or build it from this
repository:

```sh
pnpm install
pnpm --filter @core-hub/dsh-plugin pack:harness   # writes packages/dsh-plugin/core-hub-dsh-plugin-<version>.tgz
dsh plugin --profile web add ./packages/dsh-plugin/core-hub-dsh-plugin-1.1.11.tgz
```

The tarball is self-contained (the contract client and Socket.IO are bundled; only the harness's
own Schemastery is shared) and its `package.json` has no development dependencies. A plugin added
from a file is not updated by the harness: to install a newer file, remove the plugin first
(`dsh plugin --profile <profile> remove @core-hub/dsh-plugin`, or **Uninstall** on its page) — a
harness with live reload refuses to install over an installed package — then add the new file.

**Installed earlier from a `corehub-dsh-plugin-<version>.tgz` file?** That package was called
`@corehub/dsh-plugin`; it is now `@core-hub/dsh-plugin` (the `corehub` scope on npm belongs to
someone else). Remove the old one once, then install the new one by name:

```sh
dsh plugin --profile web remove @corehub/dsh-plugin
dsh plugin --profile web add @core-hub/dsh-plugin
```

The link survives: it lives in the profile's `corehub/` folder (`link.json`), which neither
command touches, and the plugin's row keeps the id `corehub`, so its settings in the profile's
`cordis.patch.yml` apply again. Do not install both: each inserts the `corehub` row.

To remove it: `dsh plugin --profile <profile> remove @core-hub/dsh-plugin`. Run `/corehub unlink`
first if you also want the hub to forget this computer's token.

## The Core Hub page

The harness draws no form for a plugin's config by itself: a plugin that wants a settings page
registers one from its browser half. This plugin's browser half (`dist/client.js`, declared as
`dsh.client`) adds:

- **The Core Hub page** on the Plugins page: paste the pairing and press **Link** (the result,
  success or the hub's reason for refusing, is shown on the page); the link (hub, user, device,
  connection, token expiry, how many models the hub offers) with **Refresh models**, **Link again**
  and **Unlink**; the shared folders (choose a folder with the harness's own folder chooser when it
  has one, or type an absolute path; writable or read-only; remove); "open files and links"; each
  MCP server of the harness profile with an on/off switch and the hub profiles it serves; the hub
  profile `/hermes` talks in; screen tasks on/off and their model; the language; the recent
  activity. Every change is saved at once.
- **Chat cards** for its two commands: `/hermes` answers read like a chat reply (the question in
  the harness's own message bubble, the answer in its own Markdown renderer with each paragraph in
  its own direction, so Arabic reads right to left, labelled "Hermes · Core Hub"); `/corehub` results say plainly whether they worked, with a visible
  `/corehub link ••••` echo (the pairing code is never recorded or shown).

The page talks to the plugin through exact routes on the harness's authenticated `/api` channel
(`/api/corehub/state`, `link`, `unlink`, `models`, `settings`, `pick-folder`), which only the
harness's owner reaches. The token never reaches the page.

## Link to your hub

1. On the hub, an admin switches on **the model gateway's entrance for your own apps**
   (Core Hub → Settings → Models). Without it, linking still works, but the harness gets no
   models from the hub.
2. In Core Hub, link a device: it shows a QR code and the pairing as JSON
   (`{"type":"corehub.pairing",…}`).
3. In the harness, paste it into the Core Hub page's pairing field and press **Link**, or paste
   it after `/corehub link`:

   ```text
   /corehub link {"type":"corehub.pairing","hub_url":"https://hub.example","pairing_id":"01J…","code":"ABCD-1234"}
   ```

   The `corehub://pair?hub=…&id=…&code=…` link, or `https://hub.example <pairing id> <code>`, work
   too.

The plugin claims the pairing, and keeps the hub's address, your app token and the device in
`link.json` beside the profile's patch (`$DSH_HOME/profiles/<profile>/corehub/`, mode `0600`).
The token goes nowhere else: not into the profile's `cordis.patch.yml`, not into the harness's
credential store, not into the environment of the harness's tools, not into a log. It is renewed
like every Core Hub client renews its token (fewer than seven days left); a hub that refuses it
stops the link until you link again.

| Command | What it does |
| --- | --- |
| `/corehub link <pairing>` | Link this harness to a hub (replaces a previous link). |
| `/corehub status` | The link, the device connection, shared folders, programs, screen tasks, recent activity. |
| `/corehub models` | Ask the hub for its models again and update the "Core Hub" provider. |
| `/corehub unlink` | Revoke the token on the hub, delete it here, remove the provider. |
| `/hermes <message>` | Ask the hub's agent; its answer comes back here. |

## Models

After linking (and after `/corehub models`), the profile's `llm-pi-ai` row has a `corehub`
provider: `openai-completions` at `<hub>/api/v1/gateway/openai/v1`, with the models the hub lists
for you (`"<provider slug>/<model>"`). Its `Authorization` header in the patch is a placeholder;
the plugin puts your token on each request to this provider through the harness's
`llm-pi-ai/request-headers` hook, from memory. Your other providers are left as they are.

If the hub answers that the entrance is off (403), `/corehub models` says an admin must switch it
on; a hub too old to have the entrance (404) is told to update.

## Settings

The plugin's settings are its row's config, edited on the Core Hub page (they apply
without a restart). In `cordis.patch.yml` of the profile:

```yaml
- id: corehub
  config:
    folders:                  # what the hub's agents may use on this computer
      - path: /Users/me/Documents/Reports
        write: false          # read-only unless true
    allowOpen: false          # open files (in shared folders) and web links here
    programs:                 # MCP servers of this harness profile, off unless listed
      github: [work]          # server name -> hub profiles it serves
    agentProfile: ''          # the hub profile /hermes talks in ('' = your default)
    agent: hermes             # the hub agent /hermes talks to
    screenTasks: true         # offer screen tasks (macOS with Computer Use only)
    screenModel: ''           # hub model for screen tasks when the hub names none
    dshCommand: []            # how to start this harness's CLI ([] = found automatically)
    language: auto            # auto | en | ar
```

## What the hub's agents can do here

- **Files** (`files`): the file tools of the Core Hub desktop helper — list the shared folders,
  list a folder, read a text file (1 MB), write one in a writable folder (never replacing a file
  unless asked), open a file or link when `allowOpen` is on, and send a file into the chat. A path
  is used only if, once every link is resolved, it is inside a shared folder.
- **Programs** (`apps`): a tool of an MCP server configured in this harness profile, run through
  the harness's own MCP manager. You are asked once per session per program (Allow once / Allow
  for this session / Deny). A long call answers `running`, and the hub follows it.
- **Screen tasks** (`screen_task`, macOS only): the hub's agent hands over a task in words. You are
  asked every time (Allow / Deny). The plugin then runs a separate one-shot harness session
  (`dsh --profile corehub-screen --json …`, the headless runner) with Computer Use and the PTC
  root tool registry on a hub model, limited to the app the task names, and answers with a short outcome and
  one screenshot of the screen. The screen is never streamed to the hub and the hub never sends
  clicks.

  It needs the harness's Computer Use (shipped with macOS installs of the harness; Accessibility
  and Screen Recording granted to `DSH Computer Use.app`) and Screen Recording for the harness
  itself (the final screenshot uses macOS's `screencapture`). The plugin writes the
  `corehub-screen` profile under `$DSH_HOME/profiles/` before each task.

Where you are asked: the harness's own question prompt when it has one for a question that
belongs to no chat; otherwise the operating system's dialog (`osascript` on macOS, a PowerShell
message box on Windows, `zenity`/`kdialog` on Linux). Without any of them the answer is Deny.
Everything the hub asked is listed in `/corehub status` and under **Recent activity** on the Core
Hub page.

## Limits (developer preview)

- Tested on Linux against harness 0.3.0-rc.4 (and before that 0.2.2-rc.5) with a stand-in hub:
  install, linking from the Core Hub page, `/corehub status`, the provider in the model picker
  and a turn through the gateway path with the per-request bearer, `corehub_ask_agent` and
  `/hermes` round trips, the device report listing an MCP server's tools and an `apps` call run
  through the harness's MCP manager, and the screen profile's headless session. **Not yet
  tried:** a real Core Hub with the entrance on, the macOS Computer Use run itself, the desktop
  app's profile, the Windows dialog.
- The harness's built-in **Chat** mode offers its agent only web search and fetch (0.3.0-rc.2),
  so `corehub_ask_agent` is offered in Standard mode, not in Chat. `/hermes` is a slash command,
  not a tool (tried in Standard mode).
- The harness routes its own question prompt only to a chat's agent; the hub's requests belong to
  none, so the consent prompt is the OS dialog in practice.
- A hub whose contract has no `DeviceProgram.source` value for the harness refuses the programs in
  the report; the plugin then reports the folders (and screen tasks) without them, and
  `/corehub status` says so.
- Screen tasks run one at a time; the session is a separate process, so it does not appear in the
  harness's chat list.
- The Core Hub page and the chat cards were tried in `dsh web` (Linux, headless Chromium) with a
  stand-in hub; not yet in the desktop app on macOS. The folder chooser appears only where the
  harness composes a native one on the same computer; elsewhere type the path.
- The chat cards replace the harness's generic row for `/corehub` and `/hermes` only while the
  plugin's browser half is loaded; another client shows the plain Markdown result text (its first
  line is a Markdown comment the card reads).

## Development

```sh
pnpm --filter @core-hub/dsh-plugin typecheck
pnpm --filter @core-hub/dsh-plugin test        # vitest, the pure logic
pnpm --filter @core-hub/dsh-plugin build       # dist/index.js, dist/client.js, dist/screen-consent.js
```

The plugin imports none of the harness's runtime packages: `src/host.ts` writes down the small
part of the harness's plugin API it uses (from the harness's published documentation and
interface declarations), so a breaking change in a new release candidate shows up in one file.
The browser half (`src/client/`) takes React and the harness's shared UI library
(`@deepseek-ai/dsh-client-ui-primitives`: Button, Input, Switch, Checkbox, Menu, Modal, Toast,
StateDot, Tag, PathLabel, CommandText, UserMessageBubble, MarkdownText) from the page's shared
module table, so its controls are the harness's own in light and dark; its few layout rules use
only the theme's `--dsw-*` tokens (`src/client/styles.ts`). Slot names and props, and those
components' props, are written down from the harness's published declarations
(`dsh-client-ui-chat`, `dsh-client-ui-plugin-manager`, `dsh-client-modules`,
`dsh-client-ui-primitives`; `src/client/harness-ui.d.ts`).
