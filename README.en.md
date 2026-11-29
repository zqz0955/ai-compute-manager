# AI Compute Manager v2.0.0-rc.4

ACM is a private AI workspace for Windows with Windows and Jetson resource observations, multi-turn Ollama chat, and a scoped OpenAI-compatible API. The management dashboard also supports signed telemetry and simulated durable jobs.

This is a **V2.0 prerelease**. A verified personal site supports explicit and automatic device selection. With two independent, approved nodes, each can run one CPU request. Personal GPU support is scoped to a verified model and machine.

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
- The chat workspace supports plain-text prompts, Markdown output, streaming, persistent conversations, task history, and request budgets. Actual context and output limits depend on the node, model and free memory. The verified reference profile is capped at 8,192 context and 1,024 generated tokens on NX CPU, and 4,096 / 512 on NX GPU and Nano A CPU.
- The personal API supports `GET /v1/models` and `POST /v1/chat/completions` for text-based JSON and SSE clients. Use a listed `device/model` or `auto/model` ID. The response identifies the actual node and processor. A dedicated API bearer has the `personal:run` scope.
- Once dispatched, cancellation stops delivery and waits for terminal cleanup. Ambiguous resource state keeps the persistent reservation. The personal paths do not grant H3/H4/H5 or CLEANUP qualifications.
- Inference loads model weights on demand and normally releases residency after the request. Shared-library download and deletion require authorized device maintenance. Intel GPU inference and Nano A GPU are outside the supported profiles.
- Existing inference still uses the Windows controller. The Linux ARM64 candidate provides the workspace, read-only device access, and cold restore. Inference cutover, offsite access, and mobile access require separate acceptance. [Linux controller operations and recovery](docs/V2-LINUX-CONTROLLER.md)
- The maintenance tool supports cold backup and restore. Code-only updates between compatible versions retain the current slot and credentials. Keep the previous source and a verified backup for rollback.

[Operator guide](docs/V2-OPERATIONS.md) · [OpenAPI](docs/openapi.json) · [Architecture](docs/ARCHITECTURE.md) · [Compatibility matrix](docs/COMPATIBILITY.md) · [Security policy](SECURITY.md) · [繁體中文](README.md)

Project-original content that can be licensed is under [Apache-2.0](LICENSE). The archive excludes runtime binaries, model weights and private configuration. See [license and third-party notices](docs/LICENSE-REVIEW.md).
