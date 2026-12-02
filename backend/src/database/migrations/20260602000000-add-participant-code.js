'use strict';

/**
 * Migration: Add participant_code column to study_participants
 *
 * System-assigned per-study participant codes (PT-001, PT-002, etc.)
 * replace the three-way mismatch between:
 * - Typed name (freeform participant_name)
 * - Derived ID (global auto-increment PT-${database_id})
 * - LLM-guessed values (unstable across re-analysis)
 *
 * See ADR 0020: System-Assigned Per-Study Participant Codes
 *
 * Supports both clean-break (empty table) and data-import (populated table)
 * deployments: existing participants are backfilled with per-study codes in
 * creation order before the per-study uniqueness constraint is added.
 */

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    // One transaction so a failed run leaves no half-added column behind
    const transaction = await queryInterface.sequelize.transaction();
    try {
      // Sequelize requires a default to add a NOT NULL column; replaced below
      await queryInterface.addColumn('study_participants', 'participant_code', {
        type: Sequelize.STRING(10),
        allowNull: false,
        defaultValue: 'PT-000', // Temporary default for column add
      }, { transaction });

      // Existing rows would all share PT-000 and violate the constraint below.
      // Same PT-001 format getNextParticipantCode() continues from; codes past
      // 999 keep every digit (PT-1000) instead of being truncated by LPAD.
      await queryInterface.sequelize.query(`
        UPDATE study_participants sp
        SET participant_code = 'PT-' || LPAD(n.seq::text, GREATEST(3, LENGTH(n.seq::text)), '0')
        FROM (
          SELECT id, ROW_NUMBER() OVER (PARTITION BY study_id ORDER BY created_at, id) AS seq
          FROM study_participants
        ) n
        WHERE sp.id = n.id
      `, { transaction });

      // Remove the default — service layer assigns real values
      await queryInterface.changeColumn('study_participants', 'participant_code', {
        type: Sequelize.STRING(10),
        allowNull: false,
      }, { transaction });

      // Per-study uniqueness constraint
      await queryInterface.addConstraint('study_participants', {
        fields: ['study_id', 'participant_code'],
        type: 'unique',
        name: 'study_participants_study_id_participant_code_key',
        transaction,
      });

      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  },

  async down(queryInterface) {
    // Remove constraint first
    await queryInterface.removeConstraint(
      'study_participants',
      'study_participants_study_id_participant_code_key'
    );

    // Remove column
    await queryInterface.removeColumn('study_participants', 'participant_code');
  },
};
