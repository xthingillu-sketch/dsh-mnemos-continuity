# Mnemos (v1.10.0)

**Can a new session pick up yesterday’s work and still challenge yesterday’s decision?**

Mnemos is a DeepSeek Harness plugin. The model handles the current inference. The system keeps decisions, evidence and reusable methods outside the model. A new session with the right access can check what happened and decide what still applies. It cannot recover evidence that was never recorded.

[中文](README.md) · [If the model stays the same, who learns? (Chinese)](docs/03-设计者视角.md) · [Install and back up](INSTALL.md) · [Full comparison (Chinese)](RELEASE.md)

## What changed from 1.8.3 to 1.10.0?

Upgrade directly from 1.8.3. The changes developed under 1.9.0 are included here. **Before upgrading, stop writers and back up the entire store and host sessions.** Automatic curation no longer uses idle sessions. Configure both `curationProvider` and `curationModel` if you rely on it.

[Versioned skills](docs/技能体.md) are addressable immediately after an internal save. Use `skill:name` to compare summaries and `skill:name@N` to read one version. Review, catalog delivery and usage feedback are independent. Back up `<dataFile>.skills.json` and the original skills directory before rollback.

[Workspaces](docs/workspaces.md) keep separate references and discussions for different jobs in the same session. Switching does not clear context. A [reset](docs/context.md) replaces earlier visible history for the **whole session** with a handoff note once calls settle. It preserves the log. The note grants no authority.

Use `mnemos_task` for graph actions and `mnemos_agent` for bound delegation. `mnemos_recall` defaults to search and now also supports session-local demotion and confirmed deletion. Find deferred tools with `discover` and `describe` on `mnemos_service`. The presentation filter applies to PTC, not native declarations.

The first prompt now waits for initialization of identity and constitution material. Optional [Bilibili publishing and cover checks](docs/gateway-bilibili.md) require separate local setup and write permissions. A cover check uploads an image.

The new host APIs were exercised offline with DSH 0.4.0-rc.2. Workspaces require `node:sqlite`. Saving a skill, recording use and submitting feedback require a writable workspace. Check the loaded version and existing service bindings after upgrading.

## What still applies from 1.8.3?

Keep a stable [Ref](docs/pointers.md) for the current procedure, use a [Map](docs/maps.md) when several lists change independently, or reply in a [task discussion](docs/task-logs.md). A pinned revision fixes the reference, not a copy of the record. Existing memory UUIDs still work.

**Check who shares the store before upgrading.** Every identified session using that store can change global pointers, including identity targets. Earlier global allowlists and per-key grants no longer restrict those writes. New session pointers have read-only sharing addresses. New discussions are readable across the store, but only eligible participants can append. Older private entries retain their previous visibility.

Stop all writers and back up the entire data set, including SQLite sidecars, journals and the attachment guard. Creating a global Map can upgrade a v1 pointer store to v2. Creating a session Ref or Map can upgrade it to v3. New discussions use log format v2. Older clients may reject these formats. Keep current UUIDs and a complete backup before downgrading. Pointer and discussion features require `node:sqlite` and local hard-link support.

[Save and attach](docs/attachments.md) is recoverable, not atomic. If a combined request was interrupted, check the record and the address. Retry only in the original session, with the original operation ID and arguments. Do not issue a separate update while the outcome is unknown.

For detailed help, pass `{"action":"help","topic":"mnemos_validate"}` to `mnemos_service`. A completed assessment is not independent verification of an external fact. Check `applied` for curation and `skipped` for maintenance.

## Five things to try

1. **Identity pointers.** Keep a trigger, a maintenance condition and a stable address or record ID in the injected text. Open that record for the procedure; keep reports and decisions separate. A direct address avoids guessing the right keywords, not the need to check the evidence.
2. **Corrections with history.** Replace an outdated decision with `supersedes` and record why. A temporary exception should not erase the standing rule.
3. **Task graphs and review.** Link milestones, evidence and signed handoffs. A required review must pass before normal closure. A reviewer can still be wrong.
4. **Service gateway.** Discover operations by purpose, import selected schemas, then check account and target permissions. Combine recurring read-only requests into reviewed recipes.
5. **Local help.** Pass `{"action":"help","topic":"identity.example"}` to `mnemos_service` to read one worked example. Help works with external services off. The handbook is in Chinese.

## Start without an account

Requires DeepSeek Harness `>=0.3.0-rc.1`. Follow the [installation guide](INSTALL.md) for the correct profile, restart, initialize the owner-controlled constitution and check the loaded version. The external catalog starts empty. No third-party clients, account grants or active recipes are bundled.

Try the [offline examples](examples/gateway/README.md) before connecting [Bilibili](docs/gateway-bilibili.md), [Douyin](docs/gateway-douyin.md) or [GitHub](docs/gateway-github.md). See [upstream attribution](examples/gateway/SOURCES.md). Importing a schema grants nothing. Disabling direct access can still allow a one-time request. The gateway only controls calls made through it.

## Costs and limits

Local records are plaintext. Keep secrets out and back up your data. Selected material may go to the configured model provider. Injected text consumes context; background maintenance and reviews may incur charges. Check settings before use. Evidence review is not a guarantee of truth, and a model may miss a trigger. The owner remains responsible for permissions and consequential actions.

## Further reading

[Handbook](AI快速入门.md) · [Architecture](docs/00-架构总览.md) · [Guarantees](docs/02-architecture-机制清单.md) · [Design](docs/03-设计者视角.md) · [Implementation](docs/04-模块与功能实现.md) · [Gateway](docs/service-gateway.md)

## License

MIT © 2026 七月流火
