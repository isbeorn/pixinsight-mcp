// ============================================================================
// PixInsight MCP Shared PJSR Core — V8 Runtime (PixInsight >= 1.9.5)
// Shared by on-demand one-shot runners and the optional persistent watcher.
// Note: Do not write slash-star patterns inside line comments (PJSR preprocessor).
// ============================================================================

CoreApplication.ensureMinimumVersion( 1, 9, 5 );

// Silence deprecated global warnings if custom scripts use legacy helpers.
try { globalThis.processEvents = function() { CoreApplication.processEvents(); }; } catch (e1) {}
try { globalThis.msleep = function( ms ) { System.msleep( ms ); }; } catch (e2) {}
try { globalThis.sleep = function( s ) { System.sleep( s ); }; } catch (e3) {}
try { globalThis.gc = function() {}; } catch (e4) {}

// Rewrite legacy Process.prototype.CONST references to V8 Process.CONST.
function v8CompatCode( code ) {
   return String( code ).replace(
      /\b([A-Z][A-Za-z0-9_]*)\.prototype\.([A-Z][A-Za-z0-9_]*|[fiu](?:8|16|32|64))\b/g,
      "$1.$2"
   );
}

function resolveBridgeDir() {
   try {
      if ( typeof System !== "undefined" && typeof System.getEnvironmentVariable === "function" ) {
         var envDir = System.getEnvironmentVariable( "PIXINSIGHT_BRIDGE_DIR" );
         if ( typeof envDir === "string" ) {
            var normalized = envDir.trim().replace( /\\/g, "/" ).replace( /\/+$/, "" );
            if ( normalized.length > 0 ) {
               return normalized;
            }
         }
      }
   } catch ( e ) {}
   return File.homeDirectory + "/.pixinsight-mcp/bridge";
}

var BRIDGE_DIR = resolveBridgeDir();
var COMMANDS_DIR = BRIDGE_DIR + "/commands";
var RESULTS_DIR = BRIDGE_DIR + "/results";
var LOGS_DIR = BRIDGE_DIR + "/logs";
var WATCHER_VERSION = "1.1.0-v8";
#ifdef MCP_WITH_ASTROMETRIC_REGISTRATION
var MCP_RUNNER_KIND = "mosaic";
#else
#ifdef MCP_WITH_SOLVER
var MCP_RUNNER_KIND = "solver";
#else
var MCP_RUNNER_KIND = "default";
#endif
#endif

function readTextFile( path ) {
   return File.readLines( path ).join( "\n" );
}

function writeTextFile( path, text ) {
   File.writeTextFile( path, text );
}

function writeAtomicTextFile( path, text ) {
   var tmpPath = path + ".tmp";
   try {
      File.writeTextFile( tmpPath, text );
      if ( File.exists( path ) ) {
         File.remove( path );
      }
      File.move( tmpPath, path );
   } catch ( e ) {
      try {
         File.writeTextFile( path, text );
      } finally {
         try {
            deleteFile( tmpPath );
         } catch ( eTmp ) {}
      }
   }
}

function deleteFile( path ) {
   if ( File.exists( path ) ) {
      File.remove( path );
   }
}

function ensureDirectory( path ) {
   if ( !File.directoryExists( path ) ) {
      File.createDirectory( path, true );
   }
}

function listJsonFiles( pattern ) {
   try {
      return File.searchDirectory( pattern );
   } catch ( e ) {
      return [];
   }
}

function getTimestamp() {
   return (new Date()).toISOString();
}

function findWindowByViewId( viewId ) {
   var windows = ImageWindow.windows;
   for ( var i = 0; i < windows.length; ++i ) {
      if ( windows[i].mainView.id === viewId ) return windows[i];
      for ( var j = 0; j < windows[i].previews.length; ++j ) {
         if ( windows[i].previews[j].id === viewId ) return windows[i];
      }
   }
   return null;
}

