const mongoose = require("mongoose");

const ProductSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
    },
    sku: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    small_description: {
      type: String,
    },
    full_description: {
      type: String,
    },
    price: {
      type: mongoose.Schema.Types.Decimal128,
      required: true,
    },
    discounted_price: {
      type: mongoose.Schema.Types.Decimal128,
      default: null,
      validate: {
        validator: function (value) {
          return value === null || value >= 0;
        },
        message: "Discounted price must be a non-negative number or null",
      },
    },
    tags: {
      type: [String],
      enum: [
        "no_palm_oil",
        "organic",
        "no_gmo",
        "no_aritificial_flavors",
        "vegan",
        "sugar_free",
        "gluten_free",
        "soya_free",
        "no_preservatives",
        "lactose_free",
        "no_flavor_enhancer",
      ],
      default: [],
    },
    inventory: {
      type: Number,
      default: 0,
      min: 0,
    },
    base_available_inventory: {
      type: Number,
      default: 0,
      min: 0,
    },
    available_inventory: {
      type: Number,
      default: 0,
      min: 0,
    },
    is_out_of_stock: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: ["published", "draft", "Out Of Stock"],
      default: "draft",
    },
    weight: {
      type: String,
      default: null,
      trim: true,
    },
    weight_in_grams: {
      type: Number,
      min: 0,
      default: null,
    },
    manufacturer: {
      type: String,
    },
    consumed_type: {
      type: String,
    },
    banner_image: {
      type: String,
    },
    images: {
      type: [String],
      default: [],
    },
    expiry_date: {
      type: Date,
    },
    meta_data: {
      type: Map,
      of: mongoose.Schema.Types.Mixed,
      default: {},
    },
    is_best_seller: {
      type: Boolean,
      default: false,
      index: true,
    },
    is_new_arrival: {
      type: Boolean,
      default: false,
      index: true,
    },
    attributes: {
      type: mongoose.Schema.Types.Mixed,
      default: {
        is_best_seller: false,
        is_new_arrival: false,
        best_seller: false,
        new_arrival: false,
      },
    },
    // Dairy-specific platform extensions
    isDairy: {
      type: Boolean,
      default: false,
      index: true,
    },
    dairyCategory: {
      type: String,
      enum: ["milk", "curd", "ghee", "paneer", "butter", "sweets", "beverages", "other", null],
      default: null,
      index: true,
    },
    unit: {
      type: String,
      default: null, // e.g. "500ml", "1L", "200g", "500g", "1kg"
    },
    fulfillment_modes: {
      type: [String],
      enum: ["delivery", "pickup"],
      default: ["delivery", "pickup"],
    },
    is_delivery_available: {
      type: Boolean,
      default: true,
    },
    pan_delivery: {
      type: Boolean,
      default: true,
      index: true,
    },
    is_pan_delivery: {
      type: Boolean,
      default: true,
    },
    is_takeaway_available: {
      type: Boolean,
      default: true,
    },
    perPieceCommission: {
      type: Number,
      default: null,
      min: 0,
    },
    commissionPercentage: {
      type: Number,
      default: null,
      min: 0,
      max: 100,
    },
    category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
      default: null,
      index: true,
    },
    sub_category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SubCategory",
      default: null,
    },
    created_by_admin: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Admin",
      required: true,
    },
    variants: [
      {
        sku: { type: String, required: true },
        name: { type: String },
        attributes: { type: Map, of: String },
        price: { type: mongoose.Schema.Types.Decimal128, required: true },
        discounted_price: {
          type: mongoose.Schema.Types.Decimal128,
          default: null,
        },
        inventory: { type: Number, default: 0, min: 0 },
        available_inventory: { type: Number, default: 0, min: 0 },
        is_out_of_stock: { type: Boolean, default: false },
        status: { type: String, default: "published" },
        images: [String],
        weight: { type: String, default: null, trim: true },
        weight_in_grams: { type: Number, min: 0, default: null },
        expiry_date: { type: Date, default: null },
        price_tiers: [
          {
            quantity: { type: Number, required: true, min: 2 },
            price: {
              type: mongoose.Schema.Types.Decimal128,
              required: true,
              validate: {
                validator: function (value) {
                  return value >= 0;
                },
                message: "Tier price must be a non-negative number",
              },
            },
          },
        ],
      },
    ],
    // Bulk/pack-size pricing for the base product.
    // qty=1 is always implicitly priced at discounted_price (or price) — these are the additional pack sizes, e.g. { quantity: 4, price: 410 }.
    price_tiers: [
      {
        quantity: { type: Number, required: true, min: 2 },
        price: {
          type: mongoose.Schema.Types.Decimal128,
          required: true,
          validate: {
            validator: function (value) {
              return value >= 0;
            },
            message: "Tier price must be a non-negative number",
          },
        },
      },
    ],
  },
  { timestamps: true }
);

ProductSchema.set("toJSON", {
  transform: (_, ret) => {
    if (ret.price) ret.price = parseFloat(ret.price.toString());
    if (ret.discounted_price)
      ret.discounted_price = parseFloat(ret.discounted_price.toString());
    if (Array.isArray(ret.variants)) {
      ret.variants = ret.variants.map((variant) => ({
        ...variant,
        price: variant.price
          ? parseFloat(variant.price.toString())
          : variant.price,
        discounted_price: variant.discounted_price
          ? parseFloat(variant.discounted_price.toString())
          : variant.discounted_price,
        price_tiers: Array.isArray(variant.price_tiers)
          ? variant.price_tiers
              .map((tier) => ({
                ...tier,
                price: parseFloat(tier.price.toString()),
              }))
              .sort((a, b) => a.quantity - b.quantity)
          : variant.price_tiers,
      }));
    }
    if (Array.isArray(ret.price_tiers)) {
      ret.price_tiers = ret.price_tiers
        .map((tier) => ({
          ...tier,
          price: parseFloat(tier.price.toString()),
        }))
        .sort((a, b) => a.quantity - b.quantity);
    }
    return ret;
  },
});

ProductSchema.pre("validate", function (next) {
  if (Array.isArray(this.variants)) {
    const skus = this.variants.map((v) => v.sku);
    const uniqueSkus = new Set(skus);
    if (skus.length !== uniqueSkus.size) {
      return next(
        new Error("Each variant sku must be unique within the product.")
      );
    }

    for (const variant of this.variants) {
      if (Array.isArray(variant.price_tiers)) {
        for (const tier of variant.price_tiers) {
          if (!Number.isInteger(tier.quantity) || tier.quantity < 2) {
            return next(
              new Error(
                `Each price tier quantity must be an integer of 2 or more (variant sku: ${variant.sku || "unknown"}).`
              )
            );
          }
        }
        const quantities = variant.price_tiers.map((t) => t.quantity);
        const uniqueQuantities = new Set(quantities);
        if (quantities.length !== uniqueQuantities.size) {
          return next(
            new Error(
              `Each price tier quantity must be unique within variant ${variant.sku || "unknown"}.`
            )
          );
        }
      }
    }
  }
  if (Array.isArray(this.price_tiers)) {
    for (const tier of this.price_tiers) {
      if (!Number.isInteger(tier.quantity) || tier.quantity < 2) {
        return next(
          new Error("Each price tier quantity must be an integer of 2 or more.")
        );
      }
    }
    const quantities = this.price_tiers.map((t) => t.quantity);
    const uniqueQuantities = new Set(quantities);
    if (quantities.length !== uniqueQuantities.size) {
      return next(
        new Error("Each price tier quantity must be unique within the product.")
      );
    }
  }
  next();
});

const Product = mongoose.model("Product", ProductSchema);

module.exports = Product;
