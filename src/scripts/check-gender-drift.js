require('dotenv').config();
const { sequelize } = require('../database/platform');
const TenantDbManager = require('../database/TenantDbManager');
const { checkGenderDrift } = require('../services/user-gender-maintenance.service');

async function main() {
  await sequelize.authenticate();
  const repair = process.argv.includes('--repair');
  const counts = await checkGenderDrift({ repair });
  console.log(`accounts checked: ${counts.accountsChecked}`);
  console.log(`gym copies in sync: ${counts.gymCopiesInSync}`);
  console.log(`out of sync: ${counts.outOfSync}`);
  console.log(`unreadable tenant: ${counts.unreadableTenant}`);
  if (repair) console.log(`sync rows requeued: ${counts.requeued || 0}`);
  await TenantDbManager.releaseAll().catch(() => {});
  await sequelize.close();
}
main().catch((error) => {
  console.error(error.message || 'Gender drift check failed.');
  process.exit(1);
});
