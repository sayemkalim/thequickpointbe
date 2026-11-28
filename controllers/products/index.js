const mongoose = require("mongoose");
const ApiResponse = require("../../utils/ApiResponse.js");
const ProductsServices = require("../../services/product/index.js");
const { asyncHandler } = require("../../common/asyncHandler.js");
const {
  uploadMultipleFiles,
  uploadSingleFile,
  uploadFromUrl,
  migrateImagesToCloudinary,
} = require("../../utils/upload/index.js");
const Product = require("../../models/productsModel.js");
const Inventory = require("../../models/inventoryModel.js");
const XLSX = require("xlsx");

// Validates/parses the price_tiers field (bulk pack-size pricing) shared by createProduct and updateProduct.
const parsePriceTiers = (raw) => {
  if (raw === undefined || raw === null || raw === "") return { value: undefined };

  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch (error) {
      return { error: "Invalid price_tiers format" };
    }
  }

  if (!Array.isArray(value)) {
    return { error: "price_tiers must be an array" };
  }

  const quantities = new Set();
  for (const tier of value) {
    const quantity = Number(tier?.quantity);
    const price = Number(tier?.price);

    if (!Number.isInteger(quantity) || quantity < 2) {
      return {
        error: "Each price tier quantity must be an integer of 2 or more",
      };
    }
    if (!Number.isFinite(price) || price < 0) {
      return { error: "Each price tier price must be a non-negative number" };
    }
    if (quantities.has(quantity)) {
      return { error: "Each price tier quantity must be unique" };
    }
    quantities.add(quantity);
  }

  return {
    value: value.map((tier) => ({
      quantity: Number(tier.quantity),
      price: Number(tier.price),
    })),
  };
};

const getAllProducts = asyncHandler(async (req, res) => {
  const {
    page = 1,
    per_page = 10,
    price_range,
    category,
    rating,
    sub_category,
    isDairy,
    is_dairy,
    is_best_seller,
    best_seller,
    is_new_arrival,
    new_arrival,
    is_imported_picks,
    is_bakery,
    search,
    brands,
    sort_by = "created_at",
    outletId,
    franchiseId,
  } = req.query;

  // Handle comma-separated values for array parameters
  const processArrayParam = (param) => {
    if (!param) return undefined;
    
    // If it's already an array, return as is
    if (Array.isArray(param)) {
      return param;
    }
    
    // If it's a string with commas, split it
    if (typeof param === 'string' && param.includes(',')) {
      return param.split(',').map(item => item.trim()).filter(item => item);
    }
    
    // Single value, wrap in array
    return [param];
  };

  const processedCategory = processArrayParam(category);
  const processedSubCategory = processArrayParam(sub_category);
  const processedBrands = processArrayParam(brands);

  const effectiveBestSeller = is_best_seller !== undefined ? is_best_seller : best_seller;
  const effectiveNewArrival = is_new_arrival !== undefined ? is_new_arrival : new_arrival;
  const effectiveIsDairy = isDairy !== undefined ? isDairy : is_dairy;

  const products = await ProductsServices.getAllProducts({
    page: parseInt(page, 10),
    per_page: parseInt(per_page, 10),
    category: processedCategory,
    sub_category: processedSubCategory,
    isDairy: effectiveIsDairy,
    is_best_seller: effectiveBestSeller,
    is_new_arrival: effectiveNewArrival,
    is_imported_picks,
    is_bakery,
    search,
    rating,
    price_range,
    brands: processedBrands,
    sort_by,
  });

  // Convert Decimal128 to numbers for all products and attach available_inventory
  if (products.data && Array.isArray(products.data)) {
    const productIds = products.data.map((p) => p._id);
    const targetOutletId = outletId || franchiseId;
    let franchiseInventoryRecords = [];
    if (targetOutletId) {
      try {
        const FranchiseInventory = require("../../models/franchiseInventoryModel");
        franchiseInventoryRecords = await FranchiseInventory.find({
          franchise: targetOutletId,
          product: { $in: productIds },
        }).lean();
      } catch (err) {
        console.warn("Franchise inventory query error:", err.message);
      }
    }

    const inventoryRecords = await Inventory.find({
      product: { $in: productIds },
    }).lean();

    const inventoryMap = new Map();
    const variantInventoryMap = new Map();

    inventoryRecords.forEach((inv) => {
      const avail = Math.max(inv.quantity_on_hand - inv.reserved_quantity, 0);
      if (inv.variant_sku) {
        variantInventoryMap.set(`${inv.product.toString()}_${inv.variant_sku}`, avail);
      } else {
        inventoryMap.set(inv.product.toString(), avail);
      }
    });

    products.data = products.data.map((product) => {
      const prodIdStr = product._id ? product._id.toString() : "";
      const baseAvailable = inventoryMap.has(prodIdStr)
        ? inventoryMap.get(prodIdStr)
        : (product.base_available_inventory !== undefined
            ? product.base_available_inventory
            : (product.inventory || 0));

      let prodOutletStock = 0;
      let hasOutletRecord = false;
      if (targetOutletId) {
        const fInv = franchiseInventoryRecords.find(
          (fi) => fi.product && fi.product.toString() === prodIdStr && !fi.variant_sku
        );
        if (fInv) {
          prodOutletStock = Math.max(0, (fInv.quantity_on_hand || 0) - (fInv.reserved_quantity || 0));
          hasOutletRecord = true;
        }
      }

      const convertedProduct = {
        ...product,
        isDairy: Boolean(product.isDairy === true),
        fulfillment_modes: product.fulfillment_modes || ["delivery", "pickup"],
        is_delivery_available: product.is_delivery_available !== undefined ? Boolean(product.is_delivery_available) : true,
        is_takeaway_available: product.is_takeaway_available !== undefined ? Boolean(product.is_takeaway_available) : true,
        sku: product.sku,
        price:
          product.price &&
          typeof product.price === "object" &&
          product.price.$numberDecimal
            ? parseFloat(product.price.$numberDecimal)
            : product.price && typeof product.price === "object"
            ? parseFloat(product.price.toString())
            : product.price,
        discounted_price:
          product.discounted_price &&
          typeof product.discounted_price === "object" &&
          product.discounted_price.$numberDecimal
            ? parseFloat(product.discounted_price.$numberDecimal)
            : product.discounted_price &&
              typeof product.discounted_price === "object"
            ? parseFloat(product.discounted_price.toString())
            : product.discounted_price,
      };

      // Handle variants
      let totalVariantStock = 0;
      let hasVariants = false;
      if (Array.isArray(convertedProduct.variants) && convertedProduct.variants.length > 0) {
        hasVariants = true;
        convertedProduct.variants = convertedProduct.variants.map(
          (variant) => {
            const vKey = `${prodIdStr}_${variant.sku}`;
            const variantAvailable = variantInventoryMap.has(vKey)
              ? variantInventoryMap.get(vKey)
              : (variant.available_inventory !== undefined ? variant.available_inventory : (variant.inventory || 0));
            totalVariantStock += variantAvailable;

            let variantOutletStock = 0;
            if (targetOutletId) {
              const fvInv = franchiseInventoryRecords.find(
                (fi) => fi.product && fi.product.toString() === prodIdStr && fi.variant_sku === variant.sku
              );
              if (fvInv) {
                variantOutletStock = Math.max(0, (fvInv.quantity_on_hand || 0) - (fvInv.reserved_quantity || 0));
              }
            }

            return {
              ...variant,
              available_inventory: variantAvailable,
              outletStock: variantOutletStock,
            price:
              variant.price &&
              typeof variant.price === "object" &&
              variant.price.$numberDecimal
                ? parseFloat(variant.price.$numberDecimal)
                : variant.price && typeof variant.price === "object"
                ? parseFloat(variant.price.toString())
                : variant.price,
            discounted_price:
              variant.discounted_price &&
              typeof variant.discounted_price === "object" &&
              variant.discounted_price.$numberDecimal
                ? parseFloat(variant.discounted_price.$numberDecimal)
                : variant.discounted_price &&
                  typeof variant.discounted_price === "object"
                ? parseFloat(variant.discounted_price.toString())
                : variant.discounted_price,
            price_tiers: Array.isArray(variant.price_tiers)
              ? variant.price_tiers
                  .map((tier) => ({
                    quantity: Number(tier.quantity),
                    price:
                      tier.price &&
                      typeof tier.price === "object" &&
                      tier.price.$numberDecimal
                        ? parseFloat(tier.price.$numberDecimal)
                        : tier.price && typeof tier.price === "object"
                        ? parseFloat(tier.price.toString())
                        : parseFloat(tier.price),
                  }))
                  .sort((a, b) => a.quantity - b.quantity)
              : variant.price_tiers,
          };
        });
      }

      convertedProduct.base_available_inventory = baseAvailable;
      convertedProduct.available_inventory = hasVariants
        ? (baseAvailable + totalVariantStock)
        : baseAvailable;
      if (targetOutletId) {
        convertedProduct.outletStock = prodOutletStock;
        convertedProduct.hasOutletInventoryRecord = hasOutletRecord;
        convertedProduct.targetOutletId = targetOutletId;
      }

      return convertedProduct;
    });
  }

  res.json(
    new ApiResponse(200, products, "Products fetched successfully", true)
  );
});

