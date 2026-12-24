#engine v8
// ============================================================================
// PixInsight MCP Persistent Watcher (Optional — for tight batch loops)
// By default the MCP server uses on-demand `-x` runners so PixInsight is never
// blocked between calls. Run this watcher only if you set PIXINSIGHT_BRIDGE_MODE=watcher.
// ============================================================================

#include "mcp-solver-paths.jsh"
#include "mcp-core.jsh"

function runWatcher() {
   ensureDirectory( BRIDGE_DIR );
   ensureDirectory( COMMANDS_DIR );
   ensureDirectory( RESULTS_DIR );
   ensureDirectory( LOGS_DIR );

   try {
      var stale = listJsonFiles( COMMANDS_DIR + "/*.json" );
      for ( var i = 0; i < stale.length; ++i ) deleteFile( stale[i] );
      if ( stale.length > 0 ) {
         console.warningln( "[MCP Watcher] Cleared " + stale.length + " stale command(s)." );
      }
   } catch ( e ) {}

   try {
      if ( File.exists( BRIDGE_DIR + "/executing.json" ) ) {
         deleteFile( BRIDGE_DIR + "/executing.json" );
         console.warningln( "[MCP Watcher] Cleared stale executing.json marker." );
      }
   } catch ( e ) {}

   var SHUTDOWN_FILE = BRIDGE_DIR + "/shutdown";
   var PAUSE_FILE = BRIDGE_DIR + "/pause";

   try { if ( File.exists( PAUSE_FILE ) ) File.remove( PAUSE_FILE ); } catch ( e ) {}
   try { console.abortEnabled = true; } catch ( e ) {}

   writeBridgeState( "watcher" );

   var hasSolver = false;
   try { hasSolver = (typeof ImageSolver === "function"); } catch ( e ) {}

   console.noteln( "============================================" );
   console.noteln( "  PixInsight MCP Watcher v" + WATCHER_VERSION );
   console.noteln( "  Engine: V8 " + Runtime.v8Version );
   console.noteln( "  ImageSolver library: " + (hasSolver ? "enabled" : "not configured") );
   console.noteln( "  Bridge: " + BRIDGE_DIR );
   console.noteln( "  Press Abort or run mcp-stop.bat to stop" );
   console.noteln( "============================================" );
   console.show();

   var shutdownLatched = false;
   function shouldShutdown() {
      if ( shutdownLatched ) return true;
      if ( console.abortRequested ) {
         shutdownLatched = true;
         return true;
      }
      if ( File.exists( SHUTDOWN_FILE ) ) {
         try { File.remove( SHUTDOWN_FILE ); } catch ( e ) {}
         shutdownLatched = true;
         return true;
      }
      return false;
   }

   var commandCount = 0;
   var wasPaused = false;

   for ( ;; ) {
      CoreApplication.processEvents();
      if ( shouldShutdown() ) {
         console.warningln( "[MCP Watcher] Shutdown requested." );
         break;
      }

      if ( File.exists( PAUSE_FILE ) ) {
         if ( !wasPaused ) {
            console.warningln( "[MCP Watcher] Paused. Delete " + PAUSE_FILE + " or run mcp-resume.bat to resume." );
            wasPaused = true;
         }
         var pEnd = Date.now() + 200;
         do {
            System.msleep( 10 );
            CoreApplication.processEvents();
            if ( shouldShutdown() ) break;
         } while ( Date.now() < pEnd );
         continue;
      }

      if ( wasPaused ) {
         console.noteln( "[MCP Watcher] Resumed." );
         wasPaused = false;
      }

      if ( processNextCommand() ) {
         commandCount++;
         var yEnd = Date.now() + 100;
         do {
            CoreApplication.processEvents();
            System.msleep( 10 );
         } while ( Date.now() < yEnd && !shouldShutdown() );
      } else {
         var iEnd = Date.now() + 100;
         do {
            System.msleep( 10 );
            CoreApplication.processEvents();
         } while ( Date.now() < iEnd && !shouldShutdown() );
      }
   }

   console.noteln( "[MCP Watcher] Stopped after " + commandCount + " command(s)." );
}

runWatcher();
