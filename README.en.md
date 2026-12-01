# AI Compute Manager v2.1.0

Download and verify official Ollama models in the [private model library](docs/V2-MODEL-LIBRARY.md). The Linux systemd installer supports both x86-64 and ARM64.

ACM is a private AI workspace with a Windows or Linux controller. It provides Windows and Jetson resource observations, multi-turn Ollama chat, and a scoped OpenAI-compatible API. The management dashboard also supports signed telemetry and simulated durable jobs.

A verified personal site supports explicit and automatic device selection. With two independent, approved nodes, each can run one CPU request. NX personal GPU support requires native offload and cleanup acceptance for the specific hardware, model and device permissions.

Open **API Management** in the workspace to create, rotate, and revoke scoped API keys online. The page offers a connection check, model IDs, Python and curl examples, and lifetime usage for each logical key.

## Start on Windows

1. Download the archive and SHA-256 from [GitHub Releases](https://github.com/zqz0955/ai-compute-manager/releases). Verify the digest, extract to a fresh protected source directory, and use a verified Node.js 24.22.3 runtime.
2. Run the command below, then open http://127.0.0.1:8793/personal. The listener is IPv4 loopback only.
3. Follow the [operator guide](docs/V2-OPERATIONS.md) to configure trusted SSH, approved Ollama model digests, workspace credentials, and a separate API credential. An installation with no personal site still reports local Windows resource data.

~~~powershell
$root = Join-Path $env:LOCALAPPDATA 'ACM-Personal-V2'
$node = (Get-Command node).Source
.\tools\personal-windows.ps1 -Action Start -Root $root -Node $node
~~~

## Usage and support

- The personal workspace opens an independent view for inventory, live monitoring, resource history, chat, jobs, performance, API keys, or settings. Windows and verified SSH samples share the existing telemetry history. See [workspace and V1 feature mapping](docs/V2-WORKSPACE.md).
- The chat workspace supports plain-text prompts, Markdown output, streaming, persistent conversations, task history, and request budgets. The CPU configuration ceilings are 32,768 context and 4,096 generated tokens. The deployed node, model and free memory determine which limits actually apply. NX personal GPU has an independent 4,096 context and 512-token budget.
- The personal API supports `GET /v1/models` and `POST /v1/chat/completions` for text-based JSON and SSE clients. Use a listed `device/model` or `auto/model` ID. The response identifies the actual node and processor. A dedicated API bearer has the `personal:run` scope.
- Once dispatched, cancellation stops delivery and waits for terminal cleanup. Ambiguous resource state keeps the persistent reservation. The personal paths do not grant H3/H4/H5 or CLEANUP qualifications.
- Compare two approved CPU nodes in a shared-prompt view with independent streaming, cancellation, history and timing. Search the Ollama and Hugging Face catalogs and check device capacity before model maintenance. Shared-library download and deletion require authorized device maintenance. [Historical feature mapping](docs/V2-FEATURE-HISTORY.md)
- The reference Linux ARM64 deployment verified systemd reboot, parallel NX and Nano A CPU jobs, and Windows access over a private overlay from a cellular hotspot. Linux GPU and actual phone access have separate acceptance requirements. [Linux operations and recovery](docs/V2-LINUX-CONTROLLER.md) · [Private HTTPS setup](docs/V2-PRIVATE-HTTPS.md)
- Version 2.1 stores new API key usage in personal SQLite schema 4. It batches streamed text with a fresh authorization check on delivery and fetches the model inventory and residency in one SSH session per device. A catalog preflight reports the private library startup error when its storage is unavailable.
- Keep the 2.0 code and a verified cold backup before upgrading. To return to 2.0, verify a cold copy of the complete 2.1 state, including newer conversations and usage records. Restore the pre-upgrade backup to a new directory using the V2.1 `--retire-from` option with the latest backup. Verify the restored slot with V2.0 and issue fresh credentials. Keep the private model library in its own backup. Windows site v4 CPU dispatch still requires physical qualification on a separately commissioned device. [Restore and rollback](docs/INSTALL.md)

[Operator guide](docs/V2-OPERATIONS.md) · [OpenAPI](docs/openapi.json) · [Architecture](docs/ARCHITECTURE.md) · [Compatibility matrix](docs/COMPATIBILITY.md) · [Security policy](SECURITY.md) · [繁體中文](README.md)

Project-original content that can be licensed is under [Apache-2.0](LICENSE). The archive excludes runtime binaries, model weights and private configuration. See [license and third-party notices](docs/LICENSE-REVIEW.md).
