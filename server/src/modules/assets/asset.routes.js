import { Router } from "express";
import { requireAdmin } from "../../middlewares/authenticate.js";
import { getCategories, addCategory, editCategory } from "./asset.controller.js";

export const assetRouter = Router();

// app.js authenticates once before this router; services enforce stored account rules.
// GET /api/assets/categories: active Employee/Admin lists permitted categories.
assetRouter.get("/categories", getCategories);

// POST /api/assets/categories: Admin creates an active category.
assetRouter.post("/categories", requireAdmin, addCategory);

// PATCH /api/assets/categories/:id: Admin renames, deactivates or reactivates a category.
assetRouter.patch("/categories/:id", requireAdmin, editCategory);
