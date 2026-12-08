const { runRoleSlice } = require('./new-425-role-slice-harness');

runRoleSlice({ name: 'Branch Admin with payments.verify', roleKey: 'BR_ADMIN', allow: ['payments.verify'] });