const getProductById = asyncHandler(async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.json(new ApiResponse(400, null, "Invalid product ID", false));
  }

  const product = await ProductsServices.getProductById(id);
  if (!product) {
    return res.json(new ApiResponse(404, null, "Product not found", false));
  }

  const inventoryRecords = await Inventory.find({ product: id }).lean();
  const hasBaseInvRecord = inventoryRecords.some((inv) => !inv.variant_sku);
  let baseAvailable = hasBaseInvRecord
    ? 0
    : (product.base_available_inventory !== undefined
        ? product.base_available_inventory
        : (product.inventory || 0));
  const variantStockMap = new Map();
  let totalVariantStock = 0;

  inventoryRecords.forEach((inv) => {
    const avail = Math.max((inv.quantity_on_hand || 0) - (inv.reserved_quantity || 0), 0);
    if (inv.variant_sku) {
      variantStockMap.set(inv.variant_sku, avail);
      totalVariantStock += avail;
    } else {
      baseAvailable = avail;
    }
  });

  const targetOutletId = req.query.outletId || req.query.franchiseId;
  let franchiseInventoryRecords = [];
  if (targetOutletId) {
    try {
      const FranchiseInventory = require("../../models/franchiseInventoryModel");
      franchiseInventoryRecords = await FranchiseInventory.find({
        franchise: targetOutletId,
        product: id,
      }).lean();
    } catch (err) {
      console.warn("Franchise inventory query error in getProductById:", err.message);
    }
  }

  const productObj = product.toJSON();
  const hasVariants = Array.isArray(productObj.variants) && productObj.variants.length > 0;
  if (hasVariants) {
    productObj.variants = productObj.variants.map((v) => {
      const vAvail = variantStockMap.has(v.sku)
        ? variantStockMap.get(v.sku)
        : (v.available_inventory !== undefined ? v.available_inventory : (v.inventory || 0));
      let variantOutletStock = 0;
      if (targetOutletId) {
        const fvInv = franchiseInventoryRecords.find((fi) => fi.variant_sku === v.sku);
        if (fvInv) {
          variantOutletStock = Math.max(0, (fvInv.quantity_on_hand || 0) - (fvInv.reserved_quantity || 0));
        }
      }
      return {
        ...v,
        available_inventory: vAvail,
        outletStock: variantOutletStock,
      };
    });
  }

  const available_inventory = hasVariants
    ? (baseAvailable + totalVariantStock)
    : baseAvailable;

  let prodOutletStock = 0;
  let hasOutletRecord = false;
  if (targetOutletId) {
    const fInv = franchiseInventoryRecords.find((fi) => !fi.variant_sku);
    if (fInv) {
      prodOutletStock = Math.max(0, (fInv.quantity_on_hand || 0) - (fInv.reserved_quantity || 0));
      hasOutletRecord = true;
    }
  }

  const productData = {
    ...productObj,
    isDairy: Boolean(productObj.isDairy === true),
    fulfillment_modes: productObj.fulfillment_modes || ["delivery", "pickup"],
    is_delivery_available: productObj.is_delivery_available !== undefined ? Boolean(productObj.is_delivery_available) : true,
    is_takeaway_available: productObj.is_takeaway_available !== undefined ? Boolean(productObj.is_takeaway_available) : true,
    available_inventory,
    base_available_inventory: baseAvailable,
    ...(targetOutletId ? { outletStock: prodOutletStock, hasOutletInventoryRecord: hasOutletRecord, targetOutletId } : {}),
  };

  res.json(new ApiResponse(200, productData, "Product fetched successfully", true));
});

