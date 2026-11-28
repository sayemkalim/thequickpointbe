const { asyncHandler } = require("../../common/asyncHandler");
const ApiResponse = require("../../utils/ApiResponse");
const FranchiseService = require("../../services/franchise/index");
const Franchise = require("../../models/franchiseModel");

/**
 * Public: Find nearest active outlets by location coordinates
 */
const getNearbyOutlets = asyncHandler(async (req, res) => {
  const { longitude, latitude, radiusKm, items } = req.query;

  if (!longitude || !latitude) {
    return res
      .status(400)
      .json(new ApiResponse(400, null, "Longitude and latitude query parameters are required", false));
  }

  let parsedItems = null;
  if (items) {
    try {
      parsedItems = typeof items === "string" ? JSON.parse(items) : items;
    } catch (e) {
      // Ignored if invalid json
    }
  }

  const outlets = await FranchiseService.findNearestOutlets({
    longitude: Number(longitude),
    latitude: Number(latitude),
    radiusKm: radiusKm ? Number(radiusKm) : null,
    items: parsedItems,
  });

  return res.status(200).json(
    new ApiResponse(200, outlets, `Found ${outlets.length} eligible outlets nearby.`, true)
  );
});

/**
 * Public: Scan Outlet QR Code (Locked Outlet flow)
 * Returns outlet details and marks flow as locked to this outlet
 */
const scanOutletQr = asyncHandler(async (req, res) => {
  const { token } = req.params;

  try {
    let outlet = await FranchiseService.getByQrToken(token);
    outlet = await FranchiseService.ensureValidQr(outlet.toObject ? outlet.toObject() : outlet);
    return res.status(200).json(
      new ApiResponse(
        200,
        {
          outlet,
          isQrLocked: false,
          pickupAddress: outlet.address,
        },
        `Connected to ${outlet.name}. Store connected.`,
        true
      )
    );
  } catch (error) {
    return res.status(404).json(new ApiResponse(404, null, error.message, false));
  }
});

/**
 * Public & Admin: List outlets with optional status & search filter
 */
const listOutlets = asyncHandler(async (req, res) => {
  const { search, isActive, status } = req.query;
  const filter = {};

  if (status && status !== "all") {
    filter.status = status;
  } else if (isActive !== undefined && isActive !== "all" && isActive !== "") {
    filter.status = isActive === "true" || isActive === true ? "active" : "inactive";
  } else if (!req.admin && !status && isActive === undefined) {
    // If called unauthenticated by public customer app without params, default to active
    filter.status = "active";
  }

  if (search && String(search).trim()) {
    const s = String(search).trim();
    filter.$or = [
      { name: { $regex: s, $options: "i" } },
      { code: { $regex: s, $options: "i" } },
      { "address.city": { $regex: s, $options: "i" } },
    ];
  }

  const outlets = await Franchise.find(filter)
    .select("-ownerAdmin")
    .sort({ name: 1 })
    .lean();

  const sanitizedOutlets = await Promise.all(
    outlets.map((outlet) => FranchiseService.ensureValidQr(outlet))
  );

  return res.status(200).json(
    new ApiResponse(200, sanitizedOutlets, "Outlets fetched successfully", true)
  );
});

/**
 * Public: Get single outlet by ID
 */
const getOutletById = asyncHandler(async (req, res) => {
  let outlet = await Franchise.findById(req.params.id).lean();
  if (!outlet) {
    return res.status(404).json(new ApiResponse(404, null, "Outlet not found", false));
  }
  outlet = await FranchiseService.ensureValidQr(outlet);
  return res.status(200).json(new ApiResponse(200, outlet, "Outlet details fetched", true));
});

/**
 * Admin: Create new franchise outlet
 */
const createFranchise = asyncHandler(async (req, res) => {
  try {
    const franchise = await FranchiseService.createFranchise(req.body);
    return res.status(201).json(
      new ApiResponse(201, franchise, "Franchise outlet created successfully", true)
    );
  } catch (error) {
    return res.status(400).json(new ApiResponse(400, null, error.message, false));
  }
});

/**
 * Admin: Update franchise outlet
 */
const updateFranchise = asyncHandler(async (req, res) => {
  try {
    const adminId = req.admin?._id || req.admin?.id || null;
    const franchise = await FranchiseService.updateFranchise(
      req.params.id,
      req.body,
      adminId
    );
    return res.status(200).json(
      new ApiResponse(200, franchise, "Franchise outlet updated successfully", true)
    );
  } catch (error) {
    const statusCode = error.message.includes("not found") ? 404 : 400;
    return res.status(statusCode).json(new ApiResponse(statusCode, null, error.message, false));
  }
});

/**
 * Admin: Delete or Deactivate franchise outlet
 * Query params: ?hard=true for permanent deletion (default: soft-delete/deactivate)
 */
