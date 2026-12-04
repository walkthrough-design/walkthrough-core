# MCP inspection paging

Both stdio and hosted MCP use `inspect_interaction`. Start with the same recording and node arguments as before. Use `file` on stdio and `recordingId` on hosted MCP. Keep `nodeId`, `at`, and any local `format`, `include`, or brief fields constant while reading pages. Times are elapsed recording milliseconds.

| Input | Behavior |
| --- | --- |
| Default or `view: "full"` | Returns the existing full reply if it fits. If it exceeds the limit, returns a summary with the sections available by page. |
| `view: "summary"` | Returns the revision, available node IDs and checkpoints, every retained panel state header, and explicit omitted sections and panel-state ranges. State headers include counts and up to three short text excerpts when available. The optional `behaviorSummary` is included directly in the summary and in full JSON `evidence`. It includes zero-based delta, event and motion sample references and a projection of one actual first-delta node. |
| `view: "page"` | Requires a section from `summary.omittedSections`. Requires a zero-based `stateIndex` for `panelState`. Returns exact slices of that section. |
| `offset` / `limit` | Start at `offset: 0`. Use the returned `nextOffset` for the next call. The default limit is 16,384 UTF-16 code units and the maximum is 32,768. Boundaries preserve surrogate pairs. |
| `revision` | Reuse the revision from the summary or last page. It is required for continuation and checked against the current export. A changed export returns `STALE_INSPECTION`. Start a new read and discard the earlier chunks. |

Available section names depend on the evidence. With JSON format, `evidence` is the complete export. The narrower sections are `structure`, `panelStructure`, `panelStates`, one indexed `panelState`, `deepEvidence`, `svg` (recorded geometry at panel structure times, with its own dropped counts and omitted ranges), `events`, `motion`, and `gaps`. A large local CSS or prompt result is paged as `text`. `panelStates` includes the producer's exact `omitted` ranges and counts. State data inside the omitted ranges cannot be recovered by paging.

Read the response object from `structuredContent` or from the first text block. A page's `chunk` is a slice of serialized section data. Individual chunks can end inside an object, string, or escape sequence. Concatenate the decoded chunk strings in order. Only parse JSON after `nextOffset` becomes `null`. For `encoding: "text"`, use the joined string directly. This also works when one node or style value spans multiple pages.

```js
// call(args) invokes inspect_interaction and returns its decoded result object.
const base = { recordingId: "recording-id", nodeId: 6, at: 750 };
const { summary } = await call({ ...base, view: "summary" });
const chunks = [];
let offset = 0;
do {
  const { page } = await call({
    ...base, view: "page", section: "panelStates",
    revision: summary.revision, offset,
  });
  chunks.push(page.chunk);
  offset = page.nextOffset;
} while (offset !== null);
const panelStates = JSON.parse(chunks.join(""));
```

The 512 KiB result ceiling includes both structured data and the text copy. Inspection reserves additional room for JSON-RPC framing. Each page goes through the same protected recording lookup as a full call. Recording content remains untrusted reference data.

The behavior summary lists observed changes and their timing. Its motion references point to samples in the interval from a panel state to the next state or interaction end, capped at three tracks per row. A separate list links up to four trigger or panel tracks seen in the observed interval. Use the exact paged sections for complete data. A timing link does not establish a source event handler.

## Live picker captures

`get_recording_steps` can also return a `deepCaptures` index with the picked `rootNodeId`, recording time `at`, and fresh UTC `observedAt`. The tool applies the input offset and limit independently to steps and captures. Read `deepCaptures.nextOffset` to continue that list, even when there are no more interaction steps. The index is unaffected by the step query.

Pass `rootNodeId` as `nodeId` and the capture's `at` to `inspect_interaction`. The complete JSON or prompt includes the live structure and CSS when structure, styles, states and animations are all included. The snapshot stays separate from the recorded behavior summary. For JSON paging, the `deepEvidence` section includes the exact CSS omissions and sheet readability flags. Its summary gives small counts and time metadata. Asset tokens are inert references and carry no resource URLs or bytes.

## States observed after the pick

The `deepEvidence` section is the snapshot at its recorded `at`. When enabled, the separate `followedStates` section contains later observed structures of that picked root and its linked panels. Each optional `after` refers to a nearby observed input. It carries no causal claim. Use the `end` reason and omitted count to understand how the observation stopped. A missing end leaves the reason and final count unknown. The named section uses the same cursor and response cap as the snapshot.

A linked panel revision reports `linked` in the capture index, summary and full snapshot. The link identifies the original pick, the panel key, its mount and the revision within that panel. Use the revision's own node and timestamp to see its exact asset refs and outcomes. The same ref name can identify a different asset in another revision. Asset bytes remain in the local companion.

The `followedStates` section gives reconstructed states in time order. New captures can report whether each state settled and how many changes were folded into it. See the summary for budget omissions, linked-panel limits and a broken sequence. A broken sequence exports its valid prefix.

## Find evidence for implementation

1. Call `list_recordings` and `get_recording_steps` to find the trigger. Keep the exact recording selector, node ID and evidence time.
2. Call `inspect_interaction` with `view=overview`. It lists the captured trigger and panel, timelines with preview text, linked capture selectors, representative motion tracks and SVG roots. State times and nearby events express observed order. They do not prove which input caused a change.
3. Call `view=state` with the overview's `stateSource` (`followed` or `panel`) and zero-based `stateIndex`. Choose `stateTarget` from the followed state if needed. This reconstructs the state on the server. Each page is an independent JSON object with complete nodes. Continue with the returned node `nextOffset` and the state page's `revision`, keeping the state selector and target fixed. Omitted panel states cannot be fetched.
4. Call `view=node` with `focusNodeId` to inspect targeted styles, motion, SVG geometry and asset refs. For the CSS of a linked panel capture, use that capture's own `nodeId` and `at` as the selection. A filtered node result says what it leaves out. Use the existing raw section pages if exact complete data is needed.

Local stdio can also read a matching exported `.walkthrough-assets` file from the configured recordings folder. Call `view=asset` with the exact snapshot and an `assetRef` listed by `view=node`. If needed, use the returned companion filenames to set `companionFile`. The tool validates the recording hash, matching revision and asset digest. Each base64 chunk can be decoded on its own. Continue by byte offset and concatenate decoded bytes. Hosted MCP returns authorized archive metadata only. An absent companion or uncaptured asset is a gap and does not trigger a network request.

Each linked revision in `overview.linkedCaptures` includes bounded examples of its asset refs, digests and outcomes. Use the exact `allAssets` selector to list every available ref and archived asset for that snapshot. This view returns separate JSON pages indexed by ref. Continue with its `nextOffset` and `revision`. A linked snapshot and its followed state can contain different nodes. An out-of-scope node error says which snapshot root to inspect and does not establish that assets are absent.

In node motion results, `sampleAtMs` is the elapsed recording time. `animationTimeMs` is the position on the animation timeline. A sampled duration or a node in one snapshot does not establish the node's lifetime.