const createProduct = asyncHandler(async (req, res) => {
  const files = req.files || [];
  const images = files.filter((f) => f.fieldname === "images");
  const bannerImageFile = files.find((f) => f.fieldname === "banner_image");

  if (!images.length && !bannerImageFile) {
    return res.json(new ApiResponse(404, null, "No Images Found", false));
  }

  // SKU validation
  if (!req.body.sku || typeof req.body.sku !== "string" || !req.body.sku.trim()) {
    return res.status(400).json(new ApiResponse(400, null, "SKU is required and must be a non-empty string", false));
  }
  // Check uniqueness
  const existing = await Product.findOne({ sku: req.body.sku.trim() });
  if (existing) {
    return res.status(400).json(new ApiResponse(400, null, "SKU must be unique. This SKU already exists.", false));
  }

  const imageUrls = images.length
    ? await uploadMultipleFiles(images, "uploads/images")
    : [];

  const bannerImageUrl = bannerImageFile
    ? await uploadSingleFile(bannerImageFile.path, "uploads/images")
    : null;

  let { meta_data, variants, attributes } = req.body;

  if (meta_data) {
    try {
      meta_data = typeof meta_data === "string" ? JSON.parse(meta_data) : meta_data;
    } catch (error) {
      return res.json(
        new ApiResponse(400, null, "Invalid meta_data format", false)
      );
    }
  }

  // Parse attributes (supports best_seller, new_arrival, is_best_seller, is_new_arrival)
  if (attributes && typeof attributes === "string") {
    try {
      attributes = JSON.parse(attributes);
    } catch {
      attributes = {};
    }
  }
  if (!attributes || typeof attributes !== "object") {
    attributes = {};
  }

  const isBestSeller =
    attributes.is_best_seller !== undefined
      ? Boolean(attributes.is_best_seller === true || attributes.is_best_seller === "true")
      : attributes.best_seller !== undefined
      ? Boolean(attributes.best_seller === true || attributes.best_seller === "true")
      : req.body.is_best_seller !== undefined
      ? Boolean(req.body.is_best_seller === true || req.body.is_best_seller === "true")
      : req.body.best_seller !== undefined
      ? Boolean(req.body.best_seller === true || req.body.best_seller === "true")
      : false;

  const isNewArrival =
    attributes.is_new_arrival !== undefined
      ? Boolean(attributes.is_new_arrival === true || attributes.is_new_arrival === "true")
      : attributes.new_arrival !== undefined
      ? Boolean(attributes.new_arrival === true || attributes.new_arrival === "true")
      : req.body.is_new_arrival !== undefined
      ? Boolean(req.body.is_new_arrival === true || req.body.is_new_arrival === "true")
      : req.body.new_arrival !== undefined
      ? Boolean(req.body.new_arrival === true || req.body.new_arrival === "true")
      : false;

  const normalizedAttributes = {
    ...attributes,
    is_best_seller: isBestSeller,
    is_new_arrival: isNewArrival,
    best_seller: isBestSeller,
    new_arrival: isNewArrival,
  };

  if (variants && typeof variants === "string") {
    try {
      variants = JSON.parse(variants);
    } catch (error) {
      return res.json(
        new ApiResponse(400, null, "Invalid variants format", false)
      );
    }
  }

  if (Array.isArray(variants)) {
    variants = await Promise.all(
      variants.map(async (variant, idx) => {
        const variantImageFiles = files.filter(
          (f) => f.fieldname === `variants[${idx}][images]`
        );
        let variantImages = [];
        if (variantImageFiles.length) {
          variantImages = await uploadMultipleFiles(
            variantImageFiles,
            "uploads/images"
          );
        } else if (Array.isArray(variant.images)) {
          variantImages = variant.images;
        }

        // Clean variant: remove color, color_name, shade_name, price_tiers (bulk system)
        const {
          color,
          color_name,
          colorName,
          shade_name,
          shadeName,
          price_tiers,
          ...cleanVariant
        } = variant;

        return {
          ...cleanVariant,
          images: variantImages,
        };
      })
    );
  }

  // Remove unwanted fields: brand, sub_category, color, shade, price_tiers (bulk system)
  const {
    brand,
    sub_category,
    color,
    color_name,
    colorName,
    shade_name,
    shadeName,
    price_tiers,
    ...restBody
  } = req.body;

  const isDairy =
    req.body.isDairy !== undefined
      ? Boolean(req.body.isDairy === true || req.body.isDairy === "true" || req.body.isDairy === 1 || req.body.isDairy === "1")
      : false;

  const dairyCategory = isDairy ? (req.body.dairyCategory || null) : null;
  const unit = req.body.unit ? String(req.body.unit).trim() : null;

  let fulfillmentModes = ["delivery", "pickup"];
  if (req.body.fulfillment_modes) {
    if (typeof req.body.fulfillment_modes === "string") {
      try {
        fulfillmentModes = JSON.parse(req.body.fulfillment_modes);
      } catch {
        fulfillmentModes = req.body.fulfillment_modes.split(",").map((s) => s.trim());
      }
    } else if (Array.isArray(req.body.fulfillment_modes)) {
      fulfillmentModes = req.body.fulfillment_modes;
    }
  }

  const panDelivery =
    req.body.pan_delivery !== undefined
      ? Boolean(req.body.pan_delivery === true || req.body.pan_delivery === "true")
      : (req.body.is_pan_delivery !== undefined
        ? Boolean(req.body.is_pan_delivery === true || req.body.is_pan_delivery === "true")
        : (req.body.is_delivery_available !== undefined
          ? Boolean(req.body.is_delivery_available === true || req.body.is_delivery_available === "true")
          : true));

  const isDeliveryAvailable = panDelivery;

  const isTakeawayAvailable =
    req.body.is_takeaway_available !== undefined
      ? Boolean(req.body.is_takeaway_available === true || req.body.is_takeaway_available === "true")
      : true;

  const productData = {
    ...restBody,
    isDairy,
    dairyCategory,
    unit,
    fulfillment_modes: fulfillmentModes,
    pan_delivery: panDelivery,
    is_pan_delivery: panDelivery,
    is_delivery_available: isDeliveryAvailable,
    is_takeaway_available: isTakeawayAvailable,
    images: imageUrls,
    banner_image: bannerImageUrl,
    meta_data,
    variants,
    attributes: normalizedAttributes,
    is_best_seller: isBestSeller,
    is_new_arrival: isNewArrival,
    created_by_admin: req.admin?._id || restBody.created_by_admin,
  };

  if (req.body.weight !== undefined) {
    productData.weight = req.body.weight ? String(req.body.weight).trim() : null;
    const numWeight = parseFloat(req.body.weight);
    if (!isNaN(numWeight) && numWeight >= 0) {
      productData.weight_in_grams = numWeight;
    }
  }

  if (productData.inventory === undefined) productData.inventory = 0;

  const product = await ProductsServices.createProduct(productData);
  res.json(new ApiResponse(201, product, "Product created successfully", true));
});

