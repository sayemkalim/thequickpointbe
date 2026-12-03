const User = require("../../models/userModel");
const Notification = require("../../models/notificationModel");
const PushNotificationService = require("../../services/pushNotification");
const ApiResponse = require("../../utils/ApiResponse");
const { asyncHandler } = require("../../common/asyncHandler");

/**
 * POST /api/notifications/register-token
 * Register or refresh an authenticated user's FCM device token
 */
const registerDeviceToken = asyncHandler(async (req, res) => {
  const userId = req.user?._id;
  const { token, platform = "android", deviceId = "" } = req.body;

  if (!token || typeof token !== "string") {
    return res
      .status(400)
      .json(new ApiResponse(400, null, "Valid FCM token is required", false));
  }

  const normalizedPlatform = ["android", "ios", "web"].includes(platform)
    ? platform
    : "android";

  // Remove existing occurrence of the same token on this user (or any stale user)
  await User.updateMany(
    { "fcmTokens.token": token },
    { $pull: { fcmTokens: { token } } }
  );

  // Add fresh token entry (keep max 5 recent tokens per user)
  await User.findByIdAndUpdate(userId, {
    $push: {
      fcmTokens: {
        $each: [
          {
            token,
            platform: normalizedPlatform,
            deviceId: String(deviceId || ""),
            updatedAt: new Date(),
          },
        ],
        $slice: -5,
      },
    },
  });

  return res
    .status(200)
    .json(new ApiResponse(200, { registered: true }, "Device token registered", true));
});

/**
 * POST /api/notifications/remove-token
 * Unregister device token on logout
 */
const removeDeviceToken = asyncHandler(async (req, res) => {
  const userId = req.user?._id;
  const { token } = req.body;

  if (token) {
    await User.findByIdAndUpdate(userId, {
      $pull: { fcmTokens: { token } },
    });
  }

  return res
    .status(200)
    .json(new ApiResponse(200, { removed: true }, "Device token removed", true));
});

/**
 * GET /api/notifications/my
 * Get logged-in user's personal + broadcast notifications
 */
const getMyNotifications = asyncHandler(async (req, res) => {
  const userId = req.user?._id;
  const page = Math.max(1, Number(req.query.page || 1));
  const perPage = Math.min(50, Math.max(1, Number(req.query.per_page || 20)));

  const filter = {
    $or: [{ user: userId }, { isBroadcast: true }],
  };

  const [notifications, total, unreadCount] = await Promise.all([
    Notification.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * perPage)
      .limit(perPage)
      .lean(),
    Notification.countDocuments(filter),
    Notification.countDocuments({ user: userId, isRead: false }),
  ]);

  return res.status(200).json(
    new ApiResponse(
      200,
      {
        notifications,
        total,
        unreadCount,
        page,
        per_page: perPage,
      },
      "Notifications fetched",
      true
    )
  );
});

/**
 * PATCH /api/notifications/mark-read
 * Mark user's notifications as read
 */
const markNotificationsRead = asyncHandler(async (req, res) => {
  const userId = req.user?._id;
  const { notificationId } = req.body || {};

  if (notificationId) {
    await Notification.updateOne(
      { _id: notificationId, user: userId },
      { $set: { isRead: true } }
    );
  } else {
    await Notification.updateMany(
      { user: userId, isRead: false },
      { $set: { isRead: true } }
    );
  }

  return res
    .status(200)
    .json(new ApiResponse(200, { marked: true }, "Notifications marked as read", true));
});

/**
 * POST /api/notifications/admin/send-offer
 * Admin sends an Offer / Promotional push notification to all app users or specific users
 */
const adminSendOfferNotification = asyncHandler(async (req, res) => {
  const { title, body, imageUrl = null, couponCode = "", targetUserIds = null, type = "offer" } = req.body;

  if (!title || !String(title).trim() || !body || !String(body).trim()) {
    return res
      .status(400)
      .json(new ApiResponse(400, null, "Notification title and message are required", false));
  }

  const result = await PushNotificationService.sendOfferBroadcast({
    title: String(title).trim(),
    body: String(body).trim(),
    imageUrl: imageUrl ? String(imageUrl).trim() : null,
    couponCode: couponCode ? String(couponCode).trim().toUpperCase() : "",
    targetUserIds: Array.isArray(targetUserIds) && targetUserIds.length > 0 ? targetUserIds : null,
    adminId: req.admin?._id || null,
    type: type === "general" ? "general" : "offer",
  });

  return res.status(200).json(
    new ApiResponse(
      200,
      result,
      result.fcmConfigured
        ? `Push notification sent to ${result.sentCount} device(s)`
        : "Broadcast logged (Firebase credentials not configured yet on server)",
      true
    )
  );
});

/**
 * GET /api/notifications/admin/history
 * Admin fetches broadcast push notification history + stats
 */
const adminGetNotificationHistory = asyncHandler(async (req, res) => {
  const page = Math.max(1, Number(req.query.page || 1));
  const perPage = Math.min(50, Math.max(1, Number(req.query.per_page || 20)));

  const [broadcasts, total, registeredDevicesCount] = await Promise.all([
    Notification.find({ isBroadcast: true })
      .sort({ createdAt: -1 })
      .skip((page - 1) * perPage)
      .limit(perPage)
      .populate("createdBy", "name email")
      .lean(),
    Notification.countDocuments({ isBroadcast: true }),
    User.countDocuments({ "fcmTokens.0": { $exists: true } }),
  ]);

  return res.status(200).json(
    new ApiResponse(
      200,
      {
        broadcasts,
        total,
        registeredUsersCount: registeredDevicesCount,
        fcmConfigured: PushNotificationService.isConfigured(),
        page,
        per_page: perPage,
      },
      "Notification history fetched",
      true
    )
  );
});

module.exports = {
  registerDeviceToken,
  removeDeviceToken,
  getMyNotifications,
  markNotificationsRead,
  adminSendOfferNotification,
  adminGetNotificationHistory,
};
