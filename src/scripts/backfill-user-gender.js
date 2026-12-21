require('dotenv').config();
const { sequelize } = require('../database/platform');
const { runGenderBackfill } = require('../services/user-gender-maintenance.service');

async function main() {
  const apply = process.argv.includes('--apply');
  await sequelize.authenticate();
  const counts = await runGenderBackfill({ apply });
  console.log(`Mode: ${apply ? 'APPLY' : 'DRY-RUN'}`);
  console.log(`users scanned: ${counts.usersScanned}`);
  console.log(`${apply ? 'set' : 'would set'}: ${counts.set}`);
  console.log(`left empty because of conflict: ${counts.conflict}`);
  console.log(`left empty because of no data: ${counts.noData}`);
  console.log(`already set: ${counts.alreadySet}`);
  await sequelize.close();
}
main().catch((error) => {
  console.error(error.message || 'Gender backfill failed.');
  process.exit(1);
});
