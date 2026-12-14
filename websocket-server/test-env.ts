// Test files import this module first. `config.ts` reads the environment one time when
// it loads, so the secret must be set before any module that imports `config.ts` loads.
process.env.VIP_RTC_WS_AUTH_SECRET = 'test-secret';
