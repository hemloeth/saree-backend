import mongoose from "mongoose";

const adminSchema = new mongoose.Schema({
    email: { type: String, required: true, lowercase: true, trim: true, unique: true },
    name: { type: String, required: true },
    role: { type: String, enum: ["admin"], default: "admin", immutable: true },
    enabled: { type: Boolean, default: true },
}, { timestamps: true });

const sessionSchema = new mongoose.Schema({
    admin: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", required: true },
    digest: { type: String, unique: true, required: true, select: false },
    expiresAt: { type: Date, required: true, expires: 0 },
    revokedAt: Date,
}, { timestamps: true });

export const Admin = mongoose.model("Admin", adminSchema);
export const AdminSession = mongoose.model("AdminSession", sessionSchema);
