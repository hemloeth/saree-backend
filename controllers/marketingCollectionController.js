import MarketingCollection from "../models/marketingCollectionModal.js";
import { uploadImage } from "../utils/r2Upload.js";
import { pickSchemaFields } from "../utils/security.js";

const defaultCollections = [
    {
        key: "new-arrivals",
        name: "New Arrivals",
        title1: "Just",
        title2: "Dropped",
        description: "Explore our latest handcrafted linen saree arrivals, woven with love and modern charm.",
        buttonText: "SHOP NEW ARRIVALS",
        link: "/collections/new-arrivals",
        image: "/images/celebrity-look.jpg"
    },
    {
        key: "festive",
        name: "Festive Collection",
        title1: "Experience",
        title2: "Festive Collection",
        description: "Discover our latest curated festive sarees, handcrafted with elegance and tradition.",
        buttonText: "SHOP COLLECTION",
        link: "/collections/festive",
        image: "/images/bridal-saree.jpg"
    },
    {
        key: "big-sale",
        name: "Big Sale Collection",
        title1: "festive",
        title2: "BIG SALE",
        offer: "UP TO 60% OFF",
        description: "Limited time offer on premium linen sarees - Don't miss out on these incredible deals!",
        buttonText: "SHOP SALE NOW",
        link: "/collections/offers",
        image: "/images/designer-saree.jpg"
    },
    {
        key: "celebrity",
        name: "Celebrity Collection",
        badge: "Celebrity Choice",
        tagline: "Celebrity Collection",
        titleColorPart: "Dress Like a",
        titleItalicPart: "Star",
        description: "Discover the exclusive collection favored by icons. Our Celebrity Collection brings red-carpet elegance to your wardrobe with premium linen sarees and sophisticated designs.",
        buttonText: "Explore Collection",
        link: "/collections/celebrity",
        image: "/images/celebrity-collection.png",
        stats: [
            { number: "500+", label: "Styles" },
            { number: "20+", label: "Celebrities" },
            { number: "5★", label: "Rating" }
        ]
    }
];

// The list and individual banners can arrive in parallel on first load.
// Coalesce that read locally. The unique key and insert-only updates also
// protect edits made by a different worker while defaults are initializing.
let pendingRead;

async function readCollections() {
    const rows = await MarketingCollection.find();
    if (rows.length) return rows;

    const now = new Date();
    await MarketingCollection.bulkWrite(defaultCollections.map(banner => ({
        updateOne: {
            filter: { key: banner.key },
            update: { $setOnInsert: { ...banner, createdAt: now, updatedAt: now } },
            timestamps: false,
            upsert: true
        }
    })), { ordered: false });

    return MarketingCollection.find();
}

function loadCollections() {
    if (!pendingRead) {
        pendingRead = readCollections().finally(() => { pendingRead = undefined; });
    }
    return pendingRead;
}

// @route GET /api/marketing-collections
export const getMarketingCollections = async (req, res) => {
    try {
        const data = await loadCollections();
        res.status(200).json({ success: true, data });
    } catch (error) {
        console.error("Marketing collection read failed", error);
        res.status(500).json({ success: false, message: "Could not load collections" });
    }
};

// @desc    Update a marketing collection
// @route   PUT /api/marketing-collections/:key
// @access  Private/Admin
export const updateMarketingCollection = async (req, res) => {
    try {
        const { key } = req.params;
        // Whitelist to declared schema fields — blocks NoSQL-operator injection
        // ($set/$where) and mass assignment of unknown/internal fields from body.
        const updateData = pickSchemaFields(MarketingCollection, req.body);
        
        // Handle stats if passed as string (from multipart/form-data)
        if (typeof updateData.stats === 'string') {
            try {
                updateData.stats = JSON.parse(updateData.stats);
            } catch (e) {
                console.error("Error parsing stats:", e);
            }
        }

        // Handle image if uploaded
        if (req.file) {
            updateData.image = await uploadImage(req.file.buffer, req.file.originalname);
        }

        const collection = await MarketingCollection.findOneAndUpdate(
            { key },
            updateData,
            { returnDocument: 'after', new: true, upsert: true, setDefaultsOnInsert: true, runValidators: true }
        );

        if (!collection) {
            return res.status(404).json({
                success: false,
                message: "Collection not found"
            });
        }

        res.status(200).json({
            success: true,
            message: "Collection updated successfully",
            data: collection
        });
    } catch (error) {
        res.status(400).json({
            success: false,
            message: error.message
        });
    }
};

// @route GET /api/marketing-collections/:key
export const getCollectionByKey = async (req, res) => {
    try {
        const { key } = req.params;
        const rows = await loadCollections();
        let collection = rows.find(item => item.key === key);
        if (!collection) {
            const banner = defaultCollections.find(item => item.key === key);
            if (!banner) return res.status(404).json({ success: false, message: "Collection not found" });

            // Keep the previous per-key fallback for a partially configured store.
            const now = new Date();
            collection = await MarketingCollection.findOneAndUpdate(
                { key },
                { $setOnInsert: { ...banner, createdAt: now, updatedAt: now } },
                { new: true, upsert: true, timestamps: false }
            );
        }
        res.status(200).json({ success: true, data: collection });
    } catch (error) {
        console.error("Marketing banner read failed", error);
        res.status(500).json({ success: false, message: "Could not load collection" });
    }
};
