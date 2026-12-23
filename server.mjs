
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_DIR = dirname(fileURLToPath(import.meta.url));
const PYTHON_CLI = join(PROJECT_DIR, "comfy_cli.py");
const COMFY_URL = "http://127.0.0.1:8188";
const MAX_EDIT_IMAGE_BYTES = 25 * 1024 * 1024;

function resolvePythonBinary() {
  if (process.env.COMFY_PYTHON) {
    return process.env.COMFY_PYTHON;
  }

  return process.platform === "win32" ? "py" : "python3";
}

const server = new McpServer({
  name: "comfyui-local",
  version: "1.0.0",
});

function toolError(problem, nextStep) {
  return {
    isError: true,
    content: [{ type: "text", text: `${problem} ${nextStep}` }],
  };
}

function parseJsonOutput(text) {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function isUnreachableComfy(text) {
  const value = String(text || "");
  return (
    value.includes("10061") ||
    /connection refused/i.test(value) ||
    /failed to establish/i.test(value) ||
    /econnrefused/i.test(value) ||
    /conectar ao comfyui/i.test(value) ||
    /could not reach comfyui/i.test(value)
  );
}

function resultErrorText(result) {
  const parts = [];
  if (typeof result?.error === "string" && result.error) {
    parts.push(result.error);
  }

  for (const item of result?.results ?? []) {
    if (typeof item?.error === "string" && item.error) {
      parts.push(item.error);
    }
  }

  return parts.join(" ");
}

function queuedPromptIds(result) {
  return (result?.results ?? [])
    .filter((item) => item?.success && item?.prompt_id)
    .map((item) => item.prompt_id);
}

function toolErrorFromUnknown(error) {
  const message = error instanceof Error ? error.message : String(error);

  if (isUnreachableComfy(message)) {
    return toolError(
      `Could not reach ComfyUI at ${COMFY_URL}.`,
      "Ask the user to start ComfyUI and try again.",
    );
  }

  if (/python binary '.+' was not found/i.test(message)) {
    return toolError(
      message.endsWith(".") ? message : `${message}.`,
      "Set COMFY_PYTHON to the Python executable, or install Python 3.10+ and put that binary on PATH, then try again.",
    );
  }

  if (/invalid or truncated JSON/i.test(message)) {
    return toolError(
      message.endsWith(".") ? message : `${message}.`,
      "Check that comfy_cli.py runs with --json, then try again.",
    );
  }

  return toolError(
    message.endsWith(".") ? message : `${message}.`,
    "Fix the reported problem and try again.",
  );
}

function queueFailure(result) {
  const errorText = resultErrorText(result);
  const queuedIds = queuedPromptIds(result);
  const queuedNote = queuedIds.length
    ? ` Already queued prompt_ids: ${queuedIds.join(", ")}.`
    : "";

  if (isUnreachableComfy(errorText)) {
    return toolError(
      `Could not reach ComfyUI at ${COMFY_URL}.${queuedNote}`,
      queuedIds.length
        ? "Ask the user to start ComfyUI, then call get_result for those prompt_ids."
        : "Ask the user to start ComfyUI and try again.",
    );
  }

  const reason = errorText || "ComfyUI rejected the request.";
  return toolError(
    `Failed to queue the image job(s). ${reason}${queuedNote}`,
    "Fix the reported problem and try again.",
  );
}

function wslPathToWindows(imagePath) {
  const normalized = imagePath.replaceAll("\\", "/");
  const match = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(normalized);
  if (!match) {
    return null;
  }

  const rest = match[2] ? match[2].replaceAll("/", "\\") : "";
  return `${match[1].toUpperCase()}:\\${rest}`;
}

function resolveProjectPath(imagePath) {
  return isAbsolute(imagePath)
    ? resolve(imagePath)
    : resolve(PROJECT_DIR, imagePath);
}

async function inspectEditImagePath(imagePath) {
  const wslWindowsPath =
    process.platform === "win32" ? wslPathToWindows(imagePath) : null;
  const candidates = [];

  // Convert WSL paths before resolve(); on Windows, resolve("/mnt/c/...")
  // would otherwise become "<drive>:\\mnt\\c\\...".
  if (wslWindowsPath) {
    candidates.push(resolve(wslWindowsPath));
  }
  candidates.push(resolveProjectPath(imagePath));

  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (!info.isFile()) {
        return {
          error: toolError(
            `image_path is not a file: ${candidate}.`,
            "Pass a PNG or JPEG file path.",
          ),
        };
      }

      if (info.size > MAX_EDIT_IMAGE_BYTES) {
        const sizeMb = (info.size / (1024 * 1024)).toFixed(1);
        return {
          error: toolError(
            `image_path is too large (${sizeMb} MB): ${candidate}.`,
            "Use a PNG or JPEG of at most 25 MB.",
          ),
        };
      }

      return { path: candidate };
    } catch (error) {
      if (error && error.code === "ENOENT") {
        continue;
      }

      if (error && (error.code === "EACCES" || error.code === "EPERM")) {
        return {
          error: toolError(
            `Cannot read image_path: ${candidate}.`,
            "Check file permissions and try again.",
          ),
        };
      }

      throw error;
    }
  }

  if (wslWindowsPath) {
    return {
      error: toolError(
        `Image not found: ${imagePath}.`,
        `This server is running on Windows, so retry with the Windows path ${wslWindowsPath}.`,
      ),
    };
  }

  const missingPath = resolveProjectPath(imagePath);
  const windowsHint = process.platform === "win32"
    ? " Pass an absolute Windows path to an existing PNG or JPEG, for example C:\\photos\\input.png."
    : " Pass an absolute path to an existing PNG or JPEG.";

  return {
    error: toolError(
      `Image not found: ${missingPath}.`,
      windowsHint.trim(),
    ),
  };
}