function safeCloseWindow( win ) {
   if ( !win || win.isNull ) return;
   var targetId = win.mainView.id;
   var all = ImageWindow.windows;
   for ( var i = 0; i < all.length; ++i ) {
      try {
         var mk = all[i].mask;
         if ( mk && !mk.isNull && mk.mainView.id === targetId ) {
            all[i].removeMask();
         }
      } catch ( e ) {}
   }
   try { win.purge(); } catch ( e ) {}
   try { win.hide(); } catch ( e ) {}
   CoreApplication.processEvents();
   System.msleep( 80 );
   win.forceClose();
   CoreApplication.processEvents();
}

// ============================================================================
// Command Handlers
// ============================================================================

function handleListOpenImages() {
   var windows = ImageWindow.windows;
   var images = [];
   for ( var i = 0; i < windows.length; ++i ) {
      var w = windows[i];
      var v = w.mainView;
      var img = v.image;
      var hasMask = false;
      var maskId = null;
      try {
         if ( w.mask && !w.mask.isNull ) {
            hasMask = true;
            maskId = w.mask.mainView.id;
         }
      } catch ( e ) {}
      images.push({
         id: v.id,
         filePath: w.filePath || null,
         width: img.width,
         height: img.height,
         channels: img.numberOfChannels,
         isColor: img.isColor,
         bitDepth: img.bitsPerSample,
         hasMask: hasMask,
         maskId: maskId
      });
   }
   return {
      status: "success",
      outputs: { images: images },
      message: "Found " + images.length + " open image(s)"
   };
}

function handleOpenImage( command ) {
   var filePath = command.parameters.filePath;
   if ( !File.exists( filePath ) ) {
      throw new Error( "File not found: " + filePath );
   }
   var windows = ImageWindow.open( filePath );
   if ( windows.length === 0 ) {
      throw new Error( "Failed to open image: " + filePath );
   }
   var opened = [];
   var closeExtraCropMasks = command.parameters.closeCropMasks !== false;
   for ( var i = 0; i < windows.length; ++i ) {
      var w = windows[i];
      var v = w.mainView;
      if ( closeExtraCropMasks && i > 0 && /crop_mask/i.test( v.id ) ) {
         safeCloseWindow( w );
         continue;
      }
      w.show();
      var img = v.image;
      opened.push({
         id: v.id,
         width: img.width,
         height: img.height,
         channels: img.numberOfChannels,
         isColor: img.isColor,
         bitDepth: img.bitsPerSample
      });
   }
   var primary = opened[0];
   return {
      status: "success",
      outputs: {
         id: primary.id,
         width: primary.width,
         height: primary.height,
         channels: primary.channels,
         isColor: primary.isColor,
         bitDepth: primary.bitDepth,
         opened: opened
      },
      message: "Opened " + primary.id
   };
}

function handleSaveImage( command ) {
   var viewId = command.parameters.viewId;
   var filePath = command.parameters.filePath;
   var overwrite = command.parameters.overwrite === true;
   var formatHints = typeof command.parameters.formatHints === "string"
      ? command.parameters.formatHints
      : "";

   var w = findWindowByViewId( viewId );
   if ( !w ) throw new Error( "Image not found: " + viewId );
   if ( File.exists( filePath ) && !overwrite ) {
      throw new Error( "File already exists (pass overwrite=true): " + filePath );
   }
   var parentDir = File.extractDrive( filePath ) + File.extractDirectory( filePath );
   if ( parentDir && !File.directoryExists( parentDir ) ) {
      File.createDirectory( parentDir, true );
   }
   var ok = formatHints.length > 0
      ? w.saveAs( filePath, false, false, false, false, formatHints )
      : w.saveAs( filePath, false, false, false, false );
   if ( !ok ) {
      throw new Error( "PixInsight failed to save " + viewId + " to " + filePath );
   }
   return {
      status: "success",
      outputs: { filePath: filePath, formatHints: formatHints },
      message: "Saved " + viewId + " to " + filePath
   };
}

