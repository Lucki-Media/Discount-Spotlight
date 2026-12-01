import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

const url = process.env.MONGO_DB_CLOUD_URL;

/**
 * Converts a mongodb+srv URL to a standard mongodb URL so we can connect without DNS SRV lookup.
 * Use when the environment cannot resolve _mongodb._tcp.<host> (e.g. ENOTFOUND on querySrv).
 */
function srvToStandardUri(srvUri) {
  if (!srvUri || !srvUri.startsWith("mongodb+srv://")) return null;
  try {
    const standard = srvUri.replace(/^mongodb\+srv:\/\//, "mongodb://");
    // Ensure port for first host: @cluster.xxx.mongodb.net/ -> @cluster.xxx.mongodb.net:27017/
    const withPort = standard.replace(
      /@([^/]+?)(\/|$)/,
      (_, host, slash) => `@${host}:27017${slash}`
    );
    const hasSsl = /[?&]ssl=true/.test(withPort) || withPort.includes("?");
    const final = hasSsl ? withPort : withPort.replace(/(\?|$)/, (m) => (m === "?" ? "?ssl=true&" : "?ssl=true"));
    return final;
  } catch {
    return null;
  }
}

async function connectDB() {
  if (!url) {
    console.error("Error connecting to MongoDB: MONGO_DB_CLOUD_URL is not set.");
    return;
  }

  try {
    await mongoose.connect(url);
    console.log("Connected to MongoDB");
  } catch (error) {
    const isSrvLookupFailed =
      error.code === "ENOTFOUND" &&
      (error.syscall === "querySrv" || (error.message && error.message.includes("querySrv")));

    if (isSrvLookupFailed && url.startsWith("mongodb+srv://")) {
      const standardUrl = srvToStandardUri(url);
      if (standardUrl) {
        console.warn("MongoDB SRV lookup failed, retrying with standard connection string...");
        try {
          await mongoose.connect(standardUrl);
          console.log("Connected to MongoDB (standard URI)");
          return;
        } catch (retryErr) {
          console.error("Error connecting to MongoDB (standard URI fallback):", retryErr.message);
        }
      }
    }
    console.error("Error connecting to MongoDB:", error.message || error);
  }
}

export default connectDB;
