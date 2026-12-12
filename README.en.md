# AI Compute Manager v2.2.0

Download and verify official Ollama models in the [private model library](docs/V2-MODEL-LIBRARY.md). The Linux systemd installer supports both x86-64 and ARM64.

ACM is a private AI workspace with a Windows or Linux controller. It provides Windows and Jetson resource observations, multi-turn Ollama chat, and a scoped OpenAI-compatible API. The management dashboard also supports signed telemetry and simulated durable jobs.

A verified personal site supports explicit and automatic device selection. With two independent, approved nodes, each can run one CPU request. NX personal GPU support requires native offload and cleanup acceptance for the specific hardware, model and device permissions.

Open **API Management** in the workspace to create, rotate, and revoke scoped API keys online. The page offers a connection check, model IDs, Python and curl examples, and lifetime usage for each logical key.

**Upgrading from 2.1**　Personal schema 4 is unchanged. Stop the old service, verify a cold backup and preserve site and model storage separately. Restores into new slots retire credentials. See [upgrade and rollback](docs/V2.2-REVIEW.md#english-operator-guide).

**In 2.2**　Check chat capacity in API Management, send a unique `Idempotency-Key` and look up a submitted job after disconnecting. Receipts contain status and known usage, without answer text. Browse earlier conversations, comparisons and jobs. Confirm a retry to resume incomplete private downloads when the registry supports ranges. [Operator guide](docs/V2.2-REVIEW.md#english-operator-guide)

## First start

`check-target` checks the parent policy without writing. If the default path is unsuitable, use another approved local parent. It does not test write access or change permissions. Start existing slots with the restart command below.

Verify the source archive before extracting it to a fresh protected directory. Use a trusted Node.js 24.22.3 runtime. No npm install is required. From the source directory, run one of the following commands in a private terminal. Use a new data directory under an existing parent that only you or system administrators can write to.

~~~powershell
# Windows PowerShell
$slot = Join-Path $env:LOCALAPPDATA 'ACM-2.2'
node tools/rc.mjs check-target $slot
if ($LASTEXITCODE -eq 0) { node tools/rc.mjs first-run $slot }
~~~

~~~sh
# Linux
slot="$HOME/ACM-2.2"
node tools/rc.mjs check-target "$slot" && node tools/rc.mjs first-run "$slot"
~~~

Open the loopback URL shown in the terminal. Copy the workspace credential shown once, valid for 24 hours. You can view host measurements and issue a separate key in API Management. Inference requires a commissioned site. Stop with Ctrl+C. Use `node server.mjs --config "$slot/config.json"` to restart the same slot, then use its new URL.

## Usage and support

- The personal workspace opens an independent view for inventory, live monitoring, resource history, chat, jobs, performance, API keys, or settings. Windows and verified SSH samples share the existing telemetry history. See [workspace and V1 feature mapping](docs/V2-WORKSPACE.md).
- The chat workspace supports plain-text prompts, Markdown output, streaming, persistent conversations, task history, and request budgets. The CPU configuration ceilings are 32,768 context and 4,096 generated tokens. The deployed node, model and free memory determine which limits actually apply. NX personal GPU has an independent 4,096 context and 512-token budget.
- The personal API supports `GET /v1/models` and `POST /v1/chat/completions` for text-based JSON and SSE clients. Use a listed `device/model` or `auto/model` ID. The response identifies the actual node and processor. A dedicated API bearer has the `personal:run` scope.
- Once dispatched, cancellation stops delivery and waits for terminal cleanup. Ambiguous resource state keeps the persistent reservation. The personal paths do not grant H3/H4/H5 or CLEANUP qualifications.
- Compare two approved CPU nodes in a shared-prompt view with independent streaming, cancellation, history and timing. Search the Ollama and Hugging Face catalogs and check device capacity before model maintenance. Shared-library download and deletion require authorized device maintenance. [Historical feature mapping](docs/V2-FEATURE-HISTORY.md)
- The reference Linux ARM64 deployment verified systemd reboot, parallel NX and Nano A CPU jobs, and Windows access over a private overlay from a cellular hotspot. Linux GPU and actual phone access have separate acceptance requirements. [Linux operations and recovery](docs/V2-LINUX-CONTROLLER.md) · [Private HTTPS setup](docs/V2-PRIVATE-HTTPS.md)
- Keep a verified cold snapshot before upgrading. Returning to 2.1 should preserve the latest schema 4 data and revocations in a new slot. A restore retires credentials. Back up the private model library separately. Windows site v4 CPU dispatch still requires physical qualification on a separately commissioned device. [Restore and rollback](docs/INSTALL.md)

[Operator guide](docs/V2-OPERATIONS.md) · [OpenAPI](docs/openapi.json) · [Architecture](docs/ARCHITECTURE.md) · [Compatibility matrix](docs/COMPATIBILITY.md) · [Security policy](SECURITY.md) · [繁體中文](README.md)

Project-original content that can be licensed is under [Apache-2.0](LICENSE). The archive excludes runtime binaries, model weights and private configuration. See [license and third-party notices](docs/LICENSE-REVIEW.md).
