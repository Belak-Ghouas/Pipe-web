const mongoose = require("mongoose");
const {createEmailIndex, inspectEmails} = require("../services/accountEmailIndex");

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--apply") || args.length > 1) {
    throw new Error("Usage: node scripts/account-email-index.js [--apply]");
  }
  if (!process.env.MONGODB_URI) {
    throw new Error("Set MONGODB_URI to the target database connection string");
  }
  await mongoose.connect(process.env.MONGODB_URI);
  try {
    const collection = mongoose.connection.collection("users");
    const report = args.includes("--apply") ?
      await createEmailIndex(collection) : await inspectEmails(collection);
    if (args.includes("--apply")) {
      await mongoose.connection.collection("google_challenges").createIndex(
          {expiresAt: 1}, {name: "google_challenge_expiry", expireAfterSeconds: 0});
    }
    console.log(JSON.stringify({
      mode: args.includes("--apply") ? "applied" : "dry-run",
      ...report,
    }));
    if (report.invalid || report.duplicateGroups) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  const expected = error.message.startsWith("Cannot create index:") ||
    error.message.startsWith("Usage:") || error.message.startsWith("Set MONGODB_URI");
  console.error("Email index operation failed:", expected ? error.message :
    (error.codeName || error.name));
  process.exitCode = 1;
});
