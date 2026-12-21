require('dotenv').config();
const { sequelize } = require('../database/platform');
require('../config/redis.config').setQuietWhenNotConfigured(true);
const TenantDbManager = require('../database/TenantDbManager');
const { processUserGenderSync } = require('../services/user-gender.service');

async function main() {
  await sequelize.authenticate();
  const result = await processUserGenderSync({ limit: Number(process.env.GENDER_SYNC_BATCH_SIZE) || 100 });
  console.log(`gender sync attempted: ${result.attempted}; done: ${result.done}; pending: ${result.pending}`);
  await TenantDbManager.releaseAll().catch(() => {});
  await sequelize.close();
}
main().catch((error) => {
  console.error(error.message || 'Gender sync failed.');
  process.exit(1);
});
