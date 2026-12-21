# Mnemos (v1.8.3)

**In Mnemos, the model is the reasoning component. The system that uses it carries the identity.**

Context gives a conversation a sense of life. It lets the model follow a half-finished thought, but a fresh inference does not inherit yesterday’s experience on its own. Mnemos keeps decisions, skills and rules across sessions and uses tools to check what happened.

When you switch models, how can the next one tell why a decision was made?

Mnemos is a DeepSeek Harness plugin. It keeps working agreements, evidence, task handoffs and tool permissions outside the model. With the same data and appropriate access, a new session can inspect a decision instead of having to trust a summary. It cannot recover evidence that was never recorded.

[中文](README.md) · [Install and back up](INSTALL.md) · [Release notes](RELEASE.md)

## What changes when upgrading from 1.8.0?

Keep a stable [Ref](docs/pointers.md) for the current procedure, use a [Map](docs/maps.md) when several lists change independently, or reply in a [task discussion](docs/task-logs.md). A pinned revision fixes the reference, not a copy of the record. Existing memory UUIDs still work.

**Check who shares the store before upgrading.** Every identified session using that store can change global pointers, including identity targets. Earlier global allowlists and per-key grants no longer restrict those writes. New session pointers have read-only sharing addresses. New discussions are readable across the store, but only eligible participants can append. Older private entries retain their previous visibility.

Stop all writers and back up the entire data set, including SQLite sidecars, journals and the attachment guard. Creating a global Map can upgrade a v1 pointer store to v2. Creating a session Ref or Map can upgrade it to v3. New discussions use log format v2. Older clients may reject these formats. Keep current UUIDs and a complete backup before downgrading. Pointer and discussion features require `node:sqlite` and local hard-link support.

[Save and attach](docs/attachments.md) is recoverable, not atomic. If a combined request was interrupted, check the record and the address. Retry only in the original session, with the original operation ID and arguments. Do not issue a separate update while the outcome is unknown.

Routine calls now include examples in the fixed prompt. For detailed help, pass `{"action":"help","topic":"mnemos_validate"}` to `mnemos_service`. A completed assessment is not independent verification of an external fact. Check `applied` for curation and `skipped` for maintenance.

Curation validates changes before saving and again before applying. Invalid JSON, overlapping operations and unknown references now have distinct error codes. Automatic identity and experience dispatches have separate cooldowns that survive reloads. Delivery is not proof that a revision was applied.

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