const updateProduct = asyncHandler(async (req, res) => {
  const id = req.params.id;
  const product = await Product.findById(id);

  if (!product) {
    return res.json(new ApiResponse(404, null, "Product not found", false));
  }

  const files = req.files || [];
  // Handle product images: keep existing URLs, upload new files, preserve images on update
  let productImages = [];
  const imageFiles = files.filter((f) => f.fieldname === "images");

  if (req.body.images !== undefined) {
    if (req.body.images === "" || req.body.images === "null" || req.body.images === null) {
      const uploadedUrls = imageFiles.length > 0
        ? await uploadMultipleFiles(imageFiles, "uploads/images")
        : [];
      productImages = uploadedUrls;
    } else {
      let imagesArr = req.body.images;
      if (typeof imagesArr === "string") {
        try {
          imagesArr = JSON.parse(imagesArr);
        } catch {
          imagesArr = [imagesArr];
        }
      }
      if (!Array.isArray(imagesArr)) {
        imagesArr = [imagesArr];
      }
      const existingUrls = imagesArr.filter((img) => typeof img === "string" && img.startsWith("http"));
      const uploadedUrls = imageFiles.length > 0
        ? await uploadMultipleFiles(imageFiles, "uploads/images")
        : [];
      productImages = [...existingUrls, ...uploadedUrls];
    }
  } else {
    // If no images field in body at all, preserve existing product.images and append any newly uploaded files
    const uploadedUrls = imageFiles.length > 0
      ? await uploadMultipleFiles(imageFiles, "uploads/images")
      : [];
    productImages = uploadedUrls.length > 0
      ? [...(product.images || []), ...uploadedUrls]
      : (product.images || []);
  }

  // Banner image: keep URL if string, upload if file, keep existing if omitted
  let bannerImageUrl = product.banner_image;
  const bannerImageFile = files.find((f) => f.fieldname === "banner_image");
  if (bannerImageFile) {
    bannerImageUrl = await uploadSingleFile(
      bannerImageFile.path,
      "uploads/images"
    );
  } else if (
    req.body.banner_image &&
    typeof req.body.banner_image === "string" &&
    req.body.banner_image.startsWith("http")
  ) {
    bannerImageUrl = req.body.banner_image;
  } else if (req.body.banner_image === "" || req.body.banner_image === "null" || req.body.banner_image === null) {
    bannerImageUrl = null;
  }

  let { meta_data, variants, attributes } = req.body;

  if (meta_data) {
    try {
      meta_data = typeof meta_data === "string" ? JSON.parse(meta_data) : meta_data;
    } catch (error) {
      return res.json(
        new ApiResponse(400, null, "Invalid meta_data format", false)
      );
    }
  }

  // Parse attributes
  if (attributes && typeof attributes === "string") {
    try {
      attributes = JSON.parse(attributes);
    } catch {
      attributes = {};
    }
  }
  if (!attributes && typeof attributes !== "object") {
    attributes = product.attributes || {};
  } else if (!attributes) {
    attributes = {};
  }

  // Determine updated best seller & new arrival flags
  let isBestSeller = product.is_best_seller || false;
  if (attributes.is_best_seller !== undefined) {
    isBestSeller = Boolean(attributes.is_best_seller === true || attributes.is_best_seller === "true");
  } else if (attributes.best_seller !== undefined) {
    isBestSeller = Boolean(attributes.best_seller === true || attributes.best_seller === "true");
  } else if (req.body.is_best_seller !== undefined) {
    isBestSeller = Boolean(req.body.is_best_seller === true || req.body.is_best_seller === "true");
  } else if (req.body.best_seller !== undefined) {
    isBestSeller = Boolean(req.body.best_seller === true || req.body.best_seller === "true");
  }

  let isNewArrival = product.is_new_arrival || false;
  if (attributes.is_new_arrival !== undefined) {
    isNewArrival = Boolean(attributes.is_new_arrival === true || attributes.is_new_arrival === "true");
  } else if (attributes.new_arrival !== undefined) {
    isNewArrival = Boolean(attributes.new_arrival === true || attributes.new_arrival === "true");
  } else if (req.body.is_new_arrival !== undefined) {
    isNewArrival = Boolean(req.body.is_new_arrival === true || req.body.is_new_arrival === "true");
  } else if (req.body.new_arrival !== undefined) {
    isNewArrival = Boolean(req.body.new_arrival === true || req.body.new_arrival === "true");
  }

  const updatedAttributes = {
    ...(product.attributes || {}),
    ...attributes,
    is_best_seller: isBestSeller,
    is_new_arrival: isNewArrival,
    best_seller: isBestSeller,
    new_arrival: isNewArrival,
  };

  if (variants && typeof variants === "string") {
    try {
      variants = JSON.parse(variants);
    } catch (error) {
      return res.json(
        new ApiResponse(400, null, "Invalid variants format", false)
      );
    }
  }

  // For each variant, keep URLs, upload only new files, preserve existing variant images
  if (Array.isArray(variants)) {
    variants = await Promise.all(
      variants.map(async (variant, idx) => {
        const existingVariant = product.variants?.find(
          (v) => (variant.sku && v.sku === variant.sku) || (variant._id && v._id?.toString() === variant._id?.toString())
        ) || product.variants?.[idx];

        const existingVariantImgs = Array.isArray(existingVariant?.images) && existingVariant.images.length > 0
          ? existingVariant.images
          : existingVariant?.image
          ? [existingVariant.image]
          : [];

        let variantImages = [];
        const variantImageFiles = files.filter(
          (f) => f.fieldname === `variants[${idx}][images]`
        );

        if (variant.images !== undefined) {
          if (variant.images === "" || variant.images === "null" || variant.images === null) {
            const uploadedVUrls = variantImageFiles.length > 0
              ? await uploadMultipleFiles(variantImageFiles, "uploads/images")
              : [];
            variantImages = uploadedVUrls;
          } else {
            let vImgs = variant.images;
            if (typeof vImgs === "string") {
              try {
                vImgs = JSON.parse(vImgs);
              } catch {
                vImgs = [vImgs];
              }
            }
            if (!Array.isArray(vImgs)) {
              vImgs = [vImgs];
            }
            const existingVUrls = vImgs.filter((img) => typeof img === "string" && img.startsWith("http"));
            const uploadedVUrls = variantImageFiles.length > 0
              ? await uploadMultipleFiles(variantImageFiles, "uploads/images")
              : [];
            variantImages = [...existingVUrls, ...uploadedVUrls];
          }
        } else {
          // If no images specified for this variant in body, preserve existing variant images and append new uploads
          const uploadedVUrls = variantImageFiles.length > 0
            ? await uploadMultipleFiles(variantImageFiles, "uploads/images")
            : [];
          variantImages = uploadedVUrls.length > 0
            ? [...existingVariantImgs, ...uploadedVUrls]
            : existingVariantImgs;
        }

        // Clean variant: remove color, color_name, shade_name, price_tiers (bulk system)
        const {
          color,
          color_name,
          colorName,
          shade_name,
          shadeName,
          price_tiers,
          ...cleanVariant
        } = variant;

        return {
          ...cleanVariant,
          images: variantImages,
        };
      })
    );
  }

  // Remove unwanted fields: brand, sub_category, color, shade, price_tiers (bulk system)
  const {
    brand,
    sub_category,
    color,
    color_name,
    colorName,
    shade_name,
    shadeName,
    price_tiers,
    ...restBody
  } = req.body;

  const isDairyUpdated =
    req.body.isDairy !== undefined
      ? Boolean(req.body.isDairy === true || req.body.isDairy === "true" || req.body.isDairy === 1 || req.body.isDairy === "1")
      : (product.isDairy ?? false);

  const dairyCategoryUpdated = isDairyUpdated
    ? (req.body.dairyCategory !== undefined ? req.body.dairyCategory : product.dairyCategory)
    : null;

  let fulfillmentModesUpdated = product.fulfillment_modes || ["delivery", "pickup"];
  if (req.body.fulfillment_modes !== undefined) {
    if (typeof req.body.fulfillment_modes === "string") {
      try {
        fulfillmentModesUpdated = JSON.parse(req.body.fulfillment_modes);
      } catch {
        fulfillmentModesUpdated = req.body.fulfillment_modes.split(",").map((s) => s.trim());
      }
    } else if (Array.isArray(req.body.fulfillment_modes)) {
      fulfillmentModesUpdated = req.body.fulfillment_modes;
    }
  }

  const panDeliveryUpdated =
    req.body.pan_delivery !== undefined
      ? Boolean(req.body.pan_delivery === true || req.body.pan_delivery === "true")
      : (req.body.is_pan_delivery !== undefined
        ? Boolean(req.body.is_pan_delivery === true || req.body.is_pan_delivery === "true")
        : (req.body.is_delivery_available !== undefined
          ? Boolean(req.body.is_delivery_available === true || req.body.is_delivery_available === "true")
          : (product.pan_delivery ?? product.is_delivery_available ?? true)));

  const isDeliveryAvailableUpdated = panDeliveryUpdated;

  const isTakeawayAvailableUpdated =
    req.body.is_takeaway_available !== undefined
      ? Boolean(req.body.is_takeaway_available === true || req.body.is_takeaway_available === "true")
      : (product.is_takeaway_available ?? true);

  const productData = {
    ...restBody,
    isDairy: isDairyUpdated,
    dairyCategory: dairyCategoryUpdated,
    ...(req.body.unit !== undefined ? { unit: req.body.unit ? String(req.body.unit).trim() : null } : {}),
    fulfillment_modes: fulfillmentModesUpdated,
    pan_delivery: panDeliveryUpdated,
    is_pan_delivery: panDeliveryUpdated,
    is_delivery_available: isDeliveryAvailableUpdated,
    is_takeaway_available: isTakeawayAvailableUpdated,
    images: productImages,
    banner_image: bannerImageUrl,
    meta_data,
    ...(variants ? { variants } : {}),
    attributes: updatedAttributes,
    is_best_seller: isBestSeller,
    is_new_arrival: isNewArrival,
  };

  if (req.body.weight !== undefined) {
    productData.weight = req.body.weight ? String(req.body.weight).trim() : null;
    const numWeight = parseFloat(req.body.weight);
    if (!isNaN(numWeight) && numWeight >= 0) {
      productData.weight_in_grams = numWeight;
    } else if (!req.body.weight) {
      productData.weight_in_grams = null;
    }
  }

  if (productData.inventory === undefined)
    productData.inventory = product.inventory || 0;

  let updatedProduct;
  try {
    updatedProduct = await ProductsServices.updateProduct(id, productData);
  } catch (error) {
    return res.status(400).json(new ApiResponse(400, null, error.message, false));
  }

  res.json(
    new ApiResponse(200, updatedProduct, "Product updated successfully", true)
  );
});

