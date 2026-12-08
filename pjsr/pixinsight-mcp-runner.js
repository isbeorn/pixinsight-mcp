#engine v8
// ============================================================================
// PixInsight MCP One-Shot Runner (Fast Mode — no ImageSolver compile cost)
// Invoked automatically by BridgeClient via `PixInsight.exe --no-focus-stealing -x=...`
// Executes pending command(s) and exits immediately so PixInsight stays unblocked.
// ============================================================================

#include "mcp-core.jsh"

runOneShot();