function runCli(args) {
  return new Promise((resolve, reject) => {
    const pythonBin = resolvePythonBinary();
    const child = spawn(pythonBin, [PYTHON_CLI, ...args, "--json"], {
      cwd: PROJECT_DIR,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONUTF8: "1" },
    });

    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (data) => {
      stdout += data;
    });

    child.stderr.on("data", (data) => {
      stderr += data;
    });

    child.on("error", (error) => {
      if (error && error.code === "ENOENT") {
        reject(new Error(`Python binary '${pythonBin}' was not found.`));
        return;
      }
      reject(error);
    });

    child.on("close", (code) => {
      const parsed = parseJsonOutput(stdout);

      if (code !== 0) {
        const message =
          resultErrorText(parsed) ||
          stderr.trim() ||
          `CLI exited with code ${code}`;
        reject(new Error(message));
        return;
      }

      if (!parsed) {
        const snippet = stdout.trim().slice(0, 200) || stderr.trim() || "(empty output)";
        reject(new Error(`CLI returned invalid or truncated JSON: ${snippet}`));
        return;
      }

      resolve(parsed);
    });
  });
}

const aspectRatios = {
  "1:1": "1:1 (Square)",
  "16:9": "16:9 (Widescreen)",
  "9:16": "9:16 (Portrait)",
};

// Stays under the 60s default MCP client request timeout.
const MAX_WAIT_SECONDS = 50;

const QUEUED_NOTE =
  "Jobs are queued, not finished. Call get_result with these prompt_ids " +
  "to receive the image paths.";

async function queueJobs(args) {
  try {
    const result = await runCli([...args, "--no-wait"]);

    if (!result.success) {
      return queueFailure(result);
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ...result,
              prompt_ids: result.results.map((item) => item.prompt_id),
              note: QUEUED_NOTE,
            },
            null,
            2,
          ),
        },
      ],
    };
  } catch (error) {
    return toolErrorFromUnknown(error);
  }
}

server.registerTool(
  "generate_image",
  {
    title: "Generate Image",
    description:
      "Generate one or more images locally using ComfyUI and Qwen Image 2.1. " +
      "Queues the job(s) and returns immediately with prompt_ids and seeds; " +
      "then call get_result with the prompt_ids to wait for and receive the image paths. " +
      "The seed is a decimal string; " +
      "pass that exact string back to reproduce the same generation. " +
      "A seed does not edit an existing picture; use edit_image for that. " +
      "Prefer width+height for exact sizes (icons ~256-512, UI ~1024, cinematic up to 2048). " +
      "Values are rounded to multiples of 8. " +
      "If width/height are omitted, aspect_ratio + megapixels are used instead.",
    inputSchema: {
      prompt: z.string().min(1).describe("Detailed image description"),
      count: z.number().int().min(1).max(4).default(1)
        .describe("Number of images to generate, from 1 to 4"),
      aspect_ratio: z.enum(["1:1", "16:9", "9:16"]).default("1:1")
        .describe("Image aspect ratio (used when width/height are omitted)"),
      megapixels: z.number().min(0.05).max(4).default(1)
        .describe(
          "Approximate image resolution in megapixels " +
          "(used when width/height are omitted; min 0.05, max 4)"
        ),
      width: z.number().int().min(64).max(2048).optional()
        .describe(
          "Exact width in pixels (64-2048). Requires height. " +
          "When set with height, bypasses aspect_ratio/megapixels."
        ),
      height: z.number().int().min(64).max(2048).optional()
        .describe(
          "Exact height in pixels (64-2048). Requires width. " +
          "When set with width, bypasses aspect_ratio/megapixels."
        ),
      seed: z.string().regex(/^\d+$/).optional()
        .describe(
          "Seed as a decimal string. Reuse the exact seed from a previous result " +
          "to reproduce that generation. When count is greater than 1, later images use seed+1, seed+2, and so on."
        ),
    },
  },
  async ({ prompt, count, aspect_ratio, megapixels, width, height, seed }) => {
    const hasWidth = width !== undefined && width !== null;
    const hasHeight = height !== undefined && height !== null;

    if (hasWidth !== hasHeight) {
      return toolError(
        "width and height must be provided together.",
        "Provide both width and height, or omit both and use aspect_ratio plus megapixels.",
      );
    }

    const args = [
      "--prompt", prompt,
      "--count", String(count),
    ];

    if (hasWidth && hasHeight) {
      args.push("--width", String(width), "--height", String(height));
    } else {
      args.push(
        "--aspect-ratio", aspectRatios[aspect_ratio],
        "--megapixels", String(megapixels),
      );
    }

    if (seed) {
      args.push("--seed", seed);
    }

    try {
      return await queueJobs(args);
    } catch (error) {
      return toolErrorFromUnknown(error);
    }
  }
);

