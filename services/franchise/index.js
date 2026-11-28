const QRCode = require("qrcode");
const crypto = require("crypto");
const Franchise = require("../../models/franchiseModel");
const FranchiseInventory = require("../../models/franchiseInventoryModel");
const StoreSettings = require("../../models/storeSettingsModel");
const Product = require("../../models/productsModel");

class FranchiseService {
  /**
   * Generates a QR code data URI and public link for an outlet
   */
  async generateQrForFranchise(franchise) {
    const qrToken =
      franchise.qrToken ||
      `OUT_${franchise.code}_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    
    let customerFrontendUrl =
      process.env.STORE_FRONTEND_URL ||
      process.env.FRONTEND_URL ||
      "https://www.thequickpoint.com";
    if (!customerFrontendUrl || customerFrontendUrl.includes("example.com")) {
      customerFrontendUrl = "https://www.thequickpoint.com";
    }
    const cleanBaseUrl = customerFrontendUrl.replace(/\/+$/, "");
    const qrPublicUrl = `${cleanBaseUrl}/store/${qrToken}`;

    const qrCodeDataUrl = await QRCode.toDataURL(qrPublicUrl, {
      errorCorrectionLevel: "H",
      type: "image/png",
      margin: 2,
      width: 300,
    });

    franchise.qrToken = qrToken;
    franchise.qrPublicUrl = qrPublicUrl;
    franchise.qrCodeUrl = qrCodeDataUrl;

    return { qrToken, qrPublicUrl, qrCodeDataUrl };
  }

  /**
   * Create a new dairy franchise outlet
   */
  async createFranchise(data) {
    const {
      name,
      code,
      phone,
      email,
      address,
      longitude,
      latitude,
      radiusKm,
      ownerAdmin,
      commissionOverride,
      operatingHours,
      city,
      pincode,
      status,
      isActive,
    } = data;

    const rawCity = (city || (typeof address === "object" ? address.city : null) || "PATNA").toUpperCase().replace(/[^A-Z]/g, "") || "QP";
    const normalizedCode = (code && String(code).trim() ? String(code).trim() : `QP-${rawCity}-${Math.floor(100 + Math.random() * 900)}`).toUpperCase();

    const existing = await Franchise.findOne({ code: normalizedCode });
    if (existing) {
      throw new Error(`Franchise outlet with code "${normalizedCode}" already exists.`);
    }

    let addressObj = {};
    if (typeof address === "string") {
      addressObj = {
        street: address,
        city: city || "Patna",
        district: city || "Patna",
        state: "Bihar",
        pincode: pincode || "",
      };
    } else if (typeof address === "object" && address !== null) {
      addressObj = { ...address };
      if (city && !addressObj.city) addressObj.city = city;
      if (pincode && !addressObj.pincode) addressObj.pincode = pincode;
    } else {
      addressObj = {
        street: "",
        city: city || "Patna",
        district: city || "Patna",
        state: "Bihar",
        pincode: pincode || "",
      };
    }

    const hasExplicitCoordinates =
      latitude !== undefined &&
      latitude !== null &&
      latitude !== "" &&
      longitude !== undefined &&
      longitude !== null &&
      longitude !== "" &&
      !isNaN(Number(latitude)) &&
      !isNaN(Number(longitude));

    const coordinates = hasExplicitCoordinates
      ? [Number(longitude), Number(latitude)]
      : [85.1376, 25.5941]; // Fallback placeholder coordinates until captured physically

    const franchise = new Franchise({
      name,
      code: normalizedCode,
      slug: normalizedCode.toLowerCase(),
      phone: phone || "",
      email: email || `${normalizedCode.toLowerCase()}@quickpoint.in`,
      address: addressObj,
      location: {
        type: "Point",
        coordinates,
      },
      isLocationVerified: Boolean(hasExplicitCoordinates),
      status: status || (isActive === false ? "inactive" : "active"),
      radiusKm: radiusKm ? Number(radiusKm) : 15,
      ownerAdmin: ownerAdmin || null,
      commissionOverride: commissionOverride || { enabled: false },
      operatingHours: operatingHours || undefined,
    });

    // Generate QR metadata
    await this.generateQrForFranchise(franchise);

    await franchise.save();
    return franchise;
  }

  /**
   * Update existing franchise outlet
   */
  async updateFranchise(id, data, adminId) {
    const franchise = await Franchise.findById(id);
    if (!franchise) {
      throw new Error("Franchise not found");
    }

    const allowedFields = [
      "name",
      "phone",
      "email",
      "status",
      "radiusKm",
      "operatingHours",
      "ownerAdmin",
      "commissionPercentage",
      "commissionOverride",
    ];

    allowedFields.forEach((field) => {
      if (data[field] !== undefined) {
        franchise[field] = data[field];
      }
    });

    if (data.commissionPercentage !== undefined) {
      franchise.commissionPercentage = Math.max(0, Math.min(100, Number(data.commissionPercentage) || 0));
    }

    if (data.isActive !== undefined) {
      franchise.status = data.isActive ? "active" : "inactive";
    }

    if (data.code && data.code.trim().toUpperCase() !== franchise.code) {
      const codeUpper = data.code.trim().toUpperCase();
      const existingCode = await Franchise.findOne({ code: codeUpper, _id: { $ne: id } });
      if (existingCode) {
        throw new Error(`Outlet code "${codeUpper}" is already in use by another outlet`);
      }
      franchise.code = codeUpper;
    }

    if (data.address && typeof data.address === "object") {
      const existingAddress = franchise.address ? (franchise.address.toObject ? franchise.address.toObject() : franchise.address) : {};
      franchise.address = {
        ...existingAddress,
        ...data.address,
      };
    } else if (typeof data.address === "string") {
      franchise.address = {
        ...(franchise.address || {}),
        street: data.address,
      };
    }

    if (data.longitude !== undefined && data.latitude !== undefined) {
      franchise.location = {
        type: "Point",
        coordinates: [Number(data.longitude), Number(data.latitude)],
      };
      franchise.isLocationVerified = true;
    }

    // Commission override update with audit note
    if (data.commissionOverride !== undefined) {
      const oldSetting = franchise.commissionOverride;
      franchise.commissionOverride = data.commissionOverride;

      // Log in StoreSettings audit trail
      try {
        let storeSettings = await StoreSettings.findOne();
        if (!storeSettings) {
          storeSettings = await StoreSettings.create({});
        }
        storeSettings.auditLogs.push({
          changedBy: adminId || null,
          franchise: franchise._id,
          changeType: "franchise_commission",
          previousSetting: oldSetting,
          newSetting: data.commissionOverride,
          note: `Commission override updated for outlet ${franchise.code}`,
        });
        await storeSettings.save();
      } catch (logErr) {
        console.error("Failed to log commission audit:", logErr.message);
      }
    }

    await franchise.save();
    return franchise;
  }

  /**
   * Delete or deactivate franchise outlet
   * @param {string} id - Franchise ObjectId
   * @param {Object} options - { hardDelete: boolean }
   */
  async deleteFranchise(id, options = {}) {
    const franchise = await Franchise.findById(id);
    if (!franchise) {
      throw new Error("Franchise outlet not found");
    }

    if (options.hardDelete) {
      await FranchiseInventory.deleteMany({ franchise: id });
      await Franchise.findByIdAndDelete(id);
      return {
        message: "Franchise outlet permanently deleted",
        id,
        hardDeleted: true,
      };
    }

    // Default: Soft delete / deactivate so historical orders and accounting remain intact
    franchise.status = "inactive";
    await franchise.save();
    return {
      message: "Franchise outlet deactivated successfully",
      franchise,
      hardDeleted: false,
    };
  }

  /**
   * Set physical outlet coordinates (GPS) by Franchise Owner or Central Admin
   */
  async updateLocation(franchiseId, { latitude, longitude }) {
    if (latitude === undefined || longitude === undefined) {
      throw new Error("Both latitude and longitude are required");
    }

    const lat = Number(latitude);
    const lng = Number(longitude);

    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new Error("Valid numerical latitude (-90 to 90) and longitude (-180 to 180) are required");
    }

    const franchise = await Franchise.findById(franchiseId);
    if (!franchise) {
      throw new Error("Franchise outlet not found");
    }

    franchise.location = {
      type: "Point",
      coordinates: [lng, lat],
    };
    franchise.isLocationVerified = true;
    await franchise.save();

    return franchise;
  }

  /**
   * Find nearest eligible outlets using MongoDB 2dsphere proximity search
   * Optionally verifies stock availability for requested items
   */
  async findNearestOutlets({ longitude, latitude, radiusKm = null, items = null }) {
    const lng = Number(longitude);
    const lat = Number(latitude);

    if (isNaN(lng) || isNaN(lat)) {
      throw new Error("Valid longitude and latitude coordinates are required");
    }

    // Determine search radius (query param -> StoreSettings -> default 15km)
    let searchRadius = radiusKm ? Number(radiusKm) : null;
    if (!searchRadius) {
      const settings = await StoreSettings.findOne().lean();
      searchRadius = settings?.defaultRadiusKm || 15;
    }

    const maxDistanceMeters = searchRadius * 1000;

    // 2dsphere $near query
    const nearbyOutlets = await Franchise.find({
      status: "active",
      location: {
        $near: {
          $geometry: {
            type: "Point",
            coordinates: [lng, lat],
          },
          $maxDistance: maxDistanceMeters,
        },
      },
    }).lean();

    if (!items || !Array.isArray(items) || items.length === 0) {
      return nearbyOutlets;
    }

    // Filter outlets by stock availability
    const eligibleOutlets = [];
    for (const outlet of nearbyOutlets) {
      const hasStock = await this.checkOutletStock(outlet._id, items);
      if (hasStock.isAvailable) {
        eligibleOutlets.push({
          ...outlet,
          stockVerified: true,
        });
      }
    }

    return eligibleOutlets;
  }

  /**
   * Check if an outlet has stock for all requested items
   */
  async checkOutletStock(franchiseId, items) {
    const unavailableItems = [];

    for (const item of items) {
      const productId = item.productId || item.product;
      const variantSku = item.variant_sku || null;
      const requestedQty = Number(item.quantity || 1);

      const query = {
        franchise: franchiseId,
        product: productId,
      };
      if (variantSku) {
        query.variant_sku = variantSku;
      }

      const inv = await FranchiseInventory.findOne(query).lean();
      let availableQty = inv
        ? Math.max(0, (inv.quantity_on_hand || 0) - (inv.reserved_quantity || 0))
        : 0;

      // If no outlet inventory record exists, availableQty is strictly 0 (out of stock at this outlet)
      if (!inv) {
        availableQty = 0;
      }

      if (availableQty < requestedQty) {
        unavailableItems.push({
          productId,
          variantSku,
          requestedQuantity: requestedQty,
          availableQuantity: availableQty,
        });
      }
    }

    return {
      isAvailable: unavailableItems.length === 0,
      unavailableItems,
    };
  }

  /**
   * Get outlet by QR code or QR token (locked outlet flow)
   */
  async getByQrToken(token) {
    if (!token) throw new Error("QR token is required");
    const outlet = await Franchise.findOne({
      $or: [{ qrToken: token }, { code: token.toUpperCase() }],
      status: "active",
    });

    if (!outlet) {
      throw new Error("Active outlet not found for this QR code");
    }
    return outlet;
  }

  /**
   * Regenerate QR code for a franchise
   */
  async regenerateQr(franchiseId) {
    const franchise = await Franchise.findById(franchiseId);
    if (!franchise) throw new Error("Franchise not found");

    franchise.qrToken = null; // force new token
    await this.generateQrForFranchise(franchise);
    await franchise.save();
    return franchise;
  }

  /**
   * Ensures an outlet has a valid QR code pointing to production frontend, repairing any legacy example.com links
   */
  async ensureValidQr(outlet) {
    if (!outlet) return outlet;
    const targetBase = (
      process.env.STORE_FRONTEND_URL ||
      process.env.FRONTEND_URL ||
      "https://www.thequickpoint.com"
    ).replace(/\/+$/, "");

    const cleanBase = targetBase.includes("example.com")
      ? "https://www.thequickpoint.com"
      : targetBase;

    const qrToken =
      outlet.qrToken ||
      `OUT_${outlet.code || "QP"}_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

    const expectedPublicUrl = `${cleanBase}/store/${qrToken}`;

    const needsFix =
      !outlet.qrPublicUrl ||
      outlet.qrPublicUrl.includes("example.com") ||
      !outlet.qrCodeUrl ||
      outlet.qrToken !== qrToken;

    if (needsFix) {
      try {
        const qrCodeDataUrl = await QRCode.toDataURL(expectedPublicUrl, {
          errorCorrectionLevel: "H",
          type: "image/png",
          margin: 2,
          width: 300,
        });

        outlet.qrToken = qrToken;
        outlet.qrPublicUrl = expectedPublicUrl;
        outlet.qrCodeUrl = qrCodeDataUrl;

        // Asynchronously update MongoDB so it's permanently fixed in the database
        Franchise.updateOne(
          { _id: outlet._id },
          {
            $set: {
              qrToken,
              qrPublicUrl: expectedPublicUrl,
              qrCodeUrl: qrCodeDataUrl,
            },
          }
        ).catch((err) => console.error("Error auto-fixing franchise QR in DB:", err.message));
      } catch (qrErr) {
        console.error("Failed to generate QR data URL:", qrErr.message);
      }
    }

    return outlet;
  }
}

module.exports = new FranchiseService();
