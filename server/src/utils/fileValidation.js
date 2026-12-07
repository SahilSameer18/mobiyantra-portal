import { extname } from "node:path";
import { Worker } from "node:worker_threads";
import { AppError } from "./AppError.js";

const policies = {
  profilePhoto: {
    maxBytes: 2 * 1024 * 1024,
    types: { "image/jpeg": [".jpg", ".jpeg"], "image/png": [".png"] },
  },
  payslip: {
    maxBytes: 5 * 1024 * 1024,
    types: { "application/pdf": [".pdf"] },
  },
  leaveAttachment: {
    maxBytes: 5 * 1024 * 1024,
    types: { "application/pdf": [".pdf"], "image/jpeg": [".jpg", ".jpeg"], "image/png": [".png"] },
  },
  assetRequestPhoto: {
    maxBytes: 2 * 1024 * 1024,
    types: { "image/jpeg": [".jpg", ".jpeg"], "image/png": [".png"] },
  },
};

export function getFilePolicy(purpose) {
  if (typeof purpose !== "string" || !Object.hasOwn(policies, purpose))
    throw new AppError("Unsupported file upload purpose", 500);
  return policies[purpose];
}

// Early boundary check only; the received bytes must still pass validateFile.
export function validateFileHeaders({ purpose, originalName, mimeType }) {
  const policy = getFilePolicy(purpose);
  if (
    typeof originalName !== "string" ||
    !originalName ||
    originalName.length > 255 ||
    /[\x00-\x1f\x7f]/.test(originalName) ||
    !Object.hasOwn(policy.types, mimeType) ||
    !policy.types[mimeType].includes(extname(originalName).toLowerCase())
  ) {
    throw new AppError("File name or type is not allowed", 400);
  }
}

function detectMime(buffer) {
  if (
    buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255)
    return "image/jpeg";
  if (
    /^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(
      buffer.subarray(0, 10).toString("ascii"),
    )
  )
    return "application/pdf";
  return null;
}

// Parsing is isolated: malformed/compressed input cannot monopolize the API's
// event loop. Worker heap/time and image pixel budgets are technical guardrails.
function checkContent(buffer, mimeType, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted)
      return reject(new AppError("File validation was cancelled", 400));
    const worker = new Worker(
      new URL("./fileValidation.worker.js", import.meta.url),
      {
        workerData: { buffer, mimeType },
        stdout: true,
        stderr: true,
        resourceLimits: {
          maxOldGenerationSizeMb: 64,
          maxYoungGenerationSizeMb: 16,
          stackSizeMb: 4,
        },
      },
    );
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      // Release the parser before allowing another validation to take its slot.
      worker.terminate().finally(() => (error ? reject(error) : resolve()));
    };
    const abort = () =>
      finish(new AppError("File validation was cancelled", 400));
    const timer = setTimeout(
      () =>
        finish(new AppError("File exceeds validation processing limits", 400)),
      10000,
    );
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", (result) =>
      finish(
        result === true
          ? null
          : new AppError("File is invalid or cannot be read", 400),
      ),
    );
    worker.once("error", (error) =>
      finish(
        new AppError(
          error.code === "ERR_WORKER_OUT_OF_MEMORY"
            ? "File exceeds validation processing limits"
            : "File validation failed",
          error.code === "ERR_WORKER_OUT_OF_MEMORY" ? 400 : 500,
        ),
      ),
    );
    worker.once("exit", () =>
      finish(new AppError("File validation failed", 500)),
    );
  });
}

export async function validateFile(
  { buffer, purpose, originalName, mimeType },
  { signal } = {},
) {
  const policy = getFilePolicy(purpose);
  if (!Buffer.isBuffer(buffer) || !buffer.length)
    throw new AppError("A nonempty file is required", 400);
  if (buffer.length > policy.maxBytes)
    throw new AppError("File is too large", 413);
  const detected = detectMime(buffer);
  if (!detected || !Object.hasOwn(policy.types, detected))
    throw new AppError("File content type is not allowed", 400);
  if (mimeType !== undefined && mimeType !== detected)
    throw new AppError("File content does not match its declared type", 400);
  if (originalName !== undefined)
    validateFileHeaders({ purpose, originalName, mimeType: detected });
  await checkContent(buffer, detected, signal);
  return { buffer, mimeType: detected, sizeBytes: buffer.length };
}
