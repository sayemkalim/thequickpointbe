const { GoogleAuth } = require("google-auth-library");
const User = require("../../models/userModel");
const Notification = require("../../models/notificationModel");

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

let cachedAuthClient = null;
let cachedProjectId = null;
let warnedMissingConfig = false;

function loadFirebaseCredentials() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON.trim();
      const jsonStr = raw.startsWith("{")
        ? raw
        : Buffer.from(raw, "base64").toString("utf8");
      const parsed = JSON.parse(jsonStr);
      if (parsed.project_id && parsed.client_email && parsed.private_key) {
        return {
          projectId: parsed.project_id,
          clientEmail: parsed.client_email,
          privateKey: String(parsed.private_key).replace(/\\n/g, "\n"),
        };
      }
    } catch (err) {
      console.error("[PushNotification] Invalid FIREBASE_SERVICE_ACCOUNT_JSON:", err.message);
    }
  }

  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY;

  if (projectId && clientEmail && privateKey) {
    return {
      projectId,
      clientEmail,
      privateKey: String(privateKey).replace(/\\n/g, "\n"),
    };
  }

  return null;
}

async function getFcmAccessToken() {
  const creds = loadFirebaseCredentials();
  if (!creds) {
    if (!warnedMissingConfig) {
      warnedMissingConfig = true;
      console.warn(
        "[PushNotification] Firebase credentials not configured (set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_PROJECT_ID/FIREBASE_CLIENT_EMAIL/FIREBASE_PRIVATE_KEY). Push delivery skipped; in-app notifications still saved."
      );
    }
    return null;
  }

  if (!cachedAuthClient || cachedProjectId !== creds.projectId) {
    cachedProjectId = creds.projectId;
    cachedAuthClient = new GoogleAuth({
      credentials: {
        client_email: creds.clientEmail,
        private_key: creds.privateKey,
      },
      scopes: [FCM_SCOPE],
    });
  }

  const client = await cachedAuthClient.getClient();
  const tokenRes = await client.getAccessToken();
  return {
    accessToken: tokenRes?.token || tokenRes,
    projectId: creds.projectId,
  };
}

function stringifyDataPayload(data = {}) {
  const out = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v !== undefined && v !== null) {
      out[String(k)] = typeof v === "string" ? v : JSON.stringify(v);
    }
  }
  return out;
}

class PushNotificationService {
  isConfigured() {
    return Boolean(loadFirebaseCredentials());
  }