server.registerTool(
  "edit_image",
  {
    title: "Edit Image",
    description:
      "Edit an existing local image with Qwen Image 2.1. " +
      "Pass the file path and an instruction such as 'remove the Chinese text and keep the rest unchanged'. " +
      "The source image is used as a reference, so the result stays close to the original. " +
      "Reusing a generation seed does not edit a picture; use this tool instead. " +
      "Queues the job(s) and returns immediately with prompt_ids and seeds; " +
      "then call get_result with the prompt_ids to wait for and receive the image paths. " +
      "The returned seed is a decimal string; pass it back exactly to reproduce the same edit.",
    inputSchema: {
      image_path: z.string().min(1)
        .describe(
          "Absolute or project path to the PNG or JPEG to edit (max 25 MB). " +
          "On Windows use a Windows path such as C:\\photos\\input.png. " +
          "WSL paths like /mnt/c/photos/input.png are converted automatically.",
        ),
      prompt: z.string().min(1)
        .describe("Edit instruction describing what to change and what to keep"),
      count: z.number().int().min(1).max(4).default(1)
        .describe("Number of edit variations to generate, from 1 to 4"),
      seed: z.string().regex(/^\d+$/).optional()
        .describe(
          "Seed as a decimal string. Reuse the exact seed from a previous edit to reproduce it."
        ),
      negative_prompt: z.string().optional()
        .describe("Optional things to avoid, such as text, letters, or watermarks"),
    },
  },
  async ({ image_path, prompt, count, seed, negative_prompt }) => {
    let resolvedImage;
    try {
      const checked = await inspectEditImagePath(image_path);
      if (checked.error) {
        return checked.error;
      }
      resolvedImage = checked.path;
    } catch (error) {
      return toolErrorFromUnknown(error);
    }

    const args = [
      "--prompt", prompt,
      "--image", resolvedImage,
      "--count", String(count),
    ];

    if (seed) {
      args.push("--seed", seed);
    }

    if (negative_prompt) {
      args.push("--negative", negative_prompt);
    }

    try {
      return await queueJobs(args);
    } catch (error) {
      return toolErrorFromUnknown(error);
    }
  }
);

server.registerTool(
  "get_result",
  {
    title: "Get Image Result",
    description:
      "Wait for images queued by generate_image or edit_image and return their file paths. " +
      `Waits up to wait_seconds (max ${MAX_WAIT_SECONDS}). ` +
      "Each result has a status: completed (images ready), running, queued, error, or not_found. " +
      "If done is false, some jobs are still generating: call get_result again with the same prompt_ids " +
      "and keep calling until done is true. Slow machines can need several calls.",
    inputSchema: {
      prompt_ids: z.array(z.string().uuid()).min(1).max(16)
        .describe("UUID prompt_ids returned by generate_image or edit_image"),
      wait_seconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(45)
        .describe(`Max seconds to wait before reporting pending jobs (0-${MAX_WAIT_SECONDS})`),
    },
  },
  async ({ prompt_ids, wait_seconds }) => {
    try {
      const result = await runCli([
        "--result", ...prompt_ids,
        "--wait-seconds", String(wait_seconds),
      ]);

      if (!result.done) {
        result.note =
          "Some jobs are still generating. Call get_result again with the same prompt_ids.";
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
        isError: !result.success,
      };
    } catch (error) {
      return toolErrorFromUnknown(error);
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
