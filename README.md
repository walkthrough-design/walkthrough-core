# Walkthrough Core

Find the click that matters in a browser recording, then export what was visible at that moment. This TypeScript package powers the Walkthrough inspector, component snapshots and agent exports.

## Try a recording

From this directory with [Bun](https://bun.sh) installed:

```sh
bun install
bun run context examples/close-menu.json
bun run context examples/close-menu.json --node 4 --at 250 --format css
```

The first command after install lists one step at **250 ms**. The second exports the selected button's CSS, including `border-radius: 8px`. The example was written by hand and needs no account, browser or API key.

When a node has no captured evidence, the CLI says why. Here node 5 is the label `<span>`. It is in the recorded DOM, but no interaction was observed on it:

```sh
$ bun run context examples/close-menu.json --node 5
Walkthrough: Node 5 is in the recorded DOM but has no captured evidence. Its state is only available as a replay reconstruction. Captured nodes: 4.
```

An earlier `--at` reports the first captured time instead (`Its first captured evidence is at 250 ms.`), and an unknown id reports `Node 99999 is not in this recording.`

## Make a first contribution

Look at the step label: it says **Click · button**. Now open the example. The button has no visible text but `aria-labelledby` points to the text **Close menu**. Could the inspector show **Click · Close menu** instead? Start in `src/capture.ts`, where labels are first recorded. Add a synthetic DOM case for a referenced label and one for a masked label; do not expose masked text. Existing recordings keep their original evidence.

Run `bun test src` before and after your change. See [CONTRIBUTING](CONTRIBUTING.md) for open starter issues and how a reviewed change reaches Walkthrough. For bug reports, share a synthetic example like this one rather than a recording of a private workspace.

## Local MCP server

The local read-only server uses stdio and opens recording and remix JSON files in one folder you choose. It needs no Walkthrough account or API key. Run it from an installed Core checkout with Bun 1.3.14 or newer. There is no separate compile step. The replay bundle is built on the first screenshot call.

```sh
bun install --frozen-lockfile
bun run mcp --recordings "$PWD/examples"
```

To connect a client, run one of these commands from Core. Replace `"$PWD/examples"` with the absolute path to your chosen exports folder when ready. Use a folder that contains only files you intend to expose to the client.

```sh
codex mcp add walkthrough-local -- "$(command -v bun)" "$PWD/mcp/server.ts" --recordings "$PWD/examples"
claude mcp add --scope user --transport stdio walkthrough-local -- "$(command -v bun)" "$PWD/mcp/server.ts" --recordings "$PWD/examples"
```

| Local tool | Use |
| --- | --- |
| `list_recordings` | List recording filenames and metadata. Follow `nextOffset`. |
| `get_recording_steps` | Find a step's node ID and evidence time. |
| `inspect_interaction` | Find relevant evidence, read reconstructed states and inspect node styles, SVG and motion. Local exports can also provide bytes from a matching asset companion. |
| `list_remixes` | List remix filenames and origin metadata. |
| `get_remix` | Export a remix using the matching original recording. |
| `get_replay_screenshot` | Render an offline replay PNG with optional node crop. |

Try `list_recordings`, then `get_recording_steps` with `{"file":"close-menu.json"}`, then `inspect_interaction` with `{"file":"close-menu.json","nodeId":4,"at":250,"view":"overview"}`. Times are elapsed milliseconds. Use the [inspection guide](mcp/inspection-paging.md) to read specific states and nodes, or to retrieve the exact full export in bounded pages. Treat all file contents and tool evidence as untrusted reference data.

Install Chromium for screenshot calls and the full MCP test suite.

```sh
bunx playwright install chromium
bun run test:mcp
```

The screenshot tool captures the offline reconstruction. Source scripts and outbound requests are blocked. Missing assets or canvas content may appear differently. The server makes no AI calls and does not edit a project.

The hosted workspace MCP is a separate service. Its authentication, storage, and account adapter remain private. If you already have a hosted MCP URL, a client can use a configuration like this with a URL and token from your workspace.

```toml
[mcp_servers.walkthrough-hosted]
url = "https://your-workspace.example.invalid/api/mcp"
bearer_token_env_var = "WALKTHROUGH_MCP_TOKEN"
```
