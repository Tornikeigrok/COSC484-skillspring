'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up (queryInterface) {
    await queryInterface.sequelize.query(`ALTER TYPE "enum_proposals_status" ADD VALUE IF NOT EXISTS 'withdrawn';`);
  },

  async down () {
    /**
     * Postgres cannot drop a single enum value
     */
  }
};
