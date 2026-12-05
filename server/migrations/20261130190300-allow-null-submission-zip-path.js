'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  // A submission can be a GitHub URL only, so there may be no zip on disk
  async up (queryInterface, Sequelize) {
    await queryInterface.changeColumn('submissions', 'submission_zip_path', {
      type: Sequelize.TEXT,
      allowNull: true,
    });
  },

  async down (queryInterface, Sequelize) {
    await queryInterface.changeColumn('submissions', 'submission_zip_path', {
      type: Sequelize.TEXT,
      allowNull: false,
    });
  }
};
