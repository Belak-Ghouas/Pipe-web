const EMAIL_COLLATION = {locale: "en", strength: 2};
const EMAIL_INDEX_NAME = "unique_email_case_insensitive";
const GOOGLE_INDEX_NAME = "unique_google_subject";

async function inspectEmails(collection) {
  const invalid = await collection.countDocuments({$expr: {$cond: [
    {$eq: [{$type: "$email"}, "string"]},
    {$not: [{$regexMatch: {input: "$email", regex: "^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$"}}]},
    true,
  ]}});
  const duplicates = await collection.aggregate([
    {$group: {_id: "$email", count: {$sum: 1}}},
    {$match: {count: {$gt: 1}}},
    {$count: "count"},
  ], {collation: EMAIL_COLLATION}).toArray();
  return {invalid, duplicateGroups: duplicates[0]?.count || 0};
}

async function createEmailIndex(collection) {
  const report = await inspectEmails(collection);
  if (report.invalid || report.duplicateGroups) {
    throw new Error(
        `Cannot create index: ${report.invalid} invalid emails and ` +
        `${report.duplicateGroups} duplicate email groups`,
    );
  }
  await collection.createIndex({email: 1}, {
    name: EMAIL_INDEX_NAME,
    unique: true,
    collation: EMAIL_COLLATION,
  });
  await collection.createIndex({googleSubject: 1}, {
    name: GOOGLE_INDEX_NAME,
    unique: true,
    partialFilterExpression: {googleSubject: {$type: "string"}},
  });
  return report;
}

module.exports = {
  EMAIL_COLLATION, EMAIL_INDEX_NAME, GOOGLE_INDEX_NAME, inspectEmails, createEmailIndex,
};
