const eligibleMemberStates = (familyState) => {
  if (familyState === 'PENDING') return ['ACCEPTED'];
  if (familyState === 'ACTIVE' || familyState === 'FROZEN') return ['ACTIVE'];
  return [];
};

const memberCanViewFamily = (family, member) => Boolean(
  member && eligibleMemberStates(family?.status).includes(member.state),
);

const memberCanUseQr = (family, member) => Boolean(
  family?.status === 'ACTIVE' && member?.state === 'ACTIVE',
);

module.exports = { eligibleMemberStates, memberCanViewFamily, memberCanUseQr };