const deleteProduct = asyncHandler(async (req, res) => {
  const product = await ProductsServices.deleteProduct(req.params.id);
  if (!product) {
    return res.json(new ApiResponse(404, null, "Product not found", false));
  }

  res.json(new ApiResponse(200, null, "Product deleted successfully", true));
});

// Removes a single variant by sku, leaving the rest of the product untouched.
const deleteVariant = asyncHandler(async (req, res) => {
  const { id, sku } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.json(new ApiResponse(400, null, "Invalid product ID", false));
  }

  const product = await Product.findById(id);
  if (!product) {
    return res.json(new ApiResponse(404, null, "Product not found", false));
  }

  const variantIndex = product.variants.findIndex((v) => v.sku === sku);
  if (variantIndex === -1) {
    return res.json(
      new ApiResponse(404, null, `Variant with sku "${sku}" not found`, false)
    );
  }

  product.variants.splice(variantIndex, 1);

  try {
    // Only validate paths this endpoint actually touches (variants) — some
    // older products have legacy data in unrelated fields (e.g. a base
    // `inventory` value outside its current 0/1 enum, written before that
    // constraint existed via findByIdAndUpdate, which skips validation) that
    // would otherwise fail a full-document save unrelated to this change.
    await product.save({ validateModifiedOnly: true });
  } catch (error) {
    return res.json(new ApiResponse(400, null, error.message, false));
  }

  res.json(new ApiResponse(200, product, "Variant deleted successfully", true));
});

const getProductRecommendations = asyncHandler(async (req, res) => {
  const { product_id, page = 1, per_page = 10 } = req.query;

  if (!product_id) {
    return res.json(new ApiResponse(400, null, "Product ID is required", false));
  }

  if (!mongoose.Types.ObjectId.isValid(product_id)) {
    return res.json(new ApiResponse(400, null, "Invalid product ID", false));
  }

  const recommendations = await ProductsServices.getProductRecommendations(product_id, {
    page: parseInt(page, 10),
    per_page: parseInt(per_page, 10)
  });

  res.json(new ApiResponse(200, recommendations, "Product recommendations fetched successfully", true));
});

const checkProductPurchased = asyncHandler(async (req, res) => {
  const { product_id } = req.query;
  const userId = req.user?._id;

  if (!product_id) {
    return res.json(new ApiResponse(400, null, "Product ID is required", false));
  }

  if (!mongoose.Types.ObjectId.isValid(product_id)) {
    return res.json(new ApiResponse(400, null, "Invalid product ID", false));
  }

  if (!userId) {
    return res.json(new ApiResponse(401, null, "User not authenticated", false));
  }

  const isPurchased = await ProductsServices.checkProductPurchased(product_id, userId);

  res.json(new ApiResponse(200, { 
    is_purchased: isPurchased,
    product_id: product_id 
  }, isPurchased ? "Product has been purchased" : "Product not purchased", true));
});

const getProductsByAdmin = asyncHandler(async (req, res) => {
  const adminId = req.admin._id;
  if (!adminId) {
    return res.json(new ApiResponse(404, null, "Admin not found", false));
  }

  const { page = 1, per_page = 10, search } = req.query;

  const products = await ProductsServices.getProductsByAdmin({
    id: adminId,
    page,
    per_page,
    search,
  });

  res.json(
    new ApiResponse(200, products, "Product fetched successfully", true)
  );
});

const bulkCreateProducts = asyncHandler(async (req, res) => {
  const products = req.body;
  const adminId = req.admin._id;

  if (!adminId) {
    return res
      .status(400)
      .json(new ApiResponse(400, null, "Admin not found", false));
  }

  if (!products?.length) {
    return res
      .status(400)
      .json(new ApiResponse(400, null, "No products provided", false));
  }

  const result = await ProductsServices.bulkCreateProducts(products, adminId);

  res
    .status(207)
    .json(new ApiResponse(207, result, "Batch processing completed", true));
});

const bulkUpdateProducts = asyncHandler(async (req, res) => {
  const { productIds, updates } = req.body;

  if (!Array.isArray(productIds) || productIds.length === 0) {
    return res
      .status(400)
      .json(new ApiResponse(400, null, "productIds must be a non-empty array", false));
  }

  // Validate all IDs are valid ObjectIds
  const invalidIds = productIds.filter((id) => !mongoose.Types.ObjectId.isValid(id));
  if (invalidIds.length > 0) {
    return res
      .status(400)
      .json(new ApiResponse(400, null, `Invalid product IDs: ${invalidIds.join(", ")}`, false));
  }

  if (!updates || typeof updates !== "object" || Object.keys(updates).length === 0) {
    return res
      .status(400)
      .json(new ApiResponse(400, null, "updates must be a non-empty object", false));
  }

  // Only allow status and inventory fields
  const allowedFields = ["status", "inventory"];
  const updateKeys = Object.keys(updates);
  const disallowedKeys = updateKeys.filter((k) => !allowedFields.includes(k));
  if (disallowedKeys.length > 0) {
    return res
      .status(400)
      .json(new ApiResponse(400, null, `Disallowed fields: ${disallowedKeys.join(", ")}. Only status and inventory are allowed.`, false));
  }

  // Validate field values
  if (updates.status !== undefined && !["published", "draft"].includes(updates.status)) {
    return res
      .status(400)
      .json(new ApiResponse(400, null, "status must be 'published' or 'draft'", false));
  }
  if (updates.inventory !== undefined && ![0, 1].includes(updates.inventory)) {
    return res
      .status(400)
      .json(new ApiResponse(400, null, "inventory must be 0 or 1", false));
  }

  const result = await Product.updateMany(
    { _id: { $in: productIds } },
    { $set: updates }
  );

  res.json(
    new ApiResponse(200, { updated: result.modifiedCount, productIds }, "Products updated successfully", true)
  );
});

const os = require("os");
const path = require("path");
const fs = require("fs/promises");
const { uploadPDF } = require("../../utils/upload/index.js");

// Helper: Convert array of objects to CSV
function convertToCSV(arr) {
  if (!arr.length) return "";
  const header = Object.keys(arr[0]).join(",");
  const rows = arr.map((obj) =>
    Object.values(obj)
      .map((v) => (typeof v === "string" ? `"${v.replace(/"/g, '""')}"` : v))
      .join(",")
  );
  return [header, ...rows].join("\n");
}

