import mongoose from "mongoose";
const ShopifySessionsSchema = new mongoose.Schema(
  {
    id: {
      type: Number,
    },
    shop: {
      type: String,
    },
    state: {
      type: String,
    },
    isOnline: {
      type: String,
    },
    scope: {
      type: String,
    },
    accessToken: {
      type: String,
    },
    refreshToken: {
      type: String,
    },
    expires: {
      type: Date,
    },
    refreshTokenExpires: {
      type: Date,
    },
    expiringTokenMigrationFailedAt: {
      type: Date,
    },
  },
  { timestamps: true }
);

const ShopifySessions = mongoose.model(
  "shopify_sessions",
  ShopifySessionsSchema
);
export default ShopifySessions;