function handleCloseImage( command ) {
   var viewId = command.parameters.viewId;
   var w = findWindowByViewId( viewId );
   if ( !w ) throw new Error( "Image not found: " + viewId );
   safeCloseWindow( w );
   return {
      status: "success",
      outputs: {},
      message: "Closed " + viewId
   };
}

function handleGetImageStatistics( command ) {
   var viewId = command.parameters.viewId;
   var w = findWindowByViewId( viewId );
   if ( !w ) throw new Error( "Image not found: " + viewId );
   var img = w.mainView.image;
   var stats = [];
   var names = img.isColor ? ["Red", "Green", "Blue"] : ["Gray"];
   var totalPixels = img.width * img.height;

   for ( var c = 0; c < img.numberOfChannels; ++c ) {
      img.selectedChannel = c;
      var hist = new Histogram( 65536 );
      hist.generate( img );
      var lowCount = hist.count( 0 );
      var highCount = hist.count( 65535 );
      stats.push({
         channel: c,
         channelName: c < names.length ? names[c] : "Channel_" + c,
         mean: img.mean(),
         median: img.median(),
         stdDev: img.stdDev(),
         mad: img.MAD(),
         min: img.minimum(),
         max: img.maximum(),
         clippedLowPct: totalPixels > 0 ? (lowCount / totalPixels) * 100 : 0,
         clippedHighPct: totalPixels > 0 ? (highCount / totalPixels) * 100 : 0
      });
   }
   img.resetSelections();
   return {
      status: "success",
      outputs: {
         viewId: viewId,
         width: img.width,
         height: img.height,
         isColor: img.isColor,
         bitDepth: img.bitsPerSample,
         statistics: stats
      },
      message: "Computed statistics for " + viewId
   };
}

function handleDescribeProcess( command ) {
   var name = String( command.parameters.process || "" );
   if ( !/^[A-Za-z_][A-Za-z0-9_]*$/.test( name ) ) {
      throw new Error( "Invalid process name: " + name );
   }
   var ctor;
   try { ctor = eval( name ); } catch ( e ) { ctor = undefined; }
   if ( typeof ctor !== "function" ) {
      var aliases = {
         GHS: "GeneralizedHyperbolicStretch",
         BXT: "BlurXTerminator",
         NXT: "NoiseXTerminator",
         SXT: "StarXTerminator",
         SN2: "StarNet2",
         HT: "HistogramTransformation",
         Curves: "CurvesTransformation",
         SPCC: "SpectrophotometricColorCalibration",
         PCC: "PhotometricColorCalibration",
         GC: "GradientCorrection",
         MGC: "MultiscaleGradientCorrection",
         ABE: "AutomaticBackgroundExtractor",
         DBE: "DynamicBackgroundExtraction",
         LHE: "LocalHistogramEqualization",
         HDRMT: "HDRMultiscaleTransform",
         BN: "BackgroundNeutralization"
      };
      var hint = "";
      if ( aliases[name] ) {
         var t;
         try { t = typeof eval( aliases[name] ); } catch ( e2 ) { t = "undefined"; }
         hint = (t === "function")
            ? " Did you mean " + aliases[name] + "?"
            : " Class " + aliases[name] + " is not installed.";
      }
      throw new Error( "Unknown process: " + name + "." + hint );
   }

   var constants = {};
   var targets = [ctor, ctor.prototype];
   for ( var tIdx = 0; tIdx < targets.length; ++tIdx ) {
      var obj = targets[tIdx];
      if ( !obj ) continue;
      var names = [];
      try { names = Object.getOwnPropertyNames( obj ); } catch ( e ) {}
      for ( var key in obj ) {
         if ( names.indexOf( key ) < 0 ) names.push( key );
      }
      for ( var i = 0; i < names.length; ++i ) {
         var k = names[i];
         if ( constants[k] !== undefined || !/^[A-Z]/.test( k ) || k.length < 2 ) continue;
         var val;
         try { val = obj[k]; } catch ( e ) { continue; }
         if ( typeof val === "number" ) constants[k] = val;
      }
   }

   var sorted = {};
   Object.keys( constants ).sort().forEach( function( k ) { sorted[k] = constants[k]; } );
   var parameters = "";
   try { parameters = (new ctor).toSource( "JavaScript", "P" ); } catch ( e ) {}
   if ( parameters.length > 10000 ) {
      parameters = parameters.substring( 0, 10000 ) + "\n...";
   }

   return {
      status: "success",
      outputs: {
         process: name,
         constants: sorted,
         parameters: parameters
      },
      message: "Described " + name + " (" + Object.keys( sorted ).length + " constants)"
   };
}

