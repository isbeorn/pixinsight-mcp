import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';

const READ_ONLY_IDEMPOTENT = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const satisfies Omit<ToolAnnotations, 'title'>;

const READ_ONLY_NON_IDEMPOTENT = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const satisfies Omit<ToolAnnotations, 'title'>;

const READ_ONLY_OPEN_WORLD = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const satisfies Omit<ToolAnnotations, 'title'>;

const OPEN_WORLD_MUTATING = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const satisfies Omit<ToolAnnotations, 'title'>;

const DESTRUCTIVE_LOCAL = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const satisfies Omit<ToolAnnotations, 'title'>;

const LOCAL_MUTATING = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const satisfies Omit<ToolAnnotations, 'title'>;

/**
 * Explicit MCP ToolAnnotations metadata for every tool registered by this server.
 */
export const TOOL_ANNOTATIONS: Record<string, ToolAnnotations> = {
  // Read-only and idempotent
  ping_pixinsight: {
    title: 'Ping PixInsight',
    ...READ_ONLY_IDEMPOTENT,
  },
  get_capabilities: {
    title: 'Get Capabilities',
    ...READ_ONLY_IDEMPOTENT,
  },
  describe_process: {
    title: 'Describe Process',
    ...READ_ONLY_IDEMPOTENT,
  },
  list_open_images: {
    title: 'List Open Images',
    ...READ_ONLY_IDEMPOTENT,
  },
  get_image_statistics: {
    title: 'Get Image Statistics',
    ...READ_ONLY_IDEMPOTENT,
  },
  check_bayer_pattern: {
    title: 'Check Bayer Pattern',
    ...READ_ONLY_IDEMPOTENT,
  },
  inspect_fits_headers: {
    title: 'Inspect FITS Headers',
    ...READ_ONLY_IDEMPOTENT,
  },
  scan_raw_dataset: {
    title: 'Scan Raw Dataset',
    ...READ_ONLY_IDEMPOTENT,
  },
  measure_subframes: {
    title: 'Measure Subframes',
    ...READ_ONLY_IDEMPOTENT,
  },
  scan_mosaic_dataset: {
    title: 'Scan Mosaic Dataset',
    ...READ_ONLY_IDEMPOTENT,
  },
  get_batch_status: {
    title: 'Get Batch Status',
    ...READ_ONLY_IDEMPOTENT,
  },
  get_session_log: {
    title: 'Get Session Log',
    ...READ_ONLY_IDEMPOTENT,
  },
  plan_batch_pipeline: {
    title: 'Plan Batch Pipeline',
    ...READ_ONLY_IDEMPOTENT,
  },

  // Read-only non-idempotent
  export_preview: {
    title: 'Export Preview',
    ...READ_ONLY_NON_IDEMPOTENT,
  },

  // Read-only open-world
  analyze_mosaic_composition: {
    title: 'Analyze Mosaic Composition',
    ...READ_ONLY_OPEN_WORLD,
  },

  // Open-world mutating
  plate_solve: {
    title: 'Plate Solve',
    ...OPEN_WORLD_MUTATING,
  },
  flux_calibrate: {
    title: 'Flux Calibrate',
    ...OPEN_WORLD_MUTATING,
  },
  color_calibrate: {
    title: 'Color Calibrate',
    ...OPEN_WORLD_MUTATING,
  },

  // Destructive local mutating
  close_image: {
    title: 'Close Image',
    ...DESTRUCTIVE_LOCAL,
  },
  purge_undo: {
    title: 'Purge Undo History',
    ...DESTRUCTIVE_LOCAL,
  },
  restore_clone: {
    title: 'Restore Clone',
    ...DESTRUCTIVE_LOCAL,
  },
  save_image: {
    title: 'Save Image',
    ...DESTRUCTIVE_LOCAL,
  },
  run_script: {
    title: 'Run PJSR Script',
    ...DESTRUCTIVE_LOCAL,
  },
  run_pixelmath: {
    title: 'Run PixelMath',
    ...DESTRUCTIVE_LOCAL,
  },

  // Non-destructive local mutating
  start_log_run: {
    title: 'Start Log Run',
    ...LOCAL_MUTATING,
  },
  open_image: {
    title: 'Open Image',
    ...LOCAL_MUTATING,
  },
  clone_image: {
    title: 'Clone Image',
    ...LOCAL_MUTATING,
  },
  create_mask: {
    title: 'Create Mask',
    ...LOCAL_MUTATING,
  },
  set_mask: {
    title: 'Set Mask',
    ...LOCAL_MUTATING,
  },
  extract_stars: {
    title: 'Extract Stars',
    ...LOCAL_MUTATING,
  },
  blend_stars: {
    title: 'Blend Stars',
    ...LOCAL_MUTATING,
  },
  clean_star_color: {
    title: 'Clean Star Color',
    ...LOCAL_MUTATING,
  },
  integrate_calibration_master: {
    title: 'Integrate Calibration Master',
    ...LOCAL_MUTATING,
  },
  calibrate_frames: {
    title: 'Calibrate Frames',
    ...LOCAL_MUTATING,
  },
  cosmetic_correction: {
    title: 'Cosmetic Correction',
    ...LOCAL_MUTATING,
  },
  debayer_frames: {
    title: 'Debayer Frames',
    ...LOCAL_MUTATING,
  },
  local_normalize: {
    title: 'Local Normalize',
    ...LOCAL_MUTATING,
  },
  align_and_integrate: {
    title: 'Align and Integrate',
    ...LOCAL_MUTATING,
  },
  align_masters: {
    title: 'Align Masters',
    ...LOCAL_MUTATING,
  },
  drizzle_integrate: {
    title: 'Drizzle Integrate',
    ...LOCAL_MUTATING,
  },
  stitch_mosaic: {
    title: 'Stitch Mosaic',
    ...LOCAL_MUTATING,
  },
  remove_gradient: {
    title: 'Remove Gradient',
    ...LOCAL_MUTATING,
  },
  run_bxt: {
    title: 'Run BlurXTerminator',
    ...LOCAL_MUTATING,
  },
  run_nxt: {
    title: 'Run NoiseXTerminator',
    ...LOCAL_MUTATING,
  },
  resample_image: {
    title: 'Resample Image',
    ...LOCAL_MUTATING,
  },
  crop_image: {
    title: 'Crop Image',
    ...LOCAL_MUTATING,
  },
  linear_fit: {
    title: 'Linear Fit',
    ...LOCAL_MUTATING,
  },
  color_saturation: {
    title: 'Color Saturation',
    ...LOCAL_MUTATING,
  },
  stretch_image: {
    title: 'Stretch Image',
    ...LOCAL_MUTATING,
  },
  apply_curves: {
    title: 'Apply Curves',
    ...LOCAL_MUTATING,
  },
  remove_green_cast: {
    title: 'Remove Green Cast',
    ...LOCAL_MUTATING,
  },
  combine_channels: {
    title: 'Combine Channels',
    ...LOCAL_MUTATING,
  },
  enhance_detail: {
    title: 'Enhance Detail',
    ...LOCAL_MUTATING,
  },
  run_batch_pipeline: {
    title: 'Run Batch Pipeline',
    ...LOCAL_MUTATING,
  },
};

