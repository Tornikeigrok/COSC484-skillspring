'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class Rating extends Model {
    static associate(models) {
      Rating.belongsTo(models.Assignment, { foreignKey: 'assignment_id' });
      Rating.belongsTo(models.Student, { foreignKey: 'student_id' });
      Rating.belongsTo(models.Company, { foreignKey: 'company_id' });
    }
  }
  Rating.init({
    assignment_id: {
      type: DataTypes.INTEGER,
      allowNull: false,
      unique: true,
    },
    student_id: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
    company_id: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
    rating: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
    comment: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
  }, {
    sequelize,
    modelName: 'Rating',
    tableName: 'ratings',
    createdAt: 'created_at',
    updatedAt: false,
  });
  return Rating;
};
