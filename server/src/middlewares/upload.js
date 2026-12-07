import multer from "multer";
import { rateLimit } from "express-rate-limit";
import { AppError } from "../utils/AppError.js";
import {
  getFilePolicy,
  validateFile,
  validateFileHeaders,
} from "../utils/fileValidation.js";

// Shared across consuming routes in this process. Hold slots until the response
// finishes so downstream storage work cannot retain unlimited upload buffers.
let activeUploads = 0;
const maxConcurrentUploads = 2;

// Mount AFTER real Auth, module access checks and trusted mutation Origin checks.
// One file field named "file"; callers explicitly allow their own text fields.
export function createSingleFileUpload(purpose, { allowedFields = [] } = {}) {
  const policy = getFilePolicy(purpose);
  if (
    !Array.isArray(allowedFields) ||
    allowedFields.length > 8 ||
    new Set(allowedFields).size !== allowedFields.length ||
    allowedFields.some(
      (field) =>
        typeof field !== "string" || !/^[a-zA-Z][a-zA-Z0-9]{0,49}$/.test(field),
    )
  ) {
    throw new AppError("Invalid upload field configuration", 500);
  }
  const receive = multer({
    storage: multer.memoryStorage(),
    limits: {
      // Busboy signals its limit at equality; +1 allows the exact agreed maximum.
      fileSize: policy.maxBytes + 1,
      files: 1,
      fields: allowedFields.length,
      fieldSize: 1024,
      fieldNameSize: 50,
      parts: allowedFields.length + 2,
    },
    fileFilter(req, file, callback) {
      try {
        validateFileHeaders({
          purpose,
          originalName: file.originalname,
          mimeType: file.mimetype,
        });
        callback(null, true);
      } catch (error) {
        callback(error);
      }
    },
  }).single("file");
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res, next) =>
      next(new AppError("Too many upload attempts. Try again later.", 429)),
  });

  return [
    limiter,
    (req, res, next) => {
      if (!req.is("multipart/form-data"))
        return next(
          new AppError("Use multipart/form-data for file uploads", 400),
        );
      if (activeUploads >= maxConcurrentUploads)
        return next(
          new AppError("File uploads are busy. Try again shortly.", 503),
        );
      activeUploads++;
      const abort = new AbortController();
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        activeUploads--;
        clearTimeout(timer);
        abort.abort();
        delete req.file;
        delete req.uploadedFile;
        req.removeListener("aborted", release);
        res.removeListener("finish", release);
        res.removeListener("close", release);
      };
      const fail = (error) => {
        release();
        if (!res.destroyed) next(error);
      };
      const timer = setTimeout(() => {
        // End slow uploads rather than retaining their multipart buffers forever.
        release();
        req.destroy();
      }, 30000);
      timer.unref();
      req.once("aborted", release);
      res.once("finish", release);
      res.once("close", release);
      receive(req, res, async (error) => {
        if (released) {
          delete req.file;
          return;
        }
        if (error) {
          if (error instanceof AppError) return fail(error);
          if (error instanceof multer.MulterError) {
            return fail(
              new AppError(
                error.code === "LIMIT_FILE_SIZE"
                  ? "File is too large"
                  : "Invalid upload fields or file count",
                error.code === "LIMIT_FILE_SIZE" ? 413 : 400,
              ),
            );
          }
          return fail(new AppError("Invalid multipart upload", 400));
        }
        try {
          if (
            Object.entries(req.body ?? {}).some(
              ([key, value]) =>
                !allowedFields.includes(key) || typeof value !== "string",
            )
          ) {
            throw new AppError("Unexpected or repeated upload field", 400);
          }
          if (!req.file) throw new AppError("A file is required", 400);
          const uploadedFile = await validateFile(
            {
              buffer: req.file.buffer,
              purpose,
              originalName: req.file.originalname,
              mimeType: req.file.mimetype,
            },
            { signal: abort.signal },
          );
          if (!released) {
            req.uploadedFile = uploadedFile;
            next();
          }
        } catch (failure) {
          if (!released) fail(failure);
        }
      });
    },
  ];
}
