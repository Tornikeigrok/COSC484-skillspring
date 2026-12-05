const taskService = require('../services/taskService');

module.exports = {
    getTasks: async (input) => {
        const { userId, role, ...filters } = input;
        return await taskService.getTasks(userId, role, filters);
    },
    getTask: async (input) => {
        return await taskService.getTask(input.userId, input.role, input.taskId);
    },
    updateTask: async (input) => {
        const { userId, taskId, ...fields } = input;
        return await taskService.updateTask(userId, taskId, fields);
    },
    updateTaskStatus: async (input) => {
        return await taskService.updateTaskStatus(input.userId, input.taskId, input.status);
    },
    addAsset: async (input) => {
        return await taskService.addAsset(input.userId, input.taskId, input.file);
    },
    getAssets: async (input) => {
        return await taskService.getAssets(input.userId, input.role, input.taskId);
    },
    deleteAsset: async (input) => {
        return await taskService.deleteAsset(input.userId, input.taskId, input.assetId);
    },
    submitTask: async (input) => {
        return await taskService.submitTask(input.userId, input.taskId, input.file, input.notes);
    },
}
