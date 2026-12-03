const express = require("express");
const router = express.Router();
const { user } = require("../../middleware/auth/userMiddleware");
const { centralAdmin } = require("../../middleware/auth/adminMiddleware");
const {
  registerDeviceToken,
  removeDeviceToken,
  getMyNotifications,
  markNotificationsRead,
  adminSendOfferNotification,
  adminGetNotificationHistory,
} = require("../../controllers/notifications");

// Customer App Endpoints
router.post("/register-token", user, registerDeviceToken);
router.post("/remove-token", user, removeDeviceToken);
router.get("/my", user, getMyNotifications);
router.patch("/mark-read", user, markNotificationsRead);

// Admin Endpoints
router.post("/admin/send-offer", centralAdmin, adminSendOfferNotification);
router.get("/admin/history", centralAdmin, adminGetNotificationHistory);

module.exports = router;
