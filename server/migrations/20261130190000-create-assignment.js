'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('assignments', {
      id: {
        allowNull: false,
        autoIncrement: true,
        primaryKey: true,
        type: Sequelize.INTEGER
      },
      // unique: a task has at most one assignment
      task_id: {
        type: Sequelize.INTEGER,
        allowNull: false,
        unique: true,
        references: { model: 'tasks', key: 'id' },
        onUpdate: 'CASCADE',
        onDelete: 'CASCADE',
      },
      student_id: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: { model: 'students', key: 'id' },
        onUpdate: 'CASCADE',
        onDelete: 'CASCADE',
      },
      assigned_at: {
        allowNull: false,
        type: Sequelize.DATE,
        defaultValue: Sequelize.fn('NOW'),
      },
      deadline: {
        type: Sequelize.DATE,
      },
    });

    // Students already selected through /api/company/send-nda have an accepted proposal but no assignment yet
    await queryInterface.sequelize.query(`
      INSERT INTO assignments (task_id, student_id, assigned_at, deadline)
      SELECT p.task_id, p.student_id, NOW(), t.deadline
      FROM proposals p
      JOIN tasks t ON t.id = p.task_id
      WHERE p.status = 'accepted'
      ON CONFLICT (task_id) DO NOTHING;
    `);
  },
  async down(queryInterface) {
    await queryInterface.dropTable('assignments');
  }
};
