require('dotenv').config();
const { sequelize } = require('../database/platform');
const TenantDbManager = require('../database/TenantDbManager');
const { checkGenderDrift } = require('../services/user-gender-maintenance.service');

async function main() {
  await sequelize.authenticate();
  const counts = await checkGenderDrift();
  console.log(`accounts checked: ${counts.accountsChecked}`);
  console.log(`gym copies in sync: ${counts.gymCopiesInSync}`);
  console.log(`out of sync: ${counts.outOfSync}`);
  console.log(`unreadable tenant: ${counts.unreadableTenant}`);
  await TenantDbManager.releaseAll().catch(() => {});
  await sequelize.close();
}
main().catch((error) => {
  console.error(error.message || 'Gender drift check failed.');
  process.exit(1);
});