export function getToolAnnotations(toolName: string): ToolAnnotations {
  if (Object.prototype.hasOwnProperty.call(TOOL_ANNOTATIONS, toolName)) {
    return { ...TOOL_ANNOTATIONS[toolName] };
  }

  return {
    title: toolName,
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  };
}

function isZodTypeLike(value: unknown): boolean {
  if (value === null || typeof value !== 'object') {
    return false;
  }

  const record = value as Record<string, unknown>;

  return typeof record.parse === 'function' && typeof record.safeParse === 'function';
}

function isZodSchemaInstance(value: Record<string, unknown>): boolean {
  return '_def' in value || '_zod' in value || isZodTypeLike(value);
}

// Mirrors McpServer's internal isZodRawShapeCompat check so empty `{}` schemas are not treated as annotations.
function isZodRawShapeCompat(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const record = value as Record<string, unknown>;

  if (isZodSchemaInstance(record)) {
    return false;
  }

  const values = Object.values(record);

  if (values.length === 0) {
    return true;
  }

  return values.some(isZodTypeLike);
}

function isToolAnnotationsObject(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  if (isZodRawShapeCompat(value)) {
    return false;
  }

  const record = value as Record<string, unknown>;

  if (isZodSchemaInstance(record)) {
    return false;
  }

  return !Object.values(record).some((entry) => typeof entry === 'object' && entry !== null);
}

function hasExplicitAnnotations(beforeCallback: unknown[]): boolean {
  const afterDescription =
    typeof beforeCallback[0] === 'string' ? beforeCallback.slice(1) : beforeCallback;

  if (afterDescription.length === 0) {
    return false;
  }

  if (afterDescription.length >= 2) {
    return isToolAnnotationsObject(afterDescription[1]);
  }

  return isToolAnnotationsObject(afterDescription[0]);
}

export function attachToolAnnotations(server: McpServer): void {
  const originalTool = server.tool.bind(server);

  const wrappedTool = (name: string, ...rest: unknown[]): ReturnType<McpServer['tool']> => {
    if (rest.length > 0 && typeof rest[rest.length - 1] === 'function') {
      const beforeCallback = rest.slice(0, -1);

      if (!hasExplicitAnnotations(beforeCallback)) {
        const callback = rest[rest.length - 1];
        const annotatedArgs = [name, ...beforeCallback, getToolAnnotations(name), callback];

        return Reflect.apply(originalTool, server, annotatedArgs) as ReturnType<McpServer['tool']>;
      }
    }

    return Reflect.apply(originalTool, server, [name, ...rest]) as ReturnType<McpServer['tool']>;
  };

  server.tool = wrappedTool as McpServer['tool'];
}
