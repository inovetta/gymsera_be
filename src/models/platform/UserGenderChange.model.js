const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('UserGenderChange', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  userId: { type: DataTypes.UUID, allowNull: false, field: 'user_id' },
  oldGender: { type: DataTypes.ENUM('MALE', 'FEMALE', 'OTHER'), allowNull: true, field: 'old_gender' },
  newGender: { type: DataTypes.ENUM('MALE', 'FEMALE', 'OTHER'), allowNull: true, field: 'new_gender' },
  source: { type: DataTypes.ENUM('PROFILE', 'PURCHASE', 'BACKFILL', 'ADMIN'), allowNull: false },
  changedAt: { type: DataTypes.DATE, allowNull: false, field: 'changed_at' },
}, {
  tableName: 'user_gender_changes', underscored: true, timestamps: false,
  indexes: [{ name: 'user_gender_changes_user_time', fields: ['user_id', 'changed_at'] }],
});
