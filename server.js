import { startContactDelivery } from "./services/contactDelivery.js";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, ".env") });
import express from "express";
import connectDB from "./config/db.js";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import compression from "compression";
import indexRoutes from "./routes/index.js";
import categoryBannerRoutes from "./routes/categoryBannerRoutes.js";
import { startReservationSweeper } from "./services/reservationSweeper.js";
import { globalLimiter } from "./middlewares/rateLimiter.js";
import AppError from "./utils/AppError.js";
import { verifyDatabaseReadiness, getReadinessStatus } from "./config/indexReadiness.js";
import { verifyEmailConfig } from "./services/emailService.js";
import { csrfGuard } from "./middlewares/csrfGuard.js";
import { storeMiddleware } from "./middlewares/storeMiddleware.js";
import { getAllAllowedOrigins } from "./config/stores.js";


const app = express();

const isProduction = process.env.NODE_ENV === "production";

// Trust reverse proxy (Nginx) for accurate IP resolution in rate-limiting
app.set("trust proxy", 1);

// Security headers (X-Content-Type-Options, HSTS, frame guarding, etc.)
app.use(helmet());

app.use(compression());

const allowedOrigins = new Set(getAllAllowedOrigins());

// CORS Configuration
app.use(
    cors({
        origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)),

        credentials: true,
        exposedHeaders: ["X-Store-Id"],

        methods: [
            "GET",
            "POST",
            "PUT",
            "PATCH",
            "DELETE",
            "OPTIONS",
        ],

        allowedHeaders: [
            "Content-Type",
            "Authorization",
            "X-Requested-With",
            "X-Store-Id",
            "X-Customer-Id",
        ],
    })
);

// Keep the exact unparsed bytes on req.rawBody — required by the Razorpay
// webhook to verify its signature against the true payload.
app.post("/api/order/webhook", express.json({
    limit: "50mb",
    verify: (req, _res, buf) => { req.rawBody = buf; },
}));
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));
app.use(cookieParser());

// Synchronous console writes can stall the event loop during bursts.
if (process.env.LOG_HTTP_REQUESTS === "true") {
    app.use((req, res, next) => {
        console.log(`${req.method} ${req.path}`);
        next();
    });
}

// Apply global rate limiter
app.use("/api", globalLimiter);

// CSRF guard: require the custom X-Requested-With header on state-changing
// requests (cookie auth is SameSite=None). Razorpay webhook is exempted inside.
app.use("/api", csrfGuard);

// Serve uploads folder
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

// Health Check & Root Route
app.get("/", (req, res) => {
    res.json({
        success: true,
        message: "Handloomer Backend API is live & running!",
        timestamp: new Date().toISOString(),
    });
});

// Liveness probe (process is alive)
app.get("/health", (req, res) => {
    res.json({ status: "healthy", uptime: process.uptime() });
});

// Readiness probe (critical database uniqueness & collections verified)
app.get("/health/readiness", (req, res) => {
    const readiness = getReadinessStatus();
    if (!readiness.isReady) {
        return res.status(503).json({
            status: "not_ready",
            checkedAt: readiness.checkedAt,
            errors: readiness.errors,
            warnings: readiness.warnings,
        });
    }
    res.status(200).json({
        status: "ready",
        checkedAt: readiness.checkedAt,
        warnings: readiness.warnings,
    });
});

// Database readiness guard: gate business endpoints with 503 if critical uniqueness checks failed
app.use("/api", (req, res, next) => {
    const readiness = getReadinessStatus();
    if (!readiness.isReady) {
        return res.status(503).json({
            success: false,
            code: "DATABASE_NOT_READY",
            message: "The store database is currently preparing critical indexes or undergoing migration. Business operations are temporarily gated.",
            errors: !isProduction ? readiness.errors : undefined,
        });
    }
    next();
});

app.use("/api", storeMiddleware);
app.get("/api/store-config", (req, res) => {
    const { id, name, frontendUrl, orderPrefix, invoicePrefix } = req.store;
    res.json({ id, name, frontendUrl, orderPrefix, invoicePrefix });
});

// Routes
app.use("/api", indexRoutes);
app.use("/api/category-banner", categoryBannerRoutes);

// Global Error Handler
app.use((err, req, res, next) => {
    console.error("[Global Error Handler]:", err);

    // Never leak internal error details (driver paths, validation internals) in production
    const isOperational = err instanceof AppError || err.statusCode;
    const message =
        !isProduction || isOperational
            ? err.message || "Internal server error"
            : "Something went wrong. Please try again.";

    res.status(err.statusCode || 500).json({
        success: false,
        message,
    });
});

const PORT = process.env.PORT || 5000;

const startServer = async () => {
    try {
        await connectDB();
        const readiness = await verifyDatabaseReadiness();
        // Check email configuration (non-blocking for DB readiness)
        await verifyEmailConfig().catch((e) => console.warn("[Startup] Email config check:", e.message));

        if (!readiness.isReady) {
            console.error("[Startup] CRITICAL DATABASE READINESS CHECK FAILED:");
            readiness.errors.forEach((err) => console.error("  -", err));
            if (isProduction) {
                console.error("[Startup] Aborting startup in production because critical uniqueness constraints are missing.");
                process.exit(1);
            }
        }

        // Absorb short connection bursts while the event loop is busy.
        // The operating system may impose a smaller accept queue.
        app.listen(PORT, 2048, () => {
            console.log(`Server is running on port ${PORT}`);
            if (readiness.isReady) startContactDelivery();
            // Do NOT start mutation workers against an unready database!
            if (readiness.isReady && process.env.ENABLE_SWEEPER !== "false") {
                startReservationSweeper();
            } else if (!readiness.isReady) {
                console.warn("[Startup] Reservation sweeper NOT started: database readiness checks failed.");
            }
        });
    } catch (error) {
        console.error("Server startup failed:", error);
        process.exit(1);
    }
};

startServer();
