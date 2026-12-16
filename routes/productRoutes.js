import express from "express";
import productController, { getSitemapProducts } from "../controllers/productController.js";
import upLoadImage from "../middlewares/uploadImage.js";
import upLoadVideo from "../middlewares/uploadVideo.js";
import { adminProtect } from "../middlewares/adminMiddleware.js";
import validate from "../middlewares/validate.js";
import { addProductSchema } from "../validations/schemas.js";

const { addProduct, getAllProducts, getProductById, getProductBySku, getProductBySlug, getAdminMediaLibrary, deleteProduct, deleteMultipleProducts, updateProduct, updateGalleryImageInfo, uploadProductVideo, quickUpdateProduct, getFilters, getRecommendations, getProductCardsByIds } = productController;

const router = express.Router();

// Public routes
router.get("/allproducts", getAllProducts);
router.get("/sitemap-keys", getSitemapProducts);
router.get("/filters", getFilters);
router.get("/by-sku/:sku", getProductBySku);
router.get("/by-slug/:slug", getProductBySlug);
router.get("/recommendations/:productId", getRecommendations);
router.post("/cards-by-ids", getProductCardsByIds);
router.get("/:id", getProductById);

// Protected Admin routes (require whitelisted Admin token)
router.get("/admin/media-library", adminProtect, getAdminMediaLibrary);

router.post("/add-product", adminProtect, upLoadImage.fields([
    { name: "mainImage", maxCount: 1 },
    { name: "galleryImages", maxCount: 10 },
    { name: "videoFile", maxCount: 1 },
]), validate(addProductSchema), addProduct);

router.put("/update/:id", adminProtect, upLoadImage.fields([
    { name: "mainImage", maxCount: 1 },
    { name: "galleryImages", maxCount: 10 },
    { name: "videoFile", maxCount: 1 },
]), updateProduct);

router.patch("/quick-update/:id", adminProtect, quickUpdateProduct);

router.put("/upload-video/:id", adminProtect, upLoadVideo.single("videoFile"), uploadProductVideo);

router.delete("/bulk-delete", adminProtect, deleteMultipleProducts);
router.delete("/:id", adminProtect, deleteProduct);
router.put("/:id/gallery-image-info", adminProtect, updateGalleryImageInfo);

export default router;
