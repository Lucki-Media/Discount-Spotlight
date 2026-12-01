import axios from "axios";
import ShopifySessions from "../db/models/ShopifySessions.js";
import mongoose from "mongoose";

// The installed @shopify/shopify-app-express OAuth callback cannot send expiring=1.
// After each code exchange, and for tokens already stored, exchange the non-expiring
// offline token for an expiring pair, then refresh that pair before it lapses.
// https://shopify.dev/docs/apps/build/authentication-authorization/migrate-to-expiring-offline-access-tokens

const REFRESH_BUFFER_MS = 5 * 60 * 1000;
const MIGRATION_RETRY_MS = 60 * 60 * 1000;
const SHOP_DOMAIN = /^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/;

const locks = new Map();

function withShopLock(shop, task) {
  const previous = locks.get(shop) || Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const tracked = run.finally(() => {
    if (locks.get(shop) === tracked) locks.delete(shop);
  });
  locks.set(shop, tracked);
  return run;
}

function isShopDomain(shop) {
  return typeof shop === "string" && SHOP_DOMAIN.test(shop);
}

function sessionsCollection() {
  return ShopifySessions.collection;
}

async function findOfflineSession(shop) {
  return sessionsCollection().findOne({
    shop,
    isOnline: { $in: [false, "false", 0] },
  });
}

async function saveTokenPair(doc, token) {
  const expiresIn = Number(token.expires_in);
  const refreshExpiresIn = Number(token.refresh_token_expires_in);
  const update = {
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expires: new Date(Date.now() + expiresIn * 1000),
  };
  if (token.scope) update.scope = token.scope;
  if (Number.isFinite(refreshExpiresIn)) {
    update.refreshTokenExpires = new Date(Date.now() + refreshExpiresIn * 1000);
  }
  await sessionsCollection().updateOne(
    { _id: doc._id },
    {
      $set: update,
      $unset: { expiringTokenMigrationFailedAt: "" },
    }
  );
  return token.access_token;
}

async function postToken(shop, params) {
  const response = await axios.post(
    `https://${shop}/admin/oauth/access_token`,
    new URLSearchParams(params).toString(),
    {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      validateStatus: () => true,
      timeout: 15000,
    }
  );
  return response;
}

function clientCredentials() {
  return {
    client_id: process.env.SHOPIFY_API_KEY,
    client_secret: process.env.SHOPIFY_API_SECRET,
  };
}

async function exchangeNonExpiringToken(shop, subjectToken) {
  const response = await postToken(shop, {
    ...clientCredentials(),
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: subjectToken,
    subject_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
    requested_token_type:
      "urn:shopify:params:oauth:token-type:offline-access-token",
    expiring: "1",
  });
  return response;
}

async function refreshStoredToken(shop, refreshToken) {
  return postToken(shop, {
    ...clientCredentials(),
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
}

function tokenPairIsUsable(token) {
  return Boolean(token && token.access_token && token.refresh_token && token.expires_in);
}

function accessTokenStillFresh(doc) {
  if (!doc.expires) return false;
  return new Date(doc.expires).getTime() - Date.now() > REFRESH_BUFFER_MS;
}

async function prepareUnlocked(shop) {
  if (!isShopDomain(shop)) return null;
  if (mongoose.connection.readyState !== 1) return null;

  const doc = await findOfflineSession(shop);
  if (!doc?.accessToken) return null;

  if (!doc.refreshToken) {
    const failedAt = doc.expiringTokenMigrationFailedAt
      ? new Date(doc.expiringTokenMigrationFailedAt).getTime()
      : 0;
    if (failedAt && Date.now() - failedAt < MIGRATION_RETRY_MS) {
      if (!doc.expires || accessTokenStillFresh(doc)) return doc.accessToken;
      return null;
    }

    const response = await exchangeNonExpiringToken(shop, doc.accessToken);
    if (response.status === 200 && tokenPairIsUsable(response.data)) {
      return saveTokenPair(doc, response.data);
    }

    const errorCode = response.data?.error;
    console.error(
      `Offline token migration failed for ${shop}: ${response.status} ${errorCode || "unknown_error"}`
    );
    if (errorCode === "invalid_subject_token" || errorCode === "invalid_requested_token_type") {
      await sessionsCollection().updateOne(
        { _id: doc._id },
        { $set: { expiringTokenMigrationFailedAt: new Date() } }
      );
    }
    return doc.accessToken;
  }

  if (doc.refreshTokenExpires && new Date(doc.refreshTokenExpires).getTime() <= Date.now()) {
    console.error(`Refresh token expired for ${shop}. The merchant must open the app again.`);
    return null;
  }

  if (accessTokenStillFresh(doc)) return doc.accessToken;

  const response = await refreshStoredToken(shop, doc.refreshToken);
  if (response.status === 200 && tokenPairIsUsable(response.data)) {
    return saveTokenPair(doc, response.data);
  }

  if (response.status === 401) {
    console.error(`Refresh token rejected for ${shop}. The merchant must open the app again.`);
    await sessionsCollection().updateOne(
      { _id: doc._id },
      {
        $unset: { refreshToken: "", refreshTokenExpires: "" },
        $set: { expiringTokenMigrationFailedAt: new Date() },
      }
    );
    return accessTokenStillFresh(doc) ? doc.accessToken : null;
  }

  console.error(`Offline token refresh failed for ${shop}: ${response.status}`);
  return doc.accessToken;
}

export function prepareOfflineAccessToken(shop) {
  if (!isShopDomain(shop)) return Promise.resolve(null);
  return withShopLock(shop, () => prepareUnlocked(shop));
}

export async function migrateStoredOfflineSessions() {
  if (mongoose.connection.readyState !== 1) return;
  const docs = await sessionsCollection()
    .find({
      isOnline: { $in: [false, "false", 0] },
      accessToken: { $type: "string" },
      $or: [{ refreshToken: { $exists: false } }, { refreshToken: null }, { refreshToken: "" }],
    })
    .project({ shop: 1 })
    .toArray();

  for (const doc of docs) {
    try {
      await prepareOfflineAccessToken(doc.shop);
    } catch (error) {
      console.error(`Offline token migration failed for ${doc.shop}: ${error.message}`);
    }
  }
}

export function refreshOfflineAccessToken(shopify) {
  return async (req, res, next) => {
    try {
      let shop = typeof req.query.shop === "string" ? req.query.shop : undefined;
      if (!isShopDomain(shop)) {
        try {
          const sessionId = await shopify.api.session.getCurrentId({
            isOnline: false,
            rawRequest: req,
            rawResponse: res,
          });
          if (typeof sessionId === "string" && sessionId.startsWith("offline_")) {
            shop = sessionId.slice("offline_".length);
          }
        } catch {
          shop = undefined;
        }
      }
      if (isShopDomain(shop)) {
        await prepareOfflineAccessToken(shop);
      }
    } catch (error) {
      console.error(`Offline token refresh failed: ${error.message}`);
    }
    next();
  };
}