var CONSOLE_DIAGNOSTIC_MAX_LINES = 12;

function beginConsoleCapture() {
   try {
      console.beginLog();
      return true;
   } catch ( e ) {
      return false;
   }
}

function endConsoleCapture( capturing ) {
   if ( !capturing ) {
      return "";
   }
   try {
      return String( console.endLog().toString() );
   } catch ( e ) {
      // A script that ran its own beginLog()/endLog() pair already closed the log.
      return "";
   }
}

// Processes report why they fail (missing catalog, bad filter name, too few
// stars) only in the console, so keep the warning and error lines for the caller.
function isConsoleSeparator( line ) {
   return /^\*+$/.test( line );
}

function extractConsoleDiagnostics( log ) {
   if ( !log ) {
      return "";
   }
   var lines = log.split( "\n" );
   var picked = [];
   for ( var i = 0; i < lines.length; ++i ) {
      var line = lines[i].replace( /^\[[^\]]*\]\s*/, "" ).trim();
      // Separator lines made only of asterisks carry no diagnostic text.
      if ( isConsoleSeparator( line ) ) {
         continue;
      }
      if ( line.indexOf( "**" ) === 0 && picked.indexOf( line ) < 0 ) {
         picked.push( line );
      }
   }
   if ( picked.length === 0 ) {
      for ( var j = lines.length - 1; j >= 0 && picked.length < CONSOLE_DIAGNOSTIC_MAX_LINES; --j ) {
         var tail = lines[j].replace( /^\[[^\]]*\]\s*/, "" ).trim();
         if ( tail.length > 0 && !isConsoleSeparator( tail ) ) {
            picked.unshift( tail );
         }
      }
   }
   return picked.slice( -CONSOLE_DIAGNOSTIC_MAX_LINES ).join( " / " );
}

function handleRunScript( command ) {
   var code = v8CompatCode( command.parameters.code || "" );
   var capturing = beginConsoleCapture();
   try {
      var result = eval( code );
      endConsoleCapture( capturing );
      return {
         status: "success",
         outputs: {
            consoleOutput: String( result !== undefined ? result : "OK" )
         },
         message: "Script executed"
      };
   } catch ( e ) {
      var diagnostics = extractConsoleDiagnostics( endConsoleCapture( capturing ) );
      var msg = (e && e.message !== undefined) ? e.message : String( e );
      if ( e && e.stack && String( e.stack ).indexOf( msg ) < 0 ) {
         msg += " | " + String( e.stack ).split( "\n" ).slice( 0, 3 ).join( " / " );
      }
      if ( diagnostics.length > 0 ) {
         msg += " | PixInsight console: " + diagnostics;
      }
      throw new Error( "PJSR error: " + msg );
   }
}

function dispatchCommand( command ) {
   var tool = command.tool;
   if ( tool === "list_open_images" ) return handleListOpenImages();
   if ( tool === "open_image" ) return handleOpenImage( command );
   if ( tool === "save_image" ) return handleSaveImage( command );
   if ( tool === "close_image" ) return handleCloseImage( command );
   if ( tool === "get_image_statistics" ) return handleGetImageStatistics( command );
   if ( tool === "describe_process" ) return handleDescribeProcess( command );
   if ( tool === "run_script" ) return handleRunScript( command );
   throw new Error( "Unknown bridge command: " + tool );
}

