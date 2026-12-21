const { DataTypes } = require('sequelize');
const { UserRole } = require('../../constants/roles');

module.exports = (sequelize) => {
  const UserModel = sequelize.define(
    'User',
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
      },
      fullName: {
        type: DataTypes.STRING(100),
        allowNull: false,
      },
      email: {
        type: DataTypes.STRING(150),
        allowNull: false,
        validate: { isEmail: true },
      },
      phone: {
        type: DataTypes.STRING(25),
        allowNull: true,
      },
      contactless: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      loginDisabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        field: 'login_disabled',
      },
      claimedAt: {
        type: DataTypes.DATE,
        allowNull: true,
        field: 'claimed_at',
      },
      gender: {
        type: DataTypes.ENUM('MALE', 'FEMALE', 'OTHER'),
        allowNull: true,
      },
      // Null for social-only accounts
      passwordHash: {
        type: DataTypes.STRING(255),
        allowNull: true,
      },
      role: {
        type: DataTypes.ENUM(...Object.values(UserRole)),
        allowNull: false,
        defaultValue: UserRole.MEMBER,
      },
      status: {
        // PENDING_DELETION / DELETED: account deletion (AUTH-07, R-28, platform migration p014).
        type: DataTypes.ENUM('ACTIVE', 'INACTIVE', 'SUSPENDED', 'PENDING_DELETION', 'DELETED'),
        allowNull: false,
        defaultValue: 'INACTIVE',
      },
      isVerified: {
        type: DataTypes.BOOLEAN,
        defaultValue: false,
      },
      lastLoginAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      googleId: {
        type: DataTypes.STRING(100),
        allowNull: true,
        field: 'google_id',
      },
      appleId: {
        type: DataTypes.STRING(100),
        allowNull: true,
        field: 'apple_id',
      },
      profileImageUrl: {
        type: DataTypes.STRING(500),
        allowNull: true,
        field: 'profile_image_url',
      },
      isHost: {
        type: DataTypes.BOOLEAN,
        defaultValue: false,
        field: 'is_host',
      },
      // Bumped on any change to this user's access. Embedded in the permission
      // cache key, so bumping it orphans every stale entry instantly — no cache
      // scanning, and no window in which a revoked manager can still act.
      permissionVersion: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 1,
        field: 'permission_version',
      },
      // Sign in with Apple refresh token, encrypted (crypto.utils#encrypt); only for revoking at deletion.
      appleRefreshTokenEncrypted: {
        type: DataTypes.TEXT,
        allowNull: true,
        field: 'apple_refresh_token_encrypted',
      },
      deletionRequestedAt: {
        type: DataTypes.DATE,
        allowNull: true,
        field: 'deletion_requested_at',
      },
      deletionScheduledFor: {
        type: DataTypes.DATE,
        allowNull: true,
        field: 'deletion_scheduled_for',
      },
      deletedAt: {
        type: DataTypes.DATE,
        allowNull: true,
        field: 'deleted_at',
      },
    },
    {
      tableName: 'users',
      underscored: true,
      timestamps: true,
      indexes: [
        { name: 'users_email_unique', unique: true, fields: ['email'] },
        { name: 'users_role', fields: ['role'] },
        { name: 'users_status', fields: ['status'] },
        { name: 'users_google_id', fields: ['google_id'] },
        { name: 'users_apple_id', fields: ['apple_id'] },
      ],
      hooks: {
        // NEW-200: clear the auth status in this process and in Redis.
        afterUpdate: async (user) => {
          const { invalidateUserAuth } = require('../../utils/user-auth-cache');
          if (user?.id) await invalidateUserAuth(user.id);
        },
        afterDestroy: async (user) => {
          const { invalidateUserAuth } = require('../../utils/user-auth-cache');
          if (user?.id) await invalidateUserAuth(user.id);
        },
      },
    }
  );
  // Account gender is sensitive personal data. Routes that may return it must
  // build an explicit self-profile/export shape; generic User serialization omits it.
  UserModel.prototype.toJSON = function toJSONWithoutGender() {
    const values = this.get({ plain: true });
    delete values.gender;
    return values;
  };
  return UserModel;
};
