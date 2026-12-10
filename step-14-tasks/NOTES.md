https://learn-mcp-step-14.learn-mcp-step12.workers.dev/mcp

**Status:** deployed and verified live in claude.ai and ChatGPT. `claude.png`, `claude-cancel.png` and `chatgpt.png` are committed in this folder and were checked with Windows OCR.

### What I built

- `generate_sales_report` creates a durable task and returns its handle immediately. The task ID is the Cloudflare Workflow instance ID (`rpt-<uuid>`), so any stateless copy of the Worker can answer a lookup by reading durable state (`sales.tasks` + `sales.reports`) rather than memory.
- `tasks/get`, `tasks/result`, `tasks/update` and `tasks/cancel` are served as JSON-RPC before the ordinary MCP handler. `tools/call` returns a `CreateTaskResult` for `generate_sales_report` only when the client opts into `io.modelcontextprotocol/tasks` in its per-request capabilities.
- Workflow states map to the task lifecycle: `queued`/`running` → `working` (with the real current step as status message), `awaiting_approval` → `input_required` with an elicitation that states the report size, `published` → `completed` with the saved report as the result, `refused`/`failed` → `failed`, termination → `cancelled`.
- `answer_report_task` / `tasks/update` require the same company and user that started the task and re-check that user's membership at answer time. A removed user cancels the task with a clear reason and terminates the Workflow; a declined answer does the same.
- `cancel_report_task` / `tasks/cancel` terminate the Workflow instance behind the task, so a cancelled report is never published later.
- `get_report_task` keeps the real Workflow progress and the published summary in both text and structured content. `start_sales_report`, `get_report_status` and `approve_report` from step 13 remain as fallbacks.
- The `TaskStatus` MCP App shows real stages, the confirmation prompt and the finished report.
- Neon branch `step-14` was created from `step-13`; `db/migrations/0011_tasks.sql` adds `sales.tasks` with RLS and connector grants. Cloudflare D1/KV/Hyperdrive/queues and the Worker are separate from every earlier step. `compatibility_date` stays at 2026-11-30, the newest date the pinned Workerd accepts.

### Client support

I checked the official [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) on 2026-12-09/10. The Tasks column is empty for **claude.ai**, **Claude Desktop**, **Claude Code** and **ChatGPT** — none of the clients I test with supports the extension yet. The protocol layer is implemented for clients that opt in, and the live browser checks below used the plain fallback tools (`generate_sales_report`, `get_report_task`, `answer_report_task`, `cancel_report_task`), exactly as the step directs. Anthropic announced Tasks GA for Pro/Max/Ultra on 2026-11-24; this account is claude.ai Free.

### claude.ai

Connected **Learn MCP Step 14** (`https://learn-mcp-step-14.learn-mcp-step12.workers.dev/mcp`) with OAuth, with `cimd` client metadata. claude.ai Free permits one custom connector, so the Step 13 connector was temporarily removed, Step 14 was connected and tested, then Step 14 was removed and **Step 13 restored** (Active, 26 tools, same URL).

- `generate_sales_report` for 2025 returned `rpt-0e9dbc7b-cb4c-4eda-ac05-e2187fb8cf6d` at once. `get_report_task` showed `working` → `input_required`; `answer_report_task(confirm=true)` moved it on; the Workflow published the report. A stale `working — publishing` display was traced to a status override, fixed, tested (84 tests) and redeployed; a fresh `get_report_task` then returned `completed (Report published)` and `Published summary: revenue 6634.50, 14 order(s), top product Laptop.`
- Cancellation: `generate_sales_report` for 2024 returned `rpt-15ac79e1-f9f0-41b0-9aea-aaebb5a6f4a0`; `cancel_report_task(reason="live cancellation test")` and a later `get_report_task` both showed `cancelled — live cancellation test`. The report was never published.
- Tenant isolation: a Step 13 task ID from another company was passed to both `get_report_task` and `cancel_report_task`. Both returned the identical answer, `No task with that ID belongs to your company.` — no existence leak.

### ChatGPT

Added **Learn MCP Step 14** as a custom MCP server (**Settings → Plugins → Add → Add custom MCP server**, OAuth, CIMD). Steps 10–13 were left installed. "Try in chat" attached the app; the 2023 run (`rpt-49e5c045-fa40-4990-9931-d6ae1466baa6`) went `working (queued)` → `working (read-monthly-totals, read-top-customers)` → `input_required (waiting for confirmation)` → `answer_report_task(confirm=true)` → `completed (Report published)`. 2023 has no seeded orders, so its totals are 0; the lifecycle is what is being checked.

### Tests and proof

- `node node_modules/vitest/vitest.mjs run --no-file-parallelism`: **9 files, 84 tests passed**. Both server and widget TypeScript checks pass; widgets build to `widgets/generated/app.html`.
- `test/tasks.test.ts` covers: task creation with the tenant envelope and no org/user input; task-capable `tools/call` returning a handle; real progress, `input_required` and the saved result; a foreign task ID refused by both `get` and `cancel` at the tool and JSON-RPC layers; cancellation terminating the Workflow and marking the task `cancelled`; a user removed while the task waits in `input_required` cancelling it with a clear reason and sending no approval event; and the same-user/still-member path publishing normally.
- Authority at run time: the test drops the starter's membership from a fake auth DB while the task is `input_required`; `answerTask` then terminates the run and returns `cancelled — The user who started this task is no longer a member of this company.` In the live clients, removing the member is refused even earlier by per-request tenant resolution, which is a stronger guard.
- `claude.png` (published summary), `claude-cancel.png` (cancelled task) and `chatgpt.png` (full task lifecycle) are cropped to the conversation only; no sidebar, account details, tokens or connection strings appear in them.

### What I would do differently

The SDK pins the 2025-11-25 Tasks wire vocabulary as import-only with no runtime, so the JSON-RPC task layer is hand-written rather than a SDK helper. Keeping the task ID equal to the Workflow instance ID means one durable store fewer, but a task row is still needed for answers, cancellation reasons and protocol-layer transitions that happen before the Workflow's next step.

Reflection:
I learned that Tasks are a protocol face on top of the same durable Workflow, not a second job engine.
The hard part was the stale publishing status; I fixed it by letting the report row win once the Workflow finishes.
Next I want to learn how the Events extension pushes task status changes instead of polling.
