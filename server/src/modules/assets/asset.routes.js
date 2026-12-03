import { Router } from "express";
import { requireAdmin } from "../../middlewares/authenticate.js";
import { getCategories, addCategory, editCategory, addAsset, getAssets, editAsset } from "./asset.controller.js";

export const assetRouter = Router();

// app.js authenticates once before this router; services enforce stored account rules.
// GET /api/assets/categories: active Employee/Admin lists permitted categories.
assetRouter.get("/categories", getCategories);

// POST /api/assets/categories: Admin creates an active category.
assetRouter.post("/categories", requireAdmin, addCategory);

// PATCH /api/assets/categories/:id: Admin renames, deactivates or reactivates a category.
assetRouter.patch("/categories/:id", requireAdmin, editCategory);

// POST /api/assets: Admin records one physical item with a server-generated tag.
assetRouter.post("/", requireAdmin, addAsset);

// GET /api/assets: Admin searches and lists inventory, including inactive category labels.
assetRouter.get("/", requireAdmin, getAssets);

// PATCH /api/assets/:id: Admin corrects metadata; tags and assignments cannot be changed.
assetRouter.patch("/:id", requireAdmin, editAsset);