// Helper: Convert array of objects to XLSX using xlsx library
function convertToXLSX(arr) {
  const ws = XLSX.utils.json_to_sheet(arr);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Products");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

const exportProducts = asyncHandler(async (req, res) => {
  const fileType = req.query.fileType?.toLowerCase() || "xlsx";
  const startDate = req.query.start_date
    ? new Date(req.query.start_date)
    : null;
  const endDate = req.query.end_date ? new Date(req.query.end_date) : null;

  const filter = {};
  if (startDate && endDate) {
    filter.createdAt = { $gte: startDate, $lte: endDate };
  } else if (startDate) {
    filter.createdAt = { $gte: startDate };
  } else if (endDate) {
    filter.createdAt = { $lte: endDate };
  }

  const products = await Product.aggregate([
    { $match: filter },
    {
      $lookup: {
        from: "subcategories",
        localField: "sub_category",
        foreignField: "_id",
        as: "subCategoryData",
      },
    },
    {
      $addFields: {
        categoryId: { $arrayElemAt: ["$subCategoryData.category", 0] }
      }
    },
    {
      $lookup: {
        from: "categories",
        localField: "categoryId",
        foreignField: "_id",
        as: "categoryData",
      },
    },
    {
      $lookup: {
        from: "brands",
        localField: "brand",
        foreignField: "_id",
        as: "brandData",
      },
    },
    {
      $addFields: {
        sub_category_name: { $arrayElemAt: ["$subCategoryData.name", 0] },
        category_name: { $arrayElemAt: ["$categoryData.name", 0] },
        brand_name: { $arrayElemAt: ["$brandData.name", 0] },
      },
    },
    {
      $project: {
        subCategoryData: 0,
        categoryData: 0,
        brandData: 0,
        categoryId: 0,
      },
    },
  ]);

  // Flatten variants for export
  const serializedProducts = products.flatMap((p) => {
    const { __v, _id, createdAt, updatedAt, variants, sub_category, brand, ...rest } = p;
    
    // Handle price conversion more robustly
    const handlePrice = (priceField) => {
      if (!priceField) return priceField;
      if (typeof priceField === 'object' && priceField.$numberDecimal) {
        return parseFloat(priceField.$numberDecimal);
      }
      if (typeof priceField === 'object' && priceField.toString) {
        return parseFloat(priceField.toString());
      }
      return priceField;
    };

    const baseProductData = {
      id: p._id.toString(),
      createdAt: createdAt?.toISOString(),
      updatedAt: updatedAt?.toISOString(),
      ...rest,
      price: handlePrice(p.price),
      discounted_price: handlePrice(p.discounted_price),
      category_name: p.category_name || "",
      sub_category_name: p.sub_category_name || "",
      brand_name: p.brand_name || "",
    };
    
    if (Array.isArray(variants) && variants.length > 0) {
      return variants.map((variant) => ({
        ...baseProductData,
        variant_sku: variant.sku || "",
        variant_name: variant.name || "",
        variant_color: variant.color || "",
        variant_color_name: variant.color_name || "",
        variant_attributes: JSON.stringify(variant.attributes || {}),
        variant_price: handlePrice(variant.price),
        variant_discounted_price: handlePrice(variant.discounted_price),
        variant_price_tiers: Array.isArray(variant.price_tiers) ? JSON.stringify(variant.price_tiers) : "",
        variant_inventory: variant.inventory || "",
        variant_expiry_date: variant.expiry_date ? new Date(variant.expiry_date).toISOString().split('T')[0] : "",
        variant_images: Array.isArray(variant.images)
          ? variant.images.join("|")
          : "",
      }));
    } else {
      return [
        {
          ...baseProductData,
          variant_sku: "",
          variant_name: "",
          variant_color: "",
          variant_color_name: "",
          variant_attributes: "",
          variant_price: "",
          variant_discounted_price: "",
          variant_price_tiers: "",
          variant_inventory: "",
          variant_expiry_date: "",
          variant_images: "",
        },
      ];
    }
  });

  let buffer;
  let mimeType = "";
  const currentDate = new Date().toISOString().split("T")[0]; // YYYY-MM-DD format
  const currentTime = new Date()
    .toTimeString()
    .split(" ")[0]
    .replace(/:/g, "-"); // HH-MM-SS format
  let filename = `products_export_${currentDate}_${currentTime}.${fileType}`;

  if (fileType === "csv") {
    const content = convertToCSV(serializedProducts);
    buffer = Buffer.from(content, "utf-8");
    mimeType = "text/csv";
  } else if (fileType === "xlsx") {
    buffer = convertToXLSX(serializedProducts);
    mimeType =
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  } else {
    return res
      .status(400)
      .json(new ApiResponse(400, null, "Unsupported file type", false));
  }

  const tempDir = os.tmpdir();
  const tempFilePath = path.join(tempDir, filename);
  await fs.writeFile(tempFilePath, buffer);

  const url = await uploadPDF(tempFilePath, "exports");

  return res
    .status(200)
    .json(
      new ApiResponse(
        200,
        { url, mimeType, filename },
        "Products exported and uploaded successfully",
        true
      )
    );
});

const generateSampleFile = asyncHandler(async (req, res) => {
  const fileType = req.query.fileType?.toLowerCase() || "xlsx";

  try {
    // Fetch all categories and sub-categories for dropdown options
    const Category = require("../../models/categoryModel.js");
    const SubCategory = require("../../models/subCategoryModel.js");

    const categories = await Category.find({ is_active: true }).lean();
    const subCategories = await SubCategory.find({ is_active: true })
      .populate("category")
      .lean();

    // Create category and sub-category mappings with null checks
    const categoryOptions = categories
      .map((cat) => `${cat.name} (${cat._id})`)
      .join(" | ");
    const subCategoryOptions = subCategories
      .filter((subCat) => subCat.category && subCat.category._id) // Filter out sub-categories without valid categories
      .map((subCat) => `${subCat.name} (${subCat._id})`)
      .join(" | ");

    // Create column headers with dropdown options
    const columnHeaders = {
      name: "Product Name (Required)",
      small_description: "Small Description (Required)",
      full_description: "Full Description (Optional)",
      price: "Price (Required) - Number only, no currency symbols",
      discounted_price: "Discounted Price (Optional) - Number only",
      inventory: "Inventory (Optional) - Number",
      tags: "Tags (Optional) - Comma separated",
      is_best_seller: "Is Best Seller (Optional) - 'true' or 'false'",
      is_imported_picks: "Is Imported Picks (Optional) - 'true' or 'false'",
      is_bakery: "Is Bakery (Optional) - 'true' or 'false'",
      celiacFriendly: "Celiac Friendly (Optional) - 'true' or 'false'",
      sub_category: `Sub Category (Required) - Select from: ${subCategoryOptions}`,
      category: `Category (Optional) - Select from: ${categoryOptions}`,
      manufacturer: "Manufacturer (Optional)",
      consumed_type: "Consumed Type (Optional)",
      expiry_date: "Expiry Date (Optional) - YYYY-MM-DD format",
      brand: "Brand ID (Optional)",
      meta_data: 'Meta Data (Optional) - JSON format: {"key": "value"}',
      // Variant fields
      variant_sku: "Variant SKU (Required if product has variants)",
      variant_name: "Variant Name (Optional)",
      variant_attributes: "Variant Attributes (Optional) - JSON format",
      variant_price: "Variant Price (Required if product has variants)",
      variant_discounted_price: "Variant Discounted Price (Optional)",
      variant_price_tiers: "Variant Price Tiers (Optional) - JSON format: [{\"quantity\": 4, \"price\": 410}]",
      variant_inventory: "Variant Inventory (Optional)",
      variant_expiry_date: "Variant Expiry Date (Optional) - YYYY-MM-DD format",
      variant_images:
        "Variant Images (Optional) - Pipe separated: image1.jpg|image2.jpg",
    };

    // Create instructions sheet
    const instructions = [
      {
        field: "Required Fields",
        description: "These fields must be filled",
        example: "name, price, sub_category",
      },
      {
        field: "Optional Fields",
        description: "These fields can be left empty",
        example: "discounted_price, tags, meta_data",
      },
      {
        field: "Creating Dropdowns",
        description: "To create dropdowns for categories and sub-categories:",
        example:
          "1. Select the column 2. Data > Data Validation > List 3. Source: =Categories or =SubCategories",
      },
      {
        field: "sub_category",
        description: "Select from the dropdown options provided",
        example: "Use the exact format: SubCategory Name (ID)",
      },
      {
        field: "category",
        description: "Select from the dropdown options provided",
        example: "Use the exact format: Category Name (ID)",
      },
      {
        field: "price",
        description: "Must be a number (no currency symbols)",
        example: "1000 (not $1000)",
      },
      {
        field: "is_best_seller",
        description: "Must be 'true' or 'false' (string)",
        example: "true or false",
      },
      {
        field: "is_imported_picks",
        description: "Must be 'true' or 'false' (string)",
        example: "true or false",
      },
      {
        field: "is_bakery",
        description: "Must be 'true' or 'false' (string)",
        example: "true or false",
      },
      {
        field: "tags",
        description: "Comma-separated values",
        example: "tag1,tag2,tag3",
      },
      {
        field: "meta_data",
        description: "Valid JSON format",
        example: '{"key": "value"}',
      },
      {
        field: "variant_*",
        description: "Only fill if product has variants",
        example: "Leave empty for simple products",
      },
      {
        field: "Excel Dropdown Setup",
        description: "Manual dropdown creation steps:",
        example:
          "1. Go to Data tab 2. Click Data Validation 3. Select 'List' 4. Reference: =Categories or =SubCategories",
      },
    ];

    let buffer;
    let mimeType = "";
    const currentDate = new Date().toISOString().split("T")[0]; // YYYY-MM-DD format
    const currentTime = new Date()
      .toTimeString()
      .split(" ")[0]
      .replace(/:/g, "-"); // HH-MM-SS format
    let filename = `product_template_${currentDate}_${currentTime}.${fileType}`;

    if (fileType === "csv") {
      const headers = Object.keys(columnHeaders);
      const content = headers.join(",") + "\n";
      buffer = Buffer.from(content, "utf-8");
      mimeType = "text/csv";
    } else if (fileType === "xlsx") {
      // Create workbook with just one sheet
      const wb = XLSX.utils.book_new();

      // Create the main data with sample rows for dropdown validation
      const categoryIds = categories.map((cat) => `${cat.name} (${cat._id})`);
      const subCategoryIds = subCategories
        .filter((subCat) => subCat.category && subCat.category._id)
        .map((subCat) => `${subCat.name} (${subCat._id})`);

      // Create sample data with dropdown options in the cells
      const sampleData = [
        {
          name: "Product Name (Required)",
          small_description: "Small Description (Required)",
          full_description: "Full Description (Optional)",
          price: "Price (Required) - Number only",
          discounted_price: "Discounted Price (Optional)",
          inventory: "Inventory (Optional) - Number",
          tags: "Tags (Optional) - Comma separated",
          is_best_seller: "Is Best Seller (Optional) - 'true' or 'false'",
          is_imported_picks: "Is Imported Picks (Optional) - 'true' or 'false'",
          is_bakery: "Is Bakery (Optional) - 'true' or 'false'",
          celiacFriendly: "Celiac Friendly (Optional) - 'true' or 'false'",
          sub_category: `Sub Category (Required) - Select from: ${subCategoryIds.join(
            " | "
          )}`,
          category: `Category (Optional) - Select from: ${categoryIds.join(
            " | "
          )}`,
          manufacturer: "Manufacturer (Optional)",
          consumed_type: "Consumed Type (Optional)",
          expiry_date: "Expiry Date (Optional) - YYYY-MM-DD",
          brand: "Brand ID (Optional)",
          meta_data: "Meta Data (Optional) - JSON format",
          variant_sku: "Variant SKU (Required if variants)",
          variant_name: "Variant Name (Optional)",
          variant_attributes: "Variant Attributes (Optional) - JSON",
          variant_price: "Variant Price (Required if variants)",
          variant_discounted_price: "Variant Discounted Price (Optional)",
          variant_price_tiers: "Variant Price Tiers (Optional) - JSON format",
          variant_inventory: "Variant Inventory (Optional)",
          variant_expiry_date: "Variant Expiry Date (Optional) - YYYY-MM-DD format",
          variant_images: "Variant Images (Optional) - Pipe separated",
        },
        {
          name: "",
          small_description: "",
          full_description: "",
          price: "",
          discounted_price: "",
          inventory: "",
          tags: "",
          is_best_seller: "",
          is_imported_picks: "",
          is_bakery: "",
          celiacFriendly: "",
          sub_category: "",
          category: "",
          manufacturer: "",
          consumed_type: "",
          expiry_date: "",
          brand: "",
          meta_data: "",
          variant_sku: "",
          variant_name: "",
          variant_attributes: "",
          variant_price: "",
          variant_discounted_price: "",
          variant_price_tiers: "",
          variant_inventory: "",
          variant_expiry_date: "",
          variant_images: "",
        },
      ];

      // Create the worksheet
      const ws = XLSX.utils.json_to_sheet(sampleData);

      // Add data validation for dropdowns
      ws["!dataValidation"] = {
        "I2:I1000": {
          // sub_category column
          type: "list",
          formula1: `"${subCategoryIds.join(",")}"`,
          allowBlank: false,
          showErrorMessage: true,
          errorTitle: "Invalid Sub-Category",
          error: "Please select a valid sub-category from the dropdown list.",
        },
        "J2:J1000": {
          // category column
          type: "list",
          formula1: `"${categoryIds.join(",")}"`,
          allowBlank: true,
          showErrorMessage: true,
          errorTitle: "Invalid Category",
          error: "Please select a valid category from the dropdown list.",
        },
      };

      XLSX.utils.book_append_sheet(wb, ws, "Product Template");

      buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
      mimeType =
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    } else {
      return res.json(
        new ApiResponse(400, null, "Unsupported file type", false)
      );
    }

    const tempDir = os.tmpdir();
    const tempFilePath = path.join(tempDir, filename);
    await fs.writeFile(tempFilePath, buffer);

    const url = await uploadPDF(tempFilePath, "exports");

    return res.json(
      new ApiResponse(
        200,
        {
          url,
          mimeType,
          filename,
          categories: categories.length,
          subCategories: subCategories.length,
          instructions:
            "Check the Instructions sheet for detailed guidance. Use Categories and Sub-Categories sheets to create dropdowns manually.",
          columns: Object.keys(columnHeaders).length,
          dropdownSetup:
            "To create dropdowns: 1. Select category/sub-category column 2. Data > Data Validation > List 3. Source: =Categories or =SubCategories",
        },
        "Product template file generated successfully",
        true
      )
    );
  } catch (error) {
    console.error("Template file generation error:", error);
    return res.json(
      new ApiResponse(
        500,
        null,
        `Template file generation failed: ${error.message}`,
        false
      )
    );
  }
});

/**
 * Migrate all images of a product to Cloudinary
 * Takes all images (banner_image, images array, variant images) and re-uploads them to Cloudinary
 */
const migrateProductImagesToCloudinary = asyncHandler(async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.json(new ApiResponse(400, null, "Invalid product ID", false));
  }

  const product = await Product.findById(id);
  if (!product) {
    return res.json(new ApiResponse(404, null, "Product not found", false));
  }

  const cloudinaryFolder = "products";
  const migrationResults = {
    banner_image: { old: null, new: null, status: "skipped" },
    images: [],
    variants: [],
  };

  try {
    // Migrate banner_image
    if (product.banner_image && !product.banner_image.includes("res.cloudinary.com")) {
      migrationResults.banner_image.old = product.banner_image;
      const newBannerUrl = await uploadFromUrl(product.banner_image, cloudinaryFolder);
      product.banner_image = newBannerUrl;
      migrationResults.banner_image.new = newBannerUrl;
      migrationResults.banner_image.status = "migrated";
    } else if (product.banner_image) {
      migrationResults.banner_image.status = "already_cloudinary";
    }

    // Migrate product images array
    if (Array.isArray(product.images) && product.images.length > 0) {
      const newImages = [];
      for (const imgUrl of product.images) {
        const imageResult = { old: imgUrl, new: null, status: "skipped" };
        
        if (imgUrl && !imgUrl.includes("res.cloudinary.com")) {
          const newUrl = await uploadFromUrl(imgUrl, cloudinaryFolder);
          newImages.push(newUrl);
          imageResult.new = newUrl;
          imageResult.status = "migrated";
        } else if (imgUrl) {
          newImages.push(imgUrl);
          imageResult.status = "already_cloudinary";
        }
        
        migrationResults.images.push(imageResult);
      }
      product.images = newImages;
    }

    // Migrate variant images
    if (Array.isArray(product.variants) && product.variants.length > 0) {
      for (let i = 0; i < product.variants.length; i++) {
        const variant = product.variants[i];
        const variantResult = {
          variant_sku: variant.sku,
          images: [],
        };

        if (Array.isArray(variant.images) && variant.images.length > 0) {
          const newVariantImages = [];
          for (const imgUrl of variant.images) {
            const imageResult = { old: imgUrl, new: null, status: "skipped" };
            
            if (imgUrl && !imgUrl.includes("res.cloudinary.com")) {
              const newUrl = await uploadFromUrl(imgUrl, cloudinaryFolder);
              newVariantImages.push(newUrl);
              imageResult.new = newUrl;
              imageResult.status = "migrated";
            } else if (imgUrl) {
              newVariantImages.push(imgUrl);
              imageResult.status = "already_cloudinary";
            }
            
            variantResult.images.push(imageResult);
          }
          product.variants[i].images = newVariantImages;
        }
        
        migrationResults.variants.push(variantResult);
      }
    }

    // Save the updated product
    await product.save();

    // Count migrated images
    const totalMigrated = 
      (migrationResults.banner_image.status === "migrated" ? 1 : 0) +
      migrationResults.images.filter(img => img.status === "migrated").length +
      migrationResults.variants.reduce((acc, v) => acc + v.images.filter(img => img.status === "migrated").length, 0);

    res.json(
      new ApiResponse(
        200,
        {
          product_id: product._id,
          product_name: product.name,
          total_images_migrated: totalMigrated,
          migration_details: migrationResults,
        },
        `Successfully migrated ${totalMigrated} image(s) to Cloudinary`,
        true
      )
    );
  } catch (error) {
    res.json(
      new ApiResponse(
        500,
        { error: error.message, partial_results: migrationResults },
        "Error during image migration",
        false
      )
    );
  }
});