const deleteFranchise = asyncHandler(async (req, res) => {
  try {
    const hardDelete = req.query.hard === "true" || req.query.permanent === "true" || req.query.force === "true";
    const result = await FranchiseService.deleteFranchise(req.params.id, { hardDelete });
    return res.status(200).json(
      new ApiResponse(200, result, result.message, true)
    );
  } catch (error) {
    const statusCode = error.message.includes("not found") ? 404 : 400;
    return res.status(statusCode).json(new ApiResponse(statusCode, null, error.message, false));
  }
});

/**
 * Admin: Regenerate QR Code for outlet
 */
const regenerateQrCode = asyncHandler(async (req, res) => {
  try {
    const franchise = await FranchiseService.regenerateQr(req.params.id);
    return res.status(200).json(
      new ApiResponse(200, franchise, "QR code regenerated successfully", true)
    );
  } catch (error) {
    return res.status(400).json(new ApiResponse(400, null, error.message, false));
  }
});

/**
 * Franchise Owner / Admin: Set outlet GPS coordinates directly from store
 * Allows outlet manager to click "Set Store Location" from physical shop
 */
const updateOutletLocation = asyncHandler(async (req, res) => {
  try {
    const { id } = req.params;
    const { latitude, longitude } = req.body;

    // Security check: If caller is franchise_owner, verify they own this outlet
    if (req.admin.role === "franchise_owner") {
      if (!req.admin.franchise || String(req.admin.franchise) !== String(id)) {
        return res.status(403).json(
          new ApiResponse(403, null, "Unauthorized: You can only set coordinates for your assigned outlet.", false)
        );
      }
    }

    const franchise = await FranchiseService.updateLocation(id, { latitude, longitude });
    return res.status(200).json(
      new ApiResponse(200, franchise, "Outlet GPS location set successfully", true)
    );
  } catch (error) {
    const statusCode = error.message.includes("not found") ? 404 : 400;
    return res.status(statusCode).json(new ApiResponse(statusCode, null, error.message, false));
  }
});

/**
 * Get sales summary for Franchise Details view
 */
const getFranchiseSalesSummary = asyncHandler(async (req, res) => {
  const mongoose = require("mongoose");
  const CounterBill = require("../../models/counterBillModel");
  const Order = require("../../models/orderModel");

  const franchiseId = req.scopedFranchiseId || req.params.id;
  const { startDate, endDate } = req.query;

  const matchTime = {};
  if (startDate) matchTime.$gte = new Date(startDate);
  if (endDate) {
    const eDate = new Date(endDate);
    eDate.setHours(23, 59, 59, 999);
    matchTime.$lte = eDate;
  }

  const billMatch = { franchise: new mongoose.Types.ObjectId(franchiseId) };
  const orderMatch = {
    franchise: new mongoose.Types.ObjectId(franchiseId),
    paymentStatus: "completed",
    status: { $nin: ["cancelled", "refunded"] },
  };

  if (Object.keys(matchTime).length > 0) {
    billMatch.createdAt = matchTime;
    orderMatch.createdAt = matchTime;
  }

  const [walkInBills, onlineOrders] = await Promise.all([
    CounterBill.find(billMatch).lean(),
    Order.find(orderMatch).lean(),
  ]);

  const walkInSalesAmount = walkInBills.reduce((sum, b) => sum + (Number(b.grand_total) || 0), 0);
  const onlineSalesAmount = onlineOrders.reduce((sum, o) => sum + (Number(o.totalAmount) || 0), 0);

  const summary = {
    walkInSales: {
      totalBills: walkInBills.length,
      totalAmount: Number(walkInSalesAmount.toFixed(2)),
    },
    onlineSales: {
      totalOrders: onlineOrders.length,
      totalAmount: Number(onlineSalesAmount.toFixed(2)),
    },
    totalSalesAmount: Number((walkInSalesAmount + onlineSalesAmount).toFixed(2)),
  };

  return res.status(200).json(
    new ApiResponse(200, summary, "Franchise sales summary fetched successfully.", true)
  );
});

/**
 * Stock summary for Franchise Details view
 */
const getFranchiseStockSummary = asyncHandler(async (req, res) => {
  const FranchiseInventory = require("../../models/franchiseInventoryModel");
  const franchiseId = req.scopedFranchiseId || req.params.id;

  const inventory = await FranchiseInventory.find({ franchise: franchiseId })
    .populate("product", "name sku unit price image images")
    .lean();

  const totalStock = inventory.reduce((sum, i) => sum + (Number(i.quantity_on_hand) || 0), 0);
  const lowStockItems = inventory.filter((i) => (i.quantity_on_hand || 0) <= (i.low_stock_threshold || 10));

  const summary = {
    totalItems: inventory.length,
    totalStockPieces: totalStock,
    lowStockCount: lowStockItems.length,
    items: inventory,
  };

  return res.status(200).json(
    new ApiResponse(200, summary, "Franchise stock summary fetched successfully.", true)
  );
});

module.exports = {
  getNearbyOutlets,
  scanOutletQr,
  listOutlets,
  getOutletById,
  createFranchise,
  updateFranchise,
  deleteFranchise,
  regenerateQrCode,
  updateOutletLocation,
  getFranchiseSalesSummary,
  getFranchiseStockSummary,
};