  /**
   * Send a single FCM v1 push notification to a device token
   */
  async sendToToken(token, { title, body, data = {}, imageUrl = null, channelId = "quickpoint_orders" }) {
    if (!token) return { success: false, invalidToken: false };

    const auth = await getFcmAccessToken();
    if (!auth || !auth.accessToken) {
      return { success: false, skipped: true, invalidToken: false };
    }

    const endpoint = `https://fcm.googleapis.com/v1/projects/${auth.projectId}/messages:send`;

    const message = {
      token,
      notification: {
        title,
        body,
        ...(imageUrl ? { image: imageUrl } : {}),
      },
      data: stringifyDataPayload(data),
      android: {
        priority: "high",
        notification: {
          channel_id: channelId,
          sound: "default",
          ...(imageUrl ? { image: imageUrl } : {}),
        },
      },
      apns: {
        headers: {
          "apns-priority": "10",
        },
        payload: {
          aps: {
            sound: "default",
            badge: 1,
            "mutable-content": 1,
          },
        },
        ...(imageUrl ? { fcm_options: { image: imageUrl } } : {}),
      },
    };

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ message }),
      });

      if (response.ok) {
        return { success: true, invalidToken: false };
      }

      const errData = await response.json().catch(() => ({}));
      const errCode =
        errData?.error?.details?.find((d) => d.errorCode)?.errorCode ||
        errData?.error?.status ||
        "";

      const isInvalidToken =
        errCode === "UNREGISTERED" ||
        errCode === "INVALID_ARGUMENT" ||
        response.status === 404;

      return {
        success: false,
        invalidToken: isInvalidToken,
        error: errData?.error?.message || `HTTP ${response.status}`,
      };
    } catch (err) {
      return { success: false, invalidToken: false, error: err.message };
    }
  }

  /**
   * Save notification in DB and push to all registered devices of a user
   */
  async sendToUser(
    userId,
    { title, body, type = "general", data = {}, imageUrl = null, channelId = "quickpoint_orders" }
  ) {
    if (!userId) return { sent: 0, failed: 0 };

    // Always save in-app notification record
    try {
      await Notification.create({
        user: userId,
        title,
        body,
        type,
        imageUrl,
        data,
      });
    } catch (dbErr) {
      console.warn("[PushNotification] Failed to save user notification:", dbErr.message);
    }

    const user = await User.findById(userId).select("fcmTokens").lean();
    const tokens = (user?.fcmTokens || []).map((t) => t.token).filter(Boolean);
    if (tokens.length === 0) {
      return { sent: 0, failed: 0, noTokens: true };
    }

    let sent = 0;
    let failed = 0;
    const invalidTokens = [];

    for (const token of tokens) {
      const res = await this.sendToToken(token, {
        title,
        body,
        data: { ...data, type },
        imageUrl,
        channelId,
      });
      if (res.success) {
        sent += 1;
      } else {
        if (!res.skipped) failed += 1;
        if (res.invalidToken) invalidTokens.push(token);
      }
    }

    // Clean up expired / uninstalled tokens
    if (invalidTokens.length > 0) {
      await User.updateOne(
        { _id: userId },
        { $pull: { fcmTokens: { token: { $in: invalidTokens } } } }
      ).catch(() => {});
    }

    return { sent, failed };
  }

  /**
   * Build and send Order Status Push Notification
   */
  async sendOrderStatusNotification(order, status, extra = {}) {
    if (!order || !order.user) return { sent: 0, failed: 0 };

    const orderNum = order.orderNumber || String(order._id).slice(-6);
    const total = Math.round(Number(order.totalAmount || 0));
    const isPickup = order.fulfillmentType === "pickup";
    const outletName = extra.outletName || order.franchise?.name || "your selected outlet";
    const courier = extra.courierName || order.shipping?.courierName || "";
    const normalized = String(status || "").toLowerCase();

    let title = `Order #${orderNum} Update`;
    let body = `Your order status is now ${normalized.replace(/_/g, " ")}.`;
    let type = "general";

    switch (normalized) {
      case "confirmed":
        type = "order_confirmed";
        if (isPickup && order.pickupOtp) {
          title = `Order #${orderNum} Confirmed!`;
          body = `Ready for pickup at ${outletName}. Show OTP ${order.pickupOtp} at the counter.`;
        } else {
          title = `Order #${orderNum} Confirmed!`;
          body = `Your QuickPoint order of ₹${total} is confirmed and being prepared.`;
        }
        break;
      case "ready_for_pickup":
        type = "order_ready";
        title = `Order #${orderNum} Ready for Pickup!`;
        body = order.pickupOtp
          ? `Collect from ${outletName}. Counter OTP: ${order.pickupOtp}`
          : `Your order is ready for pickup at ${outletName}.`;
        break;
      case "processing":
        type = "order_processing";
        title = `Packing Order #${orderNum}`;
        body = `Your fresh QuickPoint items are being packed with care.`;
        break;
      case "shipped":
        type = "order_shipped";
        title = `Order #${orderNum} Shipped!`;
        body = courier
          ? `Dispatched via ${courier}. Track live updates in My Orders.`
          : `Your order has been shipped and is on its way.`;
        break;
      case "out_for_delivery":
        type = "order_out_for_delivery";
        title = `Order #${orderNum} Out for Delivery!`;
        body = `Our delivery partner is on the way. Keep your phone handy!`;
        break;
      case "delivered":
      case "picked_up":
        type = "order_delivered";
        title = isPickup
          ? `Order #${orderNum} Picked Up!`
          : `Order #${orderNum} Delivered!`;
        body = `Thank you for ordering from The Quick Point! Enjoy your pure farm-fresh products.`;
        break;
      case "cancelled":
        type = "order_cancelled";
        title = `Order #${orderNum} Cancelled`;
        body = extra.reason
          ? `Your order was cancelled: ${extra.reason}`
          : `Your order #${orderNum} has been cancelled.`;
        break;
      default:
        break;
    }

    return this.sendToUser(order.user, {
      title,
      body,
      type,
      channelId: "quickpoint_orders",
      data: {
        orderId: String(order._id),
        orderNumber: String(orderNum),
        status: normalized,
        screen: "Orders",
      },
    });
  }

  /**
   * Broadcast an Offer / Promotional Push Notification to all users or selected users
   */
  async sendOfferBroadcast({
    title,
    body,
    imageUrl = null,
    couponCode = "",
    targetUserIds = null,
    adminId = null,
    type = "offer",
  }) {
    const query =
      Array.isArray(targetUserIds) && targetUserIds.length > 0
        ? { _id: { $in: targetUserIds }, "fcmTokens.0": { $exists: true } }
        : { "fcmTokens.0": { $exists: true } };

    const users = await User.find(query).select("_id fcmTokens").lean();

    let sent = 0;
    let failed = 0;
    const staleByUser = [];

    for (const user of users) {
      const tokens = (user.fcmTokens || []).map((t) => t.token).filter(Boolean);
      const invalidTokens = [];

      for (const token of tokens) {
        const res = await this.sendToToken(token, {
          title,
          body,
          imageUrl,
          channelId: "quickpoint_offers",
          data: {
            type,
            couponCode: couponCode || "",
            screen: "Offers",
          },
        });
        if (res.success) {
          sent += 1;
        } else {
          if (!res.skipped) failed += 1;
          if (res.invalidToken) invalidTokens.push(token);
        }
      }

      if (invalidTokens.length > 0) {
        staleByUser.push({ userId: user._id, invalidTokens });
      }
    }

    // Cleanup invalid tokens
    for (const entry of staleByUser) {
      await User.updateOne(
        { _id: entry.userId },
        { $pull: { fcmTokens: { token: { $in: entry.invalidTokens } } } }
      ).catch(() => {});
    }

    // Save broadcast record for Admin history & global feed
    const broadcastLog = await Notification.create({
      user: null,
      title,
      body,
      type,
      imageUrl: imageUrl || null,
      data: { couponCode: couponCode || "" },
      isBroadcast: true,
      sentCount: sent,
      failedCount: failed,
      createdBy: adminId || null,
    });

    return {
      broadcast: broadcastLog,
      targetedUsers: users.length,
      sentCount: sent,
      failedCount: failed,
      fcmConfigured: this.isConfigured(),
    };
  }
}

module.exports = new PushNotificationService();
