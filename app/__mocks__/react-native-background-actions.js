/* eslint-env jest */
// Auto-used for the native foreground-service module in jest (node_modules mocks
// apply without an explicit jest.mock). `start` runs the task so callers that
// await completion (foreground-download) resolve instead of hanging. A default
// import picks this object up via babel's interop (no __esModule needed).
const BackgroundService = {
  start: jest.fn(async (task) => {
    if (typeof task === 'function') {
      await task();
    }
  }),
  stop: jest.fn(async () => {}),
  updateNotification: jest.fn(async () => {}),
  isRunning: jest.fn(() => false),
};

module.exports = BackgroundService;
