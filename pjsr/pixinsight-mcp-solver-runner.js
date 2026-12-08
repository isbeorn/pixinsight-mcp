#engine v8
// ============================================================================
// PixInsight MCP One-Shot Runner (With ImageSolverEngine V8 Library)
// Invoked automatically by BridgeClient for plate_solve and get_capabilities.
// Executes pending command(s) and exits immediately so PixInsight stays unblocked.
// ============================================================================

#include "mcp-solver-paths.jsh"
#include "mcp-core.jsh"

runOneShot();
