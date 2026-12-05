'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class Assignment extends Model {
    static associate(models) {
      Assignment.belongsTo(models.Task, { foreignKey: 'task_id' });
      Assignment.belongsTo(models.Student, { foreignKey: 'student_id' });
      Assignment.hasOne(models.Rating, { foreignKey: 'assignment_id' });
    }
  }
  Assignment.init({
    task_id: {
      type: DataTypes.INTEGER,
      allowNull: false,
      unique: true,
    },
    student_id: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
    deadline: {
      type: DataTypes.DATE,
      allowNull: true,
    },
  }, {
    sequelize,
    modelName: 'Assignment',
    tableName: 'assignments',
    createdAt: 'assigned_at',
    updatedAt: false,
  });
  return Assignment;
};