/**
 * Migrate all images of ALL products to Cloudinary (bulk operation)
 * Use with caution - this can take a long time for large catalogs
 */
const migrateAllProductsImagesToCloudinary = asyncHandler(async (req, res) => {
  const { limit = 10 } = req.query; // Default to 10 products at a time to avoid timeout

  const cloudinaryFolder = "products";
  
  // Find products that have images NOT on Cloudinary
  const products = await Product.find({
    $or: [
      { banner_image: { $exists: true, $ne: null, $not: /res\.cloudinary\.com/ } },
      { images: { $elemMatch: { $not: /res\.cloudinary\.com/ } } },
      { "variants.images": { $elemMatch: { $not: /res\.cloudinary\.com/ } } },
    ],
  }).limit(parseInt(limit, 10));

  if (products.length === 0) {
    return res.json(
      new ApiResponse(200, { migrated_count: 0 }, "All product images are already on Cloudinary", true)
    );
  }

  const results = {
    total_products_processed: 0,
    total_images_migrated: 0,
    products: [],
  };

  for (const product of products) {
    const productResult = {
      product_id: product._id,
      product_name: product.name,
      images_migrated: 0,
      errors: [],
    };

    try {
      // Migrate banner_image
      if (product.banner_image && !product.banner_image.includes("res.cloudinary.com")) {
        product.banner_image = await uploadFromUrl(product.banner_image, cloudinaryFolder);
        productResult.images_migrated++;
      }

      // Migrate product images array
      if (Array.isArray(product.images) && product.images.length > 0) {
        const newImages = [];
        for (const imgUrl of product.images) {
          if (imgUrl && !imgUrl.includes("res.cloudinary.com")) {
            const newUrl = await uploadFromUrl(imgUrl, cloudinaryFolder);
            newImages.push(newUrl);
            productResult.images_migrated++;
          } else if (imgUrl) {
            newImages.push(imgUrl);
          }
        }
        product.images = newImages;
      }

      // Migrate variant images
      if (Array.isArray(product.variants) && product.variants.length > 0) {
        for (let i = 0; i < product.variants.length; i++) {
          const variant = product.variants[i];
          if (Array.isArray(variant.images) && variant.images.length > 0) {
            const newVariantImages = [];
            for (const imgUrl of variant.images) {
              if (imgUrl && !imgUrl.includes("res.cloudinary.com")) {
                const newUrl = await uploadFromUrl(imgUrl, cloudinaryFolder);
                newVariantImages.push(newUrl);
                productResult.images_migrated++;
              } else if (imgUrl) {
                newVariantImages.push(imgUrl);
              }
            }
            product.variants[i].images = newVariantImages;
          }
        }
      }

      await product.save();
      results.total_products_processed++;
      results.total_images_migrated += productResult.images_migrated;
    } catch (error) {
      productResult.errors.push(error.message);
    }

    results.products.push(productResult);
  }

  // Count remaining products to migrate
  const remainingCount = await Product.countDocuments({
    $or: [
      { banner_image: { $exists: true, $ne: null, $not: /res\.cloudinary\.com/ } },
      { images: { $elemMatch: { $not: /res\.cloudinary\.com/ } } },
      { "variants.images": { $elemMatch: { $not: /res\.cloudinary\.com/ } } },
    ],
  });

  results.remaining_products = remainingCount;

  res.json(
    new ApiResponse(
      200,
      results,
      `Migrated ${results.total_images_migrated} images from ${results.total_products_processed} products. ${remainingCount} products remaining.`,
      true
    )
  );
});

module.exports = {
  getAllProducts,
  getProductById,
  createProduct,
  updateProduct,
  deleteProduct,
  deleteVariant,
  getProductRecommendations,
  checkProductPurchased,
  getProductsByAdmin,
  bulkCreateProducts,
  bulkUpdateProducts,
  exportProducts,
  generateSampleFile,
  migrateProductImagesToCloudinary,
  migrateAllProductsImagesToCloudinary,
};