function writeBridgeState( mode ) {
   var hasSolver = false;
   try { hasSolver = (typeof ImageSolver === "function"); } catch ( e ) {}
   try {
      writeAtomicTextFile( BRIDGE_DIR + "/watcher-state.json", JSON.stringify({
         version: WATCHER_VERSION,
         mode: mode,
         engine: "v8",
         v8Version: String( Runtime.v8Version ),
         pixinsightVersion: CoreApplication.versionMajor + "." + CoreApplication.versionMinor + "." + CoreApplication.versionRelease,
         hasImageSolver: hasSolver,
         updatedAt: getTimestamp()
      }) );
   } catch ( e ) {}
}

function processNextCommand() {
   var files = listJsonFiles( COMMANDS_DIR + "/*.json" );
   if ( files.length === 0 ) return false;

   files.sort();
   var filePath = null;
   var command = null;
   for ( var fi = 0; fi < files.length; ++fi ) {
      var candidatePath = files[fi];
      var candidateCmd;
      try {
         candidateCmd = JSON.parse( readTextFile( candidatePath ) );
      } catch ( e ) {
         console.criticalln( "[MCP] Invalid JSON command: " + candidatePath + " — " + e.message );
         deleteFile( candidatePath );
         return true;
      }
      var requiredRunner = candidateCmd.runner || "default";
      if ( requiredRunner === "mosaic" && MCP_RUNNER_KIND !== "mosaic" ) {
         continue;
      }
      if ( requiredRunner === "solver" && MCP_RUNNER_KIND === "default" ) {
         continue;
      }
      filePath = candidatePath;
      command = candidateCmd;
      break;
   }
   if ( !filePath || !command ) return false;

   var cmdAge = command.timestamp ? (Date.now() - Date.parse( command.timestamp )) : 0;
   if ( cmdAge > 5 * 60 * 1000 ) {
      console.warningln( "[MCP] Skipping stale command " + command.id + " (" + command.tool + ")" );
      deleteFile( filePath );
      return true;
   }

   var startTime = Date.now();
   try {
      try {
         var execInfo = {
            id: command.id,
            tool: command.tool,
            process: command.process || null,
            startedAt: getTimestamp(),
            codeHead: (command.parameters && typeof command.parameters.code === "string")
               ? command.parameters.code.substring( 0, 800 )
               : null
         };
         writeAtomicTextFile( BRIDGE_DIR + "/executing.json", JSON.stringify( execInfo ) );
      } catch ( eX ) {}

      var resultObj;
      try {
         console.writeln( "[MCP] Running: " + command.tool + " (" + command.id + ")" );
         var out = dispatchCommand( command );
         resultObj = {
            id: command.id,
            timestamp: getTimestamp(),
            status: out.status,
            process: command.process,
            duration_ms: Date.now() - startTime,
            outputs: out.outputs || {},
            message: out.message || ""
         };
      } catch ( e ) {
         console.criticalln( "[MCP] Error in " + command.tool + ": " + e.message );
         resultObj = {
            id: command.id,
            timestamp: getTimestamp(),
            status: "error",
            process: command.process,
            duration_ms: Date.now() - startTime,
            error: {
               message: e.message || String( e ),
               type: e.name || "Error",
               stack: e.stack || ""
            }
         };
      }

      var resultPath = RESULTS_DIR + "/" + command.id + ".json";
      try {
         writeAtomicTextFile( resultPath, JSON.stringify( resultObj ) );
      } catch ( eW ) {
         console.criticalln( "[MCP] Failed to write result: " + eW.message );
      }
   } finally {
      try {
         deleteFile( BRIDGE_DIR + "/executing.json" );
      } catch ( eExecDel ) {}
      try {
         deleteFile( filePath );
      } catch ( eCmdDel ) {}
   }

   return true;
}

function runOneShot() {
   ensureDirectory( BRIDGE_DIR );
   ensureDirectory( COMMANDS_DIR );
   ensureDirectory( RESULTS_DIR );
   ensureDirectory( LOGS_DIR );
   writeBridgeState( "ondemand" );
   while ( processNextCommand() ) {
      CoreApplication.processEvents();
   }
}
