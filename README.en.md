# Mnemos (v1.8.0)

**In Mnemos, the model is the reasoning component. The system that uses it carries the identity.**

Context gives a conversation a sense of life. It lets the model follow a half-finished thought, but a fresh inference does not inherit yesterday’s experience on its own. Mnemos keeps decisions, skills and rules across sessions and uses tools to check what happened.

When you switch models, how can the next one tell why a decision was made?

Mnemos is a DeepSeek Harness plugin. It keeps working agreements, evidence, task handoffs and tool permissions outside the model. With the same data and appropriate access, a new session can inspect a decision instead of having to trust a summary. It cannot recover evidence that was never recorded.

[中文](README.md) · [Install and back up](INSTALL.md) · [Release notes](RELEASE.md)

## Five things to try

1. **Identity pointers.** Keep a trigger, a maintenance condition and a record ID in the injected text. Open that record for the procedure; keep reports and decisions separate. A direct address avoids guessing the right keywords, not the need to check the evidence.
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
